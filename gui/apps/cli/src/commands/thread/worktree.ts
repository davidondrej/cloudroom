import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { GIT_WORKTREE_ENVIRONMENT_PROVIDER_ID } from "@cloudroom/client-core";
import { Command } from "commander";
import { action } from "../../action.js";
import { createCliRoomSdk } from "../../client.js";
import { resolveContextThreadId, resolveExplicitIdFlag } from "../../context-env.js";
import { resolveLocalHostId } from "../../daemon.js";
import { outputJson } from "../helpers.js";

const exec = promisify(execFile);
/** Without the caller's repo-local Git env (GIT_DIR, GIT_WORK_TREE, …), which would beat `-C` (#3137). Windows env
 *  names ignore case, so `Git_Dir` counts too. */
const git = async (cwd: string, args: string[]) => {
  const local = new Set((await exec("git", ["rev-parse", "--local-env-vars"])).stdout.split("\n"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !local.has(name.toUpperCase())));
  return (await exec("git", ["-C", cwd, ...args], { env, maxBuffer: 64 * 1024 * 1024 })).stdout;
};

/** Changed, deleted, and new files, relative to the thread's folder. A rename shows both names. */
async function uncommittedFiles(cwd: string): Promise<string[]> {
  const [tracked, untracked] = await Promise.all([
    git(cwd, ["diff", "--name-only", "--no-renames", "--relative", "-z", "HEAD"]),
    git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  return [...new Set(`${tracked}${untracked}`.split("\0").filter(Boolean))];
}

const covers = (carried: string, file: string) =>
  file === carried || file.startsWith(`${carried.replace(/\/+$/u, "")}/`);

// Moving keeps the thread's ID and chat in a Cloudroom-managed worktree, which Cloudroom deletes later.
// Hand-made `git worktree add` folders are never cleaned up. Forking stays in `room-cli thread fork`.
export function registerWorktreeCommand(parent: Command, getUrl: () => string): void {
  parent
    .command("worktree [thread-id]")
    .description(
      "Move a Local thread (default: this one) into a new Cloudroom-managed worktree from its current commit. It keeps its ID and chat; the move happens when its current turn ends",
    )
    .option(
      "--carry <paths...>",
      "Uncommitted files or folders to bring along, relative to the thread's folder. Pick only the ones this thread changed: other agents may share the checkout",
    )
    .option("--allow-dirty", "Leave the other uncommitted files behind instead of refusing")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          threadIdValue: string | undefined,
          opts: { carry?: string[]; allowDirty?: boolean; json?: boolean },
        ) => {
          const contextThreadId = resolveContextThreadId();
          const threadId =
            resolveExplicitIdFlag({ flagName: "thread ID", value: threadIdValue }) ?? contextThreadId;
          if (!threadId) throw new Error("Pass a thread ID, or run this inside a Cloudroom thread.");
          const self = !threadIdValue || threadId === contextThreadId;
          const sdk = createCliRoomSdk(getUrl());
          const source = await sdk.threads.get({ threadId });
          if (source.executionTarget === "cloud")
            throw new Error("Cloud threads already run in their own sandbox.");
          if (source.environmentId === null) throw new Error("This thread has no folder yet.");
          const environment = await sdk.environments.get({ environmentId: source.environmentId });
          // As the server refuses it. Only these get parked, so a missing folder never reaches Git below.
          if (
            environment.environmentProviderId ===
            GIT_WORKTREE_ENVIRONMENT_PROVIDER_ID
          )
            throw new Error("This thread already has its own worktree.");
          if (!environment.path || environment.hostId !== (await resolveLocalHostId()))
            throw new Error("Run this on the computer the thread runs on.");
          let dirty: string[];
          try {
            dirty = await uncommittedFiles(environment.path);
          } catch (error) {
            // "No commits" only when Git says so; any other failure shows the Git call, its folder and Git's reason (#3137).
            const noCommits = await git(environment.path, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(
              () => false,
              (probe: { code?: unknown; stderr?: unknown }) =>
                probe.code === 1 || /not a git repository/iu.test(String(probe.stderr)),
            );
            if (noCommits) throw new Error(`${environment.path} is not a Git checkout with commits.`);
            throw new Error(
              `Git could not list the uncommitted files in ${environment.path}: ${error instanceof Error ? error.message.trim() : String(error)}`,
            );
          }
          const carry = opts.carry ?? [];
          const left = dirty.filter((file) => !carry.some((carried) => covers(carried, file)));
          if (left.length > 0 && !opts.allowDirty)
            throw new Error(
              [
                `${left.length} uncommitted file(s) in ${environment.path} would stay behind:`,
                ...left.slice(0, 50).map((file) => `  ${file}`),
                ...(left.length > 50 ? [`  …and ${left.length - 50} more`] : []),
                "Other agents may share this checkout. Pass --carry with only the files this thread changed, and --allow-dirty to leave the rest.",
              ].join("\n"),
            );
          const result = await sdk.threads.worktree({ threadId, carry, self });
          if (outputJson(opts, result)) return;
          const carried = carry.length > 0 ? `, with ${carry.length} carried path(s)` : "";
          if (!result.deferred) {
            console.log(`Moving ${threadId} to a new worktree${carried}.`);
            return;
          }
          if (!self) {
            console.log(
              `${threadId} moves to a new worktree when its current turn ends${carried}.`,
            );
            return;
          }
          console.log(
            `This thread moves to a new worktree when its current turn ends${carried}.`,
          );
          console.log(
            `End your turn now without asking the user to continue: Cloudroom will resume you in the new worktree automatically. Never edit ${result.previousPath}.`,
          );
        },
      ),
    );
}
