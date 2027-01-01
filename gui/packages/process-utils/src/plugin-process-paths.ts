import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpath as resolveLinks,
  realpathSync,
} from "node:fs";
import { mkdir, mkdtemp, realpath, stat } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function safePluginSegment(pluginId: string): string {
  return encodeURIComponent(pluginId);
}

export async function ensurePluginProcessDataDir(args: {
  daemonDataDir: string;
  pluginId: string;
  kind: "host-data" | "bridge-data";
}): Promise<string> {
  const directory = join(
    args.daemonDataDir,
    "plugins",
    safePluginSegment(args.pluginId),
    args.kind,
  );
  await mkdir(directory, { recursive: true });
  return directory;
}

const privateGroups = new Map<number, Promise<boolean>>();

// A user private group (the default on Fedora, RHEL and Ubuntu, which makes
// new folders 0775): named after this account, with no other members.
function isPrivateGroup(gid: number): Promise<boolean> {
  let result = privateGroups.get(gid);
  if (result === undefined) {
    result = execFileAsync("getent", ["group", String(gid)], { timeout: 5_000 })
      .then(({ stdout }) => {
        const [name, , , members = ""] = stdout.trim().split(":");
        const me = userInfo().username;
        return name === me && members.split(",").every((m) => !m || m === me);
      })
      .catch(() => false);
    privateGroups.set(gid, result);
  }
  return result;
}

// True when an account other than this one and root could replace `path` or a
// folder above it. Two cases are safe: a folder writable by this account's
// private group, and a root-owned sticky folder like /tmp, where others cannot
// rename or delete what this account owns.
async function othersCanChange(path: string): Promise<boolean> {
  const uid = process.getuid?.();
  for (let folder = path; ; folder = dirname(folder)) {
    const info = await stat(folder);
    if (info.uid !== uid && info.uid !== 0) return true;
    const sticky = info.uid === 0 && (info.mode & 0o1000) !== 0;
    if ((info.mode & 0o002) !== 0 && !sticky) return true;
    if (
      (info.mode & 0o020) !== 0 &&
      !sticky &&
      !(await isPrivateGroup(info.gid))
    ) {
      return true;
    }
    if (dirname(folder) === folder) return false;
  }
}

// `name` (`.cloudroom-tmp`, `environment-hooks`) in a data folder, given at its
// real path, made unless `create` is false. Synchronous, so ensureDataTempDir's
// callers can make their folder and start in one step.
function ownPrivateDir(realDataDir: string, name: string, create = true): string {
  const base = join(realDataDir, name);
  if (process.platform === "win32") {
    // Windows has no owner or mode bits to check. The data folder is in the
    // user's profile, which only this account and administrators can write.
    if (create) mkdirSync(base, { recursive: true });
    if (!lstatSync(base).isDirectory()) {
      throw new Error(`${base} must be a folder`);
    }
    return base;
  }
  // It must be a real, owner-only folder this account owns.
  try {
    if (create) mkdirSync(base, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const info = lstatSync(base);
  if (!info.isDirectory() || info.uid !== process.getuid?.()) {
    throw new Error(`${base} must be a folder owned by this account`);
  }
  if ((info.mode & 0o077) !== 0) chmodSync(base, 0o700);
  return base;
}

// Plugin processes can run for days, and keep running or loading the files in
// their temp folder: the Codex Command Guard, Pi's extension. Nothing less
// trusted than Cloudroom may write that folder, so it is
// never the OS temp folder. Other accounts can write Linux's /tmp. Code that
// runs as this account in a sandbox can write the account's own temp folder:
// macOS Read-only Mac commands may write /tmp/cloudroom.* (all of
// /private/var/folders and /private/tmp before #1933), and Codex's
// workspace-write sandbox may write $TMPDIR (%TEMP% on Windows). They
// cannot write Cloudroom's data folder, so the folder goes in `.cloudroom-tmp`
// under the plugin's data folder. Its real path is returned, so no symlink in
// it can be swapped.
export const DATA_TEMP_DIR_NAME = ".cloudroom-tmp";

async function privateDataTempDir(dataDir: string): Promise<string> {
  await mkdir(dataDir, { recursive: true });
  const realDataDir = await realpath(dataDir).catch((error: NodeJS.ErrnoException) => {
    // On Windows the native resolver can reject a directory. Walk its links with Node's callback API.
    if (process.platform === "win32" && error.code === "EISDIR")
      return promisify(resolveLinks)(dataDir);
    throw error;
  });
  // No other account may be able to replace the data folder or a folder above it.
  if (process.platform !== "win32" && (await othersCanChange(realDataDir))) {
    throw new Error(
      `Another account can change ${realDataDir} or a folder above it. Make these folders writable only by you.`,
    );
  }
  return ownPrivateDir(realDataDir, DATA_TEMP_DIR_NAME);
}

/** Makes a plugin process's temp folder in its data folder, never in the OS temp folder. */
export async function createPluginProcessTempDir(args: {
  prefix: string;
  dataDir: string;
}): Promise<string> {
  // The data folder's path names the plugin already. A short name keeps
  // Windows paths under 260 characters.
  return mkdtemp(
    join(await privateDataTempDir(args.dataDir), `${args.prefix}-`),
  );
}

/**
 * `<dataDir>/.cloudroom-tmp`, for what Cloudroom runs outside any sandbox (an
 * installer, Claude's sign-in opener) and for a tool's working folder. Make a
 * fresh folder in it with mkdtemp, and remove that folder when done.
 *
 * Never use the OS temp folder for these, for the reasons above. They stay out
 * of reach only while the data folder is outside every temp folder and project
 * folder, as the default ~/.gui-cloudroom is. Each plugin process start
 * already checks that no other account can change Cloudroom's data folder or a
 * folder above it.
 */
export function ensureDataTempDir(dataDir: string): string {
  return ensureDataPrivateDir(dataDir, DATA_TEMP_DIR_NAME);
}

/**
 * `<dataDir>/<name>`: an owner-only folder for files Cloudroom keeps and later
 * runs outside any sandbox, such as an environment's saved lifecycle hooks.
 * The same rules as `.cloudroom-tmp` above apply.
 */
export function ensureDataPrivateDir(dataDir: string, name: string): string {
  mkdirSync(dataDir, { recursive: true });
  // The native call, like fs/promises realpath above: the same path everywhere.
  return ownPrivateDir(realpathSync.native(dataDir), name);
}

/**
 * `<dataDir>/<name>` as ensureDataPrivateDir made it before, with the same
 * checks, but never made here. For a folder no sandbox may read: on Linux,
 * Claude's sandbox hides only paths that exist when it starts, so the folder
 * must not appear while one runs.
 */
export function existingDataPrivateDir(dataDir: string, name: string): string {
  return ownPrivateDir(realpathSync.native(dataDir), name, false);
}

/**
 * `<dataDir>/chat-file-copies`: Cloudroom's copies of the images chats showed,
 * one folder per thread. Owner-only, and on the list below, because a copy is
 * written outside every sandbox and may hold any file an agent named.
 */
export const CHAT_FILE_COPIES_DIR_NAME = "chat-file-copies";

/**
 * Where the server keeps chat history (ADR 20261208-123313), each in a folder
 * on the list below: every Local thread's history (`history/<thread>/`), Cloud
 * threads' history cached as they are read (`cache/cloud/`), and the search
 * index (`search/search.db`), a copy of every thread's prompts and replies.
 * Folders, not files: on Linux a file rule stops holding once a rename
 * replaces the file or SQLite makes its `-wal` and `-shm` files again. All of
 * `cache` is listed, not `cache/cloud`: Codex's Linux sandbox doesn't start
 * when a listed path's parent is a file.
 */
export const THREAD_HISTORY_DIR_NAME = "history";
export const CACHE_DIR_NAME = "cache";
export const CLOUD_HISTORY_CACHE_DIR_NAME = join(CACHE_DIR_NAME, "cloud");
export const SEARCH_INDEX_DIR_NAME = "search";
export const PI_BRIDGE_SESSIONS_DIR_NAME = "pi-bridge-sessions";
/**
 * `<dataDir>/claude-unsaved-sessions`: Local Claude Code bridge notes tracking
 * fresh sessions Claude has not saved yet (#568). Owner-only and on the list
 * below, so sandboxed agents cannot read or alter which session resumes.
 */
export const CLAUDE_UNSAVED_SESSIONS_DIR_NAME = "claude-unsaved-sessions";
/**
 * `<dataDir>/worktree-notes`: parked Local worktrees' `private/` notes and
 * own ignored files (such as `.env` files). Owner-only and on the list below,
 * so sandboxed agents can't read another thread's parked secrets.
 */
export const WORKTREE_NOTES_DIR_NAME = "worktree-notes";

// A Pi-based provider's Pi home, in its bridge's data folder
// (provider-cloudroom-agent/src/host.ts): the live inference token Pi reads
// for each model call, and the token's temp copies. The whole folder: on Linux
// a file rule stops holding once a rename replaces the file, and the token is
// replaced at each refresh. Only the provider's own Pi reads it, in Full access.
const PI_HOME = join("bridge-data", "pi-home");
// Cloudroom Agent and Uncensored. A new Pi-based provider adds its plugin id.
const PI_HOME_PLUGINS = ["provider-cloudroom-agent", "provider-uncensored"];

// A file written here proves a caller runs outside any sandbox (#2192), so a
// project folder that holds the data folder must not reach it. The issuer
// makes it too (CALLER_PROOF_DIRECTORY_NAME in @cloudroom/config).
export const CALLER_PROOF_DIR_NAME = "caller-proofs";

// Listed folders that something writes while agents run.
const PRIVATE_DATA_DIRS = [
  DATA_TEMP_DIR_NAME,
  WORKTREE_NOTES_DIR_NAME,
  THREAD_HISTORY_DIR_NAME,
  CACHE_DIR_NAME,
  SEARCH_INDEX_DIR_NAME,
  PI_BRIDGE_SESSIONS_DIR_NAME,
  CLAUDE_UNSAVED_SESSIONS_DIR_NAME,
  ...PI_HOME_PLUGINS.map((plugin) => join("plugins", plugin, PI_HOME)),
  CALLER_PROOF_DIR_NAME,
];

// Makes these folders in an existing data folder before the list goes to a
// sandbox: on Linux, a sandbox hides only the listed paths that exist when its
// command starts, so a folder made later stays readable to a command already
// running. One that exists then stays hidden, with the files made in it later.
// The Codex and Claude bridges build the list, so this holds with every daemon
// version. Each on its own: one that can't be made stays listed, and whatever
// blocks it also stops its writer from making it.
function makePrivateDataDirs(root: string): void {
  if (!existsSync(root)) return;
  for (const dir of PRIVATE_DATA_DIRS) {
    try {
      mkdirSync(join(root, dir), { recursive: true, mode: 0o700 });
    } catch {
      // Listed anyway.
    }
  }
}

// Files in the data folder that hold credentials or every thread's data: the
// host key, Connect machine credentials and custom ACP env (`config.json`),
// user-managed API keys (`env.json`), the cloud account token, the auth secret,
// the browser broker token, Codex and Antigravity account tokens, share tokens,
// plugin state backups, the app database, chat image copies, chat history and
// the search index, and the Cloudroom Agent and Uncensored inference tokens.
// Not the whole folder: managed worktrees, attachments, and thread storage live
// there too, and agents need them.
const PRIVATE_DATA_FILES = [
  "auth.json",
  "auth-secret",
  "config.json",
  "env.json",
  "machine-environment-key",
  "cloudroom.json",
  "desktop-browser-broker.json",
  "cloudroom-codex-accounts.json",
  "thread-shares.json",
  "cloudroom.db",
  "cloudroom.db-wal",
  "cloudroom.db-shm",
  "cloudroom.db-journal",
  "bb.db",
  "bb.db-wal",
  "bb.db-shm",
  "bb.db-journal",
  // v194's search index, in case the server can't delete it at start.
  "search.db",
  "search.db-wal",
  "search.db-shm",
  "search.db-journal",
  join("plugins", "accounts", "secrets"),
  join("plugins", "accounts", "antigravity"),
  join("plugins", "accounts", "antigravity-local-backup.json"),
  join("plugins", "accounts", "antigravity-mac-cloud"),
  join("plugins", "snapshots"),
  CHAT_FILE_COPIES_DIR_NAME,
  ...PRIVATE_DATA_DIRS,
];

// Outside the data folder, as Read-only Mac access hides them (hidden_folders
// in core/src/preview/client.py): the desktop app's Electron profile on each
// release channel, with the built-in browser's plain-text cookies, sessions on
// the user's other Macs, and a copy of the relay key (a Dev build's is
// `<data folder>/desktop` or ROOM_DESKTOP_USER_DATA_DIR, run-electron-dev.mjs);
// every other machine install here, each with its own machine key; and the
// `cloudroom` CLI's config folder with its Compute API key (cli_folder there,
// configPath in cli/src/cloudroom.ts). Not this data folder's own. Only ones
// that exist: one made later is covered from the next session.
const DESKTOP_APPS = ["Cloudroom", "Cloudroom Nightly", "Cloudroom Dev"];
const MACHINE_ROOTS = [".cloudroom-machines", ".bb-machines"];

// Sandboxes match real paths. One that can't be resolved stays as given.
function real(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

function appDataPaths(root: string): string[] {
  const home = homedir();
  const profiles =
    process.platform === "darwin"
      ? join(home, "Library", "Application Support")
      : process.platform === "win32"
        ? process.env.APPDATA || join(home, "AppData", "Roaming")
        : process.env.XDG_CONFIG_HOME || join(home, ".config");
  const own = [root, real(root)];
  const piSessions = process.env.ROOM_PI_BRIDGE_SESSION_DIR?.trim();
  return [
    ...[
      ...DESKTOP_APPS.map((name) => join(profiles, name)),
      join(root, "desktop"),
      process.env.ROOM_DESKTOP_USER_DATA_DIR?.trim() || "",
      join(home, ".bb", PI_BRIDGE_SESSIONS_DIR_NAME),
      piSessions ? resolve(piSessions) : "",
      join(
        (process.platform === "win32" && process.env.APPDATA) ||
          join(process.env.HOME || home, ".config"),
        "cloudroom",
      ),
    ].filter((path) => path !== "" && existsSync(path)),
    ...MACHINE_ROOTS.flatMap((dir) => childPaths(join(home, dir), (name) => name)),
  ]
    .map(real)
    .filter((path) => !own.some((dir) => dir === path || dir.startsWith(path + sep)));
}

// Real paths, not wildcards: Claude's sandbox matches wildcards differently on
// Linux. A secret created later is covered from the next session.
function childPaths(dir: string, pick: (name: string) => string | null): string[] {
  try {
    return readdirSync(dir).flatMap((name) => {
      const child = pick(name);
      return child === null ? [] : [join(dir, child)];
    });
  } catch {
    return [];
  }
}

/** What one data folder holds that no sandboxed agent may read. */
function dataFolderPaths(root: string): string[] {
  const plugins = join(root, "plugins");
  const guarded = [
    join(root, CALLER_PROOF_DIR_NAME),
    join(root, CLAUDE_UNSAVED_SESSIONS_DIR_NAME),
    join(root, DATA_TEMP_DIR_NAME),
    join(root, WORKTREE_NOTES_DIR_NAME),
  ];
  return [
    ...PRIVATE_DATA_FILES.map((name) => join(root, name)),
    // Every plugin's secret settings and HTTP token.
    ...childPaths(plugins, (name) => join(name, "secrets")),
    // Every plugin's own database (`room.storage.database()`), once it
    // exists: Loops' holds the API keys of its scripts, Workflows' and
    // Director's what users and agents wrote. Never the plugin's whole
    // folder: worktrees and attachments are in some.
    ...["data.db", "data.db-wal", "data.db-shm", "data.db-journal"].flatMap(
      (file) =>
        childPaths(plugins, (name) =>
          existsSync(join(plugins, name, "data.db")) ? join(name, file) : null,
        ),
    ),
    // Any other plugin's Pi home, once it exists.
    ...childPaths(plugins, (name) =>
      existsSync(join(plugins, name, PI_HOME)) ? join(name, PI_HOME) : null,
    ),
    // Claude logins of added accounts (Linux and Windows keep them in a file).
    ...childPaths(join(plugins, "accounts", "profiles"), (name) =>
      join(name, ".credentials.json"),
    ),
    // In-flight Antigravity Cloud sign-in folders (antigravity-mac-cloud-<uuid>)
    // and atomic backup temp files beside the fixed paths above.
    ...childPaths(join(plugins, "accounts"), (name) =>
      name.startsWith("antigravity-") ? name : null,
    ),
    // The preview helper's SSH key, including parked account folders.
    ...childPaths(root, (name) =>
      name.startsWith("cloudroom-preview") ? join(name, "id_ed25519") : null,
    ),
  ].filter((path) => !guarded.includes(path) || !isNonFolder(path));
}

/**
 * Paths a sandboxed agent must never read (#2191) or write (#2192); empty
 * without a data folder. Makes the listed folders that get written while
 * agents run first (makePrivateDataDirs).
 */
export function privateDataPaths(dataDir: string | undefined): string[] {
  const root = dataDir?.trim();
  if (!root) return [];
  makePrivateDataDirs(root);
  // This computer's own Cloudroom, when these agents belong to another one
  // here: a machine install for another Mac, or a Dev build.
  const app = real(join(homedir(), ".gui-cloudroom"));
  const roots = existsSync(app) && app !== real(root) ? [root, app] : [root];
  const paths = [
    ...new Set([...roots.flatMap(dataFolderPaths), ...appDataPaths(root)]),
  ];
  // Leave out paths inside a listed folder, like `plugins/snapshots/secrets`:
  // the folder covers them, and Codex's Linux sandbox fails to start when an
  // existing one is hidden under it (#2579).
  return paths.filter(
    (path) => !paths.some((dir) => path.startsWith(dir + sep)),
  );
}

// A symlink or file at `caller-proofs` stays off the list: a symlink would
// make the sandboxes and Claude's instruction checks hide its target, like the
// project folder (#2192). The issuer refuses it and puts a real folder there
// at its next start. A missing one stays listed, so a sandbox can still block
// it if it appears.
function isNonFolder(path: string): boolean {
  try {
    return !lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}
