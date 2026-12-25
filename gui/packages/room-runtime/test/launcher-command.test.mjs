import { spawnSync } from "node:child_process";
import {
  copyFileSync,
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

const ECHO_RUNTIME = [
  "process.stdout.write(JSON.stringify({",
  "  argv: process.argv.slice(2),",
  "  BB_DATA_DIR: process.env.BB_DATA_DIR,",
  "  BB_HOST_DAEMON_PORT: process.env.BB_HOST_DAEMON_PORT,",
  "  BB_SERVER_BIND_HOST: process.env.BB_SERVER_BIND_HOST,",
  "  BB_SERVER_PORT: process.env.BB_SERVER_PORT,",
  "  ROOM_SERVER_BIND_HOST: process.env.ROOM_SERVER_BIND_HOST,",
  "}));",
  "",
].join("\n");

function createLauncherPackage({ runtimeSource = ECHO_RUNTIME, version }) {
  const root = mkdtempSync(join(tmpdir(), "cloudroom-launcher-command-"));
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
  writeFileSync(join(packageRoot, "dist", "room-runtime.js"), runtimeSource);
  return { launcherPath, root };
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

function runLauncher({ argv = [], env, launcherPath, root }) {
  return spawnSync(process.execPath, [launcherPath, ...argv], {
    cwd: root,
    encoding: "utf8",
    env,
    timeout: 10_000,
  });
}

describe("cloudroom-npx launcher commands", () => {
  it.each([
    ["version", ["version"]],
    ["--version", ["--version"]],
  ])(
    "%s prints the package version and channel without loading the runtime",
    (_label, argv) => {
      const { launcherPath, root } = createLauncherPackage({
        runtimeSource: 'throw new Error("runtime should not load");',
        version: "0.1.1-nightly.42.1",
      });
      const homeDir = join(root, "home");
      mkdirSync(homeDir);

      const result = runLauncher({
        argv,
        env: launcherEnv(homeDir, {
          BB_DATA_DIR: join(homeDir, ".cloudroom-npx"),
          BB_SERVER_BIND_HOST: "0.0.0.0",
          BB_SERVER_PORT: "not-a-port",
          ROOM_DATA_DIR: "",
        }),
        launcherPath,
        root,
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toBe("0.1.1-nightly.42.1 (nightly)\n");
      expect(result.stderr).toBe("");
    },
  );

  it.each([
    ["help", ["help"]],
    ["--help", ["--help"]],
  ])("%s prints usage without loading the runtime", (_label, argv) => {
    const { launcherPath, root } = createLauncherPackage({
      runtimeSource: 'throw new Error("runtime should not load");',
      version: "0.1.0",
    });
    const homeDir = join(root, "home");
    mkdirSync(homeDir);

    const result = runLauncher({
      argv,
      env: launcherEnv(homeDir, {
        BB_SERVER_BIND_HOST: "0.0.0.0",
        BB_SERVER_PORT: "not-a-port",
        ROOM_DATA_DIR: "",
      }),
      launcherPath,
      root,
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    for (const command of ["status", "version", "url", "open", "stop"]) {
      expect(result.stdout).toContain(`cloudroom-npx ${command}`);
    }
    expect(result.stdout).toContain("cloudroom-npx [start]");
    expect(result.stdout).not.toContain("cloudroom-npx host-daemon");
  });

  it.each([["status", "--json"], ["url"], ["stop"]])(
    "%s skips port, bind, and data-folder validation",
    (command) => {
      const { launcherPath, root } = createLauncherPackage({
        version: "0.1.1-nightly.42.1",
      });
      const homeDir = join(root, "home");
      mkdirSync(homeDir);

      const result = runLauncher({
        argv: [command, "--json"],
        env: launcherEnv(homeDir, {
          BB_HOST_DAEMON_PORT: "41886",
          BB_SERVER_BIND_HOST: "0.0.0.0",
          BB_SERVER_PORT: "41887",
        }),
        launcherPath,
        root,
      });

      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({
        argv: [command, "--json"],
        BB_DATA_DIR: join(homeDir, ".cloudroom-npx-nightly"),
      });
      expect(JSON.parse(result.stdout).ROOM_SERVER_BIND_HOST).toBeUndefined();
    },
  );

  it("still refuses a data-folder collision on start", () => {
    const { launcherPath, root } = createLauncherPackage({
      version: "0.1.0",
    });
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
    expect(result.stderr).toMatch(/stable.*nightly.*data folder/su);
  });
});
