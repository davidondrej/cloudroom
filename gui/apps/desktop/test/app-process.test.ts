import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeInheritedFdsOnLinux,
  createRoomAppProcessLaunch,
  createRoomAppProcessEnv,
  resolveRoomAppProcessRuntime,
  runInOwnOomScopeOnLinux,
  startRoomAppProcess,
  type RoomAppProcess,
} from "../src/app-process.js";

interface TempScript {
  path: string;
  root: string;
}

interface WaitForLogArgs {
  process: RoomAppProcess;
  text: string;
}

interface CreateTempScriptArgs {
  contents: string;
}

interface FdCleanupRow {
  bashPath: string;
  extraEnv: Record<string, string>;
  leaked: boolean;
  platform: NodeJS.Platform;
}

// bash reads these at startup, so the launch must stay direct.
const BASH_STARTUP_ENVS: Record<string, string>[] = [
  { BASH_ENV: "/dev/null" },
  { BASHOPTS: "nullglob" },
  { ENV: "/dev/null" },
  { SHELLOPTS: "noexec" },
  { "BASH_FUNC_hook%%": "() { exit 37; }" },
];

const FD_CLEANUP_ROWS: FdCleanupRow[] = [
  { bashPath: "/bin/bash", extraEnv: {}, leaked: false, platform: "linux" },
  { bashPath: "/bin/bash", extraEnv: {}, leaked: true, platform: "darwin" },
  { bashPath: "/missing/bash", extraEnv: {}, leaked: true, platform: "linux" },
  { bashPath: "/dev/null", extraEnv: {}, leaked: true, platform: "linux" },
  ...BASH_STARTUP_ENVS.map((extraEnv) => ({
    bashPath: "/bin/bash",
    extraEnv,
    leaked: true,
    platform: "linux" as const,
  })),
];

const tempScripts: TempScript[] = [];
const processes: RoomAppProcess[] = [];

async function createTempScript(
  args: CreateTempScriptArgs,
): Promise<TempScript> {
  const root = await mkdtemp(join(tmpdir(), "bb-desktop-process-"));
  const path = join(root, "child.mjs");
  await writeFile(path, args.contents, "utf8");
  const script = { path, root };
  tempScripts.push(script);
  return script;
}

function waitForLog(args: WaitForLogArgs): Promise<void> {
  if (args.process.logs.text().includes(args.text)) {
    return Promise.resolve();
  }

  return new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      args.process.childProcess.stdout?.off("data", handleData);
      args.process.childProcess.stderr?.off("data", handleData);
      args.process.childProcess.off("exit", handleExit);
      if (error === undefined) {
        resolvePromise();
      } else {
        rejectPromise(error);
      }
    };
    const handleData = (): void => {
      if (args.process.logs.text().includes(args.text)) {
        finish();
      }
    };
    const handleExit = (): void => {
      finish(
        new Error(
          `Process exited before log line: ${args.text}\n${args.process.logs.text()}`,
        ),
      );
    };

    args.process.childProcess.stdout?.on("data", handleData);
    args.process.childProcess.stderr?.on("data", handleData);
    args.process.childProcess.once("exit", handleExit);
    handleData();
    if (
      args.process.childProcess.exitCode !== null ||
      args.process.childProcess.signalCode !== null
    ) {
      handleExit();
    }
  });
}

afterEach(async () => {
  for (const processEntry of processes.splice(0)) {
    if (
      processEntry.childProcess.exitCode === null &&
      processEntry.childProcess.signalCode === null
    ) {
      await processEntry.stop({
        killSignal: "SIGKILL",
        killTimeoutMs: 1_000,
        signal: "SIGTERM",
        timeoutMs: 5_000,
      });
    }
  }

  while (tempScripts.length > 0) {
    const script = tempScripts.pop();
    if (script !== undefined) {
      await rm(script.root, { force: true, recursive: true });
    }
  }
});

describe("bb app process", () => {
  it("uses the dev Node executable without Electron node mode", () => {
    const env = createRoomAppProcessEnv({
      env: {
        ELECTRON_RUN_AS_NODE: "1",
      },
      runtimeMode: "node",
    });

    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });

  it("uses Electron node mode for packaged runtimes", () => {
    const runtime = resolveRoomAppProcessRuntime({
      env: {},
      isPackaged: true,
      platform: "darwin",
      processExecPath: "/Applications/bb.app/Contents/MacOS/bb",
    });

    expect(runtime).toEqual({
      executablePath: "/Applications/bb.app/Contents/MacOS/bb",
      kind: "direct",
      mode: "electron-node",
    });
    expect(
      createRoomAppProcessEnv({
        env: {},
        runtimeMode: runtime.mode,
      }).ELECTRON_RUN_AS_NODE,
    ).toBe("1");
  });

  it.each([
    { expected: "1", platform: "win32", user: undefined },
    { expected: "0", platform: "win32", user: "0" },
    { expected: undefined, platform: "darwin", user: undefined },
    { expected: undefined, platform: "linux", user: undefined },
  ] as const)(
    "sets NODE_USE_SYSTEM_CA to $expected on $platform when the user set $user",
    ({ expected, platform, user }) => {
      const env = createRoomAppProcessEnv({
        env: user === undefined ? {} : { NODE_USE_SYSTEM_CA: user },
        platform,
        runtimeMode: "electron-node",
      });

      expect(env.NODE_USE_SYSTEM_CA).toBe(expected);
    },
  );

  it("keeps a Windows user's NODE_USE_SYSTEM_CA regardless of env key casing", () => {
    const env = createRoomAppProcessEnv({
      env: { node_use_system_ca: "0" },
      platform: "win32",
      runtimeMode: "electron-node",
    });

    expect(env.node_use_system_ca).toBe("0");
    expect(env.NODE_USE_SYSTEM_CA).toBeUndefined();
  });

  it("reuses the primary AppImage mount for a packaged Linux bridge", () => {
    const runtime = resolveRoomAppProcessRuntime({
      env: {
        APPIMAGE: "/home/user/Apps/bb-x86_64.AppImage",
        APPDIR: "/tmp/.mount_bb",
      },
      isPackaged: true,
      platform: "linux",
      processExecPath: "/tmp/.mount_bb/bb",
    });

    expect(runtime).toEqual({
      executablePath: "/tmp/.mount_bb/bb",
      kind: "direct",
      mode: "electron-node",
    });
    const launch = createRoomAppProcessLaunch({
      bridgePath: "/tmp/.mount_bb/resources/app.asar.unpacked/bridge.mjs",
      env: {},
      platform: "linux",
      runtime,
    });
    expect(launch).toEqual({
      args: [
        "--max-semi-space-size=1",
        "/tmp/.mount_bb/resources/app.asar.unpacked/bridge.mjs",
      ],
      env: { ELECTRON_RUN_AS_NODE: "1" },
      executablePath: "/tmp/.mount_bb/bb",
    });
  });

  it("uses the inner executable for an unpacked Linux build", () => {
    expect(
      resolveRoomAppProcessRuntime({
        env: {},
        isPackaged: true,
        platform: "linux",
        processExecPath: "/opt/bb/bb",
      }),
    ).toEqual({
      executablePath: "/opt/bb/bb",
      kind: "direct",
      mode: "electron-node",
    });
  });

  it("requires the host Node executable in desktop dev mode", () => {
    expect(() =>
      resolveRoomAppProcessRuntime({
        env: {},
        isPackaged: false,
        platform: "linux",
        processExecPath: "/path/to/electron",
      }),
    ).toThrow("ROOM_DESKTOP_NODE_EXEC_PATH is required");

    expect(
      resolveRoomAppProcessRuntime({
        env: {
          ROOM_DESKTOP_NODE_EXEC_PATH: "/usr/local/bin/node",
        },
        isPackaged: false,
        platform: "linux",
        processExecPath: "/path/to/electron",
      }),
    ).toEqual({
      executablePath: "/usr/local/bin/node",
      kind: "direct",
      mode: "node",
    });
  });

  it.runIf(process.platform === "linux").each(FD_CLEANUP_ROWS)(
    "closes a stray inherited fd 201: $platform via $bashPath with $extraEnv",
    async ({ bashPath, extraEnv, platform, leaked }) => {
      const launch = closeInheritedFdsOnLinux({
        bashPath,
        launch: {
          args: [
            "-e",
            'process.stdout.write(String(require("fs").existsSync("/proc/self/fd/201")) + " " + String(process.env.OLDPWD))',
          ],
          env: { PATH: process.env.PATH, ...extraEnv },
          executablePath: process.execPath,
        },
        platform,
      });
      // stdio slot 201 plants an inheritable fd 201 in the child, like the
      // Chromium descriptors Electron's main process leaks.
      const strayFd = openSync("/dev/null", "r");
      const stdio = Array.from({ length: 202 }, (_, fd) =>
        fd === 1 ? "pipe" : fd === 201 ? strayFd : "ignore",
      );
      const child = spawn(launch.executablePath, launch.args, {
        env: launch.env,
        stdio,
      });
      closeSync(strayFd);
      let output = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      await new Promise((resolveExit) => child.once("exit", resolveExit));
      expect(output).toBe(`${String(leaked)} undefined`);
    },
  );

  it.runIf(process.platform === "linux").each([
    { calls: 2, probe: 0, unit: "app-gnome-cloudroom-7.scope" },
    { calls: 1, probe: 1, unit: "app-cloudroom@autostart.service" },
    { calls: 0, probe: 0, unit: "session-3.scope" },
  ])(
    "runs room-runtime in its own OOM scope from $unit, probe exit $probe",
    async ({ calls: expectedCalls, probe, unit }) => {
      const { root } = await createTempScript({ contents: "" });
      // Stands in for systemd-run --scope: logs its args, then execs the command
      // with the env it got (sh adds PWD; the real one doesn't).
      await writeFile(
        join(root, "systemd-run"),
        `#!/bin/sh\nunset PWD; echo "$*" >> "${root}/calls"\n[ ${String(probe)} = 0 ] || exit 1\nwhile [ "$1" != -- ]; do shift; done; shift; exec "$@"\n`,
        { mode: 0o755 },
      );
      const direct = {
        args: [
          "-e",
          "process.stdout.write(`${process.pid} ${process.env.PWD} ${process.argv[1]}`)",
          "${HOME} $$",
        ],
        env: { PATH: `${root}:${process.env.PATH ?? ""}` },
        executablePath: process.execPath,
      };
      const launch = runInOwnOomScopeOnLinux({
        cgroup: `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}\n`,
        launch: direct,
        platform: "linux",
      });
      const result = await new Promise<{ output: string; pid: number }>(
        (resolveRun) => {
          const child = spawn(launch.executablePath, launch.args, {
            env: launch.env,
          });
          let output = "";
          child.stdout.on(
            "data",
            (chunk: Buffer) => (output += chunk.toString("utf8")),
          );
          child.once("close", () =>
            resolveRun({ output, pid: child.pid ?? 0 }),
          );
        },
      );
      const calls = await readFile(join(root, "calls"), "utf8").catch(() => "");

      expect(launch === direct).toBe(expectedCalls === 0);
      expect(result.output).toBe(`${String(result.pid)} undefined \${HOME} $$`);
      expect(calls.split("\n").filter(Boolean)).toHaveLength(expectedCalls);
      if (expectedCalls === 2) {
        expect(calls).toContain(
          `-p OOMPolicy=continue -p PartOf=${unit} -- ${process.execPath} -e`,
        );
      }
    },
  );

  it("escalates to SIGKILL when the bridge ignores SIGTERM", async () => {
    const script = await createTempScript({
      contents: `
import { spawn } from "node:child_process";
const grandchild = spawn(
  process.execPath,
  ["-e", "setInterval(() => undefined, 1000)"],
  { stdio: "ignore" },
);
process.on("SIGTERM", () => {
  process.stdout.write("ignored SIGTERM\\n");
});
process.stdout.write(\`ready grandchild=\${grandchild.pid}\\n\`);
setInterval(() => undefined, 1000);
`,
    });
    const processEntry = startRoomAppProcess({
      bridgePath: script.path,
      cwd: script.root,
      env: process.env,
      logLineLimit: 20,
      runtime: {
        executablePath: process.execPath,
        kind: "direct",
        mode: "node",
      },
    });
    processes.push(processEntry);
    await waitForLog({
      process: processEntry,
      text: "ready grandchild=",
    });
    const grandchildPid = Number(
      processEntry.logs.text().match(/grandchild=(\d+)/u)?.[1],
    );
    if (process.platform === "linux") {
      const stat = await readFile(`/proc/${String(processEntry.pid)}/stat`, "utf8");
      const pgid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
      expect(pgid).toBe(processEntry.pid);
    }
    processEntry.childProcess.kill("SIGTERM");
    await waitForLog({
      process: processEntry,
      text: "ignored SIGTERM",
    });
    const killSpy = vi.spyOn(processEntry.childProcess, "kill");

    await processEntry.stop({
      killSignal: "SIGKILL",
      killTimeoutMs: 1_000,
      signal: "SIGTERM",
      timeoutMs: 50,
    });

    const exit = await processEntry.exit;
    expect(killSpy).toHaveBeenNthCalledWith(1, "SIGTERM");
    expect(killSpy).toHaveBeenNthCalledWith(2, "SIGKILL");
    expect(exit.signal).toBe("SIGKILL");
    if (process.platform === "linux") {
      await vi.waitFor(() => {
        expect(() => process.kill(grandchildPid, 0)).toThrow();
      });
    } else {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
  });
});
