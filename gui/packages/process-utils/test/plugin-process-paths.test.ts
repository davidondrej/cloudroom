import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  CACHE_DIR_NAME,
  CALLER_PROOF_DIR_NAME,
  createPluginProcessTempDir,
  ensureDataTempDir,
  privateDataPaths,
  SEARCH_INDEX_DIR_NAME,
  THREAD_HISTORY_DIR_NAME,
  WORKTREE_NOTES_DIR_NAME,
} from "../src/plugin-process-paths.js";

const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function makeRoot(parent: string): Promise<string> {
  const root = await mkdtemp(join(parent, "plugin-temp-"));
  roots.push(root);
  return root;
}

function create(dataDir: string): Promise<string> {
  return createPluginProcessTempDir({ prefix: "bb-provider-bridge", dataDir });
}

it.skipIf(process.platform === "win32")(
  "moves the temp folder out of a temp folder other accounts can write to",
  async () => {
    const root = await makeRoot(tmpdir());
    // Like Linux's /tmp: every account can create entries here.
    const shared = join(root, "shared");
    await mkdir(shared);
    await chmod(shared, 0o1777);
    vi.stubEnv("TMPDIR", shared);
    const dataDir = join(root, "bridge-data");

    const tempDir = await create(dataDir);

    const base = join(await realpath(root), "bridge-data", ".cloudroom-tmp");
    expect(dirname(tempDir)).toBe(base);
    expect((await stat(base)).mode & 0o777).toBe(0o700);
    expect((await stat(tempDir)).mode & 0o777).toBe(0o700);
    expect(await readdir(shared)).toEqual([]);

    // A `.cloudroom-tmp` that leads elsewhere is refused, not followed.
    await rm(base, { recursive: true });
    await symlink(shared, base);
    await expect(create(dataDir)).rejects.toThrow(
      "must be a folder owned by this account",
    );
    await rm(base);

    // A data folder, or a folder above it, that other accounts can write to
    // is refused.
    await chmod(dataDir, 0o777);
    await expect(create(dataDir)).rejects.toThrow("Another account can change");
    await chmod(dataDir, 0o755);
    await chmod(root, 0o777);
    await expect(create(dataDir)).rejects.toThrow("Another account can change");
    await chmod(root, 0o700);
    expect(await readdir(shared)).toEqual([]);
  },
);

// With user private groups (Fedora, RHEL, Ubuntu), new folders are 0775.
const ownGroup = spawnSync("getent", ["group", String(process.getgid?.())], {
  encoding: "utf8",
}).stdout?.trim();
const ownGroupIsPrivate =
  ownGroup === `${userInfo().username}:x:${process.getgid?.()}:`;

it.skipIf(process.platform === "win32" || !ownGroupIsPrivate)(
  "accepts a data folder only this account's private group can write to",
  async () => {
    const root = await makeRoot(tmpdir());
    const shared = join(root, "shared");
    await mkdir(shared);
    await chmod(shared, 0o1777);
    vi.stubEnv("TMPDIR", shared);
    const dataDir = join(root, "bridge-data");
    await mkdir(dataDir, { mode: 0o775 });
    await chmod(dataDir, 0o775);

    const tempDir = await create(dataDir);

    expect(dirname(tempDir)).toBe(
      join(await realpath(dataDir), ".cloudroom-tmp"),
    );
  },
);

it("never uses the OS temp folder, even one only this account can write to", async () => {
  // Like macOS's per-account temp folder or Windows' %TEMP%: no other account
  // can write it, but Read-only Mac commands and agent sandboxes that run as
  // this account can.
  const own = await makeRoot(homedir());
  await chmod(own, 0o700);
  const temp = join(own, "temp");
  await mkdir(temp);
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temp);
  // Given through a link, the folder must be at the data folder's real path,
  // so no symlink in it can be swapped. Windows needs admin rights for links.
  const viaLink = process.platform !== "win32";
  if (viaLink) await symlink(own, join(own, "link"));

  const tempDir = await create(join(own, viaLink ? "link" : "", "bridge-data"));

  expect(dirname(tempDir)).toBe(
    join(await realpath(own), "bridge-data", ".cloudroom-tmp"),
  );
  expect(await readdir(temp)).toEqual([]);
});

it("gives what Cloudroom runs outside any sandbox the same folder", async () => {
  // Installers and Claude's sign-in opener, beside a private OS temp folder.
  const own = await makeRoot(homedir());
  await chmod(own, 0o700);
  const temp = join(own, "temp");
  await mkdir(temp);
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temp);
  const dataDir = join(own, "data");

  const base = ensureDataTempDir(dataDir);

  expect(base).toBe(join(await realpath(own), "data", ".cloudroom-tmp"));
  if (process.platform !== "win32") {
    expect((await stat(base)).mode & 0o777).toBe(0o700);
  }
  expect(dirname(await create(dataDir))).toBe(base);
  expect(await readdir(temp)).toEqual([]);
});

it("lists the data folder's secret files, including ones found by scanning", async () => {
  const dataDir = await makeRoot(tmpdir());
  await mkdir(join(dataDir, "plugins", "github", "secrets"), { recursive: true });
  await mkdir(join(dataDir, "plugins", "accounts", "profiles", "p1"), {
    recursive: true,
  });
  await mkdir(join(dataDir, "cloudroom-preview-old"), { recursive: true });
  await mkdir(join(dataDir, "thread-storage"), { recursive: true });
  // A folder inside the listed snapshots folder.
  await mkdir(join(dataDir, "plugins", "snapshots", "secrets"), {
    recursive: true,
  });

  const paths = privateDataPaths(dataDir);

  expect(paths).toEqual(
    expect.arrayContaining(
      [
        "auth.json",
        "cloudroom.json",
        "cloudroom.db",
        "cloudroom.db-wal",
        "cloudroom.db-shm",
        "cloudroom.db-journal",
        "bb.db",
        "caller-proofs",
        "claude-unsaved-sessions",
        join("plugins", "snapshots"),
        join("plugins", "github", "secrets"),
        join("plugins", "accounts", "profiles", "p1", ".credentials.json"),
        join("cloudroom-preview-old", "id_ed25519"),
        "chat-file-copies",
        "history",
        "cache",
        "search",
        "search.db",
        "search.db-wal",
        "search.db-shm",
        "search.db-journal",
      ].map((name) => join(dataDir, name)),
    ),
  );
  expect(paths.some((p) => p.includes("thread-storage"))).toBe(false);
  // Codex's Linux sandbox can't start with it (#2579).
  expect(paths).not.toContain(join(dataDir, "plugins", "snapshots", "secrets"));
  expect(new Set(paths).size).toBe(paths.length);
  expect(privateDataPaths(undefined)).toEqual([]);
  expect(privateDataPaths("  ")).toEqual([]);
});

it("denies config.json, env.json, and Antigravity OAuth token storage (#3722)", async () => {
  const dataDir = await makeRoot(tmpdir());
  const emptyPaths = privateDataPaths(dataDir);
  const expectedFixed = [
    "config.json",
    "env.json",
    join("plugins", "accounts", "antigravity"),
    join("plugins", "accounts", "antigravity-local-backup.json"),
    join("plugins", "accounts", "antigravity-mac-cloud"),
  ].map((name) => join(dataDir, name));

  expect(emptyPaths).toEqual(expect.arrayContaining(expectedFixed));

  // In-flight Antigravity Cloud sign-in temp folder beside fixed paths.
  const tempCloudDir = join(
    dataDir,
    "plugins",
    "accounts",
    "antigravity-mac-cloud-pending-1",
  );
  await mkdir(tempCloudDir, { recursive: true });
  await mkdir(
    join(dataDir, "plugins", "accounts", "antigravity", "acct-1"),
    { recursive: true },
  );

  const scannedPaths = privateDataPaths(dataDir);
  expect(scannedPaths).toEqual(
    expect.arrayContaining([...expectedFixed, tempCloudDir]),
  );
  expect(scannedPaths).not.toContain(
    join(dataDir, "plugins", "accounts", "antigravity", "acct-1"),
  );
  expect(new Set(scannedPaths).size).toBe(scannedPaths.length);
});

it("denies the Pi homes that hold Cloudroom Agent's and Uncensored's inference tokens", async () => {
  const dataDir = await makeRoot(tmpdir());
  const piHome = (plugin: string) =>
    join(dataDir, "plugins", plugin, "bridge-data", "pi-home");
  const known = [piHome("provider-cloudroom-agent"), piHome("provider-uncensored")];

  // Made, owner-only, before the list reaches a sandbox: on Linux, a command
  // already running could read a Pi home made after it started.
  expect(privateDataPaths(dataDir)).toEqual(expect.arrayContaining(known));
  for (const dir of known) {
    const info = await stat(dir);
    expect(info.isDirectory()).toBe(true);
    if (process.platform !== "win32") expect(info.mode & 0o777).toBe(0o700);
  }
  await writeFile(join(piHome("provider-uncensored"), "token"), "unc_token");
  // Another Pi-based provider's Pi home, once it exists.
  await mkdir(piHome("provider-next"), { recursive: true });
  // A bridge without a Pi home adds nothing.
  await mkdir(join(dataDir, "plugins", "provider-codex", "bridge-data", ".cloudroom-tmp"), {
    recursive: true,
  });
  // The listed snapshots folder already covers one inside it (#2579).
  await mkdir(piHome("snapshots"), { recursive: true });

  const paths = privateDataPaths(dataDir);
  const plugins = join(dataDir, "plugins"); // Not the real app's, on a computer that has it.
  expect(
    paths.filter((path) => path.startsWith(plugins) && path.includes("bridge-data")).sort(),
  ).toEqual([...known, piHome("provider-next")].sort());
  expect(new Set(paths).size).toBe(paths.length);
});

it("denies chat history, the search index and caller proofs, and makes their folders first", async () => {
  const dataDir = await makeRoot(tmpdir());
  const folders = [
    THREAD_HISTORY_DIR_NAME,
    CACHE_DIR_NAME,
    SEARCH_INDEX_DIR_NAME,
    CALLER_PROOF_DIR_NAME,
  ].map((name) => join(dataDir, name));

  // Made, owner-only, before the list reaches a sandbox: on Linux, a command
  // already running could read a folder made after it started.
  expect(privateDataPaths(dataDir)).toEqual(expect.arrayContaining(folders));
  for (const dir of folders) {
    const info = await stat(dir);
    expect(info.isDirectory()).toBe(true);
    if (process.platform !== "win32") expect(info.mode & 0o777).toBe(0o700);
  }
});

it("leaves a symlinked caller-proofs off the list, and keeps a missing one (#2192)", async () => {
  const dataDir = await makeRoot(tmpdir());
  const project = await makeRoot(tmpdir());
  const proofs = join(dataDir, CALLER_PROOF_DIR_NAME);
  await symlink(project, proofs, "dir");
  // Listing its target would hide the project folder from the sandboxes.
  expect(privateDataPaths(dataDir)).not.toContain(proofs);

  const missing = join(dataDir, "missing");
  expect(privateDataPaths(missing)).toContain(
    join(missing, CALLER_PROOF_DIR_NAME),
  );
});

it("makes each Pi home on its own, and never the data folder", async () => {
  const dataDir = await makeRoot(tmpdir());
  const piHome = (plugin: string) =>
    join(dataDir, "plugins", plugin, "bridge-data", "pi-home");
  // Something in the way of Cloudroom Agent's Pi home and of the history folder.
  await mkdir(dirname(piHome("provider-cloudroom-agent")), { recursive: true });
  await writeFile(piHome("provider-cloudroom-agent"), "not a folder");
  await writeFile(join(dataDir, "history"), "not a folder");

  expect(privateDataPaths(dataDir)).toEqual(
    expect.arrayContaining([
      piHome("provider-cloudroom-agent"),
      piHome("provider-uncensored"),
      join(dataDir, "history"),
    ]),
  );
  expect((await stat(piHome("provider-uncensored"))).isDirectory()).toBe(true);
  expect((await stat(join(dataDir, "search"))).isDirectory()).toBe(true);
  expect((await stat(join(dataDir, "cache"))).isDirectory()).toBe(true);

  const missing = join(dataDir, "missing");
  expect(privateDataPaths(missing)).toContain(
    join(missing, "plugins", "provider-uncensored", "bridge-data", "pi-home"),
  );
  await expect(stat(missing)).rejects.toThrow();
});

it("denies the desktop app's profiles and other machine installs, never this data folder's own", async () => {
  const home = await realpath(await makeRoot(tmpdir()));
  for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, home);
  vi.stubEnv("APPDATA", join(home, "AppData", "Roaming"));
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
  vi.stubEnv("ROOM_DESKTOP_USER_DATA_DIR", join(home, "custom-profile"));
  const profiles =
    process.platform === "darwin"
      ? join(home, "Library", "Application Support")
      : process.platform === "win32"
        ? join(home, "AppData", "Roaming")
        : join(home, ".config");
  // A joined machine's own data folder, as on a remote host.
  const own = join(home, ".cloudroom-machines", "mine.cloudroom.run");
  const denied = [
    join(profiles, "Cloudroom"),
    join(own, "desktop"), // A Dev build's profile (run-electron-dev.mjs).
    join(home, "custom-profile"),
    join(home, ".cloudroom-machines", "other.cloudroom.run"),
    join(home, ".bb-machines", "legacy.cloudroom.run"),
  ];
  for (const dir of [...denied, own]) await mkdir(dir, { recursive: true });

  const paths = privateDataPaths(own);
  expect(paths).toEqual(expect.arrayContaining(denied));
  expect(paths).not.toContain(own);
  // Only profiles that exist: no sandbox leaves a placeholder where a later one would go.
  expect(paths.some((path) => path.includes("Cloudroom Nightly"))).toBe(false);
});

it("denies the cloudroom CLI's config folder with its Compute API key, as Read-only Mac access does", async () => {
  const home = await realpath(await makeRoot(tmpdir()));
  for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, home);
  vi.stubEnv("APPDATA", join(home, "AppData", "Roaming"));
  // The CLI ignores XDG_CONFIG_HOME (cli/src/cloudroom.ts configPath).
  vi.stubEnv("XDG_CONFIG_HOME", join(home, "elsewhere"));
  const cli =
    process.platform === "win32"
      ? join(home, "AppData", "Roaming", "cloudroom")
      : join(home, ".config", "cloudroom");
  const dataDir = join(home, ".gui-cloudroom");
  await mkdir(dataDir, { recursive: true });
  expect(privateDataPaths(dataDir)).not.toContain(cli);

  await mkdir(cli, { recursive: true });
  await writeFile(join(cli, "config.json"), '{"key":"test-not-a-key"}\n');

  expect(privateDataPaths(dataDir)).toContain(cli);
});

it("denies Pi bridge session transcripts in the data folder, default home, legacy home, and custom env dir (#4488)", async () => {
  const home = await realpath(await makeRoot(tmpdir()));
  for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, home);
  const customEnvDir = join(home, "custom-pi-sessions");
  vi.stubEnv("ROOM_PI_BRIDGE_SESSION_DIR", customEnvDir);

  // Non-default dataDir (e.g. Dev build): pre-creates its own pi-bridge-sessions and also denies ~/.gui-cloudroom and ~/.bb copies.
  const devDataDir = join(home, ".gui-cloudroom-dev");
  const defaultSessions = join(home, ".gui-cloudroom", "pi-bridge-sessions");
  const legacySessions = join(home, ".bb", "pi-bridge-sessions");
  await mkdir(devDataDir, { recursive: true });
  await mkdir(defaultSessions, { recursive: true });
  await mkdir(legacySessions, { recursive: true });
  await mkdir(customEnvDir, { recursive: true });
  await writeFile(join(defaultSessions, "thr_private_uncensored.jsonl"), "secret\n");

  const paths = privateDataPaths(devDataDir);
  const devSessions = join(devDataDir, "pi-bridge-sessions");
  expect(paths).toEqual(
    expect.arrayContaining([
      devSessions,
      defaultSessions,
      legacySessions,
      customEnvDir,
    ]),
  );
  const info = await stat(devSessions);
  expect(info.isDirectory()).toBe(true);
  if (process.platform !== "win32") expect(info.mode & 0o777).toBe(0o700);
  expect(new Set(paths).size).toBe(paths.length);

  // A missing dataDir still lists its pi-bridge-sessions without creating the dataDir.
  const missing = join(home, "missing-data");
  expect(privateDataPaths(missing)).toContain(
    join(missing, "pi-bridge-sessions"),
  );
  await expect(stat(missing)).rejects.toThrow();

  // Never denies dataDir itself even if ROOM_PI_BRIDGE_SESSION_DIR points at dataDir or an ancestor.
  vi.stubEnv("ROOM_PI_BRIDGE_SESSION_DIR", home);
  const guarded = privateDataPaths(devDataDir);
  expect(guarded).not.toContain(home);
  expect(guarded).not.toContain(devDataDir);

  // Absent external pi-bridge-sessions folders are not created or listed.
  await rm(join(home, ".gui-cloudroom"), { recursive: true, force: true });
  await rm(join(home, ".bb"), { recursive: true, force: true });
  vi.stubEnv("ROOM_PI_BRIDGE_SESSION_DIR", join(home, "absent-pi-sessions"));
  const withoutExternal = privateDataPaths(devDataDir);
  expect(withoutExternal).toContain(devSessions);
  expect(withoutExternal).not.toContain(defaultSessions);
  expect(withoutExternal).not.toContain(legacySessions);
  expect(withoutExternal).not.toContain(join(home, "absent-pi-sessions"));
  await expect(stat(join(home, ".gui-cloudroom"))).rejects.toThrow();
  await expect(stat(join(home, ".bb"))).rejects.toThrow();
});

it("denies .cloudroom-tmp so sandboxed agents cannot read staged server temp files, and ignores a symlinked .cloudroom-tmp", async () => {
  const dataDir = await makeRoot(tmpdir());
  const tempRoot = join(dataDir, ".cloudroom-tmp");

  expect(privateDataPaths(dataDir)).toContain(tempRoot);
  const info = await stat(tempRoot);
  expect(info.isDirectory()).toBe(true);
  if (process.platform !== "win32") expect(info.mode & 0o777).toBe(0o700);

  const missing = join(dataDir, "missing");
  expect(privateDataPaths(missing)).toContain(join(missing, ".cloudroom-tmp"));
  await expect(stat(missing)).rejects.toThrow();

  // A symlinked .cloudroom-tmp stays off the list so sandboxes do not hide its target.
  const project = await makeRoot(tmpdir());
  await rm(tempRoot, { recursive: true, force: true });
  await symlink(project, tempRoot, "dir");
  expect(privateDataPaths(dataDir)).not.toContain(tempRoot);
});

it("denies worktree-notes so sandboxed agents cannot read parked worktree secrets, and ignores a symlinked worktree-notes", async () => {
  const dataDir = await makeRoot(tmpdir());
  const notesRoot = join(dataDir, WORKTREE_NOTES_DIR_NAME);

  expect(privateDataPaths(dataDir)).toContain(notesRoot);
  const info = await stat(notesRoot);
  expect(info.isDirectory()).toBe(true);
  if (process.platform !== "win32") expect(info.mode & 0o777).toBe(0o700);

  const missing = join(dataDir, "missing");
  expect(privateDataPaths(missing)).toContain(
    join(missing, WORKTREE_NOTES_DIR_NAME),
  );
  await expect(stat(missing)).rejects.toThrow();

  // A symlinked worktree-notes stays off the list so sandboxes do not hide its target.
  const project = await makeRoot(tmpdir());
  await rm(notesRoot, { recursive: true, force: true });
  await symlink(project, notesRoot, "dir");
  expect(privateDataPaths(dataDir)).not.toContain(notesRoot);
});
