import { spawnPortableProcess } from "@cloudroom/process-utils";
import { resolveSupervisorPidPath } from "./dev-restart-utils.js";
import {
  removePidFileSync,
  writePidFile,
  type WritePidFileRequest,
} from "./pid-file.js";
import {
  installTerminationSignalForwarding,
  killProcessIfRunning,
  waitForProcessExit,
  type ForwardedSignal,
  type ProcessExitResult,
} from "./process-helpers.js";

export interface DevSupervisorChildSpawnRequest {
  args: string[];
  command: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

export interface DevSupervisorUnexpectedRestartBackoff {
  initialDelayMs: number;
  maxDelayMs: number;
  stableChildRuntimeMs: number;
}

export interface DevSupervisorOptions {
  childArgs: string[];
  childCommand: string;
  childCwd: string;
  childEnv?: NodeJS.ProcessEnv;
  unexpectedRestartBackoff: DevSupervisorUnexpectedRestartBackoff;
  serviceName: string;
}

export type DevSupervisorTimerCallback = () => void;
export type DevSupervisorRestartSignalHandler = () => void;
export type DevSupervisorSignalHandlerCleanup = () => void;
export type DevSupervisorExitHandler = () => void;
export type DevSupervisorTerminationSignalHandler = (
  signal: ForwardedSignal,
) => void;

export interface DevSupervisorChildProcess {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal: NodeJS.Signals): void;
  waitForExit(): Promise<ProcessExitResult>;
}

export interface DevSupervisorTimer {
  clear(): void;
  unref(): void;
}

export interface DevSupervisorRuntime {
  readonly currentPid: number;
  now(): number;
  setTimeout(
    callback: DevSupervisorTimerCallback,
    delayMs: number,
  ): DevSupervisorTimer;
  spawnChildProcess(
    request: DevSupervisorChildSpawnRequest,
  ): DevSupervisorChildProcess;
  installTerminationSignalForwarding(
    handler: DevSupervisorTerminationSignalHandler,
  ): DevSupervisorSignalHandlerCleanup;
  installRestartSignalHandler(
    handler: DevSupervisorRestartSignalHandler,
  ): DevSupervisorSignalHandlerCleanup;
  registerExitHandler(handler: DevSupervisorExitHandler): void;
  resolvePidPath(serviceName: string): string;
  writePidFile(request: WritePidFileRequest): Promise<void>;
  removePidFileSync(pidPath: string): void;
  writeStdout(message: string): void;
  writeStderr(message: string): void;
  setExitCode(code: number): void;
}

export interface RunDevSupervisorWithRuntimeArgs {
  options: DevSupervisorOptions;
  runtime: DevSupervisorRuntime;
}

export const DEFAULT_UNEXPECTED_RESTART_BACKOFF: DevSupervisorUnexpectedRestartBackoff =
  {
    initialDelayMs: 1_000,
    maxDelayMs: 10_000,
    stableChildRuntimeMs: 30_000,
  };

const FORCE_KILL_MS = 5_000;

const backoffDelay = (attempt: number, baseMs: number, maxMs: number): number =>
  Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));

const formatDelay = (ms: number): string =>
  ms % 1_000 === 0 ? `${ms / 1_000}s` : `${ms}ms`;
const childAlive = (c: DevSupervisorChildProcess): boolean =>
  c.exitCode === null && c.signalCode === null;

function defaultNodeRuntime(): DevSupervisorRuntime {
  return {
    currentPid: process.pid,
    now: Date.now,
    setTimeout(cb, ms) {
      const t = setTimeout(cb, ms);
      return { clear: () => clearTimeout(t), unref: () => void t.unref() };
    },
    spawnChildProcess(req) {
      const child = spawnPortableProcess({
        args: req.args,
        command: req.command,
        cwd: req.cwd,
        env: { ...process.env, ...req.env },
        stdio: "inherit",
      });
      return {
        get exitCode() {
          return child.exitCode;
        },
        get signalCode() {
          return child.signalCode;
        },
        kill: (sig) => killProcessIfRunning(child, sig),
        waitForExit: () => waitForProcessExit(child),
      };
    },
    installTerminationSignalForwarding,
    installRestartSignalHandler(handler) {
      process.on("SIGUSR1", handler);
      return () => process.off("SIGUSR1", handler);
    },
    registerExitHandler: (handler) => void process.on("exit", handler),
    resolvePidPath: resolveSupervisorPidPath,
    writePidFile,
    removePidFileSync,
    writeStdout: (msg) => void process.stdout.write(msg),
    writeStderr: (msg) => void process.stderr.write(msg),
    setExitCode: (code) => {
      process.exitCode = code;
    },
  };
}

export async function runDevSupervisor(
  options: DevSupervisorOptions,
): Promise<void> {
  await runDevSupervisorWithRuntime({ options, runtime: defaultNodeRuntime() });
}

export async function runDevSupervisorWithRuntime({
  options,
  runtime,
}: RunDevSupervisorWithRuntimeArgs): Promise<void> {
  const { serviceName, unexpectedRestartBackoff: backoff } = options;
  const tag = `[dev-supervisor:${serviceName}]`;
  const pidPath = runtime.resolvePidPath(serviceName);

  let child: DevSupervisorChildProcess | null = null;
  let killTimer: DevSupervisorTimer | null = null;
  let wakeDelay: (() => void) | null = null;
  let crashes = 0;
  let stopping = false;
  let restarting = false;

  runtime.registerExitHandler(() => runtime.removePidFileSync(pidPath));

  const disarmKill = () => {
    killTimer?.clear();
    killTimer = null;
  };

  const stopChild = (sig: NodeJS.Signals) => {
    if (!child || !childAlive(child)) return;
    const target = child;
    target.kill(sig);
    disarmKill();
    killTimer = runtime.setTimeout(() => {
      if (!childAlive(target)) return;
      runtime.writeStderr(
        `${tag} Child did not exit after ${FORCE_KILL_MS}ms. Forcing shutdown.\n`,
      );
      target.kill("SIGKILL");
    }, FORCE_KILL_MS);
    killTimer.unref();
  };

  const unsubTerm = runtime.installTerminationSignalForwarding((sig) => {
    stopping = true;
    stopChild(sig);
    wakeDelay?.();
  });

  const unsubRestart = runtime.installRestartSignalHandler(() => {
    if (stopping || restarting) return;
    restarting = true;
    runtime.writeStdout(`${tag} Restart requested.\n`);
    stopChild("SIGTERM");
    wakeDelay?.();
  });

  const detachSignals = () => {
    unsubTerm();
    unsubRestart();
  };

  const sleepInterruptible = (ms: number) =>
    new Promise<void>((done) => {
      let finished = false;
      let timer: DevSupervisorTimer | null = null;
      const settle = () => {
        if (finished) return;
        finished = true;
        timer?.clear();
        if (wakeDelay === settle) wakeDelay = null;
        done();
      };
      wakeDelay = settle;
      timer = runtime.setTimeout(settle, ms);
    });

  await runtime.writePidFile({ pid: runtime.currentPid, pidPath });

  while (true) {
    const startedAt = runtime.now();
    child = runtime.spawnChildProcess({
      args: options.childArgs,
      command: options.childCommand,
      cwd: options.childCwd,
      env: options.childEnv,
    });

    const { code, signal } = await child.waitForExit();
    disarmKill();
    child = null;

    if (stopping) {
      runtime.setExitCode(0);
      detachSignals();
      return;
    }

    if (restarting) {
      restarting = false;
      crashes = 0;
      continue;
    }

    crashes =
      runtime.now() - startedAt >= backoff.stableChildRuntimeMs
        ? 1
        : crashes + 1;
    const delayMs = backoffDelay(
      crashes,
      backoff.initialDelayMs,
      backoff.maxDelayMs,
    );
    const reason = signal ? `signal ${signal}` : `exit code ${code}`;
    runtime.writeStderr(
      `${tag} Child exited unexpectedly with ${reason}. Restarting in ${formatDelay(delayMs)}.\n`,
    );

    await sleepInterruptible(delayMs);

    if (stopping) {
      runtime.setExitCode(0);
      detachSignals();
      return;
    }

    if (restarting) {
      restarting = false;
      crashes = 0;
    }
  }
}
