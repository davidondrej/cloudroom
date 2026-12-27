import fs from "node:fs/promises";
import path from "node:path";
import { fuzzyMatchPaths } from "@cloudroom/fuzzy-match";
import type {
  HostPathEntry,
  HostPathEntryKind,
} from "@cloudroom/host-daemon-contract";
import { detectGitRepo, runGit } from "@cloudroom/host-workspace";
import { isFsErrorWithCode } from "../fs-errors.js";

const GIT_DISCOVERY_TIMEOUT_MS = 5_000;
const HARDCODED_EXCLUDES = new Set<string>([".git"]);
const IGNORABLE_TRAVERSAL_ERRORS = ["EACCES", "EPERM", "ENOENT", "ENOTDIR"];

interface DiscoveredPath {
  readonly kind: HostPathEntryKind;
  readonly path: string;
  readonly name: string;
}

export interface ListWorkspacePathsArgs {
  readonly root: string;
  readonly includeHidden: boolean;
  readonly excludeNames: readonly string[];
  readonly respectGitIgnore: boolean;
  readonly includeFiles: boolean;
  readonly includeDirectories: boolean;
}

export interface ListPathsRecursivelyArgs {
  readonly dir: string;
  readonly root: string;
  readonly includeHidden: boolean;
  readonly excludeNames: ReadonlySet<string>;
  readonly ignoredPaths: ReadonlySet<string>;
  readonly includeFiles: boolean;
  readonly includeDirectories: boolean;
}

const activeDirectoryScans = new Map<string, Promise<DiscoveredPath[]>>();

export function normalizeListedPath(relativePath: string): string {
  return relativePath.replaceAll("\\", "/");
}

function matchesKindFilter(
  kind: HostPathEntryKind,
  opts: { includeFiles: boolean; includeDirectories: boolean },
): boolean {
  return kind === "directory" ? opts.includeDirectories : opts.includeFiles;
}

export function finalizeListedPaths(args: {
  paths: DiscoveredPath[];
  limit: number;
  query?: string;
  includeFiles: boolean;
  includeDirectories: boolean;
}): { paths: HostPathEntry[]; truncated: boolean } {
  const eligible = args.paths.filter((item) =>
    matchesKindFilter(item.kind, args),
  );

  const ranked: HostPathEntry[] = args.query
    ? fuzzyMatchPaths({
        items: eligible,
        query: args.query,
        getPath: (item) => item.path,
        limit: args.limit + 1,
      }).map((hit) => ({
        ...hit.item,
        score: hit.score,
        positions: hit.positions,
      }))
    : eligible.map((item) => ({
        ...item,
        score: 0,
        positions: [],
      }));

  const truncated = ranked.length > args.limit;
  return {
    paths: truncated ? ranked.slice(0, args.limit) : ranked,
    truncated,
  };
}

export function finalizeListedFiles(args: {
  filePaths: string[];
  limit: number;
  query?: string;
}): { files: { path: string; name: string }[]; truncated: boolean } {
  const listed = finalizeListedPaths({
    paths: args.filePaths.map((filePath) => ({
      kind: "file" as const,
      path: filePath,
      name: path.basename(filePath),
    })),
    limit: args.limit,
    includeFiles: true,
    includeDirectories: false,
    ...(args.query ? { query: args.query } : {}),
  });
  return {
    files: listed.paths.map((entry) => ({
      path: entry.path,
      name: entry.name,
    })),
    truncated: listed.truncated,
  };
}

async function readGitIgnoredSet(root: string): Promise<Set<string>> {
  const ignored = new Set<string>();
  const isRepo = await detectGitRepo(root, {
    timeoutMs: GIT_DISCOVERY_TIMEOUT_MS,
  });
  if (!isRepo) {
    return ignored;
  }
  const output = await runGit(
    [
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "-z",
    ],
    { cwd: root, timeoutMs: GIT_DISCOVERY_TIMEOUT_MS },
  );
  for (const token of output.stdout.split("\0")) {
    if (token.length > 0) {
      ignored.add(token.endsWith("/") ? token.slice(0, -1) : token);
    }
  }
  return ignored;
}

export async function listPathsRecursively(
  args: ListPathsRecursivelyArgs,
): Promise<DiscoveredPath[]> {
  const dirents = await fs.readdir(args.dir, { withFileTypes: true });
  const collected: DiscoveredPath[] = [];

  for (const dirent of dirents) {
    const name = dirent.name;
    if (HARDCODED_EXCLUDES.has(name) || args.excludeNames.has(name)) {
      continue;
    }
    if (!args.includeHidden && name.startsWith(".")) {
      continue;
    }
    if (dirent.isSymbolicLink()) {
      continue;
    }

    const fullPath = path.join(args.dir, name);
    const relPath = normalizeListedPath(path.relative(args.root, fullPath));
    if (args.excludeNames.has(relPath) || args.ignoredPaths.has(relPath)) {
      continue;
    }

    if (dirent.isDirectory()) {
      if (args.includeDirectories) {
        collected.push({ kind: "directory", path: relPath, name });
      }
      try {
        const nested = await listPathsRecursively({ ...args, dir: fullPath });
        for (const item of nested) {
          collected.push(item);
        }
      } catch (err) {
        const ignorable = IGNORABLE_TRAVERSAL_ERRORS.some((code) =>
          isFsErrorWithCode(err, code),
        );
        if (!ignorable) {
          throw err;
        }
      }
      continue;
    }

    if (args.includeFiles) {
      collected.push({ kind: "file", path: relPath, name });
    }
  }

  return collected;
}

async function scanWorkspacePaths(
  args: ListWorkspacePathsArgs,
): Promise<DiscoveredPath[]> {
  const ignoredPaths = args.respectGitIgnore
    ? await readGitIgnoredSet(args.root)
    : new Set<string>();
  return listPathsRecursively({
    dir: args.root,
    root: args.root,
    includeHidden: args.includeHidden,
    excludeNames: new Set(args.excludeNames),
    ignoredPaths,
    includeFiles: args.includeFiles,
    includeDirectories: args.includeDirectories,
  });
}

export function listWorkspacePaths(
  args: ListWorkspacePathsArgs,
): Promise<DiscoveredPath[]> {
  const cacheKey = JSON.stringify([
    args.root,
    args.includeHidden,
    Array.from(new Set(args.excludeNames)).sort(),
    args.respectGitIgnore,
    args.includeFiles,
    args.includeDirectories,
  ]);
  const inFlight = activeDirectoryScans.get(cacheKey);
  if (inFlight !== undefined) {
    return inFlight;
  }
  const scan = scanWorkspacePaths(args).finally(() => {
    if (activeDirectoryScans.get(cacheKey) === scan) {
      activeDirectoryScans.delete(cacheKey);
    }
  });
  activeDirectoryScans.set(cacheKey, scan);
  return scan;
}
