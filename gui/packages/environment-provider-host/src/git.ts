import {
  experimental_sanitizeInheritedChildProcessEnv as sanitizeInheritedChildProcessEnv,
  experimental_spawnPortableOutputProcess as spawnPortableOutputProcess,
} from "@cloudroom/plugin-sdk/host";
import path from "node:path";
import { createGitBranchQueries } from "./git-branches.js";

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export class WorkspaceError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
    this.name = "WorkspaceError";
  }
}

export interface GitProcessOptions {
  shellPath?: string;
}

interface GitTimeoutOptions extends GitProcessOptions {
  timeoutMs?: number;
}

export interface RunGitOptions extends GitProcessOptions {
  cwd: string;
  timeoutMs?: number;
  allowFailure?: boolean;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Runs the checkout's hooks, as the user's own `git worktree add` or `git switch` would. */
  hooks?: boolean;
}

/**
 * Settings a checkout's own Git config can't override, so agents and cloned folders can't make Cloudroom's Git calls
 * run their programs on this computer (#2189): no file watcher (`core.fsmonitor`), no `ext::` transport, and no
 * hooks unless the caller asks. Config hooks (Git 2.54+) ignore `core.hooksPath`, so each event these calls fire is
 * off through `hook.<event>.enabled`, which covers every hook of the event from Git 2.55 (2.54 reads it only for a
 * hook named after the event).
 */
export function gitSafetyArgs(hooks = false): string[] {
  return [
    "-c",
    "core.fsmonitor=false",
    "-c",
    "protocol.ext.allow=never",
    // A checkout's `log.showSignature` would run its `gpg.program` on every `git log`.
    "-c",
    "log.showSignature=false",
    ...(hooks
      ? []
      : [
          "-c",
          // Git LFS on Windows reads `/dev/null` as a folder in the checkout and writes its hooks there (#4283).
          `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
          ...[
            "post-checkout",
            "post-commit",
            "post-index-change",
            "pre-auto-gc",
            "prepare-commit-msg",
            "reference-transaction",
          ].flatMap((event) => ["-c", `hook.${event}.enabled=false`]),
        ]),
  ];
}

/**
 * For automatic reads only: a partial clone's missing objects are never fetched, so no transport program the checkout
 * picks (`core.sshCommand`, `core.gitProxy`) can start (#2189). `GIT_ALLOW_PROTOCOL` covers Git before 2.44.
 * Fetches, clones and checkouts the user asked for keep lazy fetches.
 */
export const GIT_NO_FETCH_ENV = {
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "none",
};

export interface GitCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type GitRepositoryState = "not_git" | "no_commits" | "has_commits";

export type DefaultBranchRelation =
  | "equal"
  | "local-behind"
  | "local-ahead"
  | "diverged"
  | "unknown";

export interface DefaultBranchRefs {
  defaultBranch: string | undefined;
  defaultBranchRelation: DefaultBranchRelation | undefined;
  originDefaultBranch: string | undefined;
}

type GitRepoKind = "work-tree" | "bare" | "none";

interface GitOutputBuffer {
  append: (chunk: Buffer) => boolean;
  read: () => string;
}

function trimOutput(value: string): string {
  return value.trim().replace(/\n+$/u, "");
}

function describeCommand(args: string[]): string {
  return `git ${args.join(" ")}`;
}

function createGitCommandCancelledError(
  args: string[],
  cause?: unknown,
): WorkspaceError {
  return new WorkspaceError(
    "provision_cancelled",
    `${describeCommand(args)} was cancelled`,
    { cause },
  );
}

/** What Apple's /usr/bin/git stub prints with the Command Line Tools missing, or broken by a macOS update (#3899). */
const MISSING_MAC_DEVELOPER_TOOLS =
  /xcode-select: note: no developer tools were found|xcrun: error: invalid active developer path/iu;

/** A failed Git command's error text. */
export function describeGitFailure(args: string[], stderr: string): string {
  if (MISSING_MAC_DEVELOPER_TOOLS.test(stderr))
    return "Git needs Apple's Command Line Tools. Run `xcode-select --install` in Terminal, then try again.";
  return `${describeCommand(args)} failed${stderr ? `: ${stderr}` : ""}`;
}

function createGitCommandFailedError(
  args: string[],
  stderr: string,
  cause?: unknown,
): WorkspaceError {
  return new WorkspaceError(
    "git_command_failed",
    describeGitFailure(args, stderr),
    { cause },
  );
}

function resolveGitProcessEnv(options: RunGitOptions): NodeJS.ProcessEnv {
  return {
    ...sanitizeInheritedChildProcessEnv({
      env: process.env,
      ...(options.shellPath !== undefined
        ? { shellPath: options.shellPath }
        : {}),
    }),
    ...options.env,
  };
}

function createGitOutputBuffer(): GitOutputBuffer {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    append(chunk: Buffer): boolean {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        return false;
      }
      chunks.push(chunk);
      return true;
    },
    read(): string {
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

export function runGit(
  args: string[],
  options: RunGitOptions,
): Promise<GitCommandResult> {
  if (options.signal?.aborted) {
    return Promise.reject(
      createGitCommandCancelledError(args, options.signal.reason),
    );
  }

  return new Promise<GitCommandResult>((resolve, reject) => {
    const stdout = createGitOutputBuffer();
    const stderr = createGitOutputBuffer();
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const child = spawnPortableOutputProcess({
      command: "git",
      args: [...gitSafetyArgs(options.hooks), ...args],
      cwd: options.cwd,
      env: resolveGitProcessEnv(options),
    });

    const onAbort = (): void => {
      child.kill("SIGTERM");
    };

    const release = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    const fail = (error: WorkspaceError): void => {
      if (settled) {
        return;
      }
      settled = true;
      release();
      reject(error);
    };

    const succeed = (result: GitCommandResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      release();
      resolve(result);
    };

    const readInto = (buffer: GitOutputBuffer) => {
      return (chunk: Buffer): void => {
        if (!buffer.append(chunk)) {
          overflowed = true;
          child.kill("SIGKILL");
        }
      };
    };

    child.stdout.on("data", readInto(stdout));
    child.stderr.on("data", readInto(stderr));

    child.on("error", (error) => {
      if (options.signal?.aborted) {
        fail(createGitCommandCancelledError(args, error));
        return;
      }
      if (options.allowFailure === true) {
        succeed({ stdout: "", stderr: "", exitCode: 1 });
        return;
      }
      fail(createGitCommandFailedError(args, "", error));
    });

    child.on("close", (code) => {
      if (options.signal?.aborted) {
        fail(createGitCommandCancelledError(args, options.signal.reason));
        return;
      }
      if (timedOut) {
        fail(
          new WorkspaceError(
            "git_command_timeout",
            `${describeCommand(args)} timed out after ${options.timeoutMs}ms`,
          ),
        );
        return;
      }
      if (overflowed) {
        fail(
          new WorkspaceError(
            "git_command_failed",
            `${describeCommand(args)} produced more than ${MAX_OUTPUT_BYTES} bytes of output`,
          ),
        );
        return;
      }
      const result: GitCommandResult = {
        stdout: stdout.read(),
        stderr: stderr.read(),
        exitCode: code ?? 1,
      };
      if (result.exitCode === 0 || options.allowFailure === true) {
        succeed(result);
        return;
      }
      fail(createGitCommandFailedError(args, trimOutput(result.stderr)));
    });

    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, options.timeoutMs);
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function getGitCommonDir(
  cwd: string,
  options: GitProcessOptions & { signal?: AbortSignal } = {},
): Promise<string> {
  const result = await runGit(["rev-parse", "--git-common-dir"], {
    cwd,
    ...options,
  });
  const commonDir = result.stdout.trim();
  if (!commonDir) {
    throw new WorkspaceError(
      "git_command_failed",
      `git rev-parse --git-common-dir returned no path for ${cwd}`,
    );
  }
  return path.resolve(cwd, commonDir);
}

async function detectGitRepoKind(
  cwd: string,
  options: GitTimeoutOptions = {},
): Promise<GitRepoKind> {
  const result = await runGit(
    ["rev-parse", "--is-inside-work-tree", "--is-bare-repository"],
    { cwd, ...options, allowFailure: true },
  );
  if (result.exitCode !== 0) {
    return "none";
  }
  const [insideWorkTree, bare] = trimOutput(result.stdout).split(/\r?\n/u);
  if (insideWorkTree === "true") {
    return "work-tree";
  }
  if (bare === "true") {
    return "bare";
  }
  return "none";
}

export async function detectGitRepo(
  cwd: string,
  options: GitTimeoutOptions = {},
): Promise<boolean> {
  return (await detectGitRepoKind(cwd, options)) === "work-tree";
}

async function detectGitSource(
  cwd: string,
  options: GitTimeoutOptions = {},
): Promise<boolean> {
  return (await detectGitRepoKind(cwd, options)) !== "none";
}

async function ensureGitRepo(
  cwd: string,
  options: GitTimeoutOptions = {},
): Promise<void> {
  if (await detectGitSource(cwd, options)) {
    return;
  }

  throw new WorkspaceError(
    "not_git_repo",
    `Path is not a git repository: ${cwd}`,
  );
}

export async function readGitRepositoryState(
  cwd: string,
  options: GitTimeoutOptions = {},
): Promise<GitRepositoryState> {
  const [isSource, head] = await Promise.all([
    detectGitSource(cwd, options),
    runGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
      cwd,
      ...options,
      allowFailure: true,
    }),
  ]);
  if (!isSource) {
    return "not_git";
  }
  if (head.exitCode === 0) {
    return "has_commits";
  }
  // Unborn HEAD (orphan branch or non-HEAD bare repo): fall back to scanning all refs.
  const result = await runGit(["rev-list", "--all", "--max-count=1"], {
    cwd,
    ...options,
  });
  return trimOutput(result.stdout).length > 0 ? "has_commits" : "no_commits";
}

export async function getCurrentBranch(
  cwd: string,
  options: GitTimeoutOptions = {},
): Promise<string | undefined> {
  if (!(await detectGitRepo(cwd, options))) {
    return undefined;
  }

  const result = await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], {
    cwd,
    ...options,
    allowFailure: true,
  });
  if (result.exitCode !== 0) {
    return undefined;
  }

  const branchName = trimOutput(result.stdout);
  return branchName || undefined;
}

export const { readDefaultBranch, readDefaultBranchRefs, hasRef } =
  createGitBranchQueries({ runGit, ensureGitRepo });

export async function findWorktreeForBranch(
  cwd: string,
  branchName: string,
  options: GitTimeoutOptions = {},
): Promise<string | null> {
  await ensureGitRepo(cwd, options);
  const result = await runGit(["worktree", "list", "--porcelain"], {
    cwd,
    ...options,
  });
  let worktreePath: string | null = null;
  for (const line of result.stdout.split(/\r?\n/u)) {
    if (line.startsWith("worktree ")) {
      worktreePath = line.slice("worktree ".length);
    } else if (
      line === `branch refs/heads/${branchName}` &&
      worktreePath !== null
    ) {
      return worktreePath;
    }
  }
  return null;
}
