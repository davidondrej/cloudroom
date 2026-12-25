import {
  findWorktreeForBranch,
  getGitCommonDir,
  repoConfigSafety,
  runGit,
  type GitCommandResult,
} from "room-environment-provider-host/git";
import {
  runGitWithWorktreeMetadataLock,
  withWorktreeMetadataLock,
} from "room-environment-provider-host/locks";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SPARE_DIR_PREFIX, sparePathIn, spareReadyPath } from "./paths.js";
import { canRunHooks, removeWorktree, RESET_WORKTREE_ARGS } from "./worktree.js";

const SPARE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Where Cloudroom starts parking unused worktrees: spares go before anyone's work does.
const LOW_DISK_BYTES = 30e9;
// Git re-reads every file written in the same second as its index, so the
// index is refreshed once the clock has moved on. Without it a claim is slow.
const INDEX_SETTLE_MS = 1500;
// Let the newly created thread attach and start its agent before rebuilding
// the next spare across all CPU cores.
const SPARE_BUILD_DELAY_MS = 3_000;

/** Spares being claimed, built, or removed. Nobody waits: a busy spare is skipped. */
const busy = new Set<string>();

async function exists(target: string): Promise<boolean> {
  return fs.access(target).then(
    () => true,
    () => false,
  );
}

async function lowOnDisk(dir: string): Promise<boolean> {
  return fs.statfs(dir).then(
    (disk) => disk.bavail * disk.bsize < LOW_DISK_BYTES,
    () => false,
  );
}

/**
 * False when Cloudroom turns off a filter from the checkout's own config: `git worktree add` runs it and a spare's
 * checkout wouldn't, so their files could differ (#3721).
 */
function keepsAllFilters(sourcePath: string): Promise<boolean> {
  return repoConfigSafety(sourcePath, { env: process.env }).then(
    ({ filtersOff }) => !filtersOff,
    () => false,
  );
}

/** Runs `work` as the spare's only user, or returns null when it already has one. */
async function whileBusy<T>(
  sparePath: string,
  work: () => Promise<T>,
): Promise<T | null> {
  if (busy.has(sparePath)) return null;
  busy.add(sparePath);
  try {
    return await work();
  } finally {
    busy.delete(sparePath);
  }
}

/** `sourcePath` is unknown when cleaning up another checkout's spare. */
async function removeSpare(
  sparePath: string,
  sourcePath: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
): Promise<void> {
  await fs.rm(spareReadyPath(sparePath), { force: true });
  await removeWorktree({ path: sparePath, env });
  // Git still records a folder that was deleted by hand.
  if (sourcePath !== undefined)
    await runGitWithWorktreeMetadataLock(
      ["worktree", "remove", "--force", sparePath],
      { cwd: sourcePath, allowFailure: true, ...(env ? { env } : {}) },
    ).catch(() => undefined);
  await fs.rm(path.dirname(sparePath), { recursive: true, force: true });
}

/** Deletes spares nobody claimed for a week, and every spare when the disk is nearly full. */
export async function removeUnusedSpares(
  worktreesRoot: string,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  const low = await lowOnDisk(worktreesRoot);
  for (const name of await fs.readdir(worktreesRoot).catch(() => [])) {
    if (!name.startsWith(SPARE_DIR_PREFIX)) continue;
    const dir = path.join(worktreesRoot, name);
    await whileBusy(sparePathIn(dir), async () => {
      const { mtimeMs } = await fs.stat(dir);
      if (low || Date.now() - mtimeMs >= SPARE_MAX_AGE_MS)
        await removeSpare(sparePathIn(dir), undefined, env);
    }).catch(() => undefined);
  }
}

/**
 * Moves the prebuilt spare into place and switches it to the new branch.
 * Null when there is no usable spare, so the caller builds a worktree as usual.
 */
export async function claimSpareWorktree(args: {
  sourcePath: string;
  sparePath: string;
  targetPath: string;
  branchName: string;
  startPoint: string;
  branchAlreadyChecked?: boolean;
  signal: AbortSignal;
}): Promise<GitCommandResult | null> {
  const { sourcePath, sparePath, targetPath, signal } = args;
  const result = await whileBusy(sparePath, async () => {
    if (
      !(await canRunHooks(sourcePath)) ||
      !(await keepsAllFilters(sourcePath)) ||
      // Older Git lets `checkout -B` take a branch another worktree is using.
      (!args.branchAlreadyChecked &&
        (await findWorktreeForBranch(sourcePath, args.branchName)) !== null) ||
      !(await fs.unlink(spareReadyPath(sparePath)).then(
        () => true,
        () => false,
      ))
    )
      return null;
    try {
      // `runGit` starts no file watcher in the spare: on Windows one would hold
      // its folder open and block the move. The checkout writes the branch's
      // upstream to .git/config, as `git worktree add -B` does, so it runs
      // under the same lock (#2561).
      return await withWorktreeMetadataLock(
        await getGitCommonDir(sourcePath, { signal }),
        async () => {
          await runGit(["worktree", "move", sparePath, targetPath], {
            cwd: sourcePath,
            signal,
          });
          // No hook runs here: `runGit` turns them off, and the hook runs below.
          return runGit(
            [
              "-c",
              "checkout.workers=0",
              "checkout",
              "--force",
              "-B",
              args.branchName,
              args.startPoint,
            ],
            { cwd: targetPath, signal },
          );
        },
        signal,
        true,
      );
    } catch (error) {
      if (signal.aborted) throw error;
      await removeWorktree({ path: targetPath });
      return null;
    }
  });
  if (result === null) return null;
  // The hook runs once, with what `git worktree add` gives it: no previous
  // commit. A failure fails the create, as it does there.
  const head = (
    await runGit(["rev-parse", "HEAD"], { cwd: targetPath, signal })
  ).stdout.trim();
  await runGit(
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
    { cwd: targetPath, signal, hooks: true },
  );
  return result;
}

async function build(args: BuildSpareArgs): Promise<void> {
  const { sourcePath, sparePath, env, signal } = args;
  await delay(SPARE_BUILD_DELAY_MS, undefined, { signal });
  await removeUnusedSpares(args.worktreesRoot, env);
  await whileBusy(sparePath, async () => {
    if (
      (await exists(spareReadyPath(sparePath))) ||
      // Git cannot move a worktree that has submodules.
      (await exists(path.join(args.worktreePath, ".gitmodules"))) ||
      (await lowOnDisk(args.worktreesRoot)) ||
      !(await canRunHooks(sourcePath)) ||
      !(await keepsAllFilters(sourcePath))
    )
      return;
    try {
      await removeSpare(sparePath, sourcePath, env);
      await fs.mkdir(path.dirname(sparePath), { recursive: true });
      // Register under the lock, write the files outside it, so a create that
      // arrives meanwhile is not held up. `reset` runs no post-checkout hook.
      await runGitWithWorktreeMetadataLock(
        [
          "worktree",
          "add",
          "--no-checkout",
          "--detach",
          sparePath,
          args.startPoint,
        ],
        { cwd: sourcePath, env, signal },
      );
      await runGit(RESET_WORKTREE_ARGS, { cwd: sparePath, env, signal });
      await delay(INDEX_SETTLE_MS, undefined, { signal });
      await runGit(["update-index", "-q", "--refresh"], {
        cwd: sparePath,
        env,
        signal,
        allowFailure: true,
      });
      signal.throwIfAborted();
      await fs.writeFile(spareReadyPath(sparePath), "");
    } catch {
      // No signal: the half-built spare is removed even when the worker is stopping.
      await removeSpare(sparePath, sourcePath, env).catch(() => undefined);
    }
  });
}

interface BuildSpareArgs {
  sourcePath: string;
  sparePath: string;
  startPoint: string;
  /** The worktree just created, as a sample of what the checkout contains. */
  worktreePath: string;
  worktreesRoot: string;
  /** The host call's environment, which the worker drops once the call returns. */
  env: NodeJS.ProcessEnv;
  /** Aborted when the worker stops. */
  signal: AbortSignal;
}

/**
 * Prebuilds the next worktree of this checkout, so the next create only moves
 * it into place and switches branch. Best effort and never rejects: a failure
 * leaves no ready marker, and the next create builds its worktree as usual.
 */
export function buildSpareWorktree(args: BuildSpareArgs): Promise<void> {
  return build(args).catch(() => undefined);
}
