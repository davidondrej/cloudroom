import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  GIT_NO_FETCH_ENV,
  gitSafetyArgs,
  withConfigHooksOff,
} from "@cloudroom/host-workspace";

const execGit = promisify(execFile);
const SAVE_MESSAGE =
  "Cloudroom: save unfinished work before removing the worktree";
const NOTES = "private";
const AS_CLOUDROOM = [
  "-c",
  "commit.gpgsign=false",
  "-c",
  "user.name=Cloudroom",
  "-c",
  "user.email=cloudroom@localhost",
];
// Git operations a plain `git commit` finishes: a merge keeps all its parents,
// a cherry-pick its author, a merge's autostash is reapplied, and the
// operation's state is cleared.
const UNDER_WAY = [
  "MERGE_HEAD",
  "SQUASH_MSG",
  "MERGE_AUTOSTASH",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
  "sequencer",
];
// Of those, the refs a reftable repository keeps in its ref database, not as
// files (#3739).
const UNDER_WAY_REFS = ["MERGE_AUTOSTASH", "CHERRY_PICK_HEAD", "REVERT_HEAD"];
const STATUS = [
  "status",
  "--porcelain",
  "--untracked-files=all",
  "--ignore-submodules=none",
];
// Unmerged paths in `STATUS`: committing them would bury the conflict (#5194).
const UNMERGED = /^(?:DD|AU|UD|UA|DU|AA|UU) /mu;
// Verifies HEAD's commit, trees, and blobs plus this worktree's index objects
// exist locally without triggering a promisor fetch (#2189).
const CHECK_OBJECTS = [
  "rev-list",
  "--objects",
  "--missing=error",
  "--no-walk",
  "--quiet",
  "--single-worktree",
  "--indexed-objects",
  "HEAD",
  "--",
];
// More missing tracked files than an agent plausibly deletes: the folder is
// half removed (a cut-off removal being retried) or half checked out.
// Committing that would replace the branch's tree (#1068).
const MASS_DELETION_FILES = 50;
// Ignored folders a tool installs or builds again. Never a common name like
// `dist`, `build` or `target`: those go only when a tool tagged them a cache.
const REBUILT = new Set([
  "node_modules",
  ".venv",
  ".next",
  ".turbo",
  ".pnpm-store",
  "__pycache__",
  ".svelte-kit",
  ".nuxt",
  ".parcel-cache",
  ".dart_tool",
  ".gradle",
  ".elixir_ls",
]);
// Names other projects may use for real work, so they go only beside their
// tool's project file: Mix and rebar3 build into `_build`, Mix fetches into
// `deps` (#3991).
const REBUILT_BESIDE = new Map([
  ["_build", ["mix.exs", "rebar.config"]],
  ["deps", ["mix.exs"]],
]);
const CACHE_TAG = "CACHEDIR.TAG";
// The most a worktree's own ignored files may hold and still be kept.
const MAX_OWN_IGNORED_BYTES = 200e6;
// A clone where the disk can make one, so keeping a file costs no space twice.
// Sockets and pipes can't be copied (`ERR_FS_CP_SOCKET`), so they are skipped.
const COPY = {
  recursive: true,
  verbatimSymlinks: true,
  mode: constants.COPYFILE_FICLONE,
  filter: async (source: string) => {
    const stat = await lstat(source);
    return stat.isFile() || stat.isDirectory() || stat.isSymbolicLink();
  },
};

export const UNMERGED_REASON = "it has unresolved conflicts";

/** Safe error details reported when `saveWorktreeWork` keeps the folder. */
export interface WorktreeSaveError {
  code: string | number | null;
  message: string;
  reason: string | null;
}

const ERRNO_REASONS: Readonly<Record<string, string>> = {
  EACCES: "permission denied (EACCES)",
  EPERM: "permission denied (EPERM)",
  EBUSY: "file is busy (EBUSY)",
  ENAMETOOLONG: "path too long (ENAMETOOLONG)",
  ENOSPC: "disk full (ENOSPC)",
  ENOENT: "file or command not found (ENOENT)",
  ETIMEDOUT: "timed out (ETIMEDOUT)",
  ERR_CHILD_PROCESS_STDIO_MAXBUFFER: "git output exceeded buffer limit",
};

const GIT_STDERR_REASONS: readonly [RegExp, string][] = [
  [
    /missing (?:(?:blob|tree|commit|tag) )?object|bad object/iu,
    "missing Git objects",
  ],
  [
    /unable to create ['"][^'"]*\.lock['"]|cannot lock ref|could not lock|index\.lock/iu,
    "Git lock file in use",
  ],
  [/filename too long/iu, "path too long"],
  [/dubious ownership/iu, "Git safe.directory ownership error"],
  [/not a git repository/iu, "not a Git repository"],
];

function describeWorktreeSaveError(error: unknown): WorktreeSaveError {
  const fields =
    error !== null && typeof error === "object"
      ? (error as {
          code?: unknown;
          killed?: unknown;
          signal?: unknown;
          stderr?: unknown;
        })
      : {};
  const rawCode =
    typeof fields.code === "string" || typeof fields.code === "number"
      ? fields.code
      : null;
  const signal = typeof fields.signal === "string" ? fields.signal : null;
  const killed = fields.killed === true;
  const stderr =
    typeof fields.stderr === "string"
      ? fields.stderr.trim()
      : Buffer.isBuffer(fields.stderr)
        ? fields.stderr.toString("utf8").trim()
        : "";
  const rawMessage = error instanceof Error ? error.message : String(error);
  // Git's stderr can be huge (a missing-object list), so the log keeps its start.
  const message = (stderr !== "" ? stderr : rawMessage).slice(0, 2000);
  const code = rawCode ?? signal ?? (killed ? "ETIMEDOUT" : null);
  // The final check's error lists what Git still shows on its next lines.
  const tag = rawMessage.split("\n", 1)[0];

  let reason: string | null = null;
  if (tag === "Checked out elsewhere") {
    reason = "branch changed during save";
  } else if (tag === "Still changing") {
    reason = "files changed during save";
  } else if (tag === "Submodule changes") {
    reason = "a submodule has uncommitted changes";
  } else if (tag === "Unmerged changes") {
    reason = UNMERGED_REASON;
  } else if (typeof rawCode === "string") {
    reason =
      ERRNO_REASONS[rawCode] ??
      (/^[A-Z0-9_]{1,40}$/u.test(rawCode) ? rawCode : null);
  } else if (killed) {
    reason = "git timed out";
  } else if (typeof rawCode === "number") {
    reason =
      GIT_STDERR_REASONS.find(([pattern]) => pattern.test(stderr))?.[1] ??
      `git exited with code ${rawCode}`;
  } else if (signal !== null && /^[A-Z0-9_]{1,20}$/u.test(signal)) {
    reason = `git killed by ${signal}`;
  }

  return { code, message, reason };
}

/** Where a parked worktree's own ignored files wait, next to its notes. */
export const ownIgnoredDir = (notesDir: string) => `${notesDir}.ignored`;

async function git(folder: string, args: string[]): Promise<string> {
  // Big enough that a long list of ignored files is never cut off.
  // Never lazy-fetch from a promisor remote during automatic parking (#2189), nor run the folder's config hooks.
  return (
    await execGit("git", [...gitSafetyArgs(), "-C", folder, ...args], {
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
      env: await withConfigHooksOff(folder, {
        ...process.env,
        ...(process.env.LC_ALL
          ? {
              LC_CTYPE: process.env.LC_CTYPE ?? process.env.LC_ALL,
              LC_ALL: "",
            }
          : {}),
        LC_MESSAGES: "C",
        LANGUAGE: "C",
        ...GIT_NO_FETCH_ENV,
      }),
      windowsHide: true,
    })
  ).stdout;
}

/**
 * The ignored files that are the worktree's own, like a hand-made `.env`: all
 * but `private/`, what a tool rebuilds, and tagged caches. Reports the entry
 * that crossed `MAX_OWN_IGNORED_BYTES` when they are too big to keep.
 */
async function ownIgnoredFiles(
  folder: string,
): Promise<{ own: string[] } | { tooBigEntry: string }> {
  const listed = await git(folder, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
    "-z",
  ]);
  const own = listed
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.replace(/\/$/u, ""))
    .filter(
      (entry) =>
        entry !== NOTES &&
        !REBUILT.has(path.basename(entry)) &&
        !REBUILT_BESIDE.get(path.basename(entry))?.some((file) =>
          existsSync(path.join(folder, path.dirname(entry), file)),
        ) &&
        !existsSync(path.join(folder, entry, CACHE_TAG)),
    );
  let bytes = 0;
  for (const entry of own) {
    const pending = [path.join(folder, entry)];
    for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
      const stat = await lstat(file);
      if (stat.isDirectory()) {
        const inside = file;
        pending.push(
          ...(await readdir(inside)).map((name) => path.join(inside, name)),
        );
      } else if ((bytes += stat.size) > MAX_OWN_IGNORED_BYTES)
        return { tooBigEntry: entry };
    }
  }
  return { own };
}

/**
 * Commits unfinished work to the worktree's branch and copies its ignored
 * `private/` notes to `notesDir`, and its other own ignored files next to it.
 * Returns that branch, or null when the folder must stay. A detached HEAD,
 * or a branch another worktree has checked out, moves onto `detachedBranch`,
 * which must be unique to this worktree: rebuilding on a branch removes any
 * clean worktree holding it.
 * `onMassDeletion` hears how many tracked files are gone when that keeps it.
 * Own ignored files too big to keep are dropped, or, with `onIgnoredTooBig`,
 * keep the folder and it hears which entry crossed the limit (#3706).
 * `onError` hears any caught failure that kept the folder (#4087).
 */
export async function saveWorktreeWork(
  folder: string,
  notesDir: string,
  detachedBranch: string,
  onMassDeletion?: (deletedFiles: number) => void,
  onIgnoredTooBig?: (entry: string) => void,
  onError?: (error: WorktreeSaveError) => void,
): Promise<string | null> {
  let saved: { branch: string; commit: string; parent: string } | null = null;
  try {
    // Another checkout can take the folder over meanwhile, so each step first
    // checks it still has this branch at this commit, and the save moves
    // only this branch, only from this commit (#3442).
    const checked = await checkedOut(folder);
    const [tip, ref] = checked.split("\n");
    let branch = ref.startsWith("refs/heads/") ? ref.slice(11) : "";
    const still = async (expected: string) => {
      if ((await checkedOut(folder)) !== expected)
        throw new Error("Checked out elsewhere");
    };
    // Refuse to park a partial clone or sparse checkout whose HEAD or index
    // objects are missing locally, before touching notes, HEAD, or the index (#2189).
    await git(folder, CHECK_OBJECTS);
    // A folder that must keep them stays too when they can't be listed.
    const ignored = await ownIgnoredFiles(folder).catch((error: unknown) => {
      if (onIgnoredTooBig !== undefined) throw error;
      return null;
    });
    if (ignored !== null && "tooBigEntry" in ignored) {
      if (onIgnoredTooBig !== undefined) {
        onIgnoredTooBig(ignored.tooBigEntry);
        return null;
      }
    }
    const own = ignored !== null && "own" in ignored ? ignored.own : null;
    const status = await git(folder, STATUS);
    if (UNMERGED.test(status)) throw new Error("Unmerged changes");
    const deleted = status
      .split(/\r?\n/u)
      .filter((line) => line.slice(0, 2).includes("D")).length;
    if (deleted > MASS_DELETION_FILES) {
      onMassDeletion?.(deleted);
      return null;
    }
    // Copies first: if one fails, nothing was committed yet.
    await backUpNotes(folder, notesDir, own);
    // A branch another worktree also has checked out would move under that
    // worktree too, so the work goes to the unique branch instead (#2415).
    const holders = (await git(folder, ["worktree", "list", "--porcelain"]))
      .split(/\r?\n/u)
      .filter((line) => line === `branch ${ref}`).length;
    if (branch === "" || holders > 1) {
      branch = detachedBranch;
      await git(folder, ["branch", "-f", branch, tip]);
      await still(checked);
      await git(folder, ["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
    }
    const on = `${tip}\nrefs/heads/${branch}`;
    if (status !== "") {
      const busy = await operationUnderWay(folder);
      await still(on);
      // A merge may have started since the first look.
      if (UNMERGED.test(await git(folder, STATUS)))
        throw new Error("Unmerged changes");
      await git(folder, ["add", "-A"]);
      // `git commit` finishes an operation under way, as it always did.
      if (busy) {
        await still(on);
        await git(folder, [
          ...AS_CLOUDROOM,
          "commit",
          "--no-verify",
          "-q",
          "-m",
          SAVE_MESSAGE,
        ]);
        const [commit, parent] = (
          await git(folder, ["rev-parse", "HEAD", "HEAD^"])
        )
          .trim()
          .split(/\r?\n/u);
        saved = { branch, commit, parent };
      } else {
        const tree = (await git(folder, ["write-tree"])).trim();
        await still(on);
        const commit = (
          await git(folder, [
            ...AS_CLOUDROOM,
            "commit-tree",
            tree,
            "-p",
            tip,
            "-m",
            SAVE_MESSAGE,
          ])
        ).trim();
        await git(folder, [
          "update-ref",
          "-m",
          `commit: ${SAVE_MESSAGE}`,
          `refs/heads/${branch}`,
          commit,
          tip,
        ]);
        saved = { branch, commit, parent: tip };
      }
    }
    await still(`${saved?.commit ?? tip}\nrefs/heads/${branch}`);
    // `status.showStash` adds `# stash N` to v2, even in a clean worktree.
    const left = await git(folder, [
      "-c",
      "status.showStash=false",
      ...STATUS,
      "--porcelain=v2",
    ]);
    if (left !== "") {
      // Git can't commit a submodule's own changes (`S.M.`, `S..U`) here, so
      // they keep the folder though nothing changed during the save (#4087).
      const submodules = left
        .split(/\r?\n/u)
        .filter(Boolean)
        .every((line) => /^1 \.M S\.[M.][U.] /u.test(line));
      throw new Error(
        `${submodules ? "Submodule changes" : "Still changing"}\n${left}`,
      );
    }
    return branch;
  } catch (error) {
    // The folder stays, so only this save's commit is undone. Earlier copies
    // may belong to a cut-off removal, so they stay too.
    if (saved !== null)
      await uncommit(folder, saved.branch, saved.commit, saved.parent).catch(
        () => undefined,
      );
    onError?.(describeWorktreeSaveError(error));
    return null;
  }
}

/** Whether `folder` has unmerged paths; false when Git can't tell (#5194). */
export async function hasUnmergedPaths(folder: string): Promise<boolean> {
  return UNMERGED.test(await git(folder, STATUS).catch(() => ""));
}

/** Whether a merge, rebase, cherry-pick or revert is under way in `folder`. */
async function operationUnderWay(folder: string): Promise<boolean> {
  let busy = (
    await git(folder, [
      "rev-parse",
      ...UNDER_WAY.flatMap((name) => ["--git-path", name]),
    ])
  )
    .split(/\r?\n/u)
    .some((file) => file !== "" && existsSync(path.resolve(folder, file)));
  for (const name of UNDER_WAY_REFS) busy ||= await hasRef(folder, name);
  return busy;
}

/**
 * Whether `folder` holds work Git hasn't committed: changes, untracked files,
 * or an operation under way. True when Git can't tell; false with no folder.
 */
export async function worktreeHasWork(folder: string): Promise<boolean> {
  if (!existsSync(folder)) return false;
  try {
    return (
      (await git(folder, STATUS)) !== "" || (await operationUnderWay(folder))
    );
  } catch {
    return true;
  }
}

/** Whether root ref `name` exists; never a branch or tag of that name. */
async function hasRef(folder: string, name: string): Promise<boolean> {
  try {
    await git(folder, ["show-ref", "--verify", "--quiet", name]);
    return true;
  } catch (error) {
    // Exit 1 is "no such ref". Any other failure keeps the folder.
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

/** HEAD's commit, then its branch ref, or `HEAD` when detached. */
async function checkedOut(folder: string): Promise<string> {
  return (
    await git(folder, ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"])
  )
    .trim()
    .replace(/\r\n/gu, "\n");
}

/**
 * Undoes the save `commit` like `reset HEAD~1`, only while the folder still
 * has `branch` checked out at it. A folder checked out elsewhere since keeps
 * its branch and index, and the save keeps its work. If Git fails, the save
 * stays whole, as a failed `reset` leaves it (#3442).
 */
async function uncommit(
  folder: string,
  branch: string,
  commit: string,
  parent: string,
): Promise<void> {
  const ref = `refs/heads/${branch}`;
  if ((await checkedOut(folder)) !== `${commit}\n${ref}`) return;
  await git(folder, [
    "update-ref",
    "-m",
    "reset: moving to HEAD~1",
    ref,
    parent,
    commit,
  ]);
  try {
    if ((await checkedOut(folder)) !== `${parent}\n${ref}`)
      throw new Error("Checked out elsewhere");
    await git(folder, ["reset", "-q"]);
  } catch (error) {
    await git(folder, ["update-ref", ref, commit, parent]);
    throw error;
  }
}

/**
 * Undoes `saveWorktreeWork` in a whole folder that stays: its work is
 * uncommitted again and the copies are deleted. Nothing is copied back over
 * the folder. Never for a half-removed folder: its copies are the only ones.
 * Only a save on `branch`, the one it returned, is undone (#3442).
 */
export async function undoWorktreeSave(
  folder: string,
  notesDir: string,
  branch: string | null,
): Promise<void> {
  if (branch !== null) {
    const [subject, commit, parents] = (
      await git(folder, [
        "log",
        "-1",
        "--format=%s%n%H%n%P",
        `refs/heads/${branch}`,
        "--",
      ])
    ).split(/\r?\n/u);
    if (subject === SAVE_MESSAGE)
      await uncommit(folder, branch, commit, parents.split(" ")[0]);
  }
  for (const dir of [notesDir, ownIgnoredDir(notesDir)])
    await rm(dir, { recursive: true, force: true });
}

/** `own` replaces the kept ignored files: null keeps none, undefined leaves the earlier ones. */
async function backUpNotes(
  folder: string,
  notesDir: string,
  own?: string[] | null,
): Promise<void> {
  if (existsSync(path.join(folder, NOTES)))
    await cp(path.join(folder, NOTES), notesDir, COPY);
  if (own === undefined) return;
  const kept = ownIgnoredDir(notesDir);
  await rm(kept, { recursive: true, force: true });
  for (const entry of own ?? [])
    await cp(path.join(folder, entry), path.join(kept, entry), COPY);
}

/** Records the saved HEAD in `marker` before the folder's removal starts. */
export async function markRemovalStarted(
  folder: string,
  marker: string,
): Promise<void> {
  const head = (await git(folder, ["rev-parse", "HEAD"])).trim();
  await mkdir(path.dirname(marker), { recursive: true });
  await writeFile(marker, head);
}

/**
 * The saved branch when a cut-off removal is retried: HEAD is still the one
 * `marker` holds and the only changes are tracked files the removal deleted,
 * so saving again would only commit those deletions (#1068). The ignored
 * notes may still have changed, so they are backed up again. Otherwise null.
 */
export async function savedBeforeRemoval(
  folder: string,
  marker: string,
  notesDir: string,
): Promise<string | null> {
  try {
    const saved = (await readFile(marker, "utf8")).trim();
    const status = (await git(folder, STATUS)).split(/\r?\n/u);
    if (status.some((line) => line !== "" && !line.startsWith(" D")))
      return null;
    if ((await git(folder, ["rev-parse", "HEAD"])).trim() !== saved)
      return null;
    const branch = (await git(folder, ["branch", "--show-current"])).trim();
    if (branch === "") return null;
    await backUpNotes(folder, notesDir);
    return branch;
  } catch {
    return null;
  }
}

/** Copies `from` onto `to`, replacing whatever is in the way: the saved copy wins. */
async function copyOver(from: string, to: string): Promise<void> {
  if (!(await lstat(from)).isDirectory()) {
    await rm(to, { recursive: true, force: true });
    await cp(from, to, COPY);
    return;
  }
  const there = await lstat(to).catch(() => null);
  if (there !== null && !there.isDirectory()) await rm(to, { force: true });
  await mkdir(to, { recursive: true });
  for (const name of await readdir(from))
    await copyOver(path.join(from, name), path.join(to, name));
}

/** Undoes `saveWorktreeWork` in the rebuilt folder: the work is uncommitted again and the saved notes and ignored files replace any copies the rebuild made. */
export async function restoreWorktreeWork(
  folder: string,
  notesDir: string,
): Promise<void> {
  if ((await git(folder, ["log", "-1", "--format=%s"])).trim() === SAVE_MESSAGE)
    await git(folder, ["reset", "-q", "HEAD~1"]);
  for (const [saved, target] of [
    [notesDir, path.join(folder, NOTES)],
    [ownIgnoredDir(notesDir), folder],
  ] as const) {
    if (!existsSync(saved)) continue;
    await copyOver(saved, target);
    await rm(saved, { recursive: true, force: true });
  }
}
