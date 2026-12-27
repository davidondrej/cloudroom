import {
  experimental_defineHostEntry,
  experimental_sanitizeInheritedChildProcessEnv,
} from "@cloudroom/plugin-sdk/host";
import { type ChildProcess, execFile } from "node:child_process";
import { resolve as resolvePath } from "node:path";
import { readdir } from "node:fs/promises";
import {
  GIT_NO_FETCH_ENV,
  gitSafetyArgs,
  hasRef,
  WorkspaceError,
} from "room-environment-provider-host/git";
import { createHostProgress } from "room-environment-provider-host/progress";
import {
  worktreeHostContract,
  worktreeHostSignals,
  type WorktreeBaseBranch,
} from "./contract.js";
import { resolveWorktreeBaseBranch } from "./host/base-branch.js";
import {
  deriveRepoDirName,
  resolveSpareWorktreePath,
  resolveWorktreeChildPath,
  resolveWorktreesRoot,
  resolveWorktreeAttemptRoot,
  resolveWorktreeTargetPath,
} from "./host/paths.js";
import { refreshRemoteBase, type BackgroundWork } from "./host/base-refresh.js";
import {
  buildSpareWorktree,
  claimSpareWorktree,
  removeUnusedSpares,
} from "./host/spare.js";
import {
  createWorktree,
  hasUncommittedWork,
  removeCompletionMarker,
  removeWorktree,
} from "./host/worktree.js";

// Like the base fetch's timeout, so a stalled Git can't hold the create.
const PROBE_TIMEOUT_MS = 60_000;

/** The root of the thread's own checkout when it has the saved branch or the named base commit, else the project
 *  checkout, since the server can't look inside another computer's folders (#2893). The thread's repo wins, like a
 *  fork on the primary host (#971), so a rebuild keeps using the repo that holds the thread's branch. */
async function resolveSourcePath(
  input: {
    sourcePath: string;
    threadCheckout?: string;
    baseBranch: WorktreeBaseBranch;
    branchName: string;
    branchMode: "reset" | "reuse-existing";
  },
  signal: AbortSignal,
): Promise<string> {
  const { sourcePath, threadCheckout, baseBranch } = input;
  if (threadCheckout === undefined || baseBranch.kind !== "named")
    return sourcePath;
  // Stdout, null when Git fails, or undefined when cancelled or timed out: then it settles at once and kills Git.
  const git = (cwd: string, args: string[]) =>
    new Promise<string | null | undefined>((resolve) => {
      if (signal.aborted) return resolve(undefined);
      let child: ChildProcess | undefined;
      const settle = (value: string | null | undefined) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        resolve(value);
      };
      const stop = () => {
        child?.kill("SIGKILL");
        settle(undefined);
      };
      const timer = setTimeout(stop, PROBE_TIMEOUT_MS);
      signal.addEventListener("abort", stop, { once: true });
      try {
        child = execFile(
          "git",
          [...gitSafetyArgs(), ...args],
          {
            cwd,
            env: {
              ...experimental_sanitizeInheritedChildProcessEnv({
                env: process.env,
              }),
              ...GIT_NO_FETCH_ENV,
            },
            windowsHide: true,
          },
          (error, stdout) => settle(error ? null : stdout),
        );
      } catch {
        // A bad path or ref (say, a NUL byte) throws before Git starts.
        settle(null);
      }
    });
  const top = await git(threadCheckout, ["rev-parse", "--show-toplevel"]);
  const root =
    typeof top === "string"
      ? top.replace(process.platform === "win32" ? /\r?\n$/u : /\n$/u, "")
      : "";
  if (root === "" || resolvePath(root) === resolvePath(sourcePath)) return sourcePath;
  const has = async (ref: string) =>
    typeof (await git(root, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      ref,
    ])) === "string";
  if (
    input.branchMode === "reuse-existing" &&
    (await has(`refs/heads/${input.branchName}`))
  )
    return root;
  // Cancelled, timed out or missing: the project checkout, as before.
  return (await has(`${baseBranch.name}^{commit}`)) ? root : sourcePath;
}

function completionPathForWorktree(worktreePath: string): string {
  return `${worktreePath}.completed`;
}

async function worktreePathsForPathKey(args: {
  dataDir: string;
  pathKey: string;
}): Promise<string[]> {
  const root = resolveWorktreeAttemptRoot(args);
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) =>
        resolveWorktreeChildPath({
          dataDir: args.dataDir,
          pathKey: args.pathKey,
          childName: entry.name,
        }),
      );
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

/** `spares: false` builds every worktree from scratch, which keeps tests free of background work. */
export function createWorktreeHostEntry({ spares = true } = {}) {
  // Work that outlives its call: a stopping worker waits for it, so a fetch
  // stopped by the shutdown still removes its lock.
  const backgroundWork = new Set<Promise<unknown>>();
  return experimental_defineHostEntry({
    contract: worktreeHostContract,
    experimental_signals: worktreeHostSignals,
    dispose: async () => {
      await Promise.all(backgroundWork);
    },
    handlers: {
      async create(request, context) {
        const input = {
          ...request,
          sourcePath: await resolveSourcePath(request, context.signal),
        };
        const targetPath =
          input.folderName === undefined
            ? resolveWorktreeTargetPath({
                dataDir: context.experimental_paths.dataDir,
                pathKey: input.pathKey,
                sourcePath: input.sourcePath,
              })
            : resolveWorktreeChildPath({
                dataDir: context.experimental_paths.dataDir,
                pathKey: input.pathKey,
                childName: input.folderName,
              });
        try {
          // A checkout cloned again under a new name lacks the saved branch: fail, so the thread stays parked (#1213).
          if (
            input.folderName !== undefined &&
            input.folderName !== deriveRepoDirName(input.sourcePath) &&
            !(await hasRef(input.sourcePath, `refs/heads/${input.branchName}`))
          ) {
            return {
              status: "failed",
              message: `The saved branch ${input.branchName} isn't in ${input.sourcePath}. This thread's work is still in the checkout it was made from (folder "${input.folderName}"). Fetch that branch into this checkout, then send again.`,
            } as const;
          }
          const baseBranch = await resolveWorktreeBaseBranch(
            input.sourcePath,
            input.baseBranch,
          );
          const worktreesRoot = resolveWorktreesRoot(
            context.experimental_paths.dataDir,
          );
          const onProgress = createHostProgress({
            operationId: input.operationId,
            emit: (payload) =>
              context.experimental_emitSignal("progress", payload),
          });
          // For work that outlives this call: it keeps the worker alive and
          // a copy of the call's environment.
          const background: BackgroundWork = {
            env: experimental_sanitizeInheritedChildProcessEnv({
              env: process.env,
            }),
            signal: context.lifecycle.signal,
            keep(work) {
              backgroundWork.add(work);
              void work.then(() => backgroundWork.delete(work));
              try {
                const lease = context.experimental_retainWorker();
                const release = () => lease.dispose().catch(() => undefined);
                void work.then(release, release);
              } catch {
                // The worker is stopping, which aborts the work too.
              }
            },
          };
          const sparePath = spares
            ? resolveSpareWorktreePath({
                dataDir: context.experimental_paths.dataDir,
                sourcePath: input.sourcePath,
              })
            : undefined;
          const created = await createWorktree({
            sourcePath: input.sourcePath,
            targetPath,
            completionPath: completionPathForWorktree(targetPath),
            refreshBase: (baseBranch) =>
              refreshRemoteBase({
                sourcePath: input.sourcePath,
                baseBranch,
                background,
                onProgress,
                signal: context.signal,
              }),
            claimSpare:
              sparePath === undefined
                ? undefined
                : (startPoint) =>
                    claimSpareWorktree({
                      sourcePath: input.sourcePath,
                      sparePath,
                      targetPath,
                      branchName: input.branchName,
                      startPoint,
                      branchAlreadyChecked: true,
                      signal: context.signal,
                    }),
            ownWorktreesRoot: worktreesRoot,
            branchName: input.branchName,
            baseBranch,
            branchMode: input.branchMode,
            onProgress,
            signal: context.signal,
          });
          // A fork starts from a snapshot of uncommitted work, which the
          // next thread's spare must not be built from.
          if (
            sparePath !== undefined &&
            created.startPoint !== undefined &&
            input.diffBase === undefined &&
            !context.signal.aborted
          ) {
            background.keep(
              buildSpareWorktree({
                sourcePath: input.sourcePath,
                sparePath,
                startPoint: created.startPoint,
                worktreePath: created.path,
                worktreesRoot,
                env: background.env,
                signal: background.signal,
              }),
            );
          }
          const diffBase = input.diffBase
            ? await resolveWorktreeBaseBranch(input.sourcePath, input.diffBase)
            : baseBranch;
          return {
            status: "created",
            path: created.path,
            baseBranch: diffBase,
          } as const;
        } catch (error) {
          if (context.signal.aborted) throw error;
          const message =
            error instanceof Error ? error.message : String(error);
          return {
            status: "failed",
            message:
              error instanceof WorkspaceError &&
              error.code === "base_branch_not_found" &&
              request.threadCheckout !== undefined
                ? `${message} Checked ${request.sourcePath} and ${request.threadCheckout}.`
                : message,
          } as const;
        }
      },

      async remove(input, context) {
        try {
          const paths =
            input.path === null
              ? await worktreePathsForPathKey({
                  dataDir: context.experimental_paths.dataDir,
                  pathKey: input.pathKey,
                })
              : [input.path];
          for (const path of paths) {
            // A remove without a path is for an attempt that never got its
            // folder. A folder under its key with changes may be a live
            // thread's work, so keep it (#576).
            if (
              input.path === null &&
              (await hasUncommittedWork(path, context.signal))
            )
              continue;
            await removeCompletionMarker(completionPathForWorktree(path));
            await removeWorktree({
              path,
              // An environment's recorded folder may be a checkout in use (#1284).
              owner:
                input.path === null
                  ? undefined
                  : {
                      dataDir: context.experimental_paths.dataDir,
                      pathKey: input.pathKey,
                    },
              onProgress: createHostProgress({
                operationId: input.operationId,
                emit: (payload) =>
                  context.experimental_emitSignal("progress", payload),
              }),
              signal: context.signal,
            });
          }
          if (spares)
            await removeUnusedSpares(
              resolveWorktreesRoot(context.experimental_paths.dataDir),
            );
          return { status: "removed" } as const;
        } catch (error) {
          if (context.signal.aborted) throw error;
          return {
            status: "failed",
            message: error instanceof Error ? error.message : String(error),
          } as const;
        }
      },
    },
  });
}

export default createWorktreeHostEntry();
