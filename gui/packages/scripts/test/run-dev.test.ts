import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resolveDevInstanceConfig,
  resolveSharedDevInstanceConfig,
  resolveInheritedDevSkillsRootPaths,
  toDevProcessEnv,
} from "@cloudroom/config/runtime";
import {
  createDevTurboCommand,
  createStartWorktreeCommand,
  resolveDevLaunchMode,
  toDevLaunchProcessEnv,
} from "../src/commands/run-dev.js";
import { migrateLegacyDevData } from "../src/lib/legacy-dev-data-migration.js";
import {
  expectedDevDataDir,
  expectedDevInstanceId,
  expectedDevPorts,
  expectedDevServerUrl,
} from "./dev-instance-expectations.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function pathExists(pathToCheck: string): Promise<boolean> {
  try {
    await fs.access(pathToCheck);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("run-dev", () => {
  it("shares the packaged backend without starting server or daemon tasks", () => {
    const isolated = resolveDevInstanceConfig({
      homeDir: "/Users/tester",
      repoRoot: "/repo/cloudroom/gui",
    });
    const shared = resolveSharedDevInstanceConfig(isolated);
    const mode = resolveDevLaunchMode(["--shared"]);
    const env = toDevLaunchProcessEnv({
      baseEnv: { ROOM_DATA_DIR: "/wrong", ROOM_SERVER_PORT: "1234" },
      config: shared,
      mode,
    });
    expect(mode).toBe("shared");
    expect(shared.ports.appPort).toBe(isolated.ports.appPort);
    expect(env.ROOM_DATA_DIR).toBe("/Users/tester/.gui-cloudroom");
    expect(env.ROOM_SERVER_URL).toBe("http://127.0.0.1:39886");
    expect(env.ROOM_SERVER_PORT).toBe("39886");
    expect(env.ROOM_HOST_DAEMON_PORT).toBe("39887");
    expect(env.NODE_ENV).toBe("development");
    const command = createDevTurboCommand(true);
    expect(command.args).toContain("--filter=@cloudroom/app");
    expect(command.args).not.toContain("--filter=@cloudroom/server");
    expect(command.args).not.toContain("--filter=@cloudroom/host-daemon");
    expect(isolated.dataDir).not.toBe(shared.dataDir);
    expect(createDevTurboCommand().args).toContain("--filter=@cloudroom/server");
  });

  it("does not combine shared history with worktree runtime startup", () => {
    expect(() => resolveDevLaunchMode(["--shared", "--worktree"])).toThrow();
  });

  it("derives stable data and ports from a managed checkout", () => {
    const homeDir = "/Users/tester";
    const repoRoot =
      "/Users/tester/.gui-cloudroom-dev/projects/env_q7e5i54kxt/bb";
    const config = resolveDevInstanceConfig({ homeDir, repoRoot });

    expect(config.instanceId).toBe(
      expectedDevInstanceId({ homeDir, repoRoot }),
    );
    expect(config.dataDir).toBe(expectedDevDataDir({ homeDir, repoRoot }));
    expect(config.ports).toEqual(expectedDevPorts(repoRoot));
    expect(config.serverUrl).toBe(expectedDevServerUrl(repoRoot));
    expect(new Set(Object.values(config.ports))).toHaveLength(5);
    expect(Object.values(config.ports)).not.toContain(5173);
    expect(Object.values(config.ports)).not.toContain(3334);
    expect(Object.values(config.ports)).not.toContain(3002);
    expect(Object.values(config.ports)).not.toContain(38886);
    expect(Object.values(config.ports)).not.toContain(38887);
    expect(Object.values(config.ports)).not.toContain(39886);
    expect(Object.values(config.ports)).not.toContain(39887);
  });

  it("keeps Cloud gateway ports out of the worker band and packaged ports", () => {
    const rootsByOffset = new Map([
      [0, "/repo/port-13604"],
      [1, "/repo/port-3079"],
      [3886, "/repo/port-3186"],
      [3887, "/repo/port-6427"],
      [4886, "/repo/port-8460"],
      [4887, "/repo/port-7923"],
      [7998, "/repo/port-57923"],
      [7999, "/repo/port-7517"],
    ]);
    const portsByOffset = new Map(
      [...rootsByOffset].map(([offset, repoRoot]) => [
        offset,
        resolveDevInstanceConfig({ homeDir: "/Users/tester", repoRoot }).ports,
      ]),
    );

    expect(portsByOffset.get(3886)?.cloudPort).toBe(59002);
    expect(portsByOffset.get(3887)?.cloudPort).toBe(59003);
    expect(portsByOffset.get(4886)?.cloudPort).toBe(59000);
    expect(portsByOffset.get(4887)?.cloudPort).toBe(59001);
    expect(portsByOffset.get(7998)?.cloudPort).toBe(42998);
    expect(portsByOffset.get(7999)?.cloudPort).toBe(42999);
    expect(portsByOffset.get(0)?.cloudWorkerPort).toBe(43000);
    expect(portsByOffset.get(1)?.cloudWorkerPort).toBe(43001);
    expect(
      new Set(
        [...portsByOffset.values()].flatMap(
          ({ cloudPort, cloudWorkerPort }) => [cloudPort, cloudWorkerPort],
        ),
      ),
    ).toHaveLength(rootsByOffset.size * 2);
  });

  it("uses the home-relative checkout path for non-managed checkout paths", () => {
    const homeDir = "/Users/tester";
    const repoRoot = "/Users/tester/src/work/bb-feature-copy";

    const config = resolveDevInstanceConfig({ homeDir, repoRoot });

    expect(config.instanceId).toBe(
      expectedDevInstanceId({ homeDir, repoRoot }),
    );
  });

  it("overrides instance selectors while preserving unrelated environment", () => {
    const config = resolveDevInstanceConfig({
      homeDir: "/Users/tester",
      repoRoot: "/Users/tester/.gui-cloudroom-dev/projects/env_q7e5i54kxt/bb",
    });
    const baseEnv: NodeJS.ProcessEnv = {
      ROOM_DATA_DIR: "/Users/tester/.gui-cloudroom-dev",
      ROOM_SERVER_PORT: "3334",
      NODE_ENV: "production",
      OPENAI_API_KEY: "test-key",
    };

    const env = toDevProcessEnv({ baseEnv, config });

    expect(env.OPENAI_API_KEY).toBe("test-key");
    expect(env.NODE_ENV).toBe("development");
    expect(env.ROOM_DATA_DIR).toBe(config.dataDir);
    expect(env.ROOM_SERVER_PORT).toBe(String(config.ports.serverPort));
    expect(env.ROOM_SERVER_URL).toBe(config.serverUrl);
    expect(env.ROOM_HOST_DAEMON_PORT).toBe(String(config.ports.hostDaemonPort));
    expect(env.ROOM_DEV_APP_PORT).toBe(String(config.ports.appPort));
    expect(env.ROOM_DEV_CONNECT_BASE_URL).toBe(
      `http://room.localhost:${config.ports.cloudPort}`,
    );
  });

  it("inherits parent bb skills for managed worktree dev apps", () => {
    const homeDir = "/Users/tester";
    const repoRoot =
      "/Users/tester/.gui-cloudroom-dev/code-bb-abc123/worktrees/env_feature/bb";
    const config = resolveDevInstanceConfig({
      homeDir,
      repoRoot,
    });

    const inheritedSkillsRootPaths = [
      "/Users/tester/.gui-cloudroom-dev/code-bb-abc123/skills",
      "/Users/tester/.gui-cloudroom/skills",
    ];
    expect(resolveInheritedDevSkillsRootPaths({ homeDir, repoRoot })).toEqual(
      inheritedSkillsRootPaths,
    );
    expect(toDevProcessEnv({ baseEnv: {}, config })).toMatchObject({
      ROOM_INHERITED_SKILLS_ROOTS: inheritedSkillsRootPaths.join(path.delimiter),
    });
  });

  it("dedupes inherited bb skills for prod-managed worktree dev apps", () => {
    const homeDir = "/Users/tester";
    const repoRoot = "/Users/tester/.gui-cloudroom/worktrees/env_feature/bb";
    const config = resolveDevInstanceConfig({
      homeDir,
      repoRoot,
    });

    expect(resolveInheritedDevSkillsRootPaths({ homeDir, repoRoot })).toEqual([
      "/Users/tester/.gui-cloudroom/skills",
    ]);
    expect(toDevProcessEnv({ baseEnv: {}, config })).toMatchObject({
      ROOM_INHERITED_SKILLS_ROOTS: "/Users/tester/.gui-cloudroom/skills",
    });
  });

  it("inherits prod bb skills for ordinary checkout dev apps", () => {
    const homeDir = "/Users/tester";
    const repoRoot = "/Users/tester/src/bb";
    const config = resolveDevInstanceConfig({
      homeDir,
      repoRoot,
    });

    expect(resolveInheritedDevSkillsRootPaths({ homeDir, repoRoot })).toEqual([
      "/Users/tester/.gui-cloudroom/skills",
    ]);
    expect(toDevProcessEnv({ baseEnv: {}, config })).toMatchObject({
      ROOM_INHERITED_SKILLS_ROOTS: "/Users/tester/.gui-cloudroom/skills",
    });
  });

  it("strips parent thread context from dev child processes", () => {
    const config = resolveDevInstanceConfig({
      homeDir: "/Users/tester",
      repoRoot: "/Users/tester/src/bb",
    });
    const baseEnv: NodeJS.ProcessEnv = {
      ROOM_ENVIRONMENT_ID: "env_parent",
      ROOM_PROJECT_ID: "proj_parent",
      ROOM_THREAD_ID: "thr_parent",
      ROOM_THREAD_STORAGE:
        "/Users/tester/.gui-cloudroom/thread-storage/thr_parent",
    };

    const env = toDevProcessEnv({ baseEnv, config });

    expect(env.ROOM_ENVIRONMENT_ID).toBeUndefined();
    expect(env.ROOM_THREAD_ID).toBeUndefined();
    expect(env.ROOM_THREAD_STORAGE).toBeUndefined();
    expect(env.ROOM_PROJECT_ID).toBeUndefined();
  });

  it("runs the same persistent dev tasks as pnpm dev", () => {
    expect(createDevTurboCommand()).toEqual({
      args: [
        "exec",
        "turbo",
        "run",
        "dev",
        "--filter=@cloudroom/app",
        "--filter=@cloudroom/server",
        "--filter=@cloudroom/host-daemon",
        "--ui",
        "tui",
        "--concurrency",
        "20",
        "--no-update-notifier",
      ],
      command: "pnpm",
    });
  });

  it("runs the production-style source launcher for worktree start", () => {
    const command = createStartWorktreeCommand();

    expect(command.command).toBe(process.execPath);
    expect(command.args).toEqual([
      "--conditions=source",
      "--import",
      "tsx",
      path.resolve(import.meta.dirname, "../../..", "scripts/start-app.mjs"),
      "--worktree-runtime-policy",
    ]);
  });

  it("accepts only the supported dev launch mode", () => {
    expect(resolveDevLaunchMode([])).toBe("vite");
    expect(resolveDevLaunchMode(["--worktree"])).toBe("worktree");
    expect(() => resolveDevLaunchMode(["--watch"])).toThrow(
      "Expected no arguments, --worktree, or --shared",
    );
  });

  it("uses production serving with checkout-specific dev selectors", () => {
    const config = resolveDevInstanceConfig({
      homeDir: "/Users/tester",
      repoRoot: "/Users/tester/src/bb",
    });

    const env = toDevLaunchProcessEnv({
      baseEnv: {
        ROOM_DATA_DIR: "/Users/tester/.bb",
        ROOM_DEV_APP_PORT: "5173",
        ROOM_TELEMETRY: "true",
        NODE_ENV: "development",
        OPENAI_API_KEY: "test-key",
      },
      config,
      mode: "worktree",
    });

    expect(env).toMatchObject({
      ROOM_DATA_DIR: config.dataDir,
      ROOM_HOST_DAEMON_PORT: String(config.ports.hostDaemonPort),
      ROOM_SERVER_PORT: String(config.ports.serverPort),
      ROOM_SERVER_URL: config.serverUrl,
      ROOM_TELEMETRY: "false",
      NODE_ENV: "production",
      OPENAI_API_KEY: "test-key",
    });
    expect(env.ROOM_DEV_APP_PORT).toBeUndefined();
  });

  it("migrates legacy flat dev data into the checkout instance", async () => {
    const homeDir = await makeTempDir("bb-dev-home-");
    const legacyDataDir = path.join(homeDir, ".gui-cloudroom-dev");
    const config = resolveDevInstanceConfig({
      homeDir,
      repoRoot: path.join(homeDir, "src", "bb"),
    });
    await fs.mkdir(path.join(legacyDataDir, "logs"), { recursive: true });
    await fs.mkdir(path.join(legacyDataDir, "attachments", "proj_test"), {
      recursive: true,
    });
    await fs.mkdir(path.join(legacyDataDir, "worktrees", "env_old", "bb"), {
      recursive: true,
    });
    await fs.mkdir(path.join(legacyDataDir, "dev-supervisors"), {
      recursive: true,
    });
    await fs.writeFile(path.join(legacyDataDir, "bb.db"), "db", "utf8");
    await fs.writeFile(
      path.join(legacyDataDir, "bb.db.backup-20260515-160305"),
      "backup",
      "utf8",
    );
    await fs.writeFile(
      path.join(legacyDataDir, "auth-secret"),
      "secret",
      "utf8",
    );
    await fs.writeFile(
      path.join(legacyDataDir, "attachments", "proj_test", "screenshot.png"),
      "image",
      "utf8",
    );
    await fs.writeFile(path.join(legacyDataDir, "daemon.lock"), "lock", "utf8");
    await fs.writeFile(
      path.join(legacyDataDir, "dev-supervisors", "server.pid"),
      "not-a-pid",
      "utf8",
    );
    const output = { write: vi.fn() };

    const result = await migrateLegacyDevData({ config, output });

    expect(result).toEqual({
      migratedEntries: [
        "attachments",
        "auth-secret",
        "bb.db",
        "bb.db.backup-20260515-160305",
        "logs",
      ],
    });
    await expect(
      fs.readFile(path.join(config.dataDir, "bb.db"), "utf8"),
    ).resolves.toBe("db");
    await expect(
      fs.readFile(path.join(config.dataDir, "auth-secret"), "utf8"),
    ).resolves.toBe("secret");
    await expect(
      fs.readFile(
        path.join(config.dataDir, "attachments", "proj_test", "screenshot.png"),
        "utf8",
      ),
    ).resolves.toBe("image");
    await expect(
      fs.access(path.join(legacyDataDir, "worktrees", "env_old", "bb")),
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(legacyDataDir, "dev-supervisors", "server.pid")),
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(legacyDataDir, "daemon.lock")),
    ).resolves.toBeUndefined();
    expect(output.write).toHaveBeenCalledWith(
      expect.stringContaining(
        `Migrated legacy dev data into ${config.dataDir}`,
      ),
    );
  });

  it("skips migration when the target instance already has data", async () => {
    const homeDir = await makeTempDir("bb-dev-home-");
    const legacyDataDir = path.join(homeDir, ".gui-cloudroom-dev");
    const config = resolveDevInstanceConfig({
      homeDir,
      repoRoot: path.join(homeDir, "src", "bb"),
    });
    await fs.mkdir(legacyDataDir, { recursive: true });
    await fs.mkdir(config.dataDir, { recursive: true });
    await fs.writeFile(path.join(legacyDataDir, "bb.db"), "legacy", "utf8");
    await fs.writeFile(path.join(config.dataDir, "bb.db"), "target", "utf8");

    await expect(migrateLegacyDevData({ config })).resolves.toEqual({
      migratedEntries: [],
      skippedReason: "target-exists",
    });
    await expect(
      fs.readFile(path.join(legacyDataDir, "bb.db"), "utf8"),
    ).resolves.toBe("legacy");
    await expect(
      fs.readFile(path.join(config.dataDir, "bb.db"), "utf8"),
    ).resolves.toBe("target");
  });

  it.each([null, ".bb", ".bb-dev"])(
    "skips absent Cloudroom legacy data without touching %s",
    async (otherProfile) => {
      const homeDir = await makeTempDir("bb-dev-home-");
      const config = resolveDevInstanceConfig({
        homeDir,
        repoRoot: path.join(homeDir, "src", "bb"),
      });
      const otherFile = otherProfile
        ? path.join(homeDir, otherProfile, "bb.db")
        : null;
      if (otherFile) {
        await fs.mkdir(path.dirname(otherFile), { recursive: true });
        await fs.writeFile(otherFile, "unrelated profile", "utf8");
      }

      await expect(migrateLegacyDevData({ config })).resolves.toEqual({
        migratedEntries: [],
        skippedReason: "legacy-data-not-found",
      });
      expect(await pathExists(config.dataDir)).toBe(false);
      if (otherFile) {
        await expect(fs.readFile(otherFile, "utf8")).resolves.toBe(
          "unrelated profile",
        );
      }
    },
  );

  it("skips migration when legacy dev data has no migratable entries", async () => {
    const homeDir = await makeTempDir("bb-dev-home-");
    const legacyDataDir = path.join(homeDir, ".gui-cloudroom-dev");
    const config = resolveDevInstanceConfig({
      homeDir,
      repoRoot: path.join(homeDir, "src", "bb"),
    });
    await fs.mkdir(legacyDataDir, { recursive: true });
    await fs.writeFile(path.join(legacyDataDir, "daemon.lock"), "lock", "utf8");

    await expect(migrateLegacyDevData({ config })).resolves.toEqual({
      migratedEntries: [],
      skippedReason: "legacy-data-empty",
    });
    expect(await pathExists(config.dataDir)).toBe(false);
  });

  it("rolls back already moved entries when migration rename fails", async () => {
    const homeDir = await makeTempDir("bb-dev-home-");
    const legacyDataDir = path.join(homeDir, ".gui-cloudroom-dev");
    const config = resolveDevInstanceConfig({
      homeDir,
      repoRoot: path.join(homeDir, "src", "bb"),
    });
    await fs.mkdir(legacyDataDir, { recursive: true });
    await fs.writeFile(
      path.join(legacyDataDir, "auth-secret"),
      "secret",
      "utf8",
    );
    await fs.writeFile(path.join(legacyDataDir, "bb.db"), "db", "utf8");
    const renameCalls: string[] = [];
    const renameWithInjectedFailure = vi.fn(
      async (sourcePath: string, targetPath: string): Promise<void> => {
        renameCalls.push(path.basename(sourcePath));
        if (renameCalls.length === 1) {
          await fs.rename(sourcePath, targetPath);
          return;
        }

        throw new Error("injected rename failure");
      },
    );

    await expect(
      migrateLegacyDevData({
        config,
        dependencies: {
          rename: renameWithInjectedFailure,
        },
      }),
    ).rejects.toThrow("injected rename failure");

    expect(renameCalls).toEqual(["auth-secret", "bb.db"]);
    await expect(
      fs.readFile(path.join(legacyDataDir, "auth-secret"), "utf8"),
    ).resolves.toBe("secret");
    await expect(
      fs.readFile(path.join(legacyDataDir, "bb.db"), "utf8"),
    ).resolves.toBe("db");
    expect(await pathExists(config.dataDir)).toBe(false);
  });

  it("does not migrate legacy data while a legacy dev supervisor is running", async () => {
    const homeDir = await makeTempDir("bb-dev-home-");
    const legacyDataDir = path.join(homeDir, ".gui-cloudroom-dev");
    const config = resolveDevInstanceConfig({
      homeDir,
      repoRoot: path.join(homeDir, "src", "bb"),
    });
    await fs.mkdir(path.join(legacyDataDir, "dev-supervisors"), {
      recursive: true,
    });
    await fs.writeFile(path.join(legacyDataDir, "bb.db"), "db", "utf8");
    await fs.writeFile(
      path.join(legacyDataDir, "dev-supervisors", "server.pid"),
      `${process.pid}\n`,
      "utf8",
    );

    await expect(migrateLegacyDevData({ config })).resolves.toEqual({
      migratedEntries: [],
      skippedReason: "legacy-dev-process-running",
    });
    await expect(
      fs.readFile(path.join(legacyDataDir, "bb.db"), "utf8"),
    ).resolves.toBe("db");
    expect(await pathExists(config.dataDir)).toBe(false);
  });
});
