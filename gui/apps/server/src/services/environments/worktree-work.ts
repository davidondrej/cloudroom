import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  GIT_NO_FETCH_ENV,
  gitSafetyArgs,
  repoConfigSafety,
} from "@cloudroom/host-workspace";
import {
  copyWithoutLinks,
  measureBytesWithoutLinks,
  readWithoutLinks,
  removeWithoutLinks,
  type CopySkipReason,
  type CopyWithoutLinksResult,
} from "@cloudroom/process-utils";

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
  "--ignore-submodules=dirty",
];
const MAX_SUBMODULE_DEPTH = 32;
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
// Sockets, FIFOs, and device nodes cannot be copied and are skipped on backup/restore.
const SKIP_ALLOWED_ON_COPY = new Set<CopySkipReason>(["not_a_file"]);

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
  } else if (tag === "Custom filters") {
    reason = "repository uses custom Git filters";
  } else if (tag === "Untrusted submodule config") {
    reason = "repository has unsupported submodule config";
  } else if (tag === "Invalid submodule path") {
    reason = "a submodule path could not be read";
  } else if (tag === "Unsafe link") {
    reason = "a file or folder in the worktree could not be safely copied";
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

function baseGitEnv(extraEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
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
    ...extraEnv,
  };
}

async function safeGitEnv(
  folder: string,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<{ env: NodeJS.ProcessEnv; filtersOff: boolean }> {
  return repoConfigSafety(folder, { env: baseGitEnv(extraEnv) });
}

function runGitFile(
  folder: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  options?: { input?: string; encoding: "buffer" },
): Promise<Buffer>;
function runGitFile(
  folder: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  options?: { input?: string; encoding?: "utf8" },
): Promise<string>;
function runGitFile(
  folder: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  options?: { input?: string; encoding?: "utf8" | "buffer" },
): Promise<string | Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      [...gitSafetyArgs(), "-C", folder, ...args],
      {
        encoding: options?.encoding ?? "utf8",
        env,
        maxBuffer: 64 * 1024 * 1024,
        timeout: 60_000,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const failure = error as Error & {
            stdout?: string | Buffer;
            stderr?: string | Buffer;
          };
          failure.stdout = stdout;
          failure.stderr = stderr;
          reject(failure);
        } else {
          resolve(stdout);
        }
      },
    );
    if (options?.input !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(options.input);
    } else {
      child.stdin?.end();
    }
  });
}

async function git(
  folder: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; input?: string },
): Promise<string> {
  // Big enough that a long list of ignored files is never cut off.
  // Never lazy-fetch from a promisor remote during automatic parking (#2189),
  // nor run programs or config hooks named by the checkout's own Git config.
  const { env } = await safeGitEnv(folder, options?.env);
  return runGitFile(folder, args, env, {
    ...(options?.input !== undefined ? { input: options.input } : {}),
  });
}

async function gitBytes(
  folder: string,
  args: string[],
  extraEnv?: NodeJS.ProcessEnv,
): Promise<Buffer> {
  const { env } = await safeGitEnv(folder, extraEnv);
  return runGitFile(folder, args, env, { encoding: "buffer" });
}

async function gitlinkPaths(
  folder: string,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<string[]> {
  const listed = await gitBytes(
    folder,
    ["ls-files", "-s", "-z", "--full-name", "--", ":/"],
    extraEnv,
  );
  const paths = new Set<string>();
  const gitlink = Buffer.from("160000 ");
  for (let start = 0; start < listed.length; ) {
    const end = listed.indexOf(0, start);
    if (end < 0) throw new Error("Invalid submodule path");
    const entry = listed.subarray(start, end);
    start = end + 1;
    if (!entry.subarray(0, gitlink.length).equals(gitlink)) continue;
    const tab = entry.indexOf("\t");
    const rel = entry.subarray(tab + 1);
    // Lossy decoding would check a different directory and miss unsaved edits.
    if (tab < 0 || !rel.length || !isUtf8(rel)) {
      throw new Error("Invalid submodule path");
    }
    paths.add(rel.toString("utf8"));
  }
  return [...paths];
}

function missingOnly(error: NodeJS.ErrnoException): null {
  if (error.code === "ENOENT") return null;
  throw error;
}

async function resolveInitializedGitlink(
  realRoot: string,
  rel: string,
): Promise<string | null> {
  const subPath = path.join(realRoot, rel);
  const subStat = await lstat(subPath).catch(missingOnly);
  if (subStat === null || !subStat.isDirectory()) return null;

  const realSub = await realpath(subPath);
  const relReal = path.relative(realRoot, realSub);
  if (relReal === "" || relReal.startsWith("..") || path.isAbsolute(relReal)) {
    throw new Error("Submodule path escapes worktree");
  }

  // An uninitialized submodule directory has no `.git` entry and no worktree.
  const dotGit = await lstat(path.join(realSub, ".git")).catch(missingOnly);
  return dotGit === null ? null : realSub;
}

/**
 * Checks submodules and nested gitlinks for uncommitted work by inspecting each
 * one under its own `repoConfigSafety` with `GIT_CEILING_DIRECTORIES`, instead
 * of letting outer `git status` spawn an unguarded child Git inside them.
 */
async function hasDirtySubmodule(
  folder: string,
  visited = new Set<string>(),
  depth = 0,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<boolean> {
  const realRoot = await realpath(folder);
  if (visited.has(realRoot)) return false;
  visited.add(realRoot);

  const subs = await gitlinkPaths(realRoot, extraEnv);
  if (subs.length === 0) return false;
  if (depth >= MAX_SUBMODULE_DEPTH) {
    throw new Error("Submodule nesting limit exceeded");
  }

  for (const rel of subs) {
    const realSub = await resolveInitializedGitlink(realRoot, rel);
    if (realSub === null) continue;

    // Prevent Git from walking back up to the parent repo on an empty/broken `sub/.git`.
    const subEnv: NodeJS.ProcessEnv = {
      GIT_CEILING_DIRECTORIES: path.dirname(realSub),
    };
    const { filtersOff } = await safeGitEnv(realSub, subEnv);
    if (filtersOff) return true;
    const subStatus = await git(realSub, STATUS, { env: subEnv });
    if (subStatus !== "") return true;
    if (await operationUnderWay(realSub, subEnv)) return true;
    if (await hasDirtySubmodule(realSub, visited, depth + 1, subEnv)) {
      return true;
    }
  }
  return false;
}

/**
 * Stages working-tree changes without letting `git add -A` spawn an unguarded
 * child Git inside initialized gitlinks, then updates those gitlinks directly.
 */
async function stageAll(folder: string): Promise<void> {
  const realRoot = await realpath(folder);
  const subs = await gitlinkPaths(realRoot);
  const initializedSubs: string[] = [];
  for (const sub of subs) {
    if ((await resolveInitializedGitlink(realRoot, sub)) !== null) {
      initializedSubs.push(sub);
    }
  }
  if (initializedSubs.length === 0) {
    await git(folder, ["add", "-A"]);
    return;
  }
  const pathspecs =
    [":/", ...initializedSubs.map((sub) => `:(top,exclude,literal)${sub}`)].join(
      "\0",
    ) + "\0";
  await git(
    folder,
    ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
    { input: pathspecs },
  );
  await git(
    folder,
    [
      "update-index",
      "--add",
      "--remove",
      "--ignore-skip-worktree-entries",
      "-z",
      "--stdin",
    ],
    { input: `${initializedSubs.join("\0")}\0` },
  );
}

function parseSubmoduleIgnoreNames(listing: Buffer): string[] {
  const prefix = "submodule.";
  const suffix = ".ignore";
  const names = new Set<string>();
  for (let start = 0; start < listing.length; ) {
    const end = listing.indexOf(0, start);
    const entry = listing.subarray(start, end < 0 ? listing.length : end);
    start = end < 0 ? listing.length : end + 1;
    if (entry.length === 0) continue;
    const split = entry.indexOf(0x0a);
    const keyBytes = split < 0 ? entry : entry.subarray(0, split);
    const key = keyBytes.toString("utf8");
    if (
      !key.startsWith(prefix) ||
      !key.endsWith(suffix) ||
      keyBytes.length < prefix.length + suffix.length
    ) {
      continue;
    }
    const nameBytes = keyBytes.subarray(
      prefix.length,
      keyBytes.length - suffix.length,
    );
    const name = nameBytes.toString("utf8");
    if (
      /[\0\r\n=]/u.test(name) ||
      !Buffer.from(name, "utf8").equals(nameBytes)
    ) {
      throw new Error("Untrusted submodule config");
    }
    names.add(name);
  }
  return [...names];
}

async function resolveRootRefOid(
  folder: string,
  name: string,
): Promise<string | null> {
  if (await hasRef(folder, name)) {
    const oid = (
      await git(folder, ["show-ref", "--verify", "--hash", name])
    ).trim();
    if (/^[0-9a-f]{40,64}$/iu.test(oid)) return oid;
    throw new Error("Untrusted submodule config");
  }
  const refPath = (await git(folder, ["rev-parse", "--git-path", name])).trim();
  if (refPath === "") return null;
  const fullPath = path.resolve(folder, refPath);
  const stat = await lstat(fullPath).catch(missingOnly);
  if (stat === null) return null;
  if (!stat.isFile()) throw new Error("Untrusted submodule config");
  const oid = (await readFile(fullPath, "utf8")).trim();
  if (!/^[0-9a-f]{40,64}$/iu.test(oid)) {
    throw new Error("Untrusted submodule config");
  }
  return oid;
}

/**
 * Overrides `diff.ignoreSubmodules` and every `submodule.<name>.ignore` from
 * config or `.gitmodules` (worktree, index, `HEAD`, and `MERGE_AUTOSTASH`) so
 * `git commit` (including empty commits and `MERGE_AUTOSTASH` stash-apply
 * status output) never spawns a child Git inside a submodule.
 */
async function submoduleIgnoreArgs(folder: string): Promise<string[]> {
  const names = new Set<string>();
  const collect = (listing: Buffer) => {
    for (const name of parseSubmoduleIgnoreNames(listing)) names.add(name);
  };
  collect(await gitBytes(folder, ["config", "--list", "--includes", "-z"]));

  const gmPath = path.join(folder, ".gitmodules");
  const gmStat = await lstat(gmPath).catch(missingOnly);
  if (gmStat !== null) {
    if (!gmStat.isFile()) throw new Error("Untrusted submodule config");
    collect(
      await gitBytes(folder, [
        "config",
        "--no-includes",
        "--file",
        gmPath,
        "--list",
        "-z",
      ]),
    );
  }

  const blobOids = new Set<string>();
  const indexed = await git(folder, ["ls-files", "-s", "-z", "--", ".gitmodules"]);
  for (const entry of indexed.split("\0")) {
    if (entry === "") continue;
    const match = /^(100644|100755) ([0-9a-f]{40,64}) \d+\t\.gitmodules$/iu.exec(
      entry,
    );
    if (!match) throw new Error("Untrusted submodule config");
    blobOids.add(match[2]!);
  }

  const treeishes = ["HEAD"];
  const autostashOid = await resolveRootRefOid(folder, "MERGE_AUTOSTASH");
  if (autostashOid !== null) {
    treeishes.push(autostashOid);
    const parents = (
      await git(folder, ["show", "-s", "--format=%P", autostashOid])
    )
      .trim()
      .split(/\s+/u)
      .filter(Boolean);
    treeishes.push(...parents);
  }

  for (const treeish of treeishes) {
    const listed = await git(folder, [
      "ls-tree",
      "-z",
      treeish,
      "--",
      ".gitmodules",
    ]);
    for (const entry of listed.split("\0")) {
      if (entry === "") continue;
      const match =
        /^(100644|100755) blob ([0-9a-f]{40,64})\t\.gitmodules$/iu.exec(entry);
      if (!match) throw new Error("Untrusted submodule config");
      blobOids.add(match[2]!);
    }
  }

  for (const oid of blobOids) {
    collect(
      await gitBytes(folder, [
        "config",
        "--no-includes",
        "--blob",
        oid,
        "--list",
        "-z",
      ]),
    );
  }

  return [
    "-c",
    "diff.ignoreSubmodules=dirty",
    ...[...names].flatMap((name) => ["-c", `submodule.${name}.ignore=dirty`]),
  ];
}

/**
 * The ignored files that are the worktree's own, like a hand-made `.env`: all
 * but `private/`, what a tool rebuilds, and tagged caches. Reports the entry
 * that crossed `MAX_OWN_IGNORED_BYTES` when they are too big to keep.
 */
async function ownIgnoredFiles(
  realFolder: string,
): Promise<{ own: string[] } | { tooBigEntry: string }> {
  const listed = await git(realFolder, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
    "-z",
  ]);
  const candidates = listed
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.replace(/\/$/u, ""))
    .filter(
      (entry) => entry !== NOTES && !REBUILT.has(path.basename(entry)),
    );
  const isMarkerFile = async (relative: string): Promise<boolean> =>
    (await readWithoutLinks(realFolder, relative, 0)) !== null;
  const own: string[] = [];
  for (const entry of candidates) {
    const beside = REBUILT_BESIDE.get(path.basename(entry));
    let skip = false;
    if (beside !== undefined) {
      for (const file of beside) {
        if (await isMarkerFile(path.join(path.dirname(entry), file))) {
          skip = true;
          break;
        }
      }
    }
    if (!skip && !(await isMarkerFile(path.join(entry, CACHE_TAG)))) {
      own.push(entry);
    }
  }
  let bytes = 0;
  for (const entry of own) {
    const measured = await measureBytesWithoutLinks(
      realFolder,
      entry,
      MAX_OWN_IGNORED_BYTES - bytes,
    );
    if (measured.kind === "too_big") return { tooBigEntry: entry };
    if (measured.kind !== "size") {
      throw new Error(`Unsafe link\n${entry} (${measured.kind})`);
    }
    bytes += measured.bytes;
    if (bytes > MAX_OWN_IGNORED_BYTES) return { tooBigEntry: entry };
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
    // Refuse to park when repo-local custom filters (e.g. git-crypt or an
    // untrusted clean filter) had to be disabled, so files are never committed
    // unfiltered or without running the user's filter (#3721).
    if ((await safeGitEnv(folder)).filtersOff) {
      throw new Error("Custom filters");
    }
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
    const realFolder = await realpath(folder);
    // A folder that must keep them stays too when they can't be listed.
    const ignored = await ownIgnoredFiles(realFolder).catch((error: unknown) => {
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
    if (await hasDirtySubmodule(folder)) {
      throw new Error("Submodule changes");
    }
    // Copies first: if one fails, nothing was committed yet.
    await backUpNotes(realFolder, notesDir, own);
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
      await stageAll(folder);
      // `git commit` finishes an operation under way, as it always did.
      if (busy) {
        const ignoreSubmodules = await submoduleIgnoreArgs(folder);
        await still(on);
        await git(folder, [
          ...AS_CLOUDROOM,
          ...ignoreSubmodules,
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
    if (await hasDirtySubmodule(folder)) {
      throw new Error("Submodule changes");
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
async function operationUnderWay(
  folder: string,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<boolean> {
  const opts = extraEnv ? { env: extraEnv } : undefined;
  let busy = (
    await git(
      folder,
      ["rev-parse", ...UNDER_WAY.flatMap((name) => ["--git-path", name])],
      opts,
    )
  )
    .split(/\r?\n/u)
    .some((file) => file !== "" && existsSync(path.resolve(folder, file)));
  for (const name of UNDER_WAY_REFS)
    busy ||= await hasRef(folder, name, extraEnv);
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
      (await safeGitEnv(folder)).filtersOff ||
      (await git(folder, STATUS)) !== "" ||
      (await operationUnderWay(folder)) ||
      (await hasDirtySubmodule(folder))
    );
  } catch {
    return true;
  }
}

/** Whether root ref `name` exists; never a branch or tag of that name. */
async function hasRef(
  folder: string,
  name: string,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<boolean> {
  try {
    await git(
      folder,
      ["show-ref", "--verify", "--quiet", name],
      extraEnv ? { env: extraEnv } : undefined,
    );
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

function assertBackupCopied(
  result: CopyWithoutLinksResult,
  label: string,
): void {
  const disallowed = result.skipped.find(
    (entry) => !SKIP_ALLOWED_ON_COPY.has(entry.reason),
  );
  if (disallowed !== undefined) {
    throw new Error(
      `Unsafe link\n${label}: ${disallowed.path} (${disallowed.reason})`,
    );
  }
}

/** `own` replaces the kept ignored files: null keeps none, undefined leaves the earlier ones. */
async function backUpNotes(
  realFolder: string,
  notesDir: string,
  own?: string[] | null,
): Promise<void> {
  const resolvedNotes = path.resolve(notesDir);
  const notesParent = path.dirname(resolvedNotes);
  const notesName = path.basename(resolvedNotes);
  await mkdir(notesParent, { recursive: true, mode: 0o700 });
  const notesRoot = await realpath(notesParent);
  const notesTarget = path.join(notesRoot, notesName);
  const hadNotes = (await lstat(notesTarget).catch(missingOnly)) !== null;

  try {
    const notesResult = await copyWithoutLinks({
      sourceRoot: realFolder,
      sourcePath: NOTES,
      targetRoot: notesRoot,
      targetPath: notesName,
      mode: "mirror",
    });
    const missingTopLevelNotes =
      notesResult.copied.length === 0 &&
      notesResult.skipped.length === 1 &&
      notesResult.skipped[0]?.path === NOTES &&
      notesResult.skipped[0]?.reason === "missing";
    if (!missingTopLevelNotes) {
      assertBackupCopied(notesResult, NOTES);
    }
  } catch (error) {
    if (!hadNotes) {
      await rm(notesTarget, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
    throw error;
  }

  if (own === undefined) return;
  const kept = path.join(notesRoot, path.basename(ownIgnoredDir(resolvedNotes)));
  await rm(kept, { recursive: true, force: true });
  const entries = own ?? [];
  if (entries.length === 0) return;

  await mkdir(kept, { mode: 0o700 });
  try {
    for (const entry of entries) {
      const result = await copyWithoutLinks({
        sourceRoot: realFolder,
        sourcePath: entry,
        targetRoot: kept,
        targetPath: entry,
        mode: "mirror",
      });
      assertBackupCopied(result, entry);
    }
  } catch (error) {
    await rm(kept, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/** Records the saved HEAD in `marker` before the folder's removal starts. */
export async function markRemovalStarted(
  folder: string,
  marker: string,
): Promise<void> {
  const head = (await git(folder, ["rev-parse", "HEAD"])).trim();
  await mkdir(path.dirname(marker), { recursive: true, mode: 0o700 });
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
    if ((await safeGitEnv(folder)).filtersOff) return null;
    const saved = (await readFile(marker, "utf8")).trim();
    const status = (await git(folder, STATUS)).split(/\r?\n/u);
    if (status.some((line) => line !== "" && !line.startsWith(" D")))
      return null;
    if (await hasDirtySubmodule(folder)) return null;
    if ((await git(folder, ["rev-parse", "HEAD"])).trim() !== saved)
      return null;
    const branch = (await git(folder, ["branch", "--show-current"])).trim();
    if (branch === "") return null;
    const realFolder = await realpath(folder);
    await backUpNotes(realFolder, notesDir);
    return branch;
  } catch {
    return null;
  }
}

/** Copies `sourcePath` below `sourceRoot` onto `targetPath` below `targetRoot` without following links.
 *  Replaces file-vs-folder conflicts in the target using `removeWithoutLinks` so the saved copy wins. */
async function restoreEntry(
  sourceRoot: string,
  sourcePath: string,
  targetRoot: string,
  targetPath: string,
): Promise<void> {
  const first = await copyWithoutLinks({
    sourceRoot,
    sourcePath,
    targetRoot,
    targetPath,
    mode: "mirror",
  });
  const conflicts: { sourcePath: string; targetPath: string }[] = [];
  for (const skip of first.skipped) {
    if (SKIP_ALLOWED_ON_COPY.has(skip.reason)) continue;
    if (skip.reason !== "exists") {
      throw new Error(`Unsafe link\nrestore: ${skip.path} (${skip.reason})`);
    }
    const sub = path.posix.relative(sourcePath, skip.path);
    if (sub === ".." || sub.startsWith("../") || path.posix.isAbsolute(sub)) {
      throw new Error(`Unsafe link\nrestore: ${skip.path} (outside)`);
    }
    conflicts.push({
      sourcePath: skip.path,
      targetPath: sub === "" ? targetPath : path.posix.join(targetPath, sub),
    });
  }
  for (const item of conflicts) {
    const removed = await removeWithoutLinks(targetRoot, item.targetPath);
    if (removed !== "removed" && removed !== "missing") {
      throw new Error(
        `Unsafe link\nrestore remove: ${item.targetPath} (${removed})`,
      );
    }
    const retry = await copyWithoutLinks({
      sourceRoot,
      sourcePath: item.sourcePath,
      targetRoot,
      targetPath: item.targetPath,
      mode: "mirror",
    });
    const bad = retry.skipped.find(
      (entry) => !SKIP_ALLOWED_ON_COPY.has(entry.reason),
    );
    if (bad !== undefined) {
      throw new Error(`Unsafe link\nrestore: ${bad.path} (${bad.reason})`);
    }
  }
}

/** Undoes `saveWorktreeWork` in the rebuilt folder: the work is uncommitted again and the saved notes and ignored files replace any copies the rebuild made. */
export async function restoreWorktreeWork(
  folder: string,
  notesDir: string,
): Promise<void> {
  const realFolder = await realpath(folder);
  if ((await git(realFolder, ["log", "-1", "--format=%s"])).trim() === SAVE_MESSAGE)
    await git(realFolder, ["reset", "-q", "HEAD~1"]);

  const resolvedNotes = path.resolve(notesDir);
  const notesParent = path.dirname(resolvedNotes);
  const notesName = path.basename(resolvedNotes);
  const notesStat = await lstat(resolvedNotes).catch(missingOnly);
  if (notesStat !== null) {
    const notesRoot = await realpath(notesParent);
    await restoreEntry(notesRoot, notesName, realFolder, NOTES);
    await rm(path.join(notesRoot, notesName), { recursive: true, force: true });
  }

  const keptPath = ownIgnoredDir(resolvedNotes);
  const keptStat = await lstat(keptPath).catch(missingOnly);
  if (keptStat !== null) {
    if (!keptStat.isDirectory()) {
      throw new Error(`Unsafe link\nrestore: ${keptPath} (not_a_folder)`);
    }
    const keptRoot = await realpath(keptPath);
    for (const name of await readdir(keptRoot)) {
      await restoreEntry(keptRoot, name, realFolder, name);
    }
    await rm(keptRoot, { recursive: true, force: true });
  }
}
