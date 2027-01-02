import { experimental_killProcessesWithCwdUnder } from "@cloudroom/plugin-sdk/host";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  credentialArgsWithoutSelector,
  findDirtySubmodule,
  findWorktreeForBranch,
  getCurrentBranch,
  getGitCommonDir,
  GIT_NO_FETCH_ENV,
  hasRef,
  readDefaultBranch,
  readGitRepositoryState,
  runGit,
  WorkspaceError,
  type GitCommandResult,
  type GitProcessOptions,
} from "room-environment-provider-host/git";
import {
  ProcessLocalQueuedLockTimeoutError,
  runGitWithWorktreeMetadataLock,
  tryWithCheckoutMutationLock,
  withGitRefMutationLock,
  withWorktreeMetadataLock,
} from "room-environment-provider-host/locks";
import {
  createProvisionCancelledError,
  emitCwd,
  emitGitOutput,
  emitOutput,
  emitStep,
  isProvisionAbortError,
  throwIfProvisionAborted,
  type ProgressCallback,
} from "room-environment-provider-host/transcript";
import {
  copyWorktreeIncludeFiles,
  WORKTREE_INCLUDE_FILE_NAME,
  type CopyWorktreeIncludeFilesResult,
} from "./worktree-include.js";
import { resolveWorktreeAttemptRoot } from "./paths.js";

export type BranchMode = "reset" | "reuse-existing";

interface CreateWorktreeArgs {
  sourcePath: string;
  targetPath: string;
  completionPath: string;
  /** Brings the remote base branch up to date. Defaults to waiting for a fetch. */
  refreshBase?: ((baseBranch: string) => Promise<void>) | undefined;
  /** A faster way to get the checkout: moves a prebuilt one into place. Null when there is none. */
  claimSpare?:
    | ((startPoint: string) => Promise<GitCommandResult | null>)
    | undefined;
  ownWorktreesRoot: string;
  branchName: string;
  baseBranch: string | null;
  branchMode: BranchMode;
  onProgress?: ProgressCallback | undefined;
  signal?: AbortSignal | undefined;
}

interface RemoveWorktreeArgs {
  path: string;
  /** Leave the folder unless it is safe to remove for this key (#1284). */
  owner?: { dataDir: string; pathKey: string } | undefined;
  /** For callers that outlive their host call, whose environment is gone by then. */
  env?: NodeJS.ProcessEnv | undefined;
  onProgress?: ProgressCallback | undefined;
  signal?: AbortSignal | undefined;
}

const REMOTE_BASE_FETCH_TIMEOUT_MS = 60_000;
const REMOTE_REF_LOCK_RETRY_INTERVAL_MS = 200;
const REMOTE_REF_LOCK_RETRY_TIMEOUT_MS = 2_000;
const CONFIG_LOCK_RETRY_INTERVAL_MS = 250;
const CONFIG_LOCK_RETRY_TIMEOUT_MS = 3_000;
const WORKTREE_INCLUDE_TRANSCRIPT_PATH_LIMIT = 20;
// A fetch that may finish in the background must never ask for a login. The
// app's own background fetch uses the same settings.
const NO_PROMPT = {
  GIT_ASKPASS: "false",
  SSH_ASKPASS: "false",
  SSH_ASKPASS_REQUIRE: "never",
  GCM_INTERACTIVE: "never",
};

type ConcurrentRemoteRefUpdateErrorKind = "stale-value" | "lock-file-exists";

function signalOptions(
  signal: AbortSignal | undefined,
): GitProcessOptions & { signal?: AbortSignal } {
  return signal !== undefined ? { signal } : {};
}

function classifyConcurrentRemoteRefUpdateError(
  error: unknown,
  remoteRef: string,
): ConcurrentRemoteRefUpdateErrorKind | null {
  if (
    !(error instanceof WorkspaceError) ||
    error.code !== "git_command_failed"
  ) {
    return null;
  }

  if (
    error.message.endsWith(
      `error: fetching ref ${remoteRef} failed: reference already exists`,
    )
  ) {
    return "lock-file-exists";
  }

  const lockFailurePrefix = `cannot lock ref '${remoteRef}': `;
  const lockFailureDetail = error.message.split(lockFailurePrefix)[1];
  if (lockFailureDetail === undefined) {
    return null;
  }

  if (
    /^is at [0-9a-f]+ but expected [0-9a-f]+(?:\r?\n|$)/u.test(
      lockFailureDetail,
    )
  ) {
    return "stale-value";
  }
  if (
    /^Unable to create '.+\.lock': File exists\.(?:\r?\n|$)/u.test(
      lockFailureDetail,
    )
  ) {
    return "lock-file-exists";
  }
  return null;
}

async function ensureExistingWorkspaceMatches(
  targetPath: string,
  branchName: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  try {
    await fs.access(targetPath);
  } catch {
    return false;
  }

  let currentBranch: string | undefined;
  try {
    currentBranch = await getCurrentBranch(targetPath);
    throwIfProvisionAborted(signal);
    if (currentBranch === branchName) return true;
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
  // The caller replaces a mismatched folder. Never replace one holding
  // uncommitted work (an agent's own branch, a rebase, a renamed thread).
  if (await hasUncommittedWork(targetPath, signal)) {
    throw new WorkspaceError(
      "abandoned_worktree_dirty",
      `The worktree at ${targetPath} is on ${currentBranch === undefined ? "a detached HEAD" : `branch ${currentBranch}`}, not ${branchName}, and has uncommitted changes, so it was left alone instead of being replaced. Commit or stash them, or remove the folder, to retry.`,
    );
  }
  return false;
}

/**
 * True when this folder is a Git checkout (has its own `.git`) with changes.
 * Once `.git` exists, any Git failure counts as changes, so nothing is
 * deleted on a guess.
 */
export async function hasUncommittedWork(
  targetPath: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  try {
    await fs.access(path.join(targetPath, ".git"));
  } catch {
    return false;
  }
  try {
    // Explicit flags, so user config can't hide changes; no optional locks, so
    // the agent's own Git commands aren't blocked. A submodule's own changes
    // are read by a Git that runs no program its config names (#5367).
    const status = await runGit(
      [
        "--no-optional-locks",
        "status",
        "--porcelain",
        "--untracked-files=normal",
        "--ignore-submodules=dirty",
      ],
      { cwd: targetPath, ...signalOptions(signal), allowFailure: true },
    );
    return (
      status.exitCode !== 0 ||
      status.stdout.trim() !== "" ||
      (await findDirtySubmodule(targetPath, signalOptions(signal))) !== null
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    return true;
  }
}

/**
 * True when the folder holds files Git doesn't track, ignored ones too, other
 * than unchanged `.worktreeinclude` copies from the checkout (#1213).
 */
async function hasFilesOfItsOwn(
  folder: string,
  sourcePath: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  try {
    await fs.access(folder);
  } catch {
    return false;
  }
  try {
    const others = await runGit(
      ["--no-optional-locks", "ls-files", "--others", "-z"],
      {
        cwd: folder,
        ...signalOptions(signal),
        allowFailure: true,
      },
    );
    if (others.exitCode !== 0) return true;
    for (const file of others.stdout.split("\0").filter(Boolean)) {
      const [own, copy] = await Promise.all(
        [folder, sourcePath].map((root) =>
          fs.readFile(path.join(root, file)).catch(() => null),
        ),
      );
      if (own === null || copy === null || !own.equals(copy)) return true;
    }
    return false;
  } catch (error) {
    if (signal?.aborted) throw error;
    return true;
  }
}

/** Removes a completion marker, never a folder that shares its name (#1213). */
export async function removeCompletionMarker(
  markerPath: string,
): Promise<void> {
  const stat = await fs.lstat(markerPath).catch(() => null);
  if (stat !== null && !stat.isDirectory())
    await fs.rm(markerPath, { force: true });
}

const exists = (file: string) =>
  fs.access(file).then(
    () => true,
    () => false,
  );

async function realpathOrResolved(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch {
    return path.resolve(target);
  }
}

async function isPathInside(root: string, target: string): Promise<boolean> {
  const relative = path.relative(
    await realpathOrResolved(root),
    await realpathOrResolved(target),
  );
  return (
    relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  );
}

/**
 * Git lists `target` as a linked worktree of its repository, or Git sees no
 * repository of its own there and it sits in the key's own folder (its
 * repository was moved or deleted, or an interrupted removal took its .git).
 * Never a main checkout or a folder inside one.
 */
async function isRemovableWorktree(
  target: string,
  owner: { dataDir: string; pathKey: string },
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const git = (args: string[]) =>
    runGit(args, { cwd: target, ...signalOptions(signal), allowFailure: true });
  const resolved = await realpathOrResolved(target);
  const top = await git(["rev-parse", "--show-toplevel"]);
  const toplevel =
    top.exitCode === 0 ? await realpathOrResolved(top.stdout.trim()) : null;
  if (toplevel !== null && path.relative(toplevel, resolved) === "") {
    const listed = await git(["worktree", "list", "--porcelain"]);
    if (listed.exitCode !== 0) return false;
    // The first entry is the main checkout.
    const linked = listed.stdout
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("worktree "))
      .slice(1);
    for (const line of linked) {
      const worktree = await realpathOrResolved(line.slice("worktree ".length));
      if (path.relative(worktree, resolved) === "") return true;
    }
    return false;
  }
  // No repository, or only an ancestor's (a Git-tracked home folder): fine
  // in the key's own folder, unless a checkout lives in that folder.
  const root = resolveWorktreeAttemptRoot(owner);
  const gitDirectory = await fs.stat(path.join(target, ".git")).then(
    (stat) => stat.isDirectory(),
    () => false,
  );
  return (
    !gitDirectory &&
    (await isPathInside(root, target)) &&
    (toplevel === null || (await isPathInside(toplevel, root)))
  );
}

async function removeAbandonedAttemptWorktree(args: {
  sourcePath: string;
  targetPath: string;
  ownWorktreesRoot: string;
  branchName: string;
  onProgress: ProgressCallback | undefined;
  signal: AbortSignal | undefined;
}): Promise<boolean> {
  const holder = await findWorktreeForBranch(args.sourcePath, args.branchName);
  if (holder === null) {
    return false;
  }
  if (!(await isPathInside(args.ownWorktreesRoot, holder))) {
    return true;
  }
  throwIfProvisionAborted(args.signal);
  // A sibling in this folder is a failed rebuild from before the checkout was
  // renamed; the user may have added ignored files there (#1213).
  if (
    (await hasUncommittedWork(holder, args.signal)) ||
    ((await isPathInside(path.dirname(args.targetPath), holder)) &&
      (await hasFilesOfItsOwn(holder, args.sourcePath, args.signal)))
  ) {
    // A cut-off checkout reads as changed: every file staged for deletion.
    // Only its own attempt replaces it, so name the real cause.
    if (
      typeof (await findCutOffCheckout({
        targetPath: holder,
        signal: args.signal,
      })) === "object"
    )
      throw checkoutUnfinished(
        { targetPath: holder, sourcePath: args.sourcePath },
        "earlier_attempt",
      );
    throw new WorkspaceError(
      "abandoned_worktree_dirty",
      `Branch ${args.branchName} is still checked out at ${holder} by an earlier attempt, and that worktree has uncommitted changes or files of its own, so it was left alone. Remove it to retry.`,
    );
  }
  const startedAt = Date.now();
  emitStep({
    onProgress: args.onProgress,
    key: "abandoned-worktree-started",
    text: "Removing the worktree an earlier attempt left behind",
    status: "started",
    startedAt,
  });
  const deletedByHand = await fs.access(holder).then(
    () => false,
    () => true,
  );
  await removeCompletionMarker(`${holder}.completed`);
  await removeWorktree({
    path: holder,
    ...(args.signal !== undefined ? { signal: args.signal } : {}),
  });
  // Git still records a folder deleted by hand, and keeps its branch taken.
  if (deletedByHand) {
    const pruned = await runGitWithWorktreeMetadataLock(
      ["worktree", "remove", "--force", holder],
      {
        cwd: args.sourcePath,
        ...signalOptions(args.signal),
        allowFailure: true,
      },
    );
    if (pruned.exitCode !== 0) return true;
  }
  emitStep({
    onProgress: args.onProgress,
    key: "abandoned-worktree-completed",
    text: "Removed the worktree an earlier attempt left behind",
    status: "completed",
    startedAt,
    metadata: { durationMs: Date.now() - startedAt },
  });
  return false;
}

async function ensureWorkspaceParentDirectory(
  targetPath: string,
): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
}

async function waitForProvisionRetry(
  delayMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  try {
    await delay(
      delayMs,
      undefined,
      signal !== undefined ? { signal } : undefined,
    );
  } catch (error) {
    if (signal?.aborted) {
      throw createProvisionCancelledError(error);
    }
    throw error;
  }
}

async function listRemotes(
  sourcePath: string,
  signal: AbortSignal | undefined,
): Promise<string[]> {
  return (
    await runGit(["remote"], { cwd: sourcePath, ...signalOptions(signal) })
  ).stdout
    .split(/\r?\n/u)
    .map((remote) => remote.trim())
    .filter(Boolean);
}

function isMissingRemoteRef(error: unknown): boolean {
  return (
    error instanceof WorkspaceError &&
    error.code === "git_command_failed" &&
    error.message.includes("couldn't find remote ref")
  );
}

export async function resolveRemoteBaseBranch(
  sourcePath: string,
  baseBranch: string,
  signal: AbortSignal | undefined,
): Promise<{ remote: string; branch: string } | null> {
  if (!baseBranch.includes("/")) {
    return null;
  }

  const matchingRemotes = (await listRemotes(sourcePath, signal))
    .filter(
      (remote) =>
        baseBranch.startsWith(`${remote}/`) &&
        baseBranch.length > remote.length + 1,
    )
    .sort((left, right) => right.length - left.length);
  const remote = matchingRemotes[0];
  if (!remote) {
    return null;
  }

  return {
    remote,
    branch: baseBranch.slice(remote.length + 1),
  };
}

/**
 * "none" when the base is not a remote branch, "local" when only the local
 * copy exists (#985), "fresh" when `skipIf` found it up to date.
 */
export async function fetchRemoteBaseBranch(args: {
  sourcePath: string;
  baseBranch: string;
  onProgress: ProgressCallback | undefined;
  signal: AbortSignal | undefined;
  /** For a fetch that outlives its host call, whose environment is gone by then. */
  env?: NodeJS.ProcessEnv | undefined;
  /** For a fetch that may finish in the background: it must never ask for a login. */
  noPrompt?: boolean | undefined;
  /** Checked once this fetch holds the ref lock: another fetch may have just finished. */
  skipIf?: (() => Promise<boolean>) | undefined;
}): Promise<"fetched" | "local" | "none" | "fresh"> {
  const remoteBase = await resolveRemoteBaseBranch(
    args.sourcePath,
    args.baseBranch,
    args.signal,
  );
  if (!remoteBase) {
    return "none";
  }

  const startedAt = Date.now();
  emitStep({
    onProgress: args.onProgress,
    key: "git-fetch-started",
    text: `Fetching ${args.baseBranch}`,
    status: "started",
    startedAt,
  });

  const remoteRef = `refs/remotes/${remoteBase.remote}/${remoteBase.branch}`;
  const refspec = `+refs/heads/${remoteBase.branch}:${remoteRef}`;
  const gitProcessOptions = signalOptions(args.signal);
  try {
    throwIfProvisionAborted(args.signal);
    const commonDir = await getGitCommonDir(args.sourcePath, gitProcessOptions);
    const credentialArgs = args.noPrompt
      ? await credentialArgsWithoutSelector({
          cwd: args.sourcePath,
          ...gitProcessOptions,
          ...(args.env ? { env: args.env } : {}),
        })
      : [];
    if (credentialArgs === null) {
      throw new WorkspaceError(
        "git_command_failed",
        `Couldn't read Git's credential helpers to fetch ${args.baseBranch}`,
      );
    }
    let skipped = false;
    const fetchBaseBranch = async (): Promise<void> => {
      try {
        await withGitRefMutationLock(
          commonDir,
          async () => {
            if (await args.skipIf?.()) {
              skipped = true;
              return;
            }
            await runGit(
              [
                "fetch",
                "--quiet",
                "--no-recurse-submodules",
                // The checkout's config names the remote.
                "--end-of-options",
                remoteBase.remote,
                refspec,
              ],
              {
                cwd: args.sourcePath,
                ...gitProcessOptions,
                configArgs: credentialArgs,
                env: {
                  ...args.env,
                  ...(args.noPrompt ? NO_PROMPT : {}),
                  GIT_TERMINAL_PROMPT: "0",
                  LC_ALL: "C",
                },
                timeoutMs: REMOTE_BASE_FETCH_TIMEOUT_MS,
              },
            );
          },
          args.signal !== undefined ? { signal: args.signal } : {},
        );
      } catch (error) {
        if (args.signal?.aborted && !isProvisionAbortError(error)) {
          throw createProvisionCancelledError(error);
        }
        if (error instanceof ProcessLocalQueuedLockTimeoutError) {
          throw new WorkspaceError(
            "git_command_timeout",
            `Timed out waiting to fetch ${args.baseBranch} because another Git ref update is still running`,
            { cause: error },
          );
        }
        throw error;
      }
    };
    let staleValueRetried = false;
    let lockFileRetryDeadline: number | undefined;
    while (true) {
      try {
        await fetchBaseBranch();
        break;
      } catch (error) {
        const errorKind = classifyConcurrentRemoteRefUpdateError(
          error,
          remoteRef,
        );
        if (errorKind === null) {
          throw error;
        }
        if (errorKind === "stale-value") {
          if (staleValueRetried) {
            throw error;
          }
          staleValueRetried = true;
          throwIfProvisionAborted(args.signal);
          continue;
        }

        lockFileRetryDeadline ??= Date.now() + REMOTE_REF_LOCK_RETRY_TIMEOUT_MS;
        const remainingRetryMs = lockFileRetryDeadline - Date.now();
        if (remainingRetryMs <= 0) {
          throw error;
        }
        throwIfProvisionAborted(args.signal);
        await waitForProvisionRetry(
          Math.min(REMOTE_REF_LOCK_RETRY_INTERVAL_MS, remainingRetryMs),
          args.signal,
        );
      }
    }
    if (skipped) return "fresh";
    emitStep({
      onProgress: args.onProgress,
      key: "git-fetch-completed",
      text: `Fetched ${args.baseBranch}`,
      status: "completed",
      startedAt,
      metadata: { durationMs: Date.now() - startedAt },
    });
    return "fetched";
  } catch (error) {
    // An alias from a custom fetch refspec (a pull request ref) has no
    // refs/heads twin on the remote, so use the local copy (#985).
    if (
      isMissingRemoteRef(error) &&
      (await hasRef(args.sourcePath, remoteRef))
    ) {
      emitStep({
        onProgress: args.onProgress,
        key: "git-fetch-completed",
        text: `Using local ${args.baseBranch}`,
        status: "completed",
        startedAt,
        metadata: { durationMs: Date.now() - startedAt },
      });
      return "local";
    }
    emitStep({
      onProgress: args.onProgress,
      key: "git-fetch-failed",
      text: `Failed to fetch ${args.baseBranch}`,
      status: "failed",
      startedAt,
      metadata: { durationMs: Date.now() - startedAt },
    });
    throw error;
  }
}

/**
 * `git worktree add -B` never falls back to `origin/<base>`, so a branch that
 * only exists on the remote is found or fetched here (#985).
 */
async function resolveStartPoint(args: {
  sourcePath: string;
  baseBranch: string;
  onProgress: ProgressCallback | undefined;
  signal: AbortSignal | undefined;
}): Promise<string> {
  const found = await runGit(
    ["rev-parse", "--verify", "--quiet", `${args.baseBranch}^{commit}`],
    { cwd: args.sourcePath, ...signalOptions(args.signal), allowFailure: true },
  );
  if (found.exitCode === 0) return args.baseBranch;
  const remotes = await listRemotes(args.sourcePath, args.signal);
  const remote = remotes.includes("origin")
    ? "origin"
    : remotes.length === 1
      ? remotes[0]
      : undefined;
  const notFound = new WorkspaceError(
    "base_branch_not_found",
    `Base branch ${args.baseBranch} was not found locally${remote === undefined ? "" : ` or on ${remote}`}. Push it or pick another base.`,
  );
  if (remote === undefined) throw notFound;
  const remoteBase = `${remote}/${args.baseBranch}`;
  if (!(await hasRef(args.sourcePath, `refs/remotes/${remoteBase}`))) {
    try {
      await fetchRemoteBaseBranch({ ...args, baseBranch: remoteBase });
    } catch (error) {
      throw isMissingRemoteRef(error) ? notFound : error;
    }
  }
  return remoteBase;
}

function summarizePaths(paths: readonly string[]): string {
  const shown = paths.slice(0, WORKTREE_INCLUDE_TRANSCRIPT_PATH_LIMIT);
  const hiddenCount = paths.length - shown.length;
  const suffix = hiddenCount > 0 ? `, and ${hiddenCount} more` : "";
  return `${shown.join(", ")}${suffix}`;
}

async function copyIncludedFiles(args: {
  sourcePath: string;
  targetPath: string;
  onProgress: ProgressCallback | undefined;
  signal: AbortSignal | undefined;
}): Promise<void> {
  throwIfProvisionAborted(args.signal);
  const startedAt = Date.now();
  let result: CopyWorktreeIncludeFilesResult;
  try {
    result = await copyWorktreeIncludeFiles({
      sourcePath: args.sourcePath,
      targetPath: args.targetPath,
      signal: args.signal,
    });
  } catch (error) {
    if (isProvisionAbortError(error)) {
      throw error;
    }
    emitOutput(
      args.onProgress,
      "worktree-include",
      `Skipped ${WORKTREE_INCLUDE_FILE_NAME}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return;
  }
  if (!result.ran) {
    return;
  }

  for (const skipped of result.skipped.slice(
    0,
    WORKTREE_INCLUDE_TRANSCRIPT_PATH_LIMIT,
  )) {
    emitOutput(args.onProgress, "worktree-include", `Skipped ${skipped}`);
  }
  const hiddenSkipCount =
    result.skipped.length - WORKTREE_INCLUDE_TRANSCRIPT_PATH_LIMIT;
  if (hiddenSkipCount > 0) {
    emitOutput(
      args.onProgress,
      "worktree-include",
      `Skipped ${hiddenSkipCount} more file(s)`,
    );
  }
  if (result.copied.length > 0) {
    emitOutput(
      args.onProgress,
      "worktree-include",
      `Copied ${result.copied.length} file(s): ${summarizePaths(result.copied)}`,
    );
  }
  emitStep({
    onProgress: args.onProgress,
    key: "worktree-include-completed",
    text: `Copied ${result.copied.length} file(s) from ${WORKTREE_INCLUDE_FILE_NAME}`,
    status: "completed",
    startedAt,
    metadata: { durationMs: Date.now() - startedAt },
  });
}

async function readCompletedBranch(
  completionPath: string,
): Promise<string | null> {
  try {
    return (await fs.readFile(completionPath, "utf8")).trim() || null;
  } catch {
    return null;
  }
}

async function finishWorktreeSetup(args: CreateWorktreeArgs): Promise<void> {
  emitCwd({
    onProgress: args.onProgress,
    keySuffix: "target",
    cwd: args.targetPath,
  });
  await copyIncludedFiles({
    sourcePath: args.sourcePath,
    targetPath: args.targetPath,
    onProgress: args.onProgress,
    signal: args.signal,
  });
  await fs.writeFile(args.completionPath, `${args.branchName}\n`, "utf8");
}

/**
 * Git writes a new worktree's index once its files are checked out. Without
 * one every file reads as staged for deletion, so no thread starts there
 * (#2619). Where Git keeps the worktree when it is Cloudroom's own `worktree
 * add`, cut off; otherwise whether Git finished it. Only reads.
 */
async function findCutOffCheckout(args: {
  targetPath: string;
  signal?: AbortSignal | undefined;
}): Promise<"finished" | "no_lock" | { gitDir: string; commonDir: string }> {
  const resolved = await runGit(
    ["rev-parse", "--absolute-git-dir", "--git-common-dir"],
    { cwd: args.targetPath, ...signalOptions(args.signal), allowFailure: true },
  );
  const [gitDir, commonDir] = resolved.stdout.trim().split(/\r?\n/u);
  if (
    resolved.exitCode !== 0 ||
    gitDir === undefined ||
    commonDir === undefined
  )
    return "no_lock";
  // Cloudroom only locks a worktree with "initializing" during checkout,
  // matching Git's own `worktree add` lock in English (#2561). Any other
  // reason is someone's own lock.
  const reason = await fs
    .readFile(path.join(gitDir, "locked"), "utf8")
    .catch(() => "");
  // Read last, right before a stop: once Git writes it, its post-checkout
  // hook may start, which the stop would kill.
  if (await exists(path.join(gitDir, "index"))) return "finished";
  if (reason.trim() !== "initializing") return "no_lock";
  return { gitDir, commonDir: path.resolve(args.targetPath, commonDir) };
}

/**
 * For this attempt's own folder only: "removed" when it is a cut-off checkout
 * holding only files Git wrote, gone as Git removes a failed add, for the
 * caller to rebuild. "finished" when Git wrote its index. Otherwise, why it
 * was left alone.
 */
async function removeInterruptedCheckout(
  args: CreateWorktreeArgs,
): Promise<"finished" | "removed" | "no_lock" | "busy" | "has_work"> {
  // Only this attempt's own folder, reached through no link: a linked folder
  // may be someone's checkout elsewhere.
  const [real, root] = await Promise.all(
    [args.targetPath, args.ownWorktreesRoot].map((dir) =>
      fs.realpath(dir).catch(() => null),
    ),
  );
  const inside = path.relative(args.ownWorktreesRoot, args.targetPath);
  if (
    real === null ||
    root === null ||
    inside === "" ||
    inside.startsWith("..") ||
    path.isAbsolute(inside) ||
    real !== path.join(root, inside)
  )
    return "no_lock";
  const found = await findCutOffCheckout(args);
  if (typeof found === "string") return found;
  const { gitDir, commonDir } = found;
  // A `worktree add` from before a restart may still be checking out. It runs
  // in the source checkout, but its `reset --hard` and checkout workers run in
  // the folder, and once they end it deletes the folder and gitdir itself,
  // racing a rebuild. So they are stopped before any file is judged, and the
  // folder is left to it.
  // Windows lists none, but won't delete the index.lock a running Git holds.
  const stopped = await experimental_killProcessesWithCwdUnder({
    directory: args.targetPath,
  });
  if (stopped.length > 0) return "busy";
  try {
    await fs.rm(path.join(gitDir, "index.lock"), { force: true });
  } catch {
    return "busy";
  }
  // Someone may have opened the failed folder, to add a .env or fix a file.
  const onlyGitFiles = await holdsOnlyCheckedOutFiles(args);
  // Its Git may have finished meanwhile: then the worktree is done.
  if (await exists(path.join(gitDir, "index"))) return "finished";
  if (!onlyGitFiles) return "has_work";
  // One Git call, so Git's lock stays until the gitdir is gone: a stop between
  // an unlock and a removal left the branch taken by a worktree that reads as
  // changed. Stop cancels the wait for the lock, but never Git halfway.
  let removed: GitCommandResult | "finished";
  try {
    removed = await withWorktreeMetadataLock(
      commonDir,
      async () =>
        // Its Git may have finished while this waited.
        (await exists(path.join(gitDir, "index")))
          ? "finished"
          : runGit(
              [
                "--git-dir",
                commonDir,
                "worktree",
                "remove",
                "--force",
                "--force",
                args.targetPath,
              ],
              { cwd: commonDir, allowFailure: true },
            ),
      args.signal,
      true,
    );
  } catch (error) {
    if (args.signal?.aborted && !isProvisionAbortError(error))
      throw createProvisionCancelledError(error);
    throw error;
  }
  if (removed === "finished") return "finished";
  // Fails when its Git gave up meanwhile, which deletes the gitdir too.
  return removed.exitCode === 0 || !(await exists(gitDir)) ? "removed" : "busy";
}

/** Why a cut-off checkout was left alone, and how to retry (#2619). */
function checkoutUnfinished(
  args: { targetPath: string; sourcePath: string },
  found: "no_lock" | "busy" | "has_work" | "earlier_attempt",
): WorkspaceError {
  const reason = {
    no_lock: "Git shows no interrupted Cloudroom setup there",
    busy: "A Git process may still be writing it",
    has_work:
      "It may hold changes, files of its own, or too many files to check",
    earlier_attempt: "An earlier attempt left it holding this thread's branch",
  }[found];
  // Quoted for the user's shell, so a $ or ` in the path stays as it is.
  const quoted =
    process.platform === "win32"
      ? `"${args.targetPath}"`
      : `'${args.targetPath.replaceAll("'", "'\\''")}'`;
  const retry =
    found === "busy"
      ? "Wait a minute, then try again."
      : `To retry, copy out any files you need from it, then run \`git worktree remove --force --force ${quoted}\` in ${args.sourcePath}.`;
  return new WorkspaceError(
    "worktree_checkout_unfinished",
    `Git never finished checking out the worktree at ${args.targetPath}, so no thread was started in it. ${reason}, so it was left alone. ${retry}`,
  );
}

/**
 * True when every difference from a throwaway index of HEAD is a file Git
 * hasn't written yet, or left empty when killed: nothing modified, untracked
 * or ignored, no nested repository, and nothing in a submodule's folder.
 */
async function holdsOnlyCheckedOutFiles(args: {
  targetPath: string;
  signal?: AbortSignal | undefined;
}): Promise<boolean> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cloudroom-index-"));
  const options = {
    cwd: args.targetPath,
    ...signalOptions(args.signal),
    // No lazy fetch: a partial clone's missing blobs would come one by one.
    env: { ...GIT_NO_FETCH_ENV, GIT_INDEX_FILE: path.join(dir, "index") },
    allowFailure: true,
  };
  try {
    // Status hides a nested repository's own .git, and the commits in it.
    // File types keep the walk off symlinked folders, which can loop.
    const walked = await fs.readdir(args.targetPath, {
      recursive: true,
      withFileTypes: true,
    });
    if (
      walked.some(
        (entry) =>
          // Git ignoring case (macOS, Windows) reads .GIT as one too.
          entry.name.toLowerCase() === ".git" &&
          path.resolve(entry.parentPath) !== path.resolve(args.targetPath),
      )
    )
      return false;
    if ((await runGit(["read-tree", "HEAD"], options)).exitCode !== 0)
      return false;
    const status = await runGit(
      [
        "--no-optional-locks",
        "status",
        "--porcelain",
        "-z",
        "--ignored",
        "--untracked-files=all",
        // No nested .git above, so nothing is hidden; a Git in one would run its config (#5367).
        "--ignore-submodules=dirty",
      ],
      options,
    );
    const tree = await runGit(["ls-tree", "-r", "-z", "HEAD"], options);
    if (status.exitCode !== 0 || tree.exitCode !== 0) return false;
    // "<mode> <type> <object>\t<path>"
    const entries = new Map<string, string[]>();
    for (const entry of tree.stdout.split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab !== -1)
        entries.set(entry.slice(tab + 1), entry.slice(0, tab).split(" "));
    }
    // Status never looks inside a submodule that isn't set up.
    for (const [file, [mode]] of entries)
      if (
        mode === "160000" &&
        (await fs.readdir(path.join(args.targetPath, file)).then(
          (names) => names.length > 0,
          (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
        ))
      )
        return false;
    for (const entry of status.stdout.split("\0")) {
      if (entry === "" || entry.startsWith(" D ")) continue;
      // A killed checkout leaves empty the files its workers had open.
      const file = entry.slice(3);
      const object = entries.get(file)?.[2];
      if (
        entry.startsWith(" M ") &&
        object !== undefined &&
        (await fs.lstat(path.join(args.targetPath, file)).then(
          (stat) => stat.isFile() && stat.size === 0,
          () => false,
        )) &&
        Number((await runGit(["cat-file", "-s", object], options)).stdout) > 0
      )
        continue;
      return false;
    }
    return true;
  } catch (error) {
    // Even with allowFailure, Git output past 16 MB throws.
    if (args.signal?.aborted) throw error;
    return false;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function removeCreateTarget(args: CreateWorktreeArgs): Promise<void> {
  await removeCompletionMarker(args.completionPath);
  await removeWorktree({
    path: args.targetPath,
    ...(args.signal !== undefined ? { signal: args.signal } : {}),
  });
}

/**
 * Git for Windows stops at 260-character paths unless core.longpaths is on,
 * and managed worktrees sit deep in the data folder (#1806). Turn it on in the
 * repository, so the agent's own Git works there too, unless it is set anywhere.
 */
export async function allowLongPaths(
  sourcePath: string,
  signal?: AbortSignal,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform !== "win32") return;
  const options = {
    cwd: sourcePath,
    ...signalOptions(signal),
    allowFailure: true,
  };
  // Under the lock `worktree add` takes, which also writes this config file.
  await withWorktreeMetadataLock(
    await getGitCommonDir(sourcePath, signalOptions(signal)),
    async () => {
      // Exit 1: not set in any Git config.
      if (
        (await runGit(["config", "--get", "core.longpaths"], options))
          .exitCode === 1
      )
        await runGit(["config", "--local", "core.longpaths", "true"], options);
    },
    signal,
    true,
  );
}

let hookRunSupport: Promise<boolean> | undefined;
/** True when Git supports `git hook run` (2.36+) and `worktree add --lock --reason` (2.33+). */
export function canRunHooks(cwd: string): Promise<boolean> {
  hookRunSupport ??= runGit(["version"], { cwd }).then(
    ({ stdout }) => {
      const [, major, minor] = /(\d+)\.(\d+)/u.exec(stdout) ?? [];
      return Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 36);
    },
    () => false,
  );
  return hookRunSupport;
}

async function readWorktreeGitDir(targetPath: string): Promise<string | null> {
  const dotGit = await fs
    .readFile(path.join(targetPath, ".git"), "utf8")
    .catch(() => "");
  const match = /^gitdir:\s*(.+)$/mu.exec(dotGit);
  return match?.[1] ? path.resolve(targetPath, match[1].trim()) : null;
}

/**
 * `worktree add -B` writes the branch's upstream to .git/config, whose lock
 * other Git in the repository takes too, like an agent's `git push -u`. Git
 * fails before it adds the worktree, so the same command runs again (#2561).
 *
 * When Git supports `git hook run` (2.36+), register with `--no-checkout`
 * under the metadata lock and check out files outside it so concurrent creates
 * do not queue behind each other's full file checkout.
 */
/** Shared reset flags for split checkouts: parallel workers, no submodule recursion. */
export const RESET_WORKTREE_ARGS = [
  "-c",
  "checkout.workers=0",
  "reset",
  "--hard",
  "--quiet",
  "--no-recurse-submodules",
];

async function addWorktree(
  gitArgs: string[],
  args: CreateWorktreeArgs,
): Promise<GitCommandResult> {
  const splitCheckout = await canRunHooks(args.sourcePath);
  const addArgs = splitCheckout
    ? [
        "worktree",
        "add",
        "--no-checkout",
        "--lock",
        "--reason",
        "initializing",
        ...gitArgs.slice(2),
      ]
    : ["-c", "checkout.workers=0", ...gitArgs];
  let addResult: GitCommandResult;
  let retryDeadline: number | undefined;
  while (true) {
    try {
      addResult = await runGitWithWorktreeMetadataLock(addArgs, {
        cwd: args.sourcePath,
        // On the legacy single-step path, the user's post-checkout hook runs here.
        hooks: !splitCheckout,
        // English messages for the match below; hooks keep the user's character set.
        env: { LC_ALL: "", LC_MESSAGES: "C", LANGUAGE: "C" },
        ...signalOptions(args.signal),
      });
      break;
    } catch (error) {
      retryDeadline ??= Date.now() + CONFIG_LOCK_RETRY_TIMEOUT_MS;
      if (
        !(error instanceof WorkspaceError) ||
        !error.message.includes("could not lock config file") ||
        Date.now() >= retryDeadline ||
        // A failing post-checkout hook runs after the worktree is added.
        (await fs.access(args.targetPath).then(
          () => true,
          () => false,
        ))
      )
        throw error;
      await waitForProvisionRetry(CONFIG_LOCK_RETRY_INTERVAL_MS, args.signal);
    }
  }
  if (!splitCheckout) return addResult;

  const gitDir = await readWorktreeGitDir(args.targetPath);
  try {
    await runGit(RESET_WORKTREE_ARGS, {
      cwd: args.targetPath,
      // The rest of the user's `git worktree add`, so the checkout's own smudge filters run (#3721).
      trustCheckoutConfig: true,
      ...signalOptions(args.signal),
    });
    if (gitDir !== null) {
      await fs.rm(path.join(gitDir, "locked"), { force: true });
    }
  } catch (error) {
    if (args.signal?.aborted) {
      // Match `git worktree add` on SIGTERM so retries on a new path key work;
      // only hard kills (SIGKILL/crash) leave `locked = "initializing"` for #2619.
      await runGitWithWorktreeMetadataLock(
        ["worktree", "remove", "--force", "--force", args.targetPath],
        { cwd: args.sourcePath, allowFailure: true },
      ).catch(() => undefined);
    } else if (gitDir !== null) {
      await fs
        .rm(path.join(gitDir, "locked"), { force: true })
        .catch(() => undefined);
    }
    throw error;
  }

  const head = (
    await runGit(["rev-parse", "HEAD"], {
      cwd: args.targetPath,
      ...signalOptions(args.signal),
    })
  ).stdout.trim();
  const hookResult = await runGit(
    [
      "hook",
      "run",
      "--ignore-missing",
      "post-checkout",
      "--",
      "0".repeat(head.length),
      head,
      "1",
    ],
    {
      cwd: args.targetPath,
      hooks: true,
      env: { LC_ALL: "", LC_MESSAGES: "C", LANGUAGE: "C" },
      ...signalOptions(args.signal),
    },
  );
  return {
    ...addResult,
    stdout: [addResult.stdout, hookResult.stdout].filter(Boolean).join(""),
    stderr: [addResult.stderr, hookResult.stderr].filter(Boolean).join(""),
  };
}

export async function createWorktree(
  args: CreateWorktreeArgs,
): Promise<{ path: string; startPoint?: string }> {
  throwIfProvisionAborted(args.signal);
  const existingWorkspaceMatches = await ensureExistingWorkspaceMatches(
    args.targetPath,
    args.branchName,
    args.signal,
  );
  if (existingWorkspaceMatches) {
    if ((await readCompletedBranch(args.completionPath)) === args.branchName) {
      return { path: args.targetPath };
    }
    const found = await removeInterruptedCheckout(args);
    if (found === "finished") {
      try {
        await finishWorktreeSetup(args);
        return { path: args.targetPath };
      } catch (error) {
        if (!(await hasUncommittedWork(args.targetPath, args.signal)))
          await removeCreateTarget(args);
        throw error;
      }
    }
    if (found !== "removed") throw checkoutUnfinished(args, found);
  }

  // Files at the path without a checkout may have been written after a park
  // (#3333): they are moved aside, never deleted. Git checks out into an empty
  // folder, so one Windows still holds open (EBUSY) is kept (#3483).
  const names = await fs.readdir(args.targetPath).catch(() => null);
  let held = false;
  if (names?.length === 0)
    held = await fs.rmdir(args.targetPath).then(
      () => false,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "EBUSY") throw error;
        return true;
      },
    );
  else if (names !== null && !names.includes(".git")) {
    const aside = `${args.targetPath}.orphaned-${Date.now()}`;
    await fs.rename(args.targetPath, aside);
    console.warn(`Moved files left at ${args.targetPath} to ${aside}`);
  }
  if (held) await removeCompletionMarker(args.completionPath);
  else await removeCreateTarget(args);

  throwIfProvisionAborted(args.signal);
  switch (
    await readGitRepositoryState(args.sourcePath, signalOptions(args.signal))
  ) {
    case "not_git":
      throw new WorkspaceError(
        "not_git_repo",
        `Cannot create a worktree because the source is not a Git repository: ${args.sourcePath}. Initialize it and create at least one commit, then try again.`,
      );
    case "no_commits":
      throw new WorkspaceError(
        "unborn_head",
        `Cannot create a worktree because the repository has no commits: ${args.sourcePath}. Create an initial commit, then try again.`,
      );
    case "has_commits":
      break;
  }

  throwIfProvisionAborted(args.signal);
  const branchHeldElsewhere = await removeAbandonedAttemptWorktree({
    sourcePath: args.sourcePath,
    targetPath: args.targetPath,
    ownWorktreesRoot: args.ownWorktreesRoot,
    branchName: args.branchName,
    onProgress: args.onProgress,
    signal: args.signal,
  });

  throwIfProvisionAborted(args.signal);
  const reuseExistingBranch =
    args.branchMode === "reuse-existing" &&
    (await hasRef(args.sourcePath, `refs/heads/${args.branchName}`));

  let gitArgs: string[];
  let startPoint: string | undefined;
  if (reuseExistingBranch) {
    gitArgs = ["worktree", "add", args.targetPath, args.branchName];
  } else {
    const baseBranch =
      args.baseBranch ?? (await readDefaultBranch(args.sourcePath));
    if (!baseBranch) {
      throw new WorkspaceError(
        "missing_default_branch",
        `Cannot resolve default branch for source: ${args.sourcePath}`,
      );
    }
    throwIfProvisionAborted(args.signal);
    await (args.refreshBase?.(baseBranch) ??
      fetchRemoteBaseBranch({
        sourcePath: args.sourcePath,
        baseBranch,
        onProgress: args.onProgress,
        signal: args.signal,
      }));
    startPoint = await resolveStartPoint({
      sourcePath: args.sourcePath,
      baseBranch,
      onProgress: args.onProgress,
      signal: args.signal,
    });
    gitArgs = [
      "worktree",
      "add",
      "-B",
      args.branchName,
      args.targetPath,
      startPoint,
    ];
  }

  await allowLongPaths(args.sourcePath, args.signal);
  // Only now: a failed fetch would leave this folder behind empty (#1689).
  await ensureWorkspaceParentDirectory(args.targetPath);
  const worktreeStartedAt = Date.now();
  emitStep({
    onProgress: args.onProgress,
    key: "git-worktree-started",
    text: "Creating worktree",
    status: "started",
    startedAt: worktreeStartedAt,
  });
  let worktreeCreated = false;
  try {
    // `git worktree move` would put a spare inside a held folder.
    const result =
      (startPoint === undefined || held || branchHeldElsewhere
        ? null
        : await args.claimSpare?.(startPoint)) ??
      (await addWorktree(gitArgs, args));
    emitGitOutput(args.onProgress, "git-worktree", result);
    emitStep({
      onProgress: args.onProgress,
      key: "git-worktree-completed",
      text: "Created worktree",
      status: "completed",
      startedAt: worktreeStartedAt,
      metadata: { durationMs: Date.now() - worktreeStartedAt },
    });
    worktreeCreated = true;
    await finishWorktreeSetup(args);
    return {
      path: args.targetPath,
      ...(startPoint === undefined ? {} : { startPoint }),
    };
  } catch (error) {
    if (!worktreeCreated) {
      emitStep({
        onProgress: args.onProgress,
        key: "git-worktree-failed",
        text: "Worktree setup failed",
        status: "failed",
        startedAt: worktreeStartedAt,
        metadata: { durationMs: Date.now() - worktreeStartedAt },
      });
    }
    // A held folder was there before: what is in it now stays, and Git's
    // error is the one reported (#3483).
    if (!held) await removeCreateTarget(args);
    throw error;
  }
}

async function removeDirectoryIfEmpty(pathToRemove: string): Promise<void> {
  try {
    await fs.rmdir(pathToRemove);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string" &&
      ["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)
    ) {
      return;
    }

    throw error;
  }
}

export async function removeWorktree(args: RemoveWorktreeArgs): Promise<void> {
  throwIfProvisionAborted(args.signal);
  const workspacePath = path.resolve(args.path);
  const parentPath = path.dirname(workspacePath);
  try {
    await fs.access(workspacePath);
  } catch {
    await removeDirectoryIfEmpty(parentPath);
    return;
  }
  if (
    args.owner !== undefined &&
    !(await isRemovableWorktree(workspacePath, args.owner, args.signal))
  )
    throw new WorkspaceError(
      "not_a_worktree",
      `${workspacePath} is not a Git worktree, so it was left in place. Delete it by hand if you no longer need it.`,
    );

  await experimental_killProcessesWithCwdUnder({ directory: workspacePath });
  throwIfProvisionAborted(args.signal);

  const env = args.env !== undefined ? { env: args.env } : {};
  const gitDirsResult = await runGit(
    ["rev-parse", "--absolute-git-dir", "--git-common-dir"],
    {
      cwd: workspacePath,
      ...(args.signal !== undefined ? { signal: args.signal } : {}),
      ...env,
      allowFailure: true,
    },
  );

  const [rawGitDir, rawCommonDir] =
    gitDirsResult.exitCode === 0
      ? gitDirsResult.stdout.trim().split(/\r?\n/u)
      : [];
  if (rawGitDir && rawCommonDir) {
    const commonDir = path.resolve(workspacePath, rawCommonDir);
    const lockReason = await fs
      .readFile(path.join(rawGitDir, "locked"), "utf8")
      .catch(() => "");
    // Clear leftover Cloudroom `initializing` locks; keep user locks protected.
    const forceFlags =
      lockReason.trim() === "initializing"
        ? ["--force", "--force"]
        : ["--force"];
    await tryWithCheckoutMutationLock(
      workspacePath,
      () =>
        withWorktreeMetadataLock(
          commonDir,
          () =>
            runGit(
              [
                "--git-dir",
                commonDir,
                "worktree",
                "remove",
                workspacePath,
                ...forceFlags,
              ],
              {
                cwd: path.dirname(workspacePath),
                ...(args.signal !== undefined ? { signal: args.signal } : {}),
                ...env,
                allowFailure: true,
              },
            ),
          undefined,
          true,
        ),
      args.signal,
      signalOptions(args.signal),
    );
  }

  throwIfProvisionAborted(args.signal);
  await fs.rm(workspacePath, { recursive: true, force: true });
  await removeDirectoryIfEmpty(parentPath);
}
