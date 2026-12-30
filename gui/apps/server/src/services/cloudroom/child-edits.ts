import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getThread } from "@cloudroom/db";
import type { Thread } from "@cloudroom/domain";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { localFolder, localRepo, localShell, queuePack, quote, SNAPSHOT, snapshotScript, sourceCode, UNPACKED, withSourceClient } from "./fork.js";
import { binding } from "./store.js";
import { fetchBundle, git } from "./teleport-local.js";

// A Cloud child's edits go from its sandbox straight into its Local parent's repo, never through GitHub (ADR
// 20261226-203400). `refs/cloudroom/<child>` is the newest copy, on top of what the child started with, and `<child>-taken`
// the one its parent took last. What differs is still to take, so a lost report, failed copy or restart loses nothing.

/** How long those refs stay, and the parent's files as saved before each take (`<child>-backup-<time>`). */
const KEPT_S = 14 * 24 * 3600;
/** How long a copy may hold up the parent's report. */
const COPY_TIMEOUT = 120_000;

const names = (output: string | null) => output?.split("\0").filter(Boolean) ?? [];
const sha = async (folder: string, name: string) => (await git(folder, ["rev-parse", "-q", "--verify", name]))?.trim();

/** The files a parent has yet to take from a child, null for none. A Git repo inside the folder doesn't count: it arrives
 *  empty in the sandbox, so it would look deleted there. */
async function untaken(folder: string, childId: string) {
  const ref = `refs/cloudroom/${childId}`, newest = await sha(folder, ref), base = await sha(folder, `${ref}-taken`) ?? await sha(folder, `${ref}^`);
  if (!newest || !base) return null;
  const files = async (...filter: string[]) => names(await git(folder, ["diff-tree", "-r", "-z", "--no-renames", "--ignore-submodules=all", "--name-only", ...filter, base, newest]));
  const count = (await files()).length;
  return count ? { ref, newest, base, files, count: `${count} file${count === 1 ? "" : "s"}` } : null;
}

/** Copies a child's edits into its Local parent's repo once a turn completed, and says what the parent can take, from any
 *  turn. None of the parent's files change. */
export async function bringEditsHome(deps: AppDeps, childId: string, parent: Thread, completed = true): Promise<string | undefined> {
  const folder = localFolder(deps, parent), session = binding(deps.db, childId)?.sessionId, ref = `refs/cloudroom/${childId}`;
  if (!folder || !session) return undefined;
  if (completed) {
    const id = `child_edits_${randomUUID()}`, known = await sha(folder, `${ref}^{tree}`), stop = AbortSignal.timeout(COPY_TIMEOUT);
    await Promise.race([
      withSourceClient(deps, childId, async (client) => sourceCode(client, (await client.sessionWorkspace(session)).path, id, { known }), true)
        .then((code) => code && fetchBundle(folder, `+refs/cloudroom/${id}:${ref}`, code, "child_edits_unavailable", deps.config.dataDir)),
      new Promise((_, reject) => stop.addEventListener("abort", () => reject(new Error("the copy took over 2 minutes")), { once: true })),
    ]);
    const kept = (await git(folder, ["for-each-ref", "--format=%(committerdate:unix) %(refname)", "refs/cloudroom/thr_*"]))?.split("\n") ?? [];
    for (const [at, name] of kept.map((line) => line.split(" "))) if (name && Number(at) < Date.now() / 1000 - KEPT_S) await git(folder, ["update-ref", "-d", name]);
  }
  const edits = await untaken(folder, childId);
  if (!edits) return undefined;
  const landed = (await git(folder, ["log", "-1", "--format=%s", `${edits.newest}^`]))?.trim() === SNAPSHOT;
  return `${landed ? "" : "It never got your local changes, so it worked on the pushed version. "}Its edits to ${edits.count} (commit ${edits.newest.slice(0, 12)}) are not in your folder yet. Take them: \`room-cli thread take ${childId}\`.`;
}

/** Merges those edits into the parent's folder and says how it went. It works on a temporary index, so what is staged stays
 *  as it is, and saves the folder first, with files Git was told not to look at. */
export async function takeEdits(deps: AppDeps, childId: string): Promise<string> {
  const parent = getThread(deps.db, getThread(deps.db, childId)?.parentThreadId ?? ""), folder = parent && localFolder(deps, parent);
  const repo = folder ? await localRepo(folder) : null;
  if (!parent || !repo?.head) throw new ApiError(409, "edits_unavailable", "Only a Cloud subagent of a thread on this computer has edits to take.");
  return queuePack(parent.id, async () => {
    const edits = await untaken(repo.top, childId), run = (...script: string[]) => localShell([`cd ${quote(repo.top)} || exit 1`, ...script].join("\n"), repo.top, repo).then(names);
    if (!edits) return "No new edits to take.";
    // Git replaces files it ignores without asking. Rules kept only on this computer never reached the sandbox.
    const there = (await edits.files("--diff-filter=A")).filter((path) => existsSync(join(repo.top, path))).map(quote).join(" ");
    const ignored = there ? await run(`git --literal-pathspecs ls-files -z --others --ignored --exclude-standard -- ${there}`) : [], own = ignored.map(quote).join(" ");
    const undo = "git restore --source=$commit --worktree -- :/", git_ = 'GIT_INDEX_FILE="$index" git';
    const [saved = "", ...clashes] = await run(
      ...snapshotScript(`${edits.ref}-backup-${Date.now()}`, true, UNPACKED, [
        `${git_} ls-files -v | LC_ALL=C sed -n 's/^[a-z] //p' > "$paths" && ${git_} update-index --no-assume-unchanged --stdin < "$paths" && ${git_} update-index --remove --stdin < "$paths" || exit 1`,
        own && `${git_} --literal-pathspecs add -f -- ${own} || exit 1`,
      ].join("\n")),
      // Git opens a submodule here to merge it, and would fetch its missing commits with the submodule's own config.
      `git ls-tree -r "$commit" > "$paths" && ! grep -q '^160000 ' "$paths" || export GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL=none`,
      `env "GITHEAD_$commit=yours" GITHEAD_${edits.newest}=subagent ${git_} merge-recursive ${edits.base} -- "$commit" ${edits.newest} >/dev/null 2>"$err"; [ $? -le 1 ] || { cat "$err" >&2; echo "If any file changed, bring yours back: ${undo}" >&2; exit 1; }`,
      own && `${git_} --literal-pathspecs checkout -q "$commit" -- ${own} || exit 1`,
      `printf '%s\\0' "${undo}"; ${git_} diff --name-only -z --diff-filter=U --ignore-submodules=dirty`,
    );
    await git(repo.top, ["update-ref", `${edits.ref}-taken`, edits.newest]);
    return [
      "Took its edits. What you staged is unchanged.",
      clashes.length && `You both changed these, so settle them (<<<<<<< yours, >>>>>>> subagent): ${clashes.join(", ")}`,
      ignored.length && `Kept yours, since Git ignores them here: ${ignored.join(", ")}`,
      `To put all your files back as they were just before this, for ${KEPT_S / 86_400} days: ${saved}`,
    ].filter(Boolean).join("\n");
  });
}
