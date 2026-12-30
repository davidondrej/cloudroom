import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants as fsConstants, readFileSync } from "node:fs";
import {
  hasProcessExited,
  waitForProcessExit,
  waitForProcessExitWithTimeout,
  type ChildProcessExitResult,
} from "@cloudroom/config/child-process-exit";

interface RuntimeLogBuffer {
  append(chunk: Buffer | string): void;
  text(): string;
}

interface CreateRuntimeLogBufferArgs {
  maxLines: number;
}

interface StartRoomAppProcessArgs {
  bridgePath: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  logLineLimit: number;
  runtime: RoomAppProcessRuntime;
}

export interface RoomAppProcess {
  childProcess: ChildProcess;
  exit: Promise<RoomAppProcessExit>;
  logs: RuntimeLogBuffer;
  pid: number;
  stop(args: StopRoomAppProcessArgs): Promise<void>;
}

export type RoomAppProcessExit = ChildProcessExitResult;

interface StopRoomAppProcessArgs {
  killSignal: NodeJS.Signals;
  killTimeoutMs: number;
  signal: NodeJS.Signals;
  timeoutMs: number;
}

type RoomAppProcessRuntimeMode = "electron-node" | "node";

interface RoomAppProcessRuntime {
  executablePath: string;
  kind: "direct";
  mode: RoomAppProcessRuntimeMode;
}

interface CreateRoomAppProcessLaunchArgs {
  bridgePath: string;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  runtime: RoomAppProcessRuntime;
}

interface RoomAppProcessLaunch {
  args: string[];
  env: NodeJS.ProcessEnv;
  executablePath: string;
}

interface CreateRoomAppProcessEnvArgs {
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  runtimeMode: RoomAppProcessRuntimeMode;
}

interface ResolveRoomAppProcessRuntimeArgs {
  env: NodeJS.ProcessEnv;
  isPackaged: boolean;
  platform: NodeJS.Platform;
  processExecPath: string;
}

function createRuntimeLogBuffer(
  args: CreateRuntimeLogBufferArgs,
): RuntimeLogBuffer {
  const lines: string[] = [];

  return {
    append(chunk) {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
      for (const line of text.split(/\r?\n/u)) {
        if (line.length === 0) {
          continue;
        }
        lines.push(line);
      }
      while (lines.length > args.maxLines) {
        lines.shift();
      }
    },
    text() {
      return lines.join("\n");
    },
  };
}

export function createRoomAppProcessEnv(
  args: CreateRoomAppProcessEnvArgs,
): NodeJS.ProcessEnv {
  if (args.runtimeMode === "electron-node") {
    const env: NodeJS.ProcessEnv = { ...args.env, ELECTRON_RUN_AS_NODE: "1" };
    // Node trusts only its bundled roots. A company VPN or proxy that inspects HTTPS signs with its own root, which
    // Windows trusts, so also load Windows' store (read at process start). It adds roots, never replaces them.
    if ((args.platform ?? process.platform) === "win32") {
      const hasSystemCaEnv = Object.entries(env).some(
        ([key, value]) =>
          key.toUpperCase() === "NODE_USE_SYSTEM_CA" && value !== undefined,
      );
      if (!hasSystemCaEnv) {
        env.NODE_USE_SYSTEM_CA = "1";
      }
    }
    return env;
  }

  const env = { ...args.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

export function resolveRoomAppProcessRuntime(
  args: ResolveRoomAppProcessRuntimeArgs,
): RoomAppProcessRuntime {
  if (args.isPackaged) {
    // Reuse the primary executable (including Linux AppImage's single FUSE mount) so the
    // OS shares read-only Electron binary pages across GUI, server, daemon, and workers.
    return {
      executablePath: args.processExecPath,
      kind: "direct",
      mode: "electron-node",
    };
  }

  const rawNodeExecPath = args.env.ROOM_DESKTOP_NODE_EXEC_PATH?.trim();
  if (rawNodeExecPath === undefined || rawNodeExecPath.length === 0) {
    throw new Error(
      "ROOM_DESKTOP_NODE_EXEC_PATH is required in desktop dev mode. Launch through apps/desktop/scripts/run-electron-dev.mjs.",
    );
  }

  return {
    executablePath: rawNodeExecPath,
    kind: "direct",
    mode: "node",
  };
}

export function createRoomAppProcessLaunch(
  args: CreateRoomAppProcessLaunchArgs,
): RoomAppProcessLaunch {
  const env = createRoomAppProcessEnv({
    env: args.env,
    platform: args.platform,
    runtimeMode: args.runtime.mode,
  });
  return {
    // room-runtime is an idle supervisor after launch; keep its V8 nursery tiny.
    args: ["--max-semi-space-size=1", args.bridgePath],
    env,
    executablePath: args.runtime.executablePath,
  };
}

interface CloseInheritedFdsArgs {
  bashPath?: string;
  launch: RoomAppProcessLaunch;
  platform: NodeJS.Platform;
}

const LINUX_BASH_PATH = "/bin/bash";
// bash reads these before the script runs: they could stop startup or skip
// the fd cleanup, so with any of them set room-runtime spawns directly.
const BASH_STARTUP_ENV_KEYS = ["BASH_ENV", "BASHOPTS", "ENV", "SHELLOPTS"];
// Vars bash adds when the parent did not set them. Its exec still adds
// SHLVL=0, which a login shell treats the same as an unset SHLVL.
const BASH_ADDED_ENV_KEYS = ["OLDPWD", "PWD"];

// Electron's main process holds many descriptors without close-on-exec
// (Chromium shared memory, .pak files, sockets), and Node's spawn keeps them
// open in the child. room-runtime, the host daemon, terminals and agent tools all
// inherited them (#1089). On Linux, close every fd above stdio in a bash that
// then execs the real command, keeping the same PID. dash cannot close fds
// above 9, so without bash this spawns directly, as before.
function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function closeInheritedFdsOnLinux(
  args: CloseInheritedFdsArgs,
): RoomAppProcessLaunch {
  const bashPath = args.bashPath ?? LINUX_BASH_PATH;
  const env = args.launch.env;
  if (
    args.platform !== "linux" ||
    BASH_STARTUP_ENV_KEYS.some((key) => env[key] !== undefined) ||
    Object.keys(env).some((key) => key.startsWith("BASH_FUNC_")) ||
    !isExecutable(bashPath)
  ) {
    return args.launch;
  }
  const addedKeys = BASH_ADDED_ENV_KEYS.filter((key) => env[key] === undefined);
  const unset = addedKeys.length > 0 ? `unset ${addedKeys.join(" ")}; ` : "";
  const script =
    'for f in /proc/self/fd/*; do n="${f##*/}"; ' +
    '[ "$n" -gt 2 ] 2>/dev/null && eval "exec $n>&-"; done; ' +
    `${unset}exec "$0" "$@"`;
  return {
    args: [
      "--noprofile",
      "--norc",
      "-c",
      script,
      args.launch.executablePath,
      ...args.launch.args,
    ],
    env,
    executablePath: bashPath,
  };
}

interface RunInOwnOomScopeArgs {
  cgroup?: string;
  launch: RoomAppProcessLaunch;
  platform: NodeJS.Platform;
}

// A desktop launcher starts Cloudroom in an app-*.scope or app-*.service, and
// systemd 252+ stops that whole unit when the kernel OOM-kills any process in
// it, so one runaway agent closed Cloudroom and every thread (#3992). A running
// unit's OOMPolicy can't be changed, so room-runtime and its agents get their
// own scope with OOMPolicy=continue, stopped along with the app's unit
// (PartOf=). systemd-run execs the runtime, keeping its PID. If the probe fails
// (no user manager, systemd before 254), the runtime starts in place, as before.
const APP_UNIT_PATTERN = /^app-[\w:.\\@-]+\.(?:scope|service)$/u;
const SCOPE_RUN =
  'systemd-run --user --scope --quiet --collect --expand-environment=no -p OOMPolicy=continue -p "PartOf=$u" --';

export function runInOwnOomScopeOnLinux(
  args: RunInOwnOomScopeArgs,
): RoomAppProcessLaunch {
  if (args.platform !== "linux" || !isExecutable("/bin/sh")) {
    return args.launch;
  }
  let cgroup = args.cgroup;
  try {
    cgroup ??= readFileSync("/proc/self/cgroup", "utf8");
  } catch {
    return args.launch;
  }
  const unit = /^0::\/(?:.*\/)?([^/\n]+)$/mu.exec(cgroup)?.[1];
  if (unit === undefined || !APP_UNIT_PATTERN.test(unit)) {
    return args.launch;
  }
  // sh adds PWD, like bash above.
  const unset = args.launch.env.PWD === undefined ? "unset PWD; " : "";
  const script =
    `${unset}u=$1; shift; ${SCOPE_RUN} true >/dev/null 2>&1 && ` +
    `exec ${SCOPE_RUN} "$0" "$@"; exec "$0" "$@"`;
  return {
    args: ["-c", script, args.launch.executablePath, unit, ...args.launch.args],
    env: args.launch.env,
    executablePath: "/bin/sh",
  };
}

export function startRoomAppProcess(args: StartRoomAppProcessArgs): RoomAppProcess {
  const logs = createRuntimeLogBuffer({ maxLines: args.logLineLimit });
  const directLaunch = createRoomAppProcessLaunch({
    bridgePath: args.bridgePath,
    env: args.env,
    runtime: args.runtime,
  });
  const launch = closeInheritedFdsOnLinux({
    launch: runInOwnOomScopeOnLinux({
      launch: directLaunch,
      platform: process.platform,
    }),
    platform: process.platform,
  });
  // Detach on Linux so closing the launch terminal (SIGHUP) cannot kill room-runtime.
  const detached = process.platform === "linux";
  const spawnLaunch = (target: RoomAppProcessLaunch): ChildProcess =>
    spawn(target.executablePath, target.args, {
      cwd: args.cwd,
      detached,
      env: target.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  let childProcess = spawnLaunch(launch);
  if (launch !== directLaunch && childProcess.pid === undefined) {
    // The bash wrapper could not start: launch directly, as before.
    childProcess.once("error", () => undefined);
    childProcess = spawnLaunch(directLaunch);
  }
  const pid = childProcess.pid;
  if (pid === undefined) {
    throw new Error("room-runtime child process did not expose a PID");
  }

  if (childProcess.stdout !== null) {
    childProcess.stdout.on("data", (chunk: Buffer) => {
      logs.append(chunk);
    });
  }

  if (childProcess.stderr !== null) {
    childProcess.stderr.on("data", (chunk: Buffer) => {
      logs.append(chunk);
    });
  }

  const exit = waitForProcessExit(childProcess);

  return {
    childProcess,
    exit,
    logs,
    pid,
    async stop(stopArgs) {
      if (hasProcessExited(childProcess)) {
        return;
      }
      childProcess.kill(stopArgs.signal);
      const gracefulResult = await waitForProcessExitWithTimeout({
        childProcess,
        timeoutMs: stopArgs.timeoutMs,
      });
      if (gracefulResult === "exited") {
        return;
      }

      if (!hasProcessExited(childProcess)) {
        childProcess.kill(stopArgs.killSignal);
        if (detached) {
          try {
            process.kill(-pid, stopArgs.killSignal);
          } catch (error) {
            if (
              typeof error !== "object" ||
              error === null ||
              !("code" in error) ||
              error.code !== "ESRCH"
            ) {
              throw error;
            }
          }
        }
      }
      await waitForProcessExitWithTimeout({
        childProcess,
        timeoutMs: stopArgs.killTimeoutMs,
      });
    },
  };
}
