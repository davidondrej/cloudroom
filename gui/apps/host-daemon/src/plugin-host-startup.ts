import { fork, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { Socket } from "node:net";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { jsonValueSchema, type JsonValue } from "@cloudroom/domain";
import type {
  HostDaemonOnlineRpcCommand,
  HostDaemonOnlineRpcResult,
} from "@cloudroom/host-daemon-contract";
import type { HostWatcher } from "@cloudroom/host-watcher";
import {
  createPluginProcessTempDir,
  nodeModeExecPath,
  sanitizeInheritedChildProcessEnv,
} from "@cloudroom/process-utils";
import { summarizeError } from "./error-utils.js";
import { isFsErrorWithCode } from "./fs-errors.js";
import type { HostDaemonLogger } from "./logger.js";
import { isRetryableArtifactFetchError } from "./node-artifact-cache.js";
import { ensureCachedPluginHostArtifact } from "./plugin-host-artifact-cache.js";
import { WorkerWatchRegistry } from "./plugin-host-watch-batcher.js";
import { safeRemoveInsideRoot, safeRemoveSyncInsideRoot, type SafeRemoveOptions } from "./safe-fs-remove.js";

export type PluginHostCallCommand = Extract<
  HostDaemonOnlineRpcCommand,
  { type: "plugin.host.call" }
>;
export type PluginHostCallResult =
  HostDaemonOnlineRpcResult<"plugin.host.call">;

export const HOST_WORKER_PROTOCOL_VERSION = 2;
export const DEFAULT_WORKER_START_TIMEOUT_MS = 12_000;
export const MAX_WORKER_START_ATTEMPTS = 2;
const EXITED_STDERR_GRACE_MS = 1_000;
const STDERR_MAX_LINE_BYTES = 16 * 1024;
const STDERR_MAX_LINES = 1_000;

export interface PluginHostManagerOptions {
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

export interface PendingCallRecord {
  resolve: (result: PluginHostCallResult) => void;
  reject: (error: Error) => void;
  deadlineTimer: NodeJS.Timeout;
  forceTimer: NodeJS.Timeout | null;
  cancellationError: Error | null;
}

export type WorkerStartupStage = "spawning" | "importing" | "ready";

export interface WorkerSession {
  readonly pluginId: string;
  readonly generation: string;
  readonly digest: string;
  readonly startedAtMs: number;
  startupStage: WorkerStartupStage;
  importStartedAtMs: number | null;
  pluginLoadDurationMs: number | null;
  readyAtMs: number | null;
  readonly child: ChildProcess;
  readonly closed: Promise<void>;
  readonly cleanedUp: Promise<void>;
  readonly pending: Map<string, PendingCallRecord>;
  readonly ready: Promise<void>;
  readonly resolveReady: () => void;
  readonly rejectReady: (error: Error) => void;
  disposing: boolean;
  activeCallCount: number;
  readonly retainedLeaseIds: Set<string>;
  idleTimer: NodeJS.Timeout | null;
  readonly watches: WorkerWatchRegistry;
}

export interface StartupControl {
  readonly liveWaiters: Set<symbol>;
  aborted: boolean;
  abortCurrentAttempt: (() => void) | null;
}

export interface InFlightStartup {
  readonly generation: string;
  readonly digest: string;
  readonly promise: Promise<WorkerSession>;
  readonly control: StartupControl;
}

export class WorkerStartupTimeoutError extends Error {
  constructor(pluginId: string) {
    super(`host plugin ${pluginId} startup timed out`);
    this.name = "WorkerStartupTimeoutError";
  }
}

export class WorkerStartupEarlyExitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerStartupEarlyExitError";
  }
}

export class WorkerStartupAbortedError extends Error {
  constructor(pluginId: string) {
    super(`host plugin ${pluginId} startup aborted`);
    this.name = "WorkerStartupAbortedError";
  }
}

export function isRetryableWorkerStartupError(error: unknown): boolean {
  return (
    error instanceof WorkerStartupTimeoutError ||
    error instanceof WorkerStartupEarlyExitError
  );
}

export function elapsedSince(startedAtMs: number): number {
  return Math.max(0, Math.round(performance.now() - startedAtMs));
}

export function formatWorkerLogContext(
  worker: WorkerSession,
): Record<string, unknown> {
  return {
    pluginId: worker.pluginId,
    generation: worker.generation,
    digest: worker.digest,
    pid: worker.child.pid,
    uptimeMs: elapsedSince(worker.startedAtMs),
    ready: worker.readyAtMs !== null,
    activeCallCount: worker.activeCallCount,
    pendingCallCount: worker.pending.size,
    watchCount: worker.watches.size,
    retainedLeaseCount: worker.retainedLeaseIds.size,
  };
}

function formatStartupTimings(worker: WorkerSession): Record<string, unknown> {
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

export function sendIpcMessage(child: ChildProcess, message: object): boolean {
  if (!child.connected) return false;
  try {
    child.send(message, () => {});
    return true;
  } catch {
    return false;
  }
}

function resolveWorkerEntryScript(): string {
  const candidates = [
    "./room-plugin-host-worker.mjs",
    "./plugin-host-worker.js",
    "./plugin-host-worker.ts",
  ];
  for (const relative of candidates) {
    const resolved = fileURLToPath(new URL(relative, import.meta.url));
    if (existsSync(resolved)) return resolved;
  }
  throw new Error(
    `host plugin worker entry not found beside ${fileURLToPath(import.meta.url)} (looked for ${candidates.join(", ")})`,
  );
}

/**
 * Streams line-framed diagnostics from a worker's stderr with bounded memory.
 * Detaching stops logging without closing the pipe so child helper processes
 * that inherited stderr keep running safely.
 */
export function attachBoundedStderrLogger(
  stream: Readable,
  onLine: (line: string) => void,
): () => void {
  let buffer = Buffer.alloc(0);
  let lineCount = 0;
  let capped = false;

  const pushTail = (slice: Buffer): void => {
    if (slice.length >= STDERR_MAX_LINE_BYTES) {
      buffer = Buffer.from(
        slice.subarray(slice.length - STDERR_MAX_LINE_BYTES),
      );
      return;
    }
    const keep = Math.min(buffer.length, STDERR_MAX_LINE_BYTES - slice.length);
    buffer = Buffer.concat([buffer.subarray(buffer.length - keep), slice]);
  };

  const flushLine = (): void => {
    if (capped || buffer.length === 0) return;
    if (lineCount >= STDERR_MAX_LINES) {
      capped = true;
      buffer = Buffer.alloc(0);
      onLine("[host plugin stderr truncated]");
      return;
    }
    lineCount += 1;
    const text = buffer.toString("utf8").replace(/\r$/u, "");
    buffer = Buffer.alloc(0);
    onLine(text);
  };

  const onChunk = (chunk: Buffer): void => {
    if (capped) return;
    let offset = 0;
    while (offset < chunk.length && !capped) {
      const newlineIdx = chunk.indexOf(0x0a, offset);
      if (newlineIdx === -1) {
        pushTail(chunk.subarray(offset));
        return;
      }
      pushTail(chunk.subarray(offset, newlineIdx));
      flushLine();
      offset = newlineIdx + 1;
    }
  };

  stream.on("data", onChunk);
  stream.on("end", flushLine);

  return () => {
    stream.off("data", onChunk);
    stream.off("end", flushLine);
    flushLine();
    stream.resume();
    if (stream instanceof Socket) {
      stream.unref();
    }
  };
}

export async function fetchMaterializedArtifact(args: {
  readonly dataDir: string;
  readonly command: PluginHostCallCommand;
  readonly control: StartupControl;
  readonly fetchArtifact: PluginHostManagerOptions["fetchArtifact"];
  readonly logger: PluginHostManagerOptions["logger"];
  readonly assertActive: () => void;
  readonly canContinue: () => boolean;
}): Promise<string> {
  for (let attempt = 1; attempt <= MAX_WORKER_START_ATTEMPTS; attempt += 1) {
    args.assertActive();
    try {
      return await ensureCachedPluginHostArtifact({
        dataDir: args.dataDir,
        pluginId: args.command.pluginId,
        digest: args.command.artifact.digest,
        byteLength: args.command.artifact.byteLength,
        fetchArtifact: args.fetchArtifact,
        logger: args.logger,
      });
    } catch (error) {
      if (
        isRetryableArtifactFetchError(error) &&
        attempt < MAX_WORKER_START_ATTEMPTS &&
        args.canContinue()
      ) {
        continue;
      }
      throw error;
    }
  }
  throw new Error(
    `host plugin ${args.command.pluginId} artifact download failed`,
  );
}

export interface WorkerHostHooks {
  readonly isGenerationLive: () => boolean;
  readonly canContinueStartup: () => boolean;
  readonly assertStartupActive: () => void;
  readonly isCurrentWorker: (worker: WorkerSession) => boolean;
  readonly registerWorker: (worker: WorkerSession) => void;
  readonly detachWorker: (worker: WorkerSession) => void;
  readonly cancelIdleTimer: (worker: WorkerSession) => void;
  readonly scheduleIdleTimer: (worker: WorkerSession) => void;
  readonly finishPendingCall: (
    worker: WorkerSession,
    callId: string,
    payload: Record<string, unknown>,
  ) => void;
  readonly rejectPendingCalls: (worker: WorkerSession, reason: string) => void;
  readonly stopWorker: (worker: WorkerSession, reason: string) => Promise<void>;
}

export interface BootWorkerAttemptArgs {
  readonly options: PluginHostManagerOptions;
  readonly command: PluginHostCallCommand;
  readonly artifactPath: string;
  readonly dataDir: string;
  readonly attempt: number;
  readonly canRetry: boolean;
  readonly control: StartupControl;
  readonly hooks: WorkerHostHooks;
}

// The worker's temp folder in the plugin's data folder, and its private one in
// the daemon's own `.cloudroom-tmp`, which agent sandboxes can't see: a Unix
// socket in a folder they can only read still takes their connections (#6145).
async function createWorkerTempDirs(
  dataDir: string,
  daemonDataDir: string,
): Promise<{
  tempDir: string;
  privateTempDir: string;
  dirs: SafeRemoveOptions[];
}> {
  const tempDir = await createPluginProcessTempDir({
    prefix: "room-host",
    dataDir,
  });
  const dir = (targetPath: string) => ({
    rootDir: dirname(targetPath),
    targetPath,
  });
  try {
    const privateTempDir = await createPluginProcessTempDir({
      prefix: "host",
      dataDir: daemonDataDir,
    });
    return {
      tempDir,
      privateTempDir,
      dirs: [dir(tempDir), dir(privateTempDir)],
    };
  } catch (error) {
    await removeWorkerTempDir(dir(tempDir)).catch(() => {});
    throw error;
  }
}

async function removeWorkerTempDirs(
  dirs: readonly SafeRemoveOptions[],
): Promise<void> {
  const results = await Promise.allSettled(dirs.map(removeWorkerTempDir));
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

async function removeWorkerTempDir(paths: SafeRemoveOptions): Promise<void> {
  try {
    await safeRemoveInsideRoot(paths);
  } catch (error) {
    // The sync variant checks containment with Node's link walker instead of native realpath.
    if (process.platform !== "win32" || !isFsErrorWithCode(error, "EISDIR") || error.syscall !== "realpath")
      throw error;
    safeRemoveSyncInsideRoot(paths);
  }
}

function wireCloseAndCleanup(args: {
  readonly child: ChildProcess;
  readonly pluginId: string;
  readonly tempDirs: readonly SafeRemoveOptions[];
  readonly logger: PluginHostManagerOptions["logger"];
}): {
  readonly closed: Promise<void>;
  readonly cleanedUp: Promise<void>;
  readonly setStderrDetacher: (detach: () => void) => void;
} {
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  let detachStderr = (): void => {};

  args.child.once("close", () => resolveClosed());
  args.child.once("exit", () => {
    const grace = setTimeout(() => {
      detachStderr();
      resolveClosed();
    }, EXITED_STDERR_GRACE_MS);
    grace.unref?.();
    void closed.then(() => clearTimeout(grace));
  });

  const cleanedUp = closed.then(() => removeWorkerTempDirs(args.tempDirs));
  void cleanedUp.catch((error) => {
    args.logger.warn(
      { pluginId: args.pluginId, err: error },
      "Failed to remove host plugin temporary directory",
    );
  });

  return {
    closed,
    cleanedUp,
    setStderrDetacher: (detach) => {
      detachStderr = detach;
    },
  };
}

interface StartupControllerArgs {
  readonly worker: WorkerSession;
  readonly options: PluginHostManagerOptions;
  readonly attempt: number;
  readonly canRetry: boolean;
  readonly control: StartupControl;
  readonly hooks: WorkerHostHooks;
}

class StartupLifecycleController {
  private unexpectedExitReported = false;
  private startupSettled = false;
  private confirmImmediate: NodeJS.Immediate | null = null;
  private readonly startTimer: NodeJS.Timeout;
  private readonly abortCallback: () => void;

  constructor(private readonly args: StartupControllerArgs) {
    const startTimeoutMs =
      args.options.workerStartTimeoutMs ?? DEFAULT_WORKER_START_TIMEOUT_MS;
    this.abortCallback = () => this.abortAttempt();
    this.startTimer = setTimeout(() => {
      if (this.isClosedOrReady()) return;
      // Allow one poll turn so an already-buffered "ready" IPC frame drains first.
      this.confirmImmediate = setImmediate(() => {
        this.confirmImmediate = null;
        const err = new WorkerStartupTimeoutError(args.worker.pluginId);
        this.handlePreReadyFailure({
          reason: err.message,
          retryError: err,
          killChild: true,
        });
      });
    }, startTimeoutMs);
    this.startTimer.unref?.();
    args.control.abortCurrentAttempt = this.abortCallback;
  }

  get isSettled(): boolean {
    return this.startupSettled;
  }

  clearTimers(): void {
    clearTimeout(this.startTimer);
    if (this.confirmImmediate !== null) {
      clearImmediate(this.confirmImmediate);
      this.confirmImmediate = null;
    }
  }

  clearAbortHook(): void {
    if (this.args.control.abortCurrentAttempt === this.abortCallback) {
      this.args.control.abortCurrentAttempt = null;
    }
  }

  failWorker(
    reason: string,
    details: Record<string, unknown> = {},
    readyError: Error = new Error(reason),
  ): void {
    const { worker, options, hooks } = this.args;
    hooks.cancelIdleTimer(worker);
    if (!worker.disposing && !this.unexpectedExitReported) {
      this.unexpectedExitReported = true;
      options.logger.warn(
        { ...formatWorkerLogContext(worker), ...details, reason },
        worker.readyAtMs === null
          ? "Host plugin worker failed to start"
          : "Host plugin worker exited unexpectedly",
      );
      options.onWorkerExit?.({
        pluginId: worker.pluginId,
        generation: worker.generation,
      });
    }
    worker.rejectReady(readyError);
    hooks.rejectPendingCalls(worker, reason);
    void worker.watches.stopAll();
    hooks.detachWorker(worker);
  }

  abortAttempt(): void {
    if (this.isClosedOrReady()) return;
    this.markSettled();
    this.quietlyDetachAndReject(
      new WorkerStartupAbortedError(this.args.worker.pluginId),
      true,
    );
  }

  handlePreReadyFailure(failure: {
    readonly reason: string;
    readonly retryError: Error;
    readonly details?: Record<string, unknown>;
    readonly killChild?: boolean;
  }): void {
    if (this.isClosedOrReady()) return;
    this.markSettled();
    const { worker, control, canRetry, hooks, attempt } = this.args;

    if (control.aborted || control.liveWaiters.size === 0) {
      this.quietlyDetachAndReject(
        new WorkerStartupAbortedError(worker.pluginId),
        Boolean(failure.killChild),
      );
      return;
    }
    if (canRetry && hooks.canContinueStartup()) {
      this.quietlyDetachAndReject(
        failure.retryError,
        Boolean(failure.killChild),
      );
      return;
    }
    this.failWorker(
      failure.reason,
      {
        ...formatStartupTimings(worker),
        ...failure.details,
        attempt,
        maxAttempts: MAX_WORKER_START_ATTEMPTS,
      },
      failure.retryError,
    );
    if (failure.killChild) worker.child.kill("SIGKILL");
  }

  acceptReady(pluginLoadDurationMs: unknown): void {
    const { worker, options, hooks } = this.args;
    if (this.startupSettled || worker.disposing) return;
    if (!hooks.isGenerationLive()) {
      this.abortAttempt();
      return;
    }
    this.markSettled();
    worker.readyAtMs = performance.now();
    worker.startupStage = "ready";
    worker.pluginLoadDurationMs =
      typeof pluginLoadDurationMs === "number" &&
      Number.isFinite(pluginLoadDurationMs) &&
      pluginLoadDurationMs >= 0
        ? Math.round(pluginLoadDurationMs)
        : null;
    options.logger.info(
      {
        pluginId: worker.pluginId,
        startupDurationMs: elapsedSince(worker.startedAtMs),
      },
      "Host plugin worker ready",
    );
    worker.resolveReady();
  }

  rejectIdentityMismatch(): void {
    const { worker, attempt } = this.args;
    this.markSettled();
    this.failWorker(`host plugin ${worker.pluginId} worker identity mismatch`, {
      ...formatStartupTimings(worker),
      attempt,
      maxAttempts: MAX_WORKER_START_ATTEMPTS,
    });
    worker.child.kill("SIGKILL");
  }

  rejectStartupError(message: string): void {
    const { worker, attempt } = this.args;
    this.markSettled();
    this.failWorker(message, {
      ...formatStartupTimings(worker),
      attempt,
      maxAttempts: MAX_WORKER_START_ATTEMPTS,
    });
  }

  private isClosedOrReady(): boolean {
    return (
      this.startupSettled ||
      this.args.worker.readyAtMs !== null ||
      this.args.worker.disposing
    );
  }

  private markSettled(): void {
    this.startupSettled = true;
    this.clearTimers();
    this.clearAbortHook();
  }

  private quietlyDetachAndReject(error: Error, killChild: boolean): void {
    const { worker, hooks } = this.args;
    this.unexpectedExitReported = true;
    hooks.cancelIdleTimer(worker);
    hooks.detachWorker(worker);
    worker.rejectReady(error);
    if (killChild) worker.child.kill("SIGKILL");
  }
}

function handleWorkerIpcMessage(args: {
  readonly raw: unknown;
  readonly worker: WorkerSession;
  readonly controller: StartupLifecycleController;
  readonly options: PluginHostManagerOptions;
  readonly hooks: WorkerHostHooks;
}): void {
  const { raw, worker, controller, options, hooks } = args;
  if (typeof raw !== "object" || raw === null) return;
  const msg = Object.fromEntries(Object.entries(raw));
  const matchesIdentity =
    msg.protocolVersion === HOST_WORKER_PROTOCOL_VERSION &&
    msg.pluginId === worker.pluginId &&
    msg.generation === worker.generation;

  switch (msg.type) {
    case "startup-stage":
      if (
        msg.stage === "importing" &&
        matchesIdentity &&
        worker.startupStage === "spawning"
      ) {
        worker.startupStage = "importing";
        worker.importStartedAtMs = performance.now();
      }
      return;
    case "ready":
      if (matchesIdentity) {
        controller.acceptReady(msg.pluginLoadDurationMs);
      } else {
        controller.rejectIdentityMismatch();
      }
      return;
    case "startup-error":
      if (typeof msg.error === "string") {
        controller.rejectStartupError(msg.error);
      }
      return;
    case "result":
      if (typeof msg.callId === "string" && typeof msg.ok === "boolean") {
        hooks.finishPendingCall(worker, msg.callId, msg);
      }
      return;
    case "signal": {
      if (typeof msg.signal !== "string") return;
      const parsed = jsonValueSchema.safeParse(msg.payload);
      if (!parsed.success) return;
      options.onSignal?.({
        pluginId: worker.pluginId,
        generation: worker.generation,
        signal: msg.signal,
        payload: parsed.data,
      });
      return;
    }
    case "lease-acquire":
      if (
        typeof msg.leaseId === "string" &&
        msg.leaseId.length > 0 &&
        !worker.disposing &&
        hooks.isCurrentWorker(worker)
      ) {
        worker.retainedLeaseIds.add(msg.leaseId);
        hooks.cancelIdleTimer(worker);
      }
      return;
    case "lease-release":
      if (typeof msg.leaseId === "string") {
        worker.retainedLeaseIds.delete(msg.leaseId);
        hooks.scheduleIdleTimer(worker);
      }
      return;
    case "watch-start":
      worker.watches.startFromMessage(msg);
      return;
    case "watch-stop":
      if (typeof msg.watchId === "string") {
        void worker.watches.stop(msg.watchId);
      }
      return;
    case "watch-ack":
      if (typeof msg.watchId === "string" && typeof msg.sequence === "number") {
        worker.watches.acknowledge(msg.watchId, msg.sequence);
      }
      return;
  }
}

function createWorkerSession(args: {
  readonly command: PluginHostCallCommand;
  readonly options: PluginHostManagerOptions;
  readonly hooks: WorkerHostHooks;
  readonly child: ChildProcess;
  readonly closed: Promise<void>;
  readonly startedAtMs: number;
  readonly cleanedUp: Promise<void>;
}): WorkerSession {
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  let worker!: WorkerSession;
  const watches = new WorkerWatchRegistry({
    pluginId: args.command.pluginId,
    hostWatcher: args.options.hostWatcher,
    logger: args.options.logger,
    isWorkerLive: () => !worker.disposing && args.hooks.isCurrentWorker(worker),
    sendMessage: (message) => sendIpcMessage(args.child, message),
    onWatchStarted: () => args.hooks.cancelIdleTimer(worker),
    onWatchStopped: () => args.hooks.scheduleIdleTimer(worker),
  });

  worker = {
    pluginId: args.command.pluginId,
    generation: args.command.generation,
    digest: args.command.artifact.digest,
    startedAtMs: args.startedAtMs,
    startupStage: "spawning",
    importStartedAtMs: null,
    pluginLoadDurationMs: null,
    readyAtMs: null,
    child: args.child,
    closed: args.closed,
    cleanedUp: args.cleanedUp,
    pending: new Map(),
    ready,
    resolveReady,
    rejectReady,
    disposing: false,
    activeCallCount: 0,
    retainedLeaseIds: new Set(),
    idleTimer: null,
    watches,
  };
  return worker;
}

function attachChildEventHandlers(args: {
  readonly worker: WorkerSession;
  readonly controller: StartupLifecycleController;
  readonly options: PluginHostManagerOptions;
  readonly hooks: WorkerHostHooks;
  readonly attempt: number;
  readonly setStderrDetacher: (detach: () => void) => void;
}): void {
  const { worker, controller, options, hooks, attempt, setStderrDetacher } =
    args;
  const { child } = worker;

  if (child.stderr !== null) {
    setStderrDetacher(
      attachBoundedStderrLogger(child.stderr, (line) => {
        options.logger.warn(
          { pluginId: worker.pluginId, origin: "host", stderr: line },
          "Host plugin stderr",
        );
      }),
    );
  }

  const reportUnexpected = (
    reason: string,
    details: Record<string, unknown>,
  ): void => {
    controller.clearTimers();
    if (
      !controller.isSettled &&
      worker.readyAtMs === null &&
      !worker.disposing
    ) {
      controller.handlePreReadyFailure({
        reason,
        retryError: new WorkerStartupEarlyExitError(reason),
        details,
      });
      return;
    }
    controller.failWorker(reason, {
      ...(worker.readyAtMs === null
        ? {
            ...formatStartupTimings(worker),
            attempt,
            maxAttempts: MAX_WORKER_START_ATTEMPTS,
          }
        : {}),
      ...details,
    });
  };

  child.once("error", (error) => {
    reportUnexpected(
      `host plugin worker failed: ${summarizeError(error).errorMessage}`,
      { err: error },
    );
  });
  child.on("message", (raw: unknown) => {
    handleWorkerIpcMessage({ raw, worker, controller, options, hooks });
  });
  child.once("exit", (code, signal) => {
    reportUnexpected(
      `host plugin worker exited (${code ?? signal ?? "unknown"})`,
      { exitCode: code, signal },
    );
  });
}

export async function bootWorkerAttempt(
  args: BootWorkerAttemptArgs,
): Promise<WorkerSession> {
  const {
    options,
    command,
    artifactPath,
    dataDir,
    attempt,
    canRetry,
    control,
    hooks,
  } = args;
  const { tempDir, privateTempDir, dirs } = await createWorkerTempDirs(
    dataDir,
    options.dataDir,
  );
  if (!hooks.canContinueStartup()) {
    await removeWorkerTempDirs(dirs);
    hooks.assertStartupActive();
  }

  const shellPath = options.shellEnv?.().PATH;
  const startedAtMs = performance.now();
  let child: ChildProcess;
  try {
    child = fork(
      resolveWorkerEntryScript(),
      [
        artifactPath,
        command.pluginId,
        command.generation,
        dataDir,
        tempDir,
        privateTempDir,
      ],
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
    options.logger.warn(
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
    await removeWorkerTempDirs(dirs);
    throw error;
  }

  const { closed, cleanedUp, setStderrDetacher } = wireCloseAndCleanup({
    child,
    pluginId: command.pluginId,
    tempDirs: dirs,
    logger: options.logger,
  });

  const worker = createWorkerSession({
    command,
    options,
    hooks,
    child,
    closed,
    startedAtMs,
    cleanedUp,
  });
  hooks.registerWorker(worker);

  const controller = new StartupLifecycleController({
    worker,
    options,
    attempt,
    canRetry,
    control,
    hooks,
  });
  attachChildEventHandlers({
    worker,
    controller,
    options,
    hooks,
    attempt,
    setStderrDetacher,
  });

  if (!hooks.canContinueStartup()) {
    controller.abortAttempt();
  }

  try {
    await worker.ready;
    return worker;
  } catch (error) {
    controller.clearTimers();
    controller.clearAbortHook();
    await hooks.stopWorker(worker, summarizeError(error).errorMessage);
    throw error;
  }
}
