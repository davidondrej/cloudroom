import { operationEnvironment } from "./operation-environment.js";
import { fork, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { Socket } from "node:net";
import { isAbsolute } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type { Readable } from "node:stream";
import type {
  HostDaemonOnlineRpcCommand,
  HostDaemonOnlineRpcResult,
} from "@cloudroom/host-daemon-contract";
import type { HostPathWatchChange, HostWatcher } from "@cloudroom/host-watcher";
import { jsonValueSchema, type JsonValue } from "@cloudroom/domain";
import {
  createPluginProcessTempDir,
  ensurePluginProcessDataDir,
  nodeModeExecPath,
  sanitizeInheritedChildProcessEnv,
} from "@cloudroom/process-utils";
import type { HostDaemonLogger } from "./logger.js";
import { isRetryableArtifactFetchError } from "./node-artifact-cache.js";
import { ensureCachedPluginHostArtifact } from "./plugin-host-artifact-cache.js";
import { runInSerialLane } from "./serial-lane.js";
import { isCloudroomLowMemoryMode } from "./low-memory-mode.js";

type PluginHostCallCommand = Extract<
  HostDaemonOnlineRpcCommand,
  { type: "plugin.host.call" }
>;
type PluginHostCancelCommand = Extract<
  HostDaemonOnlineRpcCommand,
  { type: "plugin.host.cancel" }
>;
type PluginHostDisposeCommand = Extract<
  HostDaemonOnlineRpcCommand,
  { type: "plugin.host.dispose" }
>;
type PluginHostCallResult = HostDaemonOnlineRpcResult<"plugin.host.call">;

interface PendingCall {
  resolve: (result: PluginHostCallResult) => void;
  reject: (error: Error) => void;
  deadlineTimer: NodeJS.Timeout;
  forceTimer: NodeJS.Timeout | null;
  cancellationError: Error | null;
}

type WorkerStartupStage = "spawning" | "importing" | "ready";

interface WorkerState {
  pluginId: string;
  generation: string;
  digest: string;
  startedAtMs: number;
  startupStage: WorkerStartupStage;
  importStartedAtMs: number | null;
  pluginLoadDurationMs: number | null;
  readyAtMs: number | null;
  child: ChildProcess;
  closed: Promise<void>;
  tempDir: string;
  pending: Map<string, PendingCall>;
  ready: Promise<void>;
  resolveReady: () => void;
  rejectReady: (error: Error) => void;
  disposing: boolean;
  activeCallCount: number;
  retainedLeaseIds: Set<string>;
  idleTimer: NodeJS.Timeout | null;
  watches: Map<string, WorkerWatchState>;
}

interface WorkerWatchState {
  watchId: string;
  worker: WorkerState;
  stop: () => void | Promise<void>;
  stopped: boolean;
  inFlightSequence: number | null;
  nextSequence: number;
  pendingChanges: Map<string, HostPathWatchChange["type"]>;
  pendingRescan: boolean;
  pendingError: string | null;
  debounceMs: number;
  maxWaitMs: number;
  debounceTimer: NodeJS.Timeout | null;
  maxWaitTimer: NodeJS.Timeout | null;
}

interface ActiveCallState {
  cancelled: boolean;
  inputByteLength: number;
  onCancel?: () => void;
}

interface StartupControl {
  readonly liveWaiters: Set<symbol>;
  aborted: boolean;
  abortCurrentAttempt: (() => void) | null;
}

interface InFlightStartup {
  generation: string;
  digest: string;
  promise: Promise<WorkerState>;
  control: StartupControl;
}

interface ActiveCallAdmission {
  count: number;
  inputByteLength: number;
}

interface PluginHostManagerOptions {
  dataDir: string;
  logger: Pick<HostDaemonLogger, "debug" | "info" | "warn">;
  fetchArtifact: (args: {
    pluginId: string;
    digest: string;
    expectedByteLength: number;
  }) => Promise<Uint8Array>;
  onWorkerExit?: (args: { pluginId: string; generation: string }) => void;
  onSignal?: (args: {
    pluginId: string;
    generation: string;
    signal: string;
    payload: JsonValue;
  }) => void;
  shellEnv?: () => NodeJS.ProcessEnv;
  hostWatcher?: Pick<HostWatcher, "watchPathRoot">;
  workerStartTimeoutMs?: number;
  workerIdleTimeoutMs?: number;
  workerStopGraceMs?: number;
  maxActiveCallsPerPlugin?: number;
  maxActiveCallInputBytesPerPlugin?: number;
}

const DEFAULT_WORKER_START_TIMEOUT_MS = 12_000;
const MAX_WORKER_START_ATTEMPTS = 2;
const CANCEL_GRACE_MS = 5_000;
const EXITED_STDERR_GRACE_MS = 1_000;
const HOST_WORKER_PROTOCOL_VERSION = 2;
const DEFAULT_WORKER_IDLE_TIMEOUT_MS = 5 * 60_000;
const LOW_MEMORY_WORKER_IDLE_TIMEOUT_MS = 10_000;

function defaultWorkerIdleTimeoutMs(): number {
  return isCloudroomLowMemoryMode()
    ? LOW_MEMORY_WORKER_IDLE_TIMEOUT_MS
    : DEFAULT_WORKER_IDLE_TIMEOUT_MS;
}
const MAX_ACTIVE_CALLS_PER_PLUGIN = 256;
const MAX_ACTIVE_CALL_INPUT_BYTES_PER_PLUGIN = 32 * 1024 * 1024;
const MAX_WATCHES_PER_WORKER = 256;
const MAX_WATCH_CHANGED_PATHS = 4_096;
const MAX_WATCH_BATCH_BYTES = 1024 * 1024;
const MAX_WATCH_IGNORE_ENTRIES = 4_096;
const MAX_WATCH_PATH_BYTES = 16 * 1024;
const MIN_WATCH_DEBOUNCE_MS = 10;
const MAX_WATCH_DEBOUNCE_MS = 5_000;
const MAX_WATCH_WAIT_MS = 30_000;
const HOST_DIAGNOSTIC_LINE_MAX_BYTES = 16 * 1024;
const HOST_DIAGNOSTIC_MAX_LINES = 1_000;

class WorkerStartupTimeoutError extends Error {
  constructor(pluginId: string) {
    super(`host plugin ${pluginId} startup timed out`);
    this.name = "WorkerStartupTimeoutError";
  }
}

class WorkerStartupEarlyExitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerStartupEarlyExitError";
  }
}

class WorkerStartupAbortedError extends Error {
  constructor(pluginId: string) {
    super(`host plugin ${pluginId} startup aborted`);
    this.name = "WorkerStartupAbortedError";
  }
}

function isRetryableWorkerStartupError(error: unknown): boolean {
  return (
    error instanceof WorkerStartupTimeoutError ||
    error instanceof WorkerStartupEarlyExitError
  );
}

function elapsedMs(startedAtMs: number): number {
  return Math.max(0, Math.round(performance.now() - startedAtMs));
}

function workerStartupTimings(worker: WorkerState): Record<string, unknown> {
  const processStartMs =
    worker.importStartedAtMs === null
      ? null
      : Math.max(0, Math.round(worker.importStartedAtMs - worker.startedAtMs));
  const importToReadyMs =
    worker.importStartedAtMs !== null && worker.readyAtMs !== null
      ? Math.max(0, Math.round(worker.readyAtMs - worker.importStartedAtMs))
      : null;
  const readyReceiveMs =
    importToReadyMs !== null && worker.pluginLoadDurationMs !== null
      ? Math.max(0, importToReadyMs - worker.pluginLoadDurationMs)
      : null;
  return {
    startupStage: worker.startupStage,
    processStartMs,
    pluginLoadMs: worker.pluginLoadDurationMs,
    readyReceiveMs,
  };
}

function workerLogContext(worker: WorkerState): Record<string, unknown> {
  return {
    pluginId: worker.pluginId,
    generation: worker.generation,
    digest: worker.digest,
    pid: worker.child.pid,
    uptimeMs: elapsedMs(worker.startedAtMs),
    ready: worker.readyAtMs !== null,
    activeCallCount: worker.activeCallCount,
    pendingCallCount: worker.pending.size,
    watchCount: worker.watches.size,
    retainedLeaseCount: worker.retainedLeaseIds.size,
  };
}

function defaultWorkerEntryPath(): string {
  const candidates = [
    "./room-plugin-host-worker.mjs",
    "./plugin-host-worker.js",
    "./plugin-host-worker.ts",
  ];
  for (const candidate of candidates) {
    const candidatePath = fileURLToPath(new URL(candidate, import.meta.url));
    if (existsSync(candidatePath)) return candidatePath;
  }
  throw new Error(
    `host plugin worker entry not found beside ${fileURLToPath(import.meta.url)} (looked for ${candidates.join(", ")})`,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function observeBoundedStderr(
  source: Readable,
  onLine: (line: string) => void,
): () => void {
  let tail = Buffer.alloc(0);
  let emittedLines = 0;
  let truncated = false;
  const append = (chunk: Buffer): void => {
    if (chunk.length >= HOST_DIAGNOSTIC_LINE_MAX_BYTES) {
      tail = Buffer.from(
        chunk.subarray(chunk.length - HOST_DIAGNOSTIC_LINE_MAX_BYTES),
      );
      return;
    }
    const retained = Math.min(
      tail.length,
      HOST_DIAGNOSTIC_LINE_MAX_BYTES - chunk.length,
    );
    tail = Buffer.concat([tail.subarray(tail.length - retained), chunk]);
  };
  const emit = (): void => {
    if (truncated || tail.length === 0) return;
    if (emittedLines >= HOST_DIAGNOSTIC_MAX_LINES) {
      truncated = true;
      onLine("[host plugin stderr truncated]");
      tail = Buffer.alloc(0);
      return;
    }
    emittedLines += 1;
    onLine(tail.toString("utf8").replace(/\r$/u, ""));
    tail = Buffer.alloc(0);
  };
  const onData = (chunk: Buffer): void => {
    if (truncated) return;
    let remaining = chunk;
    while (remaining.length > 0 && !truncated) {
      const newline = remaining.indexOf(0x0a);
      if (newline === -1) {
        append(remaining);
        return;
      }
      append(remaining.subarray(0, newline));
      emit();
      remaining = remaining.subarray(newline + 1);
    }
  };
  source.on("data", onData);
  source.on("end", emit);
  // Stops logging without closing the pipe: later output is drained and dropped.
  return () => {
    source.off("data", onData);
    source.off("end", emit);
    emit();
    source.resume();
    if (source instanceof Socket) source.unref();
  };
}

function sendToWorker(child: ChildProcess, message: object): boolean {
  if (!child.connected) return false;
  try {
    child.send(message, () => {});
    return true;
  } catch {
    return false;
  }
}

export class PluginHostManager {
  private readonly workers = new Map<string, WorkerState>();
  private readonly inFlightStartups = new Map<string, Set<InFlightStartup>>();
  private readonly activeCalls = new Map<string, ActiveCallState>();
  private readonly activeCallAdmissions = new Map<
    string,
    ActiveCallAdmission
  >();
  private readonly retiredGenerations = new Map<string, Set<string>>();
  private readonly workerMutationTails = new Map<string, Promise<void>>();
  private shuttingDown = false;

  constructor(private readonly options: PluginHostManagerOptions) {}

  async call(command: PluginHostCallCommand): Promise<PluginHostCallResult> {
    this.assertGenerationLive(command);
    const { callKey, callState } = this.admitCall(command);
    const deadlineMonotonicMs = performance.now() + command.timeoutMs;
    const { startup: workerStartup, releaseWaiter } =
      this.acquireWorkerStartup(command);
    let activeWorker: WorkerState | undefined;
    try {
      const worker = await this.awaitStartup(
        workerStartup,
        callState,
        command.callId,
        deadlineMonotonicMs,
        releaseWaiter,
      );
      activeWorker = worker;
      this.cancelWorkerIdleTimer(worker);
      worker.activeCallCount += 1;
      await worker.ready;
      if (callState.cancelled) throw this.cancelledCallError(command.callId);
      // A queued newer generation may have retired this one since its startup settled.
      this.assertGenerationLive(command);
      const remainingMs = deadlineMonotonicMs - performance.now();
      if (remainingMs <= 0) {
        throw new Error(
          `host plugin call ${command.callId} reached its deadline before dispatch`,
        );
      }
      if (worker.pending.has(command.callId)) {
        throw new Error(`duplicate host plugin call ${command.callId}`);
      }
      if (worker.pending.size >= MAX_ACTIVE_CALLS_PER_PLUGIN) {
        throw new Error(
          `host plugin ${command.pluginId} has too many pending calls`,
        );
      }
      return await new Promise<PluginHostCallResult>((resolve, reject) => {
        const deadlineTimer = setTimeout(
          () =>
            this.cancelPendingCall(
              worker,
              command.callId,
              new Error(
                `host plugin call ${command.callId} exceeded its deadline`,
              ),
            ),
          Math.max(1, remainingMs),
        );
        deadlineTimer.unref?.();
        worker.pending.set(command.callId, {
          resolve,
          reject,
          deadlineTimer,
          forceTimer: null,
          cancellationError: null,
        });
        if (
          !sendToWorker(worker.child, {
            type: "call",
            callId: command.callId,
            method: command.method,
            input: command.input,
            envVars: operationEnvironment(
              command.contributedEnv,
              this.options.shellEnv?.() ?? {},
            ),
          })
        ) {
          worker.pending.delete(command.callId);
          clearTimeout(deadlineTimer);
          reject(
            new Error(`host plugin ${command.pluginId} worker is unavailable`),
          );
        }
      });
    } finally {
      if (activeWorker !== undefined) {
        activeWorker.activeCallCount -= 1;
        this.scheduleWorkerIdle(activeWorker);
      }
      const release = (): void => this.releaseCall(command, callKey, callState);
      if (activeWorker === undefined) {
        void workerStartup.then((worker) => {
          release();
          this.scheduleWorkerIdle(worker);
        }, release);
      } else {
        release();
      }
    }
  }

  cancel(command: PluginHostCancelCommand): { cancelled: boolean } {
    const callState = this.activeCalls.get(this.callKey(command));
    if (callState === undefined) return { cancelled: false };
    const wasCancelled = callState.cancelled;
    callState.cancelled = true;
    if (!wasCancelled) {
      callState.onCancel?.();
    }
    const worker = this.workers.get(command.pluginId);
    if (
      worker !== undefined &&
      worker.generation === command.generation &&
      worker.pending.has(command.callId)
    ) {
      this.cancelPendingCall(
        worker,
        command.callId,
        this.cancelledCallError(command.callId),
      );
    }
    return { cancelled: true };
  }

  async dispose(
    command: PluginHostDisposeCommand,
  ): Promise<{ disposed: boolean }> {
    this.retireGeneration(command.pluginId, command.generation);
    for (const inFlight of this.inFlightStartups.get(command.pluginId) ?? []) {
      if (inFlight.generation === command.generation) {
        this.abortStartup(command.pluginId, inFlight);
      }
    }
    return this.enqueueWorkerMutation(command.pluginId, async () => {
      this.retireGeneration(command.pluginId, command.generation);
      const worker = this.workers.get(command.pluginId);
      if (worker === undefined || worker.generation !== command.generation) {
        return { disposed: false };
      }
      await this.stopWorker(worker, "plugin disposed");
      return { disposed: true };
    });
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const [pluginId, startups] of this.inFlightStartups) {
      for (const inFlight of startups) this.abortStartup(pluginId, inFlight);
    }
    await Promise.allSettled([...this.workerMutationTails.values()]);
    await Promise.all(
      [...this.workers.values()].map((worker) =>
        this.stopWorker(worker, "host daemon shutting down"),
      ),
    );
  }

  async reconcileGenerations(
    activeGenerations: readonly {
      pluginId: string;
      generation: string;
    }[],
  ): Promise<void> {
    const activeByPlugin = new Map(
      activeGenerations.map((entry) => [entry.pluginId, entry.generation]),
    );
    // An unchanged generation keeps starting and an aborted stale one ends on
    // its own; waiting on either's download would hold up reconnect.
    for (const [pluginId, startups] of this.inFlightStartups) {
      for (const inFlight of startups) {
        if (activeByPlugin.get(pluginId) !== inFlight.generation) {
          this.retireGeneration(pluginId, inFlight.generation);
          this.abortStartup(pluginId, inFlight);
        }
      }
    }
    await Promise.all(
      [...this.workers.keys()].map((pluginId) =>
        this.enqueueWorkerMutation(pluginId, async () => {
          const worker = this.workers.get(pluginId);
          if (
            worker === undefined ||
            activeByPlugin.get(pluginId) === worker.generation
          ) {
            return;
          }
          this.retireGeneration(pluginId, worker.generation);
          await this.stopWorker(
            worker,
            "host generation is no longer active after reconnect",
          );
        }),
      ),
    );
  }

  private acquireWorkerStartup(command: PluginHostCallCommand): {
    startup: Promise<WorkerState>;
    releaseWaiter: () => void;
  } {
    const waiter = Symbol("startup-waiter");
    const startups = this.inFlightStartups.get(command.pluginId) ?? new Set();
    let joinable: InFlightStartup | undefined;
    for (const inFlight of startups) {
      if (inFlight.generation !== command.generation) {
        // A later startup for another generation will replace this one.
        joinable = undefined;
      } else if (
        !inFlight.control.aborted &&
        inFlight.digest === command.artifact.digest
      ) {
        joinable = inFlight;
      }
    }
    if (joinable !== undefined) {
      const inFlight = joinable;
      inFlight.control.liveWaiters.add(waiter);
      return {
        startup: inFlight.promise,
        releaseWaiter: () =>
          this.releaseStartupWaiter(command.pluginId, inFlight, waiter),
      };
    }
    const control: StartupControl = {
      liveWaiters: new Set([waiter]),
      aborted: false,
      abortCurrentAttempt: null,
    };
    const startup = this.enqueueWorkerMutation(command.pluginId, () =>
      this.ensureWorkerNow(command, control),
    );
    const entry: InFlightStartup = {
      generation: command.generation,
      digest: command.artifact.digest,
      promise: startup,
      control,
    };
    startups.add(entry);
    this.inFlightStartups.set(command.pluginId, startups);
    const clear = (): void => {
      this.forgetStartup(command.pluginId, entry);
      control.liveWaiters.clear();
    };
    void startup.then(clear, clear);
    return {
      startup,
      releaseWaiter: () =>
        this.releaseStartupWaiter(command.pluginId, entry, waiter),
    };
  }

  private releaseStartupWaiter(
    pluginId: string,
    entry: InFlightStartup,
    waiter: symbol,
  ): void {
    if (!entry.control.liveWaiters.delete(waiter)) return;
    if (entry.control.liveWaiters.size > 0 || entry.control.aborted) return;
    this.abortStartup(pluginId, entry);
  }

  // Kills a booting worker now so teardown never waits out the start timeout.
  private abortStartup(pluginId: string, entry: InFlightStartup): void {
    this.forgetStartup(pluginId, entry);
    entry.control.aborted = true;
    entry.control.abortCurrentAttempt?.();
  }

  private forgetStartup(pluginId: string, entry: InFlightStartup): void {
    const startups = this.inFlightStartups.get(pluginId);
    if (startups?.delete(entry) && startups.size === 0) {
      this.inFlightStartups.delete(pluginId);
    }
  }

  private isGenerationLive(command: PluginHostCallCommand): boolean {
    return (
      !this.shuttingDown &&
      !this.retiredGenerations.get(command.pluginId)?.has(command.generation)
    );
  }

  private canContinueStartup(
    command: PluginHostCallCommand,
    control: StartupControl,
  ): boolean {
    return (
      this.isGenerationLive(command) &&
      !control.aborted &&
      control.liveWaiters.size > 0
    );
  }

  private assertGenerationLive(command: PluginHostCallCommand): void {
    if (this.shuttingDown) {
      throw new Error("host plugin manager is shutting down");
    }
    if (!this.isGenerationLive(command)) {
      throw new Error(
        `host plugin ${command.pluginId} generation ${command.generation} is retired`,
      );
    }
  }

  private assertStartupActive(
    command: PluginHostCallCommand,
    control: StartupControl,
  ): void {
    this.assertGenerationLive(command);
    if (control.aborted || control.liveWaiters.size === 0) {
      throw new WorkerStartupAbortedError(command.pluginId);
    }
  }

  private async ensureWorkerNow(
    command: PluginHostCallCommand,
    control: StartupControl,
  ): Promise<WorkerState> {
    this.assertStartupActive(command, control);
    const current = this.workers.get(command.pluginId);
    if (
      current !== undefined &&
      current.generation === command.generation &&
      current.digest === command.artifact.digest &&
      !current.disposing
    ) {
      this.cancelWorkerIdleTimer(current);
      return current;
    }
    if (
      current !== undefined &&
      current.generation === command.generation &&
      current.digest !== command.artifact.digest
    ) {
      throw new Error(
        `host plugin ${command.pluginId} generation ${command.generation} changed artifact digest`,
      );
    }
    if (current !== undefined) {
      this.retireGeneration(command.pluginId, current.generation);
      await this.stopWorker(current, "host artifact generation replaced");
      this.assertStartupActive(command, control);
    }

    const artifactPath = await this.materializeArtifact(command, control);
    this.assertStartupActive(command, control);
    const dataDir = await ensurePluginProcessDataDir({
      daemonDataDir: this.options.dataDir,
      pluginId: command.pluginId,
      kind: "host-data",
    });

    for (let attempt = 1; attempt <= MAX_WORKER_START_ATTEMPTS; attempt += 1) {
      this.assertStartupActive(command, control);
      const canRetry = attempt < MAX_WORKER_START_ATTEMPTS;
      try {
        const worker = await this.startWorkerAttempt({
          command,
          artifactPath,
          dataDir,
          attempt,
          canRetry,
          control,
        });
        if (!this.isGenerationLive(command)) {
          await this.stopWorker(worker, "host plugin generation retired");
          this.assertStartupActive(command, control);
        }
        return worker;
      } catch (error) {
        if (
          isRetryableWorkerStartupError(error) &&
          canRetry &&
          this.canContinueStartup(command, control)
        ) {
          continue;
        }
        throw error;
      }
    }
    throw new WorkerStartupTimeoutError(command.pluginId);
  }

  private async startWorkerAttempt(args: {
    command: PluginHostCallCommand;
    artifactPath: string;
    dataDir: string;
    attempt: number;
    canRetry: boolean;
    control: StartupControl;
  }): Promise<WorkerState> {
    const { command, artifactPath, dataDir, attempt, canRetry, control } = args;
    const tempDir = await createPluginProcessTempDir({
      prefix: "room-host",
      dataDir,
    });
    if (!this.canContinueStartup(command, control)) {
      await rm(tempDir, { recursive: true, force: true });
      this.assertStartupActive(command, control);
    }
    const shellPath = this.options.shellEnv?.().PATH;
    const startedAtMs = performance.now();
    let child: ChildProcess;
    try {
      child = fork(
        defaultWorkerEntryPath(),
        [artifactPath, command.pluginId, command.generation, dataDir, tempDir],
        {
          execPath: nodeModeExecPath(),
          env: sanitizeInheritedChildProcessEnv({
            env: process.env,
            ...(shellPath !== undefined ? { shellPath } : {}),
          }),
          stdio: ["ignore", "ignore", "pipe", "ipc"],
        },
      );
    } catch (error) {
      this.options.logger.warn(
        {
          pluginId: command.pluginId,
          generation: command.generation,
          digest: command.artifact.digest,
          attempt,
          maxAttempts: MAX_WORKER_START_ATTEMPTS,
          err: error,
        },
        "Failed to start host plugin worker",
      );
      await rm(tempDir, { recursive: true, force: true });
      throw error;
    }
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    child.once("close", () => resolveClosed());
    let detachStderr = (): void => {};
    // A helper the plugin spawned can inherit stderr and hold it open after the
    // worker exits. Stop waiting for it, but never close its pipe.
    child.once("exit", () => {
      const timer = setTimeout(() => {
        detachStderr();
        resolveClosed();
      }, EXITED_STDERR_GRACE_MS);
      timer.unref?.();
      void closed.then(() => clearTimeout(timer));
    });
    void closed
      .then(() => rm(tempDir, { recursive: true, force: true }))
      .catch((error) => {
        this.options.logger.warn(
          { pluginId: command.pluginId, err: error },
          "Failed to remove host plugin temporary directory",
        );
      });
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const worker: WorkerState = {
      pluginId: command.pluginId,
      generation: command.generation,
      digest: command.artifact.digest,
      startedAtMs,
      startupStage: "spawning",
      importStartedAtMs: null,
      pluginLoadDurationMs: null,
      readyAtMs: null,
      child,
      closed,
      tempDir,
      pending: new Map(),
      ready,
      resolveReady,
      rejectReady,
      disposing: false,
      activeCallCount: 0,
      retainedLeaseIds: new Set(),
      idleTimer: null,
      watches: new Map(),
    };
    let unexpectedExitReported = false;
    let startupSettled = false;
    const failWorker = (
      reason: string,
      details: Record<string, unknown> = {},
      readyError: Error = new Error(reason),
    ): void => {
      this.cancelWorkerIdleTimer(worker);
      if (!worker.disposing && !unexpectedExitReported) {
        unexpectedExitReported = true;
        this.options.logger.warn(
          { ...workerLogContext(worker), ...details, reason },
          worker.readyAtMs === null
            ? "Host plugin worker failed to start"
            : "Host plugin worker exited unexpectedly",
        );
        this.options.onWorkerExit?.({
          pluginId: worker.pluginId,
          generation: worker.generation,
        });
      }
      worker.rejectReady(readyError);
      this.rejectPendingCalls(worker, reason);
      void this.stopAllWorkerWatches(worker);
      if (this.workers.get(worker.pluginId) === worker) {
        this.workers.delete(worker.pluginId);
      }
    };

    this.workers.set(command.pluginId, worker);
    let timeoutConfirmTimer: NodeJS.Immediate | null = null;
    const clearStartupTimers = (): void => {
      clearTimeout(startTimer);
      if (timeoutConfirmTimer !== null) {
        clearImmediate(timeoutConfirmTimer);
        timeoutConfirmTimer = null;
      }
    };
    const abortAttempt = (): void => {
      if (startupSettled || worker.readyAtMs !== null || worker.disposing) {
        return;
      }
      startupSettled = true;
      clearStartupTimers();
      clearAbortHook();
      unexpectedExitReported = true;
      this.cancelWorkerIdleTimer(worker);
      if (this.workers.get(worker.pluginId) === worker) {
        this.workers.delete(worker.pluginId);
      }
      worker.rejectReady(new WorkerStartupAbortedError(command.pluginId));
      child.kill("SIGKILL");
    };
    const clearAbortHook = (): void => {
      if (control.abortCurrentAttempt === abortAttempt) {
        control.abortCurrentAttempt = null;
      }
    };
    control.abortCurrentAttempt = abortAttempt;

    const retryOrFailStartup = (failure: {
      reason: string;
      retryError: Error;
      details?: Record<string, unknown>;
      killChild?: boolean;
    }): void => {
      if (startupSettled || worker.readyAtMs !== null || worker.disposing) {
        return;
      }
      startupSettled = true;
      clearStartupTimers();
      clearAbortHook();
      if (control.aborted || control.liveWaiters.size === 0) {
        unexpectedExitReported = true;
        this.cancelWorkerIdleTimer(worker);
        if (this.workers.get(worker.pluginId) === worker) {
          this.workers.delete(worker.pluginId);
        }
        worker.rejectReady(new WorkerStartupAbortedError(command.pluginId));
        if (failure.killChild) child.kill("SIGKILL");
        return;
      }
      const willRetry = canRetry && this.canContinueStartup(command, control);
      if (willRetry) {
        unexpectedExitReported = true;
        this.cancelWorkerIdleTimer(worker);
        if (this.workers.get(worker.pluginId) === worker) {
          this.workers.delete(worker.pluginId);
        }
        worker.rejectReady(failure.retryError);
        if (failure.killChild) child.kill("SIGKILL");
      } else {
        failWorker(
          failure.reason,
          {
            ...workerStartupTimings(worker),
            ...failure.details,
            attempt,
            maxAttempts: MAX_WORKER_START_ATTEMPTS,
          },
          failure.retryError,
        );
        if (failure.killChild) child.kill("SIGKILL");
      }
    };

    const startTimeoutMs =
      this.options.workerStartTimeoutMs ?? DEFAULT_WORKER_START_TIMEOUT_MS;
    const startTimer = setTimeout(() => {
      if (startupSettled || worker.readyAtMs !== null || worker.disposing) {
        return;
      }
      // Let one poll phase drain any already-buffered "ready" IPC message
      // before timing out (e.g. after an event-loop stall or system wake).
      timeoutConfirmTimer = setImmediate(() => {
        timeoutConfirmTimer = null;
        const timeoutError = new WorkerStartupTimeoutError(command.pluginId);
        retryOrFailStartup({
          reason: timeoutError.message,
          retryError: timeoutError,
          killChild: true,
        });
      });
    }, startTimeoutMs);
    startTimer.unref?.();
    if (child.stderr !== null) {
      detachStderr = observeBoundedStderr(child.stderr, (line) => {
        this.options.logger.warn(
          {
            pluginId: worker.pluginId,
            origin: "host",
            stderr: line,
          },
          "Host plugin stderr",
        );
      });
    }
    child.once("error", (error) => {
      clearStartupTimers();
      const reason = `host plugin worker failed: ${errorMessage(error)}`;
      if (!startupSettled && worker.readyAtMs === null && !worker.disposing) {
        retryOrFailStartup({
          reason,
          retryError: new WorkerStartupEarlyExitError(reason),
          details: { err: error },
        });
        return;
      }
      failWorker(reason, {
        ...(worker.readyAtMs === null
          ? {
              ...workerStartupTimings(worker),
              attempt,
              maxAttempts: MAX_WORKER_START_ATTEMPTS,
            }
          : {}),
        err: error,
      });
    });
    child.on("message", (message: unknown) => {
      if (typeof message !== "object" || message === null) return;
      const record = Object.fromEntries(Object.entries(message));
      if (
        record.type === "startup-stage" &&
        record.stage === "importing" &&
        record.protocolVersion === HOST_WORKER_PROTOCOL_VERSION &&
        record.pluginId === worker.pluginId &&
        record.generation === worker.generation
      ) {
        if (worker.startupStage === "spawning") {
          worker.startupStage = "importing";
          worker.importStartedAtMs = performance.now();
        }
        return;
      }
      if (
        record.type === "ready" &&
        record.protocolVersion === HOST_WORKER_PROTOCOL_VERSION &&
        record.pluginId === worker.pluginId &&
        record.generation === worker.generation
      ) {
        if (startupSettled || worker.disposing) return;
        // A retired generation must never turn ready and serve calls.
        if (!this.isGenerationLive(command)) {
          abortAttempt();
          return;
        }
        startupSettled = true;
        clearStartupTimers();
        clearAbortHook();
        worker.readyAtMs = performance.now();
        worker.startupStage = "ready";
        worker.pluginLoadDurationMs =
          typeof record.pluginLoadDurationMs === "number" &&
          Number.isFinite(record.pluginLoadDurationMs) &&
          record.pluginLoadDurationMs >= 0
            ? Math.round(record.pluginLoadDurationMs)
            : null;
        this.options.logger.info(
          {
            pluginId: worker.pluginId,
            startupDurationMs: elapsedMs(worker.startedAtMs),
          },
          "Host plugin worker ready",
        );
        worker.resolveReady();
        return;
      }
      if (record.type === "ready") {
        startupSettled = true;
        clearStartupTimers();
        clearAbortHook();
        failWorker(`host plugin ${worker.pluginId} worker identity mismatch`, {
          ...workerStartupTimings(worker),
          attempt,
          maxAttempts: MAX_WORKER_START_ATTEMPTS,
        });
        worker.child.kill("SIGKILL");
        return;
      }
      if (record.type === "startup-error" && typeof record.error === "string") {
        startupSettled = true;
        clearStartupTimers();
        clearAbortHook();
        failWorker(record.error, {
          ...workerStartupTimings(worker),
          attempt,
          maxAttempts: MAX_WORKER_START_ATTEMPTS,
        });
        return;
      }
      if (
        record.type === "result" &&
        typeof record.callId === "string" &&
        typeof record.ok === "boolean"
      ) {
        this.finishPendingCall(worker, record.callId, record);
        return;
      }
      if (record.type === "signal" && typeof record.signal === "string") {
        const payload = jsonValueSchema.safeParse(record.payload);
        if (!payload.success) return;
        this.options.onSignal?.({
          pluginId: worker.pluginId,
          generation: worker.generation,
          signal: record.signal,
          payload: payload.data,
        });
        return;
      }
      if (
        record.type === "lease-acquire" &&
        typeof record.leaseId === "string" &&
        record.leaseId.length > 0
      ) {
        if (!worker.disposing && this.workers.get(worker.pluginId) === worker) {
          worker.retainedLeaseIds.add(record.leaseId);
          this.cancelWorkerIdleTimer(worker);
        }
        return;
      }
      if (
        record.type === "lease-release" &&
        typeof record.leaseId === "string"
      ) {
        worker.retainedLeaseIds.delete(record.leaseId);
        this.scheduleWorkerIdle(worker);
        return;
      }
      if (record.type === "watch-start") {
        void this.startWorkerWatch(worker, record);
        return;
      }
      if (record.type === "watch-stop" && typeof record.watchId === "string") {
        void this.stopWorkerWatch(worker, record.watchId);
        return;
      }
      if (
        record.type === "watch-ack" &&
        typeof record.watchId === "string" &&
        typeof record.sequence === "number"
      ) {
        this.ackWorkerWatch(worker, record.watchId, record.sequence);
      }
    });
    child.once("exit", (code, signal) => {
      clearStartupTimers();
      const reason = `host plugin worker exited (${code ?? signal ?? "unknown"})`;
      if (!startupSettled && worker.readyAtMs === null && !worker.disposing) {
        retryOrFailStartup({
          reason,
          retryError: new WorkerStartupEarlyExitError(reason),
          details: { exitCode: code, signal },
        });
        return;
      }
      failWorker(reason, {
        ...(worker.readyAtMs === null
          ? {
              ...workerStartupTimings(worker),
              attempt,
              maxAttempts: MAX_WORKER_START_ATTEMPTS,
            }
          : {}),
        exitCode: code,
        signal,
      });
    });
    // A retire or abort that landed before the abort hook existed.
    if (!this.canContinueStartup(command, control)) abortAttempt();
    try {
      await ready;
      return worker;
    } catch (error) {
      clearStartupTimers();
      clearAbortHook();
      await this.stopWorker(worker, errorMessage(error));
      throw error;
    }
  }

  private async startWorkerWatch(
    worker: WorkerState,
    message: Record<string, unknown>,
  ): Promise<void> {
    const watchId = message.watchId;
    const rootPath = message.rootPath;
    const ignoredPaths = message.ignoredPaths;
    const debounceMs = message.debounceMs;
    const maxWaitMs = message.maxWaitMs;
    const invalid =
      typeof watchId !== "string" ||
      watchId.length === 0 ||
      typeof rootPath !== "string" ||
      !isAbsolute(rootPath) ||
      Buffer.byteLength(rootPath) > MAX_WATCH_PATH_BYTES ||
      !Array.isArray(ignoredPaths) ||
      ignoredPaths.length > MAX_WATCH_IGNORE_ENTRIES ||
      ignoredPaths.some(
        (entry) =>
          typeof entry !== "string" ||
          Buffer.byteLength(entry) > MAX_WATCH_PATH_BYTES,
      ) ||
      typeof debounceMs !== "number" ||
      !Number.isInteger(debounceMs) ||
      debounceMs < MIN_WATCH_DEBOUNCE_MS ||
      debounceMs > MAX_WATCH_DEBOUNCE_MS ||
      typeof maxWaitMs !== "number" ||
      !Number.isInteger(maxWaitMs) ||
      maxWaitMs < debounceMs ||
      maxWaitMs > MAX_WATCH_WAIT_MS;
    if (invalid) {
      this.sendWorkerWatchStartError(
        worker,
        typeof watchId === "string" ? watchId : "",
        "invalid host watch options",
      );
      return;
    }
    if (worker.disposing || this.workers.get(worker.pluginId) !== worker) {
      this.sendWorkerWatchStartError(
        worker,
        watchId,
        "host worker is disposing",
      );
      return;
    }
    if (worker.watches.has(watchId)) {
      this.sendWorkerWatchStartError(
        worker,
        watchId,
        "duplicate host watch id",
      );
      return;
    }
    if (worker.watches.size >= MAX_WATCHES_PER_WORKER) {
      this.sendWorkerWatchStartError(
        worker,
        watchId,
        `host plugin has too many watches (maximum ${MAX_WATCHES_PER_WORKER})`,
      );
      return;
    }
    const watchPathRoot = this.options.hostWatcher?.watchPathRoot;
    if (watchPathRoot === undefined) {
      this.sendWorkerWatchStartError(
        worker,
        watchId,
        "host filesystem watch service is unavailable",
      );
      return;
    }
    const validIgnoredPaths = ignoredPaths.filter(
      (entry): entry is string => typeof entry === "string",
    );
    const state: WorkerWatchState = {
      watchId,
      worker,
      stop: () => undefined,
      stopped: false,
      inFlightSequence: null,
      nextSequence: 1,
      pendingChanges: new Map(),
      pendingRescan: false,
      pendingError: null,
      debounceMs,
      maxWaitMs,
      debounceTimer: null,
      maxWaitTimer: null,
    };
    worker.watches.set(watchId, state);
    this.cancelWorkerIdleTimer(worker);
    try {
      state.stop = watchPathRoot({
        rootPath,
        ignoredPaths: validIgnoredPaths,
        onChange: (changes) => this.queueWorkerWatchChanges(state, changes),
        onReady: () => {
          if (!state.stopped) {
            sendToWorker(worker.child, { type: "watch-ready", watchId });
          }
        },
        onRescanRequired: () => {
          if (state.stopped) return;
          state.pendingChanges.clear();
          state.pendingRescan = true;
          this.flushWorkerWatch(state);
        },
        onWatchError: ({ message: watchError }) => {
          if (state.stopped) return;
          state.pendingError = watchError;
          this.flushWorkerWatch(state);
        },
      });
    } catch (error) {
      worker.watches.delete(watchId);
      state.stopped = true;
      this.sendWorkerWatchStartError(worker, watchId, errorMessage(error));
      this.scheduleWorkerIdle(worker);
    }
  }

  private sendWorkerWatchStartError(
    worker: WorkerState,
    watchId: string,
    error: string,
  ): void {
    sendToWorker(worker.child, { type: "watch-start-error", watchId, error });
  }

  private queueWorkerWatchChanges(
    state: WorkerWatchState,
    changes: readonly HostPathWatchChange[],
  ): void {
    if (state.stopped) return;
    for (const change of changes) {
      if (Buffer.byteLength(change.path) > MAX_WATCH_PATH_BYTES) {
        state.pendingChanges.clear();
        state.pendingRescan = true;
        break;
      }
      state.pendingChanges.set(change.path, change.type);
      if (state.pendingChanges.size > MAX_WATCH_CHANGED_PATHS) {
        state.pendingChanges.clear();
        state.pendingRescan = true;
        break;
      }
    }
    if (state.inFlightSequence !== null) return;
    if (state.debounceTimer !== null) clearTimeout(state.debounceTimer);
    state.debounceTimer = setTimeout(
      () => this.flushWorkerWatch(state),
      state.debounceMs,
    );
    state.debounceTimer.unref?.();
    if (state.maxWaitTimer === null) {
      state.maxWaitTimer = setTimeout(
        () => this.flushWorkerWatch(state),
        state.maxWaitMs,
      );
      state.maxWaitTimer.unref?.();
    }
  }

  private clearWorkerWatchTimers(state: WorkerWatchState): void {
    if (state.debounceTimer !== null) clearTimeout(state.debounceTimer);
    if (state.maxWaitTimer !== null) clearTimeout(state.maxWaitTimer);
    state.debounceTimer = null;
    state.maxWaitTimer = null;
  }

  private flushWorkerWatch(state: WorkerWatchState): void {
    if (state.stopped || state.inFlightSequence !== null) return;
    this.clearWorkerWatchTimers(state);
    let event: object | null = null;
    if (state.pendingError !== null) {
      event = { kind: "watch-error", message: state.pendingError };
      state.pendingError = null;
    } else if (state.pendingRescan) {
      event = { kind: "rescan-required" };
      state.pendingRescan = false;
      state.pendingChanges.clear();
    } else if (state.pendingChanges.size > 0) {
      const changes: HostPathWatchChange[] = [];
      let batchBytes = 0;
      for (const [path, type] of state.pendingChanges) {
        const nextBytes = Buffer.byteLength(path) + 32;
        if (
          changes.length > 0 &&
          batchBytes + nextBytes > MAX_WATCH_BATCH_BYTES
        ) {
          break;
        }
        batchBytes += nextBytes;
        changes.push({ path, type });
        state.pendingChanges.delete(path);
      }
      event = { kind: "changed", changes };
    }
    if (event === null) return;
    const sequence = state.nextSequence;
    state.nextSequence += 1;
    state.inFlightSequence = sequence;
    if (
      !sendToWorker(state.worker.child, {
        type: "watch-event",
        watchId: state.watchId,
        sequence,
        event,
      })
    ) {
      state.inFlightSequence = null;
    }
  }

  private ackWorkerWatch(
    worker: WorkerState,
    watchId: string,
    sequence: number,
  ): void {
    const state = worker.watches.get(watchId);
    if (state === undefined || state.inFlightSequence !== sequence) return;
    state.inFlightSequence = null;
    this.flushWorkerWatch(state);
  }

  private async stopWorkerWatch(
    worker: WorkerState,
    watchId: string,
  ): Promise<void> {
    const state = worker.watches.get(watchId);
    if (state === undefined) return;
    worker.watches.delete(watchId);
    state.stopped = true;
    this.clearWorkerWatchTimers(state);
    state.pendingChanges.clear();
    try {
      await state.stop();
    } catch (error) {
      this.options.logger.warn(
        { pluginId: worker.pluginId, watchId, err: error },
        "Failed to stop host plugin filesystem watch",
      );
    } finally {
      this.scheduleWorkerIdle(worker);
    }
  }

  private async stopAllWorkerWatches(worker: WorkerState): Promise<void> {
    await Promise.all(
      [...worker.watches.keys()].map((watchId) =>
        this.stopWorkerWatch(worker, watchId),
      ),
    );
  }

  private finishPendingCall(
    worker: WorkerState,
    callId: string,
    result: Record<string, unknown>,
  ): void {
    const pending = worker.pending.get(callId);
    if (pending === undefined) return;
    worker.pending.delete(callId);
    clearTimeout(pending.deadlineTimer);
    if (pending.forceTimer !== null) clearTimeout(pending.forceTimer);
    if (pending.cancellationError !== null) {
      pending.reject(pending.cancellationError);
    } else if (result.ok) {
      const output = jsonValueSchema.safeParse(result.output);
      if (output.success) pending.resolve({ output: output.data });
      else pending.reject(new Error("host handler returned invalid JSON"));
    } else {
      pending.reject(
        new Error(
          typeof result.error === "string"
            ? result.error
            : "host handler failed",
        ),
      );
    }
  }

  private rejectPendingCalls(worker: WorkerState, reason: string): void {
    for (const pending of worker.pending.values()) {
      clearTimeout(pending.deadlineTimer);
      if (pending.forceTimer !== null) clearTimeout(pending.forceTimer);
      pending.reject(pending.cancellationError ?? new Error(reason));
    }
    worker.pending.clear();
  }

  private async materializeArtifact(
    command: PluginHostCallCommand,
    control: StartupControl,
  ): Promise<string> {
    for (let attempt = 1; attempt <= MAX_WORKER_START_ATTEMPTS; attempt += 1) {
      this.assertStartupActive(command, control);
      try {
        return await ensureCachedPluginHostArtifact({
          dataDir: this.options.dataDir,
          pluginId: command.pluginId,
          digest: command.artifact.digest,
          byteLength: command.artifact.byteLength,
          fetchArtifact: this.options.fetchArtifact,
          logger: this.options.logger,
        });
      } catch (error) {
        if (
          isRetryableArtifactFetchError(error) &&
          attempt < MAX_WORKER_START_ATTEMPTS &&
          this.canContinueStartup(command, control)
        ) {
          continue;
        }
        throw error;
      }
    }
    throw new Error(`host plugin ${command.pluginId} artifact download failed`);
  }

  private async stopWorker(worker: WorkerState, reason: string): Promise<void> {
    if (worker.disposing) return worker.closed;
    worker.disposing = true;
    this.cancelWorkerIdleTimer(worker);
    if (this.workers.get(worker.pluginId) === worker) {
      this.workers.delete(worker.pluginId);
    }
    await this.stopAllWorkerWatches(worker);
    sendToWorker(worker.child, { type: "dispose" });
    let forceKilled = false;
    const forceTimer = setTimeout(() => {
      forceKilled = true;
      this.options.logger.warn(
        { ...workerLogContext(worker), reason },
        "Force-killing unresponsive host plugin worker",
      );
      worker.child.kill("SIGKILL");
    }, this.options.workerStopGraceMs ?? CANCEL_GRACE_MS);
    forceTimer.unref?.();
    await worker.closed;
    clearTimeout(forceTimer);
    this.options.logger.info(
      {
        pluginId: worker.pluginId,
        reason,
        uptimeMs: elapsedMs(worker.startedAtMs),
        exitCode: worker.child.exitCode,
        signal: worker.child.signalCode,
        forceKilled,
      },
      "Host plugin worker stopped",
    );
    this.rejectPendingCalls(worker, reason);
    await rm(worker.tempDir, { recursive: true, force: true });
  }

  private cancelWorkerIdleTimer(worker: WorkerState): void {
    if (worker.idleTimer === null) return;
    clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
  }

  private scheduleWorkerIdle(worker: WorkerState): void {
    if (
      worker.disposing ||
      this.shuttingDown ||
      this.workers.get(worker.pluginId) !== worker ||
      worker.activeCallCount > 0 ||
      worker.watches.size > 0 ||
      worker.retainedLeaseIds.size > 0 ||
      worker.idleTimer !== null
    ) {
      return;
    }
    worker.idleTimer = setTimeout(() => {
      worker.idleTimer = null;
      void this.enqueueWorkerMutation(worker.pluginId, async () => {
        if (
          worker.disposing ||
          this.workers.get(worker.pluginId) !== worker ||
          worker.activeCallCount > 0 ||
          worker.watches.size > 0 ||
          worker.retainedLeaseIds.size > 0
        ) {
          return;
        }
        await this.stopWorker(worker, "host plugin worker became idle");
      });
    }, this.options.workerIdleTimeoutMs ?? defaultWorkerIdleTimeoutMs());
    worker.idleTimer.unref?.();
  }

  private callKey(command: {
    pluginId: string;
    generation: string;
    callId: string;
  }): string {
    return `${command.pluginId}\0${command.generation}\0${command.callId}`;
  }

  private admitCall(command: PluginHostCallCommand): {
    callKey: string;
    callState: ActiveCallState;
  } {
    const callKey = this.callKey(command);
    if (this.activeCalls.has(callKey)) {
      throw new Error(`duplicate host plugin call ${command.callId}`);
    }
    const serializedInput = JSON.stringify(command.input);
    if (serializedInput === undefined) {
      throw new Error(`host plugin call ${command.callId} has invalid input`);
    }
    const inputByteLength = Buffer.byteLength(serializedInput);
    const admission = this.activeCallAdmissions.get(command.pluginId) ?? {
      count: 0,
      inputByteLength: 0,
    };
    const maxCalls =
      this.options.maxActiveCallsPerPlugin ?? MAX_ACTIVE_CALLS_PER_PLUGIN;
    if (admission.count >= maxCalls) {
      throw new Error(
        `host plugin ${command.pluginId} has too many active calls (maximum ${maxCalls})`,
      );
    }
    const maxInputBytes =
      this.options.maxActiveCallInputBytesPerPlugin ??
      MAX_ACTIVE_CALL_INPUT_BYTES_PER_PLUGIN;
    if (admission.inputByteLength + inputByteLength > maxInputBytes) {
      throw new Error(
        `host plugin ${command.pluginId} active call inputs exceed the ${maxInputBytes} byte budget`,
      );
    }
    const callState = { cancelled: false, inputByteLength };
    this.activeCalls.set(callKey, callState);
    this.activeCallAdmissions.set(command.pluginId, {
      count: admission.count + 1,
      inputByteLength: admission.inputByteLength + inputByteLength,
    });
    return { callKey, callState };
  }

  private releaseCall(
    command: PluginHostCallCommand,
    callKey: string,
    callState: ActiveCallState,
  ): void {
    if (this.activeCalls.get(callKey) !== callState) return;
    this.activeCalls.delete(callKey);
    const admission = this.activeCallAdmissions.get(command.pluginId);
    if (admission === undefined) return;
    const count = admission.count - 1;
    const inputByteLength =
      admission.inputByteLength - callState.inputByteLength;
    if (count === 0) {
      this.activeCallAdmissions.delete(command.pluginId);
      return;
    }
    this.activeCallAdmissions.set(command.pluginId, {
      count,
      inputByteLength,
    });
  }

  private awaitStartup(
    promise: Promise<WorkerState>,
    callState: ActiveCallState,
    callId: string,
    deadlineMonotonicMs: number,
    releaseWaiter: () => void,
  ): Promise<WorkerState> {
    if (callState.cancelled) {
      releaseWaiter();
      return Promise.reject(this.cancelledCallError(callId));
    }
    const deadlineMessage = `host plugin call ${callId} reached its deadline before dispatch`;
    const remainingMs = deadlineMonotonicMs - performance.now();
    if (remainingMs <= 0) {
      releaseWaiter();
      return Promise.reject(new Error(deadlineMessage));
    }
    return new Promise<WorkerState>((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (callState.onCancel === onCancel) {
          callState.onCancel = undefined;
        }
        callback();
      };
      const onCancel = (): void => {
        finish(() => {
          releaseWaiter();
          reject(this.cancelledCallError(callId));
        });
      };
      callState.onCancel = onCancel;
      const timer = setTimeout(
        () =>
          finish(() => {
            releaseWaiter();
            reject(new Error(deadlineMessage));
          }),
        Math.max(1, remainingMs),
      );
      timer.unref?.();
      promise.then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error)),
      );
    });
  }

  private enqueueWorkerMutation<T>(
    pluginId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    return runInSerialLane(this.workerMutationTails, pluginId, work);
  }

  private retireGeneration(pluginId: string, generation: string): void {
    const generations = this.retiredGenerations.get(pluginId) ?? new Set();
    generations.add(generation);
    if (generations.size > 32) {
      const oldest = generations.values().next().value;
      if (oldest !== undefined) generations.delete(oldest);
    }
    this.retiredGenerations.set(pluginId, generations);
  }

  private cancelPendingCall(
    worker: WorkerState,
    callId: string,
    error: Error,
  ): void {
    const pending = worker.pending.get(callId);
    if (pending === undefined) return;
    sendToWorker(worker.child, { type: "cancel", callId });
    pending.cancellationError ??= error;
    if (pending.forceTimer === null) {
      pending.forceTimer = setTimeout(() => {
        if (worker.pending.has(callId)) worker.child.kill("SIGKILL");
      }, CANCEL_GRACE_MS);
      pending.forceTimer.unref?.();
    }
  }

  private cancelledCallError(callId: string): Error {
    return Object.assign(
      new Error(`host plugin call ${callId} was cancelled`),
      { name: "AbortError" },
    );
  }
}
