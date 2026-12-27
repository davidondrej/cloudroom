import fs from "node:fs/promises";
import path from "node:path";
import {
  stripGitUrlCredentials,
  stripTextGitUrlCredentials,
} from "@cloudroom/domain";
import {
  runGit,
  WorkspaceError,
  type GitProcessOptions,
} from "@cloudroom/host-workspace";
import { ExpectedCommandDispatchError } from "../command-dispatch-support.js";
import { isFsErrorWithCode } from "../fs-errors.js";

const GIT_CLONE_LIMIT_MS = 20 * 60_000;
const SLUG_CHAR_CAP = 80;

class RedactingProgressEmitter {
  private tail = "";

  constructor(private readonly emit: (line: string) => void) {}

  push(chunk: string): void {
    this.tail += chunk;
    const segments = this.tail.split(/\r\n|\r|\n/u);
    this.tail = segments.pop() ?? "";
    for (const line of segments) {
      this.emit(stripTextGitUrlCredentials(line));
    }
  }

  flush(): void {
    if (this.tail.length === 0) return;
    this.emit(stripTextGitUrlCredentials(this.tail));
    this.tail = "";
  }
}

function slugifyProjectName(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, SLUG_CHAR_CAP)
    .replace(/-+$/u, "");
  return cleaned || "project";
}

export function resolveProjectCloneDefaultPath(
  dataDir: string,
  projectSlug: string,
): string {
  return path.resolve(dataDir, "checkouts", slugifyProjectName(projectSlug));
}

export function cloneCreatedFolders(
  targetPath: string,
  firstCreatedParent: string | undefined,
  pathApi: path.PlatformPath = path,
): string[] {
  const stopKey = pathApi.toNamespacedPath(firstCreatedParent ?? targetPath);
  const chain: string[] = [targetPath];
  for (
    let current = targetPath;
    pathApi.toNamespacedPath(current) !== stopKey;
  ) {
    const parent = pathApi.dirname(current);
    if (parent === current) return [];
    chain.push(parent);
    current = parent;
  }
  return chain;
}

async function checkCloneDestination(destination: string): Promise<{
  createdFromScratch: boolean;
}> {
  let stats: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stats = await fs.stat(destination);
  } catch (err) {
    if (!isFsErrorWithCode(err, "ENOENT")) throw err;
    // Dangling symlinks still occupy the path and must not be removed on clone failure.
    const hasLink = await fs
      .lstat(destination)
      .then(() => true)
      .catch(() => false);
    return { createdFromScratch: !hasLink };
  }

  if (!stats.isDirectory()) {
    throw new ExpectedCommandDispatchError(
      "target_not_empty",
      `Clone target is not empty: ${destination}`,
    );
  }
  const existingEntries = await fs.readdir(destination);
  if (existingEntries.length > 0) {
    throw new ExpectedCommandDispatchError(
      "target_not_empty",
      `Clone target is not empty: ${destination}`,
    );
  }
  return { createdFromScratch: false };
}

async function rollbackEmptyFolders(folders: readonly string[]): Promise<void> {
  // A failed clone removes the folders it created, while they are empty (#3919).
  for (const folder of folders) {
    const stopped = await fs
      .rmdir(folder)
      .then(() => false)
      .catch((err) => !isFsErrorWithCode(err, "ENOENT"));
    if (stopped) return;
  }
}

export async function inspectProjectPath(
  projectPath: string,
  options: GitProcessOptions = {},
): Promise<{ path: string; gitRemoteUrl: string | null }> {
  const absolutePath = path.resolve(projectPath);
  const output = await runGit(["remote", "get-url", "origin"], {
    cwd: absolutePath,
    ...options,
    allowFailure: true,
  });
  const originUrl = output.exitCode === 0 ? output.stdout.trim() : "";
  // A token in the remote stays in the repo's own config, never leaves this machine (#2190).
  return {
    path: absolutePath,
    gitRemoteUrl: stripGitUrlCredentials(originUrl) || null,
  };
}

export async function cloneProject(args: {
  dataDir: string;
  projectSlug: string;
  remoteUrl: string;
  env?: NodeJS.ProcessEnv;
  targetPath?: string;
  shellPath?: string;
  onProgress?: (line: string) => void;
}): Promise<{ path: string; gitRemoteUrl: string | null }> {
  const targetDir = path.resolve(
    args.targetPath ??
      resolveProjectCloneDefaultPath(args.dataDir, args.projectSlug),
  );
  const { createdFromScratch } = await checkCloneDestination(targetDir);
  const firstCreatedParent = await fs.mkdir(path.dirname(targetDir), {
    recursive: true,
  });

  const progress = args.onProgress
    ? new RedactingProgressEmitter(args.onProgress)
    : null;

  try {
    await runGit(["clone", "--progress", args.remoteUrl, targetDir], {
      cwd: path.dirname(targetDir),
      env: args.env,
      hooks: true,
      timeoutMs: GIT_CLONE_LIMIT_MS,
      ...(args.shellPath !== undefined ? { shellPath: args.shellPath } : {}),
      ...(progress
        ? { onStderr: (chunk: string) => progress.push(chunk) }
        : {}),
    });
  } catch (caught) {
    if (createdFromScratch) {
      await rollbackEmptyFolders(
        cloneCreatedFolders(targetDir, firstCreatedParent),
      );
    }
    const strippedRemote = stripGitUrlCredentials(args.remoteUrl);
    const rawText = caught instanceof Error ? caught.message : String(caught);
    const redacted = stripTextGitUrlCredentials(
      rawText.replaceAll(args.remoteUrl, () => strippedRemote),
    );
    if (caught instanceof WorkspaceError) {
      throw new ExpectedCommandDispatchError(caught.code, redacted);
    }
    throw new Error(redacted);
  } finally {
    progress?.flush();
  }

  return inspectProjectPath(
    targetDir,
    args.shellPath === undefined ? {} : { shellPath: args.shellPath },
  );
}
