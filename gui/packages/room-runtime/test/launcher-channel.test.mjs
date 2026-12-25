import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const npxDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "npx");
const tempRoots = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function createLauncherPackage(version) {
  const root = mkdtempSync(join(tmpdir(), "cloudroom-launcher-channel-"));
  tempRoots.push(root);
  const packageRoot = join(root, "node_modules", "cloudroom-npx");
  const launcherPath = join(packageRoot, "launcher.mjs");
  mkdirSync(join(packageRoot, "dist"), { recursive: true });
  writeFileSync(
    join(packageRoot, "package.json"),
    JSON.stringify({
      name: "cloudroom-npx",
      type: "module",
      version,
    }),
  );
  copyFileSync(join(npxDir, "launcher.mjs"), launcherPath);
  copyFileSync(join(npxDir, "channel.mjs"), join(packageRoot, "channel.mjs"));
  writeFileSync(
    join(packageRoot, "dist", "room-runtime.js"),
    [
      "process.stdout.write(JSON.stringify({",
      "  BB_DATA_DIR: process.env.BB_DATA_DIR,",
      "  BB_HOST_DAEMON_PORT: process.env.BB_HOST_DAEMON_PORT,",
      "  BB_SERVER_BIND_HOST: process.env.BB_SERVER_BIND_HOST,",
      "  BB_SERVER_PORT: process.env.BB_SERVER_PORT,",
      "  ROOM_CALLER_AUTH: process.env.ROOM_CALLER_AUTH,",
      "  ROOM_SERVER_BIND_HOST: process.env.ROOM_SERVER_BIND_HOST,",
      "}));",
      "",
    ].join("\n"),
  );
  return { launcherPath, packageRoot, root };
}

function launcherEnv(homeDir, overrides = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith("BB_") || key.startsWith("ROOM_")) continue;
    env[key] = value;
  }
  delete env.NODE_ENV;
  return {
    ...env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    ...overrides,
  };
}

function runLauncher({ env, launcherPath, root }) {
  return spawnSync(process.execPath, [launcherPath], {
    cwd: root,
    encoding: "utf8",
    env,
    timeout: 10_000,
  });
}

describe("cloudroom-npx launcher channel behavior", () => {
  it("starts a nightly package with nightly data and ports from any cwd", () => {
    const { launcherPath, root } = createLauncherPackage("0.1.1-nightly.42.1");
    const homeDir = join(root, "home");
    const unrelatedCwd = join(root, "unrelated-cwd");
    mkdirSync(homeDir);
    mkdirSync(unrelatedCwd);

    const result = runLauncher({
      env: launcherEnv(homeDir),
      launcherPath,
      root: unrelatedCwd,
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      BB_DATA_DIR: join(homeDir, ".cloudroom-npx-nightly"),
      BB_HOST_DAEMON_PORT: "42887",
      BB_SERVER_BIND_HOST: "127.0.0.1",
      BB_SERVER_PORT: "42886",
      ROOM_CALLER_AUTH: "local",
      ROOM_SERVER_BIND_HOST: "127.0.0.1",
    });
  });

  it("keeps an explicit required caller auth mode", () => {
    const { launcherPath, root } = createLauncherPackage("0.1.1-nightly.42.1");
    const homeDir = join(root, "home");
    mkdirSync(homeDir);

    const result = runLauncher({
      env: launcherEnv(homeDir, { ROOM_CALLER_AUTH: "required" }),
      launcherPath,
      root,
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).ROOM_CALLER_AUTH).toBe("required");
  });

  it("honors the legacy caller auth override", () => {
    const { launcherPath, root } = createLauncherPackage("0.1.1-nightly.42.1");
    const homeDir = join(root, "home");
    mkdirSync(homeDir);

    const result = runLauncher({
      env: launcherEnv(homeDir, { BB_CALLER_AUTH: "required" }),
      launcherPath,
      root,
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).ROOM_CALLER_AUTH).toBe("required");
  });

  it("keeps stable on the existing data folder and ports", () => {
    const { launcherPath, root } = createLauncherPackage("0.1.0");
    const homeDir = join(root, "home");
    mkdirSync(homeDir);

    const result = runLauncher({
      env: launcherEnv(homeDir),
      launcherPath,
      root,
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      BB_DATA_DIR: join(homeDir, ".cloudroom-npx"),
      BB_HOST_DAEMON_PORT: "41887",
      BB_SERVER_PORT: "41886",
    });
  });

  it("refuses a non-loopback bind host before loading the runtime", () => {
    const { launcherPath, root } = createLauncherPackage("0.1.1-nightly.42.1");
    const homeDir = join(root, "home");
    mkdirSync(homeDir);

    const result = runLauncher({
      env: launcherEnv(homeDir, { BB_SERVER_BIND_HOST: "0.0.0.0" }),
      launcherPath,
      root,
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(
      /only accepts loopback bind hosts.*Remote access is your own workflow/us,
    );
  });

  it("refuses a non-loopback bind host passed as a launcher flag", () => {
    const { launcherPath, root } = createLauncherPackage("0.1.1-nightly.42.1");
    const homeDir = join(root, "home");
    mkdirSync(homeDir);

    const result = spawnSync(
      process.execPath,
      [launcherPath, "--server-bind-host", "192.168.1.50"],
      {
        cwd: root,
        encoding: "utf8",
        env: launcherEnv(homeDir),
        timeout: 10_000,
      },
    );

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/192\.168\.1\.50.*loopback/us);
  });

  it("refuses a cross-channel data folder collision before startup", () => {
    const { launcherPath, root } = createLauncherPackage("0.1.0");
    const homeDir = join(root, "home");
    mkdirSync(homeDir);

    const result = runLauncher({
      env: launcherEnv(homeDir, {
        BB_DATA_DIR: join(homeDir, ".cloudroom-npx-nightly"),
      }),
      launcherPath,
      root,
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(
      /stable.*nightly.*data folder.*BB_DATA_DIR.*--data-dir/su,
    );
  });

  it("warns about the legacy nightly folder without copying data", () => {
    const { launcherPath, root } = createLauncherPackage("0.1.1-nightly.42.1");
    const homeDir = join(root, "home");
    const legacyDataDir = join(homeDir, ".cloudroom-npx");
    mkdirSync(legacyDataDir, { recursive: true });
    writeFileSync(join(legacyDataDir, "marker.txt"), "keep me");

    const result = runLauncher({
      env: launcherEnv(homeDir, { BB_DATA_DIR: legacyDataDir }),
      launcherPath,
      root,
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(
      /legacy stable data folder.*No data was copied/su,
    );
    expect(JSON.parse(result.stdout).BB_DATA_DIR).toBe(legacyDataDir);
    expect(existsSync(join(legacyDataDir, "marker.txt"))).toBe(true);
    expect(existsSync(join(homeDir, ".cloudroom-npx-nightly"))).toBe(false);
  });
});
