import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { getThread } from "@cloudroom/db";
import type { Thread } from "@cloudroom/domain";
import { GIT_NO_FETCH_ENV, gitSafetyArgs, repoConfigSafety } from "@cloudroom/host-workspace";
import { ensureDataTempDir } from "@cloudroom/process-utils";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { isFiles, localFolder, localRepo, localShell, queuePack, quote, SNAPSHOT, snapshotScript, sourceCode, UNPACKED, withSourceClient } from "./fork.js";
import { OWN_FILES } from "./project-copy.js";
import { binding } from "./store.js";
import { fetchBundle, git } from "./teleport-local.js";

// A Cloud child's edits go from its sandbox straight into its Local parent's repo, never through GitHub (ADR
// 20261226-203400). `refs/cloudroom/<child>` is the newest copy, `<child>-base` is the host-trusted commit the child
// started from, and `<child>-taken` is the one its parent took last. What differs is still to take, so a lost report,
// failed copy or restart loses nothing.

/** How long those refs stay, and the parent's files as saved before each take (`<child>-backup-<time>`). */
const KEPT_S = 14 * 24 * 3600;
/** How long a copy may hold up the parent's report. */
const COPY_TIMEOUT = 120_000;
const CHILD_ID_RE = /^[A-Za-z0-9_-]+$/u;
const SHA_RE = /^[0-9a-f]{40,64}$/u;
const ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);

const names = (output: string | null) => output?.split("\0").filter(Boolean) ?? [];
const sha = async (folder: string, name: string) => (await git(folder, ["rev-parse", "-q", "--verify", name]))?.trim();

/** Local-only paths a Cloud subagent must never create, overwrite, or delete on this computer.
 *  Tracked `.env*` files (e.g. committed `.env.development`) remain editable and visible in `git status`. */
function isSensitivePath(path: string, tracked: boolean): boolean {
  const normalized = path.normalize("NFC").toLowerCase().replaceAll("\\", "/");
  const segments = normalized.split("/").filter(Boolean);
  if (OWN_FILES.some((file) => { const own = file.toLowerCase(); return normalized === own || normalized.startsWith(`${own}/`); })) return true;
  if (normalized === ".claude/settings.local.json" || normalized.endsWith("/.claude/settings.local.json")
    || normalized.startsWith(".claude/settings.local.json/") || normalized.includes("/.claude/settings.local.json/")) return true;
  if (tracked) return false;
  return segments.some((part, i) =>
    part === ".env" || part === ".envrc" || (part.startsWith(".env.") && !(i === segments.length - 1 && ENV_TEMPLATES.has(part))),
  );
}

/** Runs Git with NUL-delimited stdin (for `check-ignore --stdin` and `update-index --stdin`). */
async function gitPipe(folder: string, args: string[], input: Buffer, extraEnv?: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  const { env } = await repoConfigSafety(folder, { env: { ...process.env, ...GIT_NO_FETCH_ENV, ...extraEnv } });
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...gitSafetyArgs(), "-C", folder, ...args], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.stdin.on("error", () => {});
    child.on("error", reject);
    child.on("close", (code, signal) =>
      signal ? reject(new Error(`git terminated by ${signal}`)) : resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }),
    );
    child.stdin.end(input);
  });
}

/** Whether `commit` is already reachable from HEAD or any local/remote branch in `folder`. */
async function isReachableHostCommit(folder: string, commit: string): Promise<boolean> {
  if ((await git(folder, ["merge-base", "--is-ancestor", commit, "HEAD"])) !== null) return true;
  return Boolean((await git(folder, ["for-each-ref", `--contains=${commit}`, "--count=1", "refs/heads", "refs/remotes"]))?.trim());
}

/** Whether `commit` is already a trusted host commit: the exact recorded child base when pinned, or (before pinning)
 *  a commit reachable from HEAD / local / remote branches or an existing host-created Cloudroom snapshot commit on top
 *  of a reachable host commit. */
async function isTrustedBase(folder: string, commit: string, recordedBase?: string): Promise<boolean> {
  if (!SHA_RE.test(commit)) return false;
  if (recordedBase) return commit === recordedBase && (await git(folder, ["cat-file", "-e", `${commit}^{commit}`])) !== null;
  if (await isReachableHostCommit(folder, commit)) return true;
  const info = await git(folder, ["show", "-s", "--format=%P%n%s%n%cn <%ce>", `${commit}^{commit}`]);
  if (!info) return false;
  const [parentsLine = "", subject = "", committer = ""] = info.trimEnd().split(/\r?\n/u);
  const parents = parentsLine.trim().split(/\s+/u).filter(Boolean);
  if (parents.length !== 1 || !SHA_RE.test(parents[0]!) || subject !== SNAPSHOT || committer !== "Cloudroom <cloudroom@localhost>") {
    return false;
  }
  return isReachableHostCommit(folder, parents[0]!);
}

async function checkIgnored(folder: string, paths: string[]): Promise<Set<string>> {
  if (!paths.length) return new Set();
  const res = await gitPipe(folder, ["check-ignore", "-z", "--stdin"], Buffer.from(paths.map((p) => `./${p}`).join("\0") + "\0"));
  if (res.code !== 0 && res.code !== 1) throw new Error(res.stderr.trim() || `git check-ignore failed (${res.code})`);
  return new Set(names(res.stdout).map((p) => p.replace(/^\.\//, "")));
}

async function listUntracked(folder: string, paths: string[], ignoredOnly: boolean): Promise<string[]> {
  const hits: string[] = [];
  for (let i = 0; i < paths.length; i += 200) {
    const out = await git(folder, ["--literal-pathspecs", "ls-files", "-z", "--others", ...(ignoredOnly ? ["--ignored"] : []), "--exclude-standard", "--", ...paths.slice(i, i + 200)]);
    if (out === null) throw new Error("git ls-files failed");
    hits.push(...names(out));
  }
  return hits;
}

/** Builds sanitized commits from `base` and `newest` with `blocked` paths removed so `merge-recursive` never touches them on disk. */
async function stripBlocked(folder: string, base: string, newest: string, blocked: string[], dataDir: string): Promise<{ base: string; newest: string; sameTree: boolean }> {
  const temporary = await mkdtemp(join(ensureDataTempDir(dataDir), "cloudroom-strip-"));
  const input = Buffer.from(blocked.join("\0") + "\0");
  try {
    const strip = async (source: string, label: string, name: string) => {
      const env = { GIT_INDEX_FILE: join(temporary, name) };
      const read = await gitPipe(folder, ["read-tree", source], Buffer.alloc(0), env);
      if (read.code !== 0) throw new Error(read.stderr.trim() || "git read-tree failed");
      const rmRes = await gitPipe(folder, ["update-index", "-z", "--force-remove", "--stdin"], input, env);
      if (rmRes.code !== 0) throw new Error(rmRes.stderr.trim() || "git update-index failed");
      const treeRes = await gitPipe(folder, ["write-tree"], Buffer.alloc(0), env);
      if (treeRes.code !== 0) throw new Error(treeRes.stderr.trim() || "git write-tree failed");
      const tree = treeRes.stdout.trim();
      const commit = (await git(folder, ["-c", "user.name=Cloudroom", "-c", "user.email=cloudroom@localhost", "commit-tree", tree, "-m", label]))?.trim();
      if (!commit) throw new Error("git commit-tree failed");
      return { tree, commit };
    };
    const [cleanBase, cleanNewest] = await Promise.all([strip(base, "base", "base.idx"), strip(newest, "subagent", "new.idx")]);
    return { base: cleanBase.commit, newest: cleanNewest.commit, sameTree: cleanBase.tree === cleanNewest.tree };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/** The files a parent has yet to take from a child, null for none. A Git repo inside the folder doesn't count: it arrives
 *  empty in the sandbox, so it would look deleted there. */
async function untaken(folder: string, childId: string) {
  if (!CHILD_ID_RE.test(childId)) return null;
  const ref = `refs/cloudroom/${childId}`, newest = await sha(folder, ref);
  if (!newest) return null;
  const taken = await sha(folder, `${ref}-taken`), recorded = await sha(folder, `${ref}-base`);
  let base = taken ?? recorded;
  const parent = recorded ? undefined : await sha(folder, `${ref}^`);
  if (!base) {
    if (!parent || !(await isTrustedBase(folder, parent))) {
      throw new ApiError(409, "edits_unavailable", "The subagent's edits are based on an untrusted commit that is not in this repository, so they were not applied.");
    }
    base = parent;
  }
  const start = recorded ?? (parent && (parent === base || (await isTrustedBase(folder, parent))) ? parent : undefined);
  const files = async (...filter: string[]) => names(await git(folder, ["diff-tree", "-r", "-z", "--no-renames", "--ignore-submodules=all", "--name-only", ...filter, base, newest]));
  const count = (await files()).length;
  return count ? { ref, newest, base, start, files, count: `${count} file${count === 1 ? "" : "s"}` } : null;
}

/** Copies a child's edits into its Local parent's repo once a turn completed, and says what the parent can take, from any
 *  turn. None of the parent's files change. */
export async function bringEditsHome(deps: AppDeps, childId: string, parent: Thread, completed = true): Promise<string | undefined> {
  const folder = localFolder(deps, parent), repo = folder ? await localRepo(folder) : null;
  const session = binding(deps.db, childId)?.sessionId, ref = `refs/cloudroom/${childId}`;
  if (!repo?.head || !session || !CHILD_ID_RE.test(childId)) return undefined;
  if (completed) {
    const id = `child_edits_${randomUUID()}`, known = await sha(repo.top, `${ref}^{tree}`), stop = AbortSignal.timeout(COPY_TIMEOUT);
    const recordedBase = await sha(repo.top, `${ref}-base`);
    await Promise.race([
      withSourceClient(deps, childId, async (client) => sourceCode(client, (await client.sessionWorkspace(session)).path, id, { known }), true)
        .then(async (code) => {
          if (!code) return;
          if (isFiles(code.data)) throw new ApiError(409, "child_edits_unavailable", "The Cloud subagent's folder has no Git repository.");
          const verifiedParent = await fetchBundle(repo.top, `+refs/cloudroom/${id}:${ref}`, code, "child_edits_unavailable", deps.config.dataDir, {
            commonDir: repo.commonDir,
            allow: (candidate) => isTrustedBase(repo.top, candidate, recordedBase),
          });
          if (!recordedBase && verifiedParent) await git(repo.top, ["update-ref", `${ref}-base`, verifiedParent]);
        }),
      new Promise((_, reject) => stop.addEventListener("abort", () => reject(new Error("the copy took over 2 minutes")), { once: true })),
    ]);
    const timestamps = new Map<string, number>();
    for (const line of (await git(repo.top, ["for-each-ref", "--format=%(committerdate:unix) %(refname)", "refs/cloudroom/thr_*"]))?.split("\n") ?? []) {
      const [at, name] = line.split(" ");
      if (name) timestamps.set(name, Number(at));
    }
    const cutoff = Date.now() / 1000 - KEPT_S;
    for (const [name, at] of timestamps) {
      if (name === ref || name.startsWith(`${ref}-`)) continue;
      if (/^refs\/cloudroom\/[A-Za-z0-9_-]+-backup-\d+$/u.test(name)) {
        if (at < cutoff) await git(repo.top, ["update-ref", "-d", name]);
        continue;
      }
      const owner = name.replace(/-(?:base|taken)$/u, "");
      const ownerThread = getThread(deps.db, owner.slice("refs/cloudroom/".length));
      if (ownerThread && ownerThread.archivedAt === null) continue;
      const refAt = owner !== name ? (timestamps.get(owner) ?? at) : at;
      const archivedAt = ownerThread?.archivedAt ? ownerThread.archivedAt / 1000 : 0;
      if (Math.max(refAt, archivedAt) < cutoff) await git(repo.top, ["update-ref", "-d", name]);
    }
  }
  const edits = await untaken(repo.top, childId);
  if (!edits) return undefined;
  const landed = edits.start ? (await git(repo.top, ["log", "-1", "--format=%s", edits.start]))?.trim() === SNAPSHOT : false;
  return `${landed ? "" : "It never got your local changes, so it worked on the pushed version. "}Its edits to ${edits.count} (commit ${edits.newest.slice(0, 12)}) are not in your folder yet. Take them: \`room-cli thread take ${childId}\`.`;
}

/** Merges those edits into the parent's folder and says how it went. It works on a temporary index, so what is staged stays
 *  as it is, and saves the folder first. Gitignored and local-only files are stripped before merging so they are never
 *  created, overwritten, or deleted on disk. */
export async function takeEdits(deps: AppDeps, childId: string): Promise<string> {
  const parent = getThread(deps.db, getThread(deps.db, childId)?.parentThreadId ?? ""), folder = parent && localFolder(deps, parent);
  const repo = folder ? await localRepo(folder) : null;
  if (!parent || !repo?.head || !CHILD_ID_RE.test(childId)) throw new ApiError(409, "edits_unavailable", "Only a Cloud subagent of a thread on this computer has edits to take.");
  return queuePack(parent.id, async () => {
    const edits = await untaken(repo.top, childId), run = (...script: string[]) => localShell([`cd ${quote(repo.top)} || exit 1`, ...script].join("\n"), repo.top, repo).then(names);
    if (!edits) return "No new edits to take.";

    const [changed, baseOnlyOut, trackedOut] = await Promise.all([
      edits.files(),
      git(repo.top, ["diff-index", "-z", "--cached", "--name-only", "--diff-filter=D", "--ignore-submodules=all", edits.base]),
      git(repo.top, ["ls-files", "-z"]),
    ]);
    if (baseOnlyOut === null || trackedOut === null) throw new Error("git index inspection failed");
    const tracked = new Set(names(trackedOut));
    const candidates = [...new Set([...changed, ...names(baseOnlyOut)])];

    const ignored = await checkIgnored(repo.top, candidates);
    const diskInfo = new Map<string, boolean>();
    for (const path of candidates) {
      try { diskInfo.set(path, lstatSync(join(repo.top, path)).isDirectory()); } catch { /* absent on disk */ }
    }
    const existing = [...diskInfo.keys()];
    const dirLabels = new Map<string, string>();
    for (const hit of await listUntracked(repo.top, existing, true)) {
      for (const path of existing) {
        if (hit === path || hit === `${path}/` || hit.startsWith(`${path}/`)) {
          ignored.add(path);
          if (hit === `${path}/` || diskInfo.get(path)) dirLabels.set(path, `${path}/`);
        }
      }
    }
    const unpacked = existing.filter((p) => !ignored.has(p) && p.split("/").some((seg) => UNPACKED.includes(seg)));
    for (const hit of await listUntracked(repo.top, unpacked, false)) {
      for (const path of unpacked) if (hit === path || hit === `${path}/` || hit.startsWith(`${path}/`)) ignored.add(path);
    }

    const blocked = candidates.filter((p) => ignored.has(p) || isSensitivePath(p, tracked.has(p)));
    const blockedSet = new Set(blocked);
    const kept: string[] = [], skipped: string[] = [];
    for (const path of changed) {
      if (!blockedSet.has(path)) continue;
      if (ignored.has(path) && diskInfo.has(path)) kept.push(dirLabels.get(path) ?? (diskInfo.get(path) ? `${path}/` : path));
      else skipped.push(path);
    }

    const stripped = blocked.length ? await stripBlocked(repo.top, edits.base, edits.newest, blocked, deps.config.dataDir) : null;
    if (stripped?.sameTree) {
      if (edits.start && !(await sha(repo.top, `${edits.ref}-base`))) await git(repo.top, ["update-ref", `${edits.ref}-base`, edits.start]);
      await git(repo.top, ["update-ref", `${edits.ref}-taken`, edits.newest]);
      return [
        "No edits applied.",
        kept.length && `Kept yours, since Git ignores them here: ${kept.join(", ")}`,
        skipped.length && `Skipped ignored or local-only files: ${skipped.join(", ")}`,
      ].filter(Boolean).join("\n");
    }

    const mergeBase = stripped?.base ?? edits.base, mergeNewest = stripped?.newest ?? edits.newest;
    const undo = "git restore --source=$commit --worktree -- :/", git_ = 'GIT_INDEX_FILE="$index" git';
    const backup = `${edits.ref}-backup-${Date.now()}`;
    const [saved = "", ...clashes] = await run(
      ...snapshotScript(backup, true, UNPACKED,
        `${git_} ls-files -v | LC_ALL=C sed -n 's/^[a-z] //p' > "$paths" && ${git_} update-index --no-assume-unchanged --stdin < "$paths" && ${git_} update-index --remove --stdin < "$paths" || exit 1`),
      // Git opens a submodule here to merge it, and would fetch its missing commits with the submodule's own config.
      `git ls-tree -r "$commit" > "$paths" && ! grep -q '^160000 ' "$paths" || export GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL=none`,
      // Disable directory rename detection so a parent directory rename cannot redirect a non-ignored child file onto a local ignored path.
      `env "GITHEAD_$commit=yours" GITHEAD_${mergeNewest}=subagent ${git_} -c merge.directoryRenames=false merge-recursive ${mergeBase} -- "$commit" ${mergeNewest} >/dev/null 2>"$err"; [ $? -le 1 ] || { cat "$err" >&2; echo "If any file changed, bring yours back: ${undo}" >&2; exit 1; }`,
      `printf '%s\\0' "${undo}"; ${git_} diff --name-only -z --diff-filter=U --ignore-submodules=dirty`,
    ).catch(async (error: unknown) => {
      const cause = error instanceof Error ? error.cause : undefined;
      if (!(cause instanceof Error && "code" in cause && cause.code === 1)) throw error;
      deps.logger.warn({ childId, err: error }, "Failed to take a subagent's edits");
      // Only a completed backup has a ref. The merge may already have changed files.
      const commit = await sha(repo.top, backup);
      const check = "Run git status --untracked-files=all and check the server log for the Git error.";
      throw new ApiError(409, "edits_unavailable", commit
        ? `Git could not merge the edits. ${check} If any file changed, bring yours back: ${undo.replace("$commit", commit)}`
        : `Git could not back up the local folder. ${check}`);
    });
    if (edits.start && !(await sha(repo.top, `${edits.ref}-base`))) await git(repo.top, ["update-ref", `${edits.ref}-base`, edits.start]);
    await git(repo.top, ["update-ref", `${edits.ref}-taken`, edits.newest]);
    return [
      "Took its edits. What you staged is unchanged.",
      clashes.length && `You both changed these, so settle them (<<<<<<< yours, >>>>>>> subagent): ${clashes.join(", ")}`,
      kept.length && `Kept yours, since Git ignores them here: ${kept.join(", ")}`,
      skipped.length && `Skipped ignored or local-only files: ${skipped.join(", ")}`,
      `To put all your files back as they were just before this, for ${KEPT_S / 86_400} days: ${saved}`,
    ].filter(Boolean).join("\n");
  });
}
