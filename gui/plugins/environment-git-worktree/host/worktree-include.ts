import {
  experimental_copyWithoutLinks as copyWithoutLinks,
  type ExperimentalCopySkipReason as CopySkipReason,
} from "@cloudroom/plugin-sdk/host";
import { runGit } from "room-environment-provider-host/git";
import { constants as fsConstants } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { throwIfProvisionAborted } from "room-environment-provider-host/transcript";

export const WORKTREE_INCLUDE_FILE_NAME = ".worktreeinclude";

interface CopyWorktreeIncludeFilesArgs {
  sourcePath: string;
  targetPath: string;
  signal?: AbortSignal | undefined;
}

export interface CopyWorktreeIncludeFilesResult {
  ran: boolean;
  copied: string[];
  skipped: string[];
}

const EMPTY_RESULT: CopyWorktreeIncludeFilesResult = {
  ran: false,
  copied: [],
  skipped: [],
};

function hasPattern(contents: string): boolean {
  return contents
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .some((line) => line.length > 0 && !line.startsWith("#"));
}

function isMissingFileError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

// The text only becomes Git patterns, so a linked `.worktreeinclude` still counts. O_NONBLOCK keeps a FIFO an agent
// left in its place from hanging the open.
async function readIncludeFile(sourcePath: string): Promise<string | null> {
  let handle: FileHandle;
  try {
    handle = await fs.open(
      path.join(sourcePath, WORKTREE_INCLUDE_FILE_NAME),
      fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) {
      throw new Error("not a regular file");
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

function rootedPathspecs(contents: string): string[] | null {
  // Process arguments reject NUL and have platform-specific size limits. Git can read the same patterns from the
  // include file, so only use pathspec filtering for arguments that are safe on every supported platform.
  if (contents.includes("\0") || contents.length > 4_096) {
    return null;
  }
  const pathspecs: string[] = [];
  for (const line of contents.split(/\r?\n/u)) {
    const pattern = line.trimEnd().replace(/\/+$/u, "");
    if (pattern === "" || pattern.startsWith("#") || pattern.startsWith("!")) {
      continue;
    }
    if (!pattern.includes("/")) {
      return null;
    }
    const rooted = pattern.replace(/^\/+/u, "");
    const wildcard = rooted.search(/[*?[\\]/u);
    const end =
      wildcard === -1 ? rooted.length : rooted.lastIndexOf("/", wildcard);
    if (end <= 0) {
      return null;
    }
    const literalRoot = rooted.slice(0, end);
    if (literalRoot.split("/").includes("..")) {
      return null;
    }
    pathspecs.push(`:(literal)${literalRoot}`);
  }
  return pathspecs;
}

async function listMatchingFiles(
  sourcePath: string,
  pathspecs: string[] | null,
  signal: AbortSignal | undefined,
): Promise<string[]> {
  const result = await runGit(
    [
      "ls-files",
      "--others",
      "--ignored",
      `--exclude-from=${WORKTREE_INCLUDE_FILE_NAME}`,
      "-z",
      ...(pathspecs === null ? [] : ["--", ...pathspecs]),
    ],
    {
      cwd: sourcePath,
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return result.stdout.split("\0").filter(Boolean);
}

const SKIPPED: Record<CopySkipReason, string> = {
  link: "symlink",
  link_in_path: "a folder in its path is a symlink",
  many_names: "has more than one name (a hard link)",
  not_a_file: "not a regular file",
  exists: "already exists in the worktree",
  outside: "destination escapes the worktree",
  missing: "no longer exists",
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function copyWorktreeIncludeFiles(
  args: CopyWorktreeIncludeFilesArgs,
): Promise<CopyWorktreeIncludeFilesResult> {
  // An agent can write the checkout, so each listed file is read once, from a handle no link led to, and only if it
  // is a regular file with one name (docs/scopes/security.md). The checkout is resolved once, before Git lists
  // anything, so a link of the user's own above it still works and one swapped in later fails the checks.
  let sourceRoot: string;
  try {
    sourceRoot = await fs.realpath(args.sourcePath);
  } catch (error) {
    if (isMissingFileError(error)) {
      return EMPTY_RESULT;
    }
    throw error;
  }
  const contents = await readIncludeFile(sourceRoot);
  if (contents === null || !hasPattern(contents)) {
    return EMPTY_RESULT;
  }

  const relativePaths = await listMatchingFiles(
    sourceRoot,
    rootedPathspecs(contents),
    args.signal,
  );
  if (relativePaths.length === 0) {
    return { ran: true, copied: [], skipped: [] };
  }

  let targetRoot: string;
  try {
    targetRoot = await fs.realpath(args.targetPath);
  } catch (error) {
    return {
      ran: true,
      copied: [],
      skipped: [`${args.targetPath}: ${describeError(error)}`],
    };
  }

  const copied: string[] = [];
  const skipped: string[] = [];
  for (const relativePath of relativePaths) {
    throwIfProvisionAborted(args.signal);
    try {
      const result = await copyWithoutLinks({
        sourceRoot,
        sourcePath: relativePath,
        targetRoot,
        targetPath: relativePath,
        mode: "add",
      });
      if (result.copied.length > 0) {
        copied.push(relativePath);
      }
      for (const skip of result.skipped) {
        skipped.push(`${relativePath}: ${SKIPPED[skip.reason]}`);
      }
    } catch (error) {
      skipped.push(`${relativePath}: ${describeError(error)}`);
    }
  }

  return { ran: true, copied, skipped };
}
