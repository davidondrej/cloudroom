import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applyLauncherConfig,
  detectChannel,
  parseLoopbackBindHost,
  readLauncherCommand,
  readLauncherVersion,
  resolveLauncherConfig,
  resolveLauncherDataDir,
} from "../npx/channel.mjs";

describe("channel detection", () => {
  it.each([
    ["0.1.0", "stable"],
    ["1.0.0-rc.1", "stable"],
    ["0.0.0", "stable"],
    ["0.1.0-nightly.47462290995.1", "nightly"],
  ])("maps %s to the %s channel", (version, channel) => {
    expect(detectChannel(version)).toBe(channel);
  });
});

describe("channel defaults", () => {
  it("gives stable its existing data folder and ports", () => {
    const config = resolveLauncherConfig({
      version: "0.1.0",
      env: {},
      homeDir: "/home/tester",
    });

    expect(config).toMatchObject({
      channel: "stable",
      dataDir: "/home/tester/.cloudroom-npx",
      serverPort: 41886,
      daemonPort: 41887,
      bindHost: "127.0.0.1",
      notices: [],
    });
  });

  it("gives nightly a separate data folder and ports", () => {
    const config = resolveLauncherConfig({
      version: "0.1.1-nightly.47462290995.1",
      env: {},
      homeDir: "/home/tester",
    });

    expect(config).toMatchObject({
      channel: "nightly",
      dataDir: "/home/tester/.cloudroom-npx-nightly",
      serverPort: 42886,
      daemonPort: 42887,
      bindHost: "127.0.0.1",
      notices: [],
    });
  });

  it("keeps stable and nightly side by side with separate data and ports", () => {
    const stable = resolveLauncherConfig({
      version: "0.1.0",
      env: {},
      homeDir: "/home/tester",
    });
    const nightly = resolveLauncherConfig({
      version: "0.1.1-nightly.1.1",
      env: {},
      homeDir: "/home/tester",
    });

    expect(stable.dataDir).not.toBe(nightly.dataDir);
    expect(stable.serverPort).not.toBe(nightly.serverPort);
    expect(stable.daemonPort).not.toBe(nightly.daemonPort);
  });

  it("keeps the BB_* overrides and expands home folders", () => {
    const config = resolveLauncherConfig({
      version: "0.1.1-nightly.1.1",
      env: {
        BB_DATA_DIR: "~/cloudroom-test",
        BB_HOST_DAEMON_PORT: "51887",
        BB_SERVER_BIND_HOST: "::1",
        BB_SERVER_PORT: "51886",
      },
      homeDir: "/home/tester",
    });

    expect(config).toMatchObject({
      dataDir: "/home/tester/cloudroom-test",
      serverPort: 51886,
      daemonPort: 51887,
      bindHost: "::1",
    });
  });

  it("lets launcher flags override environment values", () => {
    const config = resolveLauncherConfig({
      version: "0.1.1-nightly.1.1",
      env: {
        BB_DATA_DIR: "/env-data",
        BB_HOST_DAEMON_PORT: "51887",
        BB_SERVER_BIND_HOST: "127.0.0.1",
        BB_SERVER_PORT: "51886",
      },
      argv: [
        "--data-dir",
        "/flag-data",
        "--host-daemon-port=52887",
        "--server-port",
        "52886",
        "--server-bind-host=[::1]",
      ],
      homeDir: "/home/tester",
    });

    expect(config).toMatchObject({
      dataDir: "/flag-data",
      serverPort: 52886,
      daemonPort: 52887,
      bindHost: "::1",
    });
  });
});

describe("launcher command detection", () => {
  it.each([
    [[], "start"],
    [["start"], "start"],
    [["status"], "status"],
    [["status", "--json"], "status"],
    [["--data-dir", "/tmp/data", "stop"], "stop"],
    [["--data-dir=/tmp/data", "url"], "url"],
    [["open", "--data-dir", "/tmp/data"], "open"],
    [["host-daemon", "join"], "host-daemon"],
    [["help"], "help"],
    [["--help"], "help"],
    [["-h"], "help"],
    [["--version"], "version"],
    [["version"], "version"],
    [["start", "--version"], "version"],
    [["bogus"], "bogus"],
  ])("maps %j to %s", (argv, command) => {
    expect(readLauncherCommand(argv)).toBe(command);
  });
});

describe("command data folder only", () => {
  it("uses the channel default and ignores invalid ports and bind hosts", () => {
    const config = resolveLauncherDataDir({
      version: "0.1.1-nightly.1.1",
      env: {
        BB_HOST_DAEMON_PORT: "not-a-port",
        BB_SERVER_BIND_HOST: "0.0.0.0",
        BB_SERVER_PORT: "not-a-port",
      },
      homeDir: "/home/tester",
    });

    expect(config).toEqual({
      channel: "nightly",
      dataDir: "/home/tester/.cloudroom-npx-nightly",
      notices: [],
    });
  });

  it("lets flags and ROOM_DATA_DIR override BB_DATA_DIR", () => {
    expect(
      resolveLauncherDataDir({
        version: "0.1.0",
        env: {
          BB_DATA_DIR: "/env-bb",
          ROOM_DATA_DIR: "/env-room",
        },
        argv: ["--data-dir", "/flag"],
        homeDir: "/home/tester",
      }).dataDir,
    ).toBe("/flag");
    expect(
      resolveLauncherDataDir({
        version: "0.1.0",
        env: {
          BB_DATA_DIR: "/env-bb",
          ROOM_DATA_DIR: "/env-room",
        },
        homeDir: "/home/tester",
      }).dataDir,
    ).toBe("/env-room");
  });

  it("does not refuse a colliding data folder or ports", () => {
    const config = resolveLauncherDataDir({
      version: "0.1.0",
      env: { BB_DATA_DIR: "~/.cloudroom-npx-nightly" },
      homeDir: "/home/tester",
    });

    expect(config.dataDir).toBe("/home/tester/.cloudroom-npx-nightly");
  });

  it("keeps the legacy nightly folder notice", () => {
    const config = resolveLauncherDataDir({
      version: "0.1.1-nightly.1.1",
      env: { BB_DATA_DIR: "~/.cloudroom-npx" },
      homeDir: "/home/tester",
    });

    expect(config.notices).toHaveLength(1);
    expect(config.notices[0]).toMatch(/legacy stable data folder/u);
  });
});

describe("loopback bind host", () => {
  it.each([
    ["127.0.0.1", "127.0.0.1"],
    ["127.24.10.2", "127.24.10.2"],
    ["::1", "::1"],
    ["[::1]", "::1"],
    ["0:0:0:0:0:0:0:1", "0:0:0:0:0:0:0:1"],
    ["::ffff:127.0.0.1", "::ffff:127.0.0.1"],
    ["localhost", "127.0.0.1"],
    ["LOCALHOST", "127.0.0.1"],
    ["localhost.", "127.0.0.1"],
  ])("accepts %s", (host, expected) => {
    expect(parseLoopbackBindHost(host)).toBe(expected);
  });

  it.each([
    "0.0.0.0",
    "::",
    "192.168.1.50",
    "10.0.0.2",
    "example.test",
    "localhost..",
    "",
  ])("rejects %j", (host) => {
    expect(() => parseLoopbackBindHost(host)).toThrow(
      /only accepts loopback bind hosts.*Remote access is your own workflow.*cloudroom-npx#loopback-only/u,
    );
  });
});

describe("cross-channel collision refusal", () => {
  it("refuses a stable install pointed at the nightly default data folder", () => {
    expect(() =>
      resolveLauncherConfig({
        version: "0.1.0",
        env: { BB_DATA_DIR: "~/.cloudroom-npx-nightly" },
        homeDir: "/home/tester",
      }),
    ).toThrow(/stable.*nightly.*data folder.*BB_DATA_DIR.*--data-dir/isu);
  });

  it("refuses a nightly install pointed at the stable default ports", () => {
    expect(() =>
      resolveLauncherConfig({
        version: "0.1.1-nightly.1.1",
        env: { BB_SERVER_PORT: "41886" },
        homeDir: "/home/tester",
      }),
    ).toThrow(/nightly.*ports.*41886.*BB_SERVER_PORT.*--server-port/isu);
  });

  it("refuses a stable install pointed at the nightly default daemon port", () => {
    expect(() =>
      resolveLauncherConfig({
        version: "0.1.0",
        env: { BB_HOST_DAEMON_PORT: "42887" },
        homeDir: "/home/tester",
      }),
    ).toThrow(
      /stable.*ports.*42887.*BB_HOST_DAEMON_PORT.*--host-daemon-port/isu,
    );
  });

  it("refuses swapped defaults across the two port roles", () => {
    expect(() =>
      resolveLauncherConfig({
        version: "0.1.0",
        env: {
          BB_HOST_DAEMON_PORT: "42886",
          BB_SERVER_PORT: "42887",
        },
        homeDir: "/home/tester",
      }),
    ).toThrow(
      /stable.*server port 42887 is the nightly default daemon port.*daemon port 42886 is the nightly default server port/isu,
    );
  });

  it("allows custom ports that do not match the other channel's defaults", () => {
    const config = resolveLauncherConfig({
      version: "0.1.1-nightly.1.1",
      env: {
        BB_HOST_DAEMON_PORT: "51887",
        BB_SERVER_PORT: "51886",
      },
      homeDir: "/home/tester",
    });

    expect(config).toMatchObject({
      daemonPort: 51887,
      serverPort: 51886,
    });
  });
});

describe("nightly legacy data folder", () => {
  it("notices the legacy stable folder without copying data", () => {
    const config = resolveLauncherConfig({
      version: "0.1.1-nightly.1.1",
      env: { BB_DATA_DIR: "~/.cloudroom-npx" },
      homeDir: "/home/tester",
    });

    expect(config.dataDir).toBe("/home/tester/.cloudroom-npx");
    expect(config.notices).toHaveLength(1);
    expect(config.notices[0]).toMatch(
      /legacy stable data folder.*\/home\/tester\/\.cloudroom-npx-nightly.*No data was copied.*BB_DATA_DIR/isu,
    );
  });
});

describe("launcher environment", () => {
  it("fills only missing values and always pins both bind-host names", () => {
    const env = {
      BB_SERVER_PORT: "51886",
      ROOM_SERVER_BIND_HOST: "0.0.0.0",
    };
    const config = resolveLauncherConfig({
      version: "0.1.1-nightly.1.1",
      env: { ...env, ROOM_SERVER_BIND_HOST: undefined },
      homeDir: "/home/tester",
    });

    applyLauncherConfig(env, config);

    expect(env).toMatchObject({
      BB_DATA_DIR: "/home/tester/.cloudroom-npx-nightly",
      BB_HOST_DAEMON_PORT: "42887",
      BB_SERVER_BIND_HOST: "127.0.0.1",
      BB_SERVER_PORT: "51886",
      ROOM_CALLER_AUTH: "local",
      ROOM_SERVER_BIND_HOST: "127.0.0.1",
    });
  });

  it("applies a command-only config without inventing ports or a bind host", () => {
    const env = {};
    const config = resolveLauncherDataDir({
      version: "0.1.1-nightly.1.1",
      env: {},
      homeDir: "/home/tester",
    });

    applyLauncherConfig(env, config);

    expect(env).toEqual({
      BB_DATA_DIR: "/home/tester/.cloudroom-npx-nightly",
      ROOM_CALLER_AUTH: "local",
    });
  });

  it("keeps explicit caller auth settings and defaults new installs to local", () => {
    const config = resolveLauncherConfig({
      version: "0.1.1-nightly.1.1",
      env: {},
      homeDir: "/home/tester",
    });

    const explicit = { ROOM_CALLER_AUTH: "required" };
    applyLauncherConfig(explicit, config);
    expect(explicit.ROOM_CALLER_AUTH).toBe("required");

    const legacy = { BB_CALLER_AUTH: "required" };
    applyLauncherConfig(legacy, config);
    expect(legacy.ROOM_CALLER_AUTH).toBe("required");

    const defaults = {};
    applyLauncherConfig(defaults, config);
    expect(defaults.ROOM_CALLER_AUTH).toBe("local");
  });
});

describe("launcher package version", () => {
  it.each([
    ["installed package", ""],
    ["source npx folder", "npx"],
  ])("reads the version from the %s layout", (_label, subdirectory) => {
    const root = mkdtempSync(join(tmpdir(), "cloudroom-channel-version-"));
    try {
      const packageRoot =
        subdirectory === "" ? root : join(root, "room-runtime");
      const launcherDir = join(packageRoot, subdirectory);
      mkdirSync(launcherDir, { recursive: true });
      writeFileSync(
        join(packageRoot, "package.json"),
        JSON.stringify({ version: "0.1.1-nightly.42.1" }),
      );
      const launcherUrl = pathToFileURL(join(launcherDir, "launcher.mjs")).href;

      expect(readLauncherVersion(launcherUrl)).toBe("0.1.1-nightly.42.1");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
