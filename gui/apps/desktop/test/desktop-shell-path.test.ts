import { describe, expect, it } from "vitest";
import {
  dropOwnAppImageMountPaths,
  dropStaleAppImageMountPaths,
  ensurePackagedUserShellPath,
  type DesktopShellPathLogger,
  type ShellPathSpawnResult,
  type SpawnLoginShellPath,
  type SpawnLoginShellPathArgs,
} from "../src/desktop-shell-path.js";

interface FakeSpawn {
  calls: SpawnLoginShellPathArgs[];
  spawn: SpawnLoginShellPath;
}

interface CreateSpawnResultArgs {
  error?: Error;
  signal?: NodeJS.Signals | null;
  status?: number | null;
  stderr?: string;
  stdout?: string;
}

interface CreateFakeSpawnArgs {
  result: ShellPathSpawnResult;
}

interface WarningLogger {
  logger: DesktopShellPathLogger;
  warnings: string[];
}

function createSpawnResult(args: CreateSpawnResultArgs): ShellPathSpawnResult {
  return {
    ...(args.error === undefined ? {} : { error: args.error }),
    signal: args.signal ?? null,
    status: args.status ?? 0,
    stderr: args.stderr ?? "",
    stdout: args.stdout ?? "",
  };
}

// What the login shell prints for the PATH command, between its markers.
function shellOutput(...values: string[]): string {
  return `__CLOUDROOM_SHELL_PATH_START__\0${values.join("\0")}\0__CLOUDROOM_SHELL_PATH_END__`;
}

function createFakeSpawn(args: CreateFakeSpawnArgs): FakeSpawn {
  const calls: SpawnLoginShellPathArgs[] = [];
  return {
    calls,
    spawn(spawnArgs) {
      calls.push(spawnArgs);
      return args.result;
    },
  };
}

function createWarningLogger(): WarningLogger {
  const warnings: string[] = [];
  return {
    logger: {
      warn(message) {
        warnings.push(message);
      },
    },
    warnings,
  };
}

function failIfSpawned(): SpawnLoginShellPath {
  return () => {
    throw new Error("shell spawn should not run");
  };
}

describe("desktop shell PATH loading", () => {
  it("uses the macOS login shell PATH for packaged desktop launches", async () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
    const shellPath = "/Users/sawyerhood/.bun/bin:/usr/bin:/bin";
    const fakeSpawn = createFakeSpawn({
      result: createSpawnResult({ stdout: shellOutput(shellPath) }),
    });
    const warningLogger = createWarningLogger();

    const result = await ensurePackagedUserShellPath({
      env,
      isPackaged: true,
      logger: warningLogger.logger,
      platform: "darwin",
      spawnLoginShellPath: fakeSpawn.spawn,
    });

    expect(result).toEqual({ kind: "updated", path: shellPath });
    expect(env.PATH).toBe(shellPath);
    expect(env.CLOUDROOM_SHELL_PATH).toBe(shellPath);
    expect(warningLogger.warnings).toEqual([]);
    expect(fakeSpawn.calls).toEqual([
      {
        args: [
          "-ilc",
          'printf "__CLOUDROOM_SHELL_PATH_START__\\0%s\\0%s\\0%s\\0%s\\0__CLOUDROOM_SHELL_PATH_END__" "$PATH" "$DO_NOT_TRACK" "$CLOUDROOM_TELEMETRY" "$ROOM_TELEMETRY"',
        ],
        command: "/bin/zsh",
        timeoutMs: 4_000,
      },
    ]);
  });

  it("imports telemetry opt-out variables from the login shell without overriding explicit ones", async () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      ROOM_TELEMETRY: "true",
    };
    const shellPath = "/opt/homebrew/bin:/usr/bin:/bin";
    const fakeSpawn = createFakeSpawn({
      result: createSpawnResult({
        stdout: shellOutput(shellPath, "1", "false", "false"),
      }),
    });

    await ensurePackagedUserShellPath({
      env,
      isPackaged: true,
      logger: createWarningLogger().logger,
      platform: "darwin",
      spawnLoginShellPath: fakeSpawn.spawn,
    });

    expect(env.PATH).toBe(shellPath);
    expect(env.DO_NOT_TRACK).toBe("1");
    expect(env.CLOUDROOM_TELEMETRY).toBe("false");
    expect(env.ROOM_TELEMETRY).toBe("true");
  });

  it("ignores a login banner and logout output around the shell values (#4611)", async () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
    const shellPath = "/home/user/.local/bin:/usr/bin:/bin";
    const banner = "\u001b[1;34mWelcome to Bazzite\u001b[0m\n● Status: ok\n";
    const fakeSpawn = createFakeSpawn({
      result: createSpawnResult({
        stdout: `${banner}${shellOutput(shellPath, "1", "false", "")}bye\n`,
      }),
    });

    const result = await ensurePackagedUserShellPath({
      env,
      isPackaged: true,
      logger: createWarningLogger().logger,
      platform: "linux",
      spawnLoginShellPath: fakeSpawn.spawn,
    });

    expect(result).toEqual({ kind: "updated", path: shellPath });
    expect(env.CLOUDROOM_SHELL_PATH).toBe(shellPath);
    expect(env.DO_NOT_TRACK).toBe("1");
    expect(env.CLOUDROOM_TELEMETRY).toBe("false");
    expect(env.ROOM_TELEMETRY).toBeUndefined();
  });

  it("keeps the inherited PATH when the shell output misses a marker", async () => {
    for (const stdout of [
      "Welcome\n/home/user/bin:/usr/bin",
      "__CLOUDROOM_SHELL_PATH_START__\0/home/user/bin",
    ]) {
      const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
      const warningLogger = createWarningLogger();

      const result = await ensurePackagedUserShellPath({
        env,
        isPackaged: true,
        logger: warningLogger.logger,
        platform: "linux",
        spawnLoginShellPath: createFakeSpawn({
          result: createSpawnResult({ stdout }),
        }).spawn,
      });

      expect(result).toEqual({ kind: "unchanged", reason: "missing-marker" });
      expect(env.PATH).toBe("/usr/bin:/bin");
      expect(env.CLOUDROOM_SHELL_PATH).toBeUndefined();
      expect(warningLogger.warnings[0]).toContain("no PATH markers");
    }
  });

  it("leaves PATH alone in desktop dev mode", async () => {
    const env: NodeJS.ProcessEnv = { PATH: "/opt/homebrew/bin:/usr/bin:/bin" };
    const warningLogger = createWarningLogger();

    const result = await ensurePackagedUserShellPath({
      env,
      isPackaged: false,
      logger: warningLogger.logger,
      platform: "darwin",
      spawnLoginShellPath: failIfSpawned(),
    });

    expect(result).toEqual({ kind: "skipped", reason: "not-packaged" });
    expect(env.PATH).toBe("/opt/homebrew/bin:/usr/bin:/bin");
    expect(warningLogger.warnings).toEqual([]);
  });

  it("falls back to the inherited PATH when the shell spawn fails", async () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
    const fakeSpawn = createFakeSpawn({
      result: createSpawnResult({ error: new Error("spawn failed") }),
    });
    const warningLogger = createWarningLogger();

    const result = await ensurePackagedUserShellPath({
      env,
      isPackaged: true,
      logger: warningLogger.logger,
      platform: "darwin",
      spawnLoginShellPath: fakeSpawn.spawn,
    });

    expect(result).toEqual({ kind: "unchanged", reason: "shell-error" });
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(warningLogger.warnings).toEqual([
      "Could not load the user shell PATH for the packaged desktop app: spawn failed. Continuing with the inherited PATH.",
    ]);
  });

  it("falls back to the inherited PATH when shell PATH loading times out", async () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
    const fakeSpawn = createFakeSpawn({
      result: createSpawnResult({
        error: new Error("spawnSync /bin/zsh ETIMEDOUT"),
        signal: "SIGTERM",
      }),
    });
    const warningLogger = createWarningLogger();

    const result = await ensurePackagedUserShellPath({
      env,
      isPackaged: true,
      logger: warningLogger.logger,
      platform: "darwin",
      spawnLoginShellPath: fakeSpawn.spawn,
    });

    expect(result).toEqual({ kind: "unchanged", reason: "shell-error" });
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.CLOUDROOM_SHELL_PATH).toBeUndefined();
    expect(warningLogger.warnings[0]).toContain("ETIMEDOUT");
  });

  it("uses the configured Linux login shell", async () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      SHELL: "/usr/bin/fish",
    };
    const shellPath = "/home/user/.local/bin:/usr/bin:/bin";
    const fakeSpawn = createFakeSpawn({
      result: createSpawnResult({ stdout: shellOutput(shellPath) }),
    });

    const result = await ensurePackagedUserShellPath({
      env,
      isPackaged: true,
      logger: createWarningLogger().logger,
      platform: "linux",
      spawnLoginShellPath: fakeSpawn.spawn,
    });

    expect(result).toEqual({ kind: "updated", path: shellPath });
    expect(env.PATH).toBe(shellPath);
    expect(fakeSpawn.calls).toEqual([
      {
        args: [
          "-ilc",
          'printf "__CLOUDROOM_SHELL_PATH_START__\\0%s\\0%s\\0%s\\0%s\\0__CLOUDROOM_SHELL_PATH_END__" "$PATH" "$DO_NOT_TRACK" "$CLOUDROOM_TELEMETRY" "$ROOM_TELEMETRY"',
        ],
        command: "/usr/bin/fish",
        timeoutMs: 4_000,
      },
    ]);
  });

  it("falls back to bash when Linux SHELL is unset", async () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
    const fakeSpawn = createFakeSpawn({
      result: createSpawnResult({
        stdout: shellOutput("/home/user/bin:/usr/bin:/bin"),
      }),
    });

    await ensurePackagedUserShellPath({
      env,
      isPackaged: true,
      logger: createWarningLogger().logger,
      platform: "linux",
      spawnLoginShellPath: fakeSpawn.spawn,
    });

    expect(fakeSpawn.calls[0]?.command).toBe("/bin/bash");
  });

  it("skips unsupported platforms", async () => {
    const env: NodeJS.ProcessEnv = { PATH: "C:\\Windows\\System32" };

    const result = await ensurePackagedUserShellPath({
      env,
      isPackaged: true,
      logger: createWarningLogger().logger,
      platform: "win32",
      spawnLoginShellPath: failIfSpawned(),
    });

    expect(result).toEqual({
      kind: "skipped",
      reason: "unsupported-platform",
    });
    expect(env.PATH).toBe("C:\\Windows\\System32");
  });

  it("saves the shell PATH for Cloud agents without any AppImage folder, each entry once (#5638)", async () => {
    // An extracted run's $APPDIR, beside another AppImage's mount and an extract-and-run folder.
    const own = "/opt/squashfs-root";
    const env: NodeJS.ProcessEnv = { APPDIR: `${own}/` };
    // The login shell kept what AppRun and the session put on PATH, and added ~/.local/bin again.
    const shellPath = `/home/me/.local/bin:${own}:${own}/usr/sbin:/home/me/.local/bin:/tmp/.mount_CloudrAbC123:/tmp/.mount_CloudrAbC123/usr/sbin:/tmp/appimage_extracted_0a1b/usr/bin:/opt/squashfs-rootx/bin:/usr/bin`;
    const fakeSpawn = createFakeSpawn({
      result: createSpawnResult({ stdout: shellOutput(shellPath) }),
    });

    await ensurePackagedUserShellPath({
      env,
      isPackaged: true,
      logger: createWarningLogger().logger,
      platform: "linux",
      spawnLoginShellPath: fakeSpawn.spawn,
    });
    // The app's own PATH keeps them.
    expect(env.PATH).toBe(shellPath);
    expect(env.CLOUDROOM_SHELL_PATH).toBe(
      "/home/me/.local/bin:/opt/squashfs-rootx/bin:/usr/bin",
    );
  });

  it("drops only earlier AppRun roots at startup, and this app's own at the update handoff (#3010)", () => {
    const old = "/tmp/.mount_CloudrOLD123";
    const now = "/tmp/.mount_CloudrNEW456";
    // Shares the old root's prefix but is another directory: it stays.
    const sibling = `${old}x/bin`;
    // Looks like an AppRun pair but is no AppImage mount: it stays.
    const tool = "/opt/toolchain:/opt/toolchain/usr/sbin";
    // Another AppImage's mount in the same folder: it stays.
    const other = "/tmp/.mount_OtherAAAAAA:/tmp/.mount_OtherAAAAAA/usr/sbin";
    const env: NodeJS.ProcessEnv = {
      APPDIR: now,
      APPIMAGE: "/home/me/Cloudroom.AppImage",
      CLOUDROOM_SHELL_PATH: `${old}:${old}/usr/sbin:/usr/bin`,
      LD_LIBRARY_PATH: `${now}/usr/lib:${old}/usr/lib:`,
      PATH: `${now}:${now}/usr/sbin:${old}:${old}/usr/sbin:${sibling}:${tool}:${other}:/usr/bin`,
    };

    dropStaleAppImageMountPaths(env);
    expect(env.PATH).toBe(
      `${now}:${now}/usr/sbin:${sibling}:${tool}:${other}:/usr/bin`,
    );
    expect(env.LD_LIBRARY_PATH).toBe(`${now}/usr/lib:`);
    expect(env.CLOUDROOM_SHELL_PATH).toBe("/usr/bin");

    dropOwnAppImageMountPaths(env);
    expect(env.PATH).toBe(`${sibling}:${tool}:${other}:/usr/bin`);
    // Only a separator was left.
    expect(env.LD_LIBRARY_PATH).toBeUndefined();
  });
});
