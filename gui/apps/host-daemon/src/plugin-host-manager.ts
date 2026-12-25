import { performance } from "node:perf_hooks";
import { jsonValueSchema } from "@cloudroom/domain";
import type { HostDaemonOnlineRpcCommand } from "@cloudroom/host-daemon-contract";
import { ensurePluginProcessDataDir } from "@cloudroom/process-utils";
import { operationEnvironment } from "./operation-environment.js";
import {
  MAX_WORKER_START_ATTEMPTS,
  WorkerStartupAbortedError,
  WorkerStartupTimeoutError,
  bootWorkerAttempt,
  elapsedSince,
  fetchMaterializedArtifact,
  formatWorkerLogContext,
  isRetryableWorkerStartupError,
  sendIpcMessage,
  type InFlightStartup,
  type PluginHostCallCommand,
  type PluginHostCallResult,
  type PluginHostManagerOptions,
  type StartupControl,
  type WorkerSession,
} from "./plugin-host-startup.js";
import { safeRemoveInsideRoot } from "./safe-fs-remove.js";
import { isCloudroomLowMemoryMode } from "./low-memory-mode.js";

type PluginHostCancelCommand = Extract<
  HostDaemonOnlineRpcCommand,
  { type: "plugin.host.cancel" }
>;
type PluginHostDisposeCommand = Extract<
  HostDaemonOnlineRpcCommand,
  { type: "plugin.host.dispose" }
>;

interface ActiveCallRecord {
  cancelled: boolean;
  readonly inputByteLength: number;
  onCancel?: () => void;
}

interface PluginSlot {
  readonly pluginId: string;
  worker: WorkerSession | null;
  readonly startups: Set<InFlightStartup>;
  readonly activeCalls: Map<string, ActiveCallRecord>;
  activeCallCount: number;
  activeCallInputBytes: number;
  readonly retiredGenerations: Set<string>;
  mutationTail: Promise<void> | undefined;
}

const CANCEL_GRACE_MS = 5_000;
const DEFAULT_WORKER_IDLE_TIMEOUT_MS = 60_000;
const LOW_MEMORY_WORKER_IDLE_TIMEOUT_MS = 10_000;

function defaultWorkerIdleTimeoutMs(): number {
  return isCloudroomLowMemoryMode()
    ? LOW_MEMORY_WORKER_IDLE_TIMEOUT_MS
    : DEFAULT_WORKER_IDLE_TIMEOUT_MS;
}
const MAX_ACTIVE_CALLS_PER_PLUGIN = 256;
const MAX_ACTIVE_CALL_INPUT_BYTES_PER_PLUGIN = 32 * 1024 * 1024;
const MAX_RETIRED_GENERATIONS_PER_PLUGIN = 32;

function createPluginSlot(pluginId: string): PluginSlot {
  return {
    pluginId,
    worker: null,
    startups: new Set(),
    activeCalls: new Map(),
    activeCallCount: 0,
    activeCallInputBytes: 0,
    retiredGenerations: new Set(),
    mutationTail: undefined,
  };
}

function slotCallKey(generation: string, callId: string): string {
  return `${generation}\0${callId}`;
}

function makeAbortError(callId: string): Error {
  return Object.assign(new Error(`host plugin call ${callId} was cancelled`), {
    name: "AbortError",
  });
}

export class PluginHostManager {
  private readonly slots = new Map<string, PluginSlot>();
  private shuttingDown = false;

  constructor(private readonly options: PluginHostManagerOptions) {}

  // Derived read-only view for tests inspecting active startup waiters.
  protected get inFlightStartups(): ReadonlyMap<
    string,
    ReadonlySet<InFlightStartup>
  > {
    const view = new Map<string, ReadonlySet<InFlightStartup>>();
    for (const [pluginId, slot] of this.slots) {
      if (slot.startups.size > 0) {
        view.set(pluginId, slot.startups);
      }
    }
    return view;
  }

  async call(command: PluginHostCallCommand): Promise<PluginHostCallResult> {
    this.assertGenerationLive(command.pluginId, command.generation);
    const slot = this.getOrCreateSlot(command.pluginId);
    const { callKey, callRecord } = this.admitCall(slot, command);
    const deadlineMs = performance.now() + command.timeoutMs;
    const { startup, releaseWaiter } = this.acquireStartup(slot, command);
    let activeWorker: WorkerSession | undefined;

    try {
      const worker = await this.waitForStartup(
        startup,
        callRecord,
        command.callId,
        deadlineMs,
        releaseWaiter,
      );
      activeWorker = worker;
      this.cancelIdleTimer(worker);
      worker.activeCallCount += 1;
      await worker.ready;
      if (callRecord.cancelled) {
        throw makeAbortError(command.callId);
      }
      this.assertGenerationLive(command.pluginId, command.generation);
      return await this.dispatchToWorker(worker, command, deadlineMs);
    } finally {
      if (activeWorker !== undefined) {
        activeWorker.activeCallCount -= 1;
        this.scheduleIdleTimer(activeWorker);
      }
      const release = (): void => this.releaseCall(slot, callKey, callRecord);
      if (activeWorker === undefined) {
        void startup.then((worker) => {
          release();
          this.scheduleIdleTimer(worker);
        }, release);
      } else {
        release();
      }
    }
  }

  cancel(command: PluginHostCancelCommand): { cancelled: boolean } {
    const slot = this.slots.get(command.pluginId);
    if (slot === undefined) return { cancelled: false };

    const callRecord = slot.activeCalls.get(
      slotCallKey(command.generation, command.callId),
    );
    if (callRecord === undefined) return { cancelled: false };

    const alreadyCancelled = callRecord.cancelled;
    callRecord.cancelled = true;
    if (!alreadyCancelled) {
      callRecord.onCancel?.();
    }

    const worker = slot.worker;
    if (
      worker !== null &&
      worker.generation === command.generation &&
      worker.pending.has(command.callId)
    ) {
      this.cancelPendingCall(
        worker,
        command.callId,
        makeAbortError(command.callId),
      );
    }
    return { cancelled: true };
  }

  async dispose(
    command: PluginHostDisposeCommand,
  ): Promise<{ disposed: boolean }> {
    const slot = this.getOrCreateSlot(command.pluginId);
    this.retireGeneration(slot, command.generation);
    for (const startup of [...slot.startups]) {
      if (startup.generation === command.generation) {
        this.abortStartup(slot, startup);
      }
    }
    return this.enqueueSlotMutation(slot, async () => {
      this.retireGeneration(slot, command.generation);
      const worker = slot.worker;
      if (worker === null || worker.generation !== command.generation) {
        return { disposed: false };
      }
      await this.stopWorker(worker, "plugin disposed");
      return { disposed: true };
    });
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const tails: Promise<void>[] = [];
    for (const slot of this.slots.values()) {
      for (const startup of [...slot.startups]) {
        this.abortStartup(slot, startup);
      }
      if (slot.mutationTail !== undefined) {
        tails.push(slot.mutationTail);
      }
    }
    await Promise.allSettled(tails);

    const liveWorkers: WorkerSession[] = [];
    for (const slot of this.slots.values()) {
      if (slot.worker !== null) {
        liveWorkers.push(slot.worker);
      }
    }
    await Promise.all(
      liveWorkers.map((worker) =>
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
    const expectedByPlugin = new Map(
      activeGenerations.map((entry) => [entry.pluginId, entry.generation]),
    );

    for (const [pluginId, slot] of this.slots) {
      const expected = expectedByPlugin.get(pluginId);
      for (const startup of [...slot.startups]) {
        if (startup.generation !== expected) {
          this.retireGeneration(slot, startup.generation);
          this.abortStartup(slot, startup);
        }
      }
    }

    const slotsWithWorkers = [...this.slots.values()].filter(
      (slot) => slot.worker !== null,
    );
    await Promise.all(
      slotsWithWorkers.map((slot) =>
        this.enqueueSlotMutation(slot, async () => {
          const worker = slot.worker;
          if (
            worker === null ||
            expectedByPlugin.get(slot.pluginId) === worker.generation
          ) {
            return;
          }
          this.retireGeneration(slot, worker.generation);
          await this.stopWorker(
            worker,
            "host generation is no longer active after reconnect",
          );
        }),
      ),
    );
  }

  private getOrCreateSlot(pluginId: string): PluginSlot {
    let slot = this.slots.get(pluginId);
    if (slot === undefined) {
      slot = createPluginSlot(pluginId);
      this.slots.set(pluginId, slot);
    }
    return slot;
  }

  private pruneSlotIfIdle(slot: PluginSlot): void {
    if (
      slot.worker === null &&
      slot.startups.size === 0 &&
      slot.activeCalls.size === 0 &&
      slot.retiredGenerations.size === 0 &&
      slot.mutationTail === undefined
    ) {
      if (this.slots.get(slot.pluginId) === slot) {
        this.slots.delete(slot.pluginId);
      }
    }
  }

  private enqueueSlotMutation<T>(
    slot: PluginSlot,
    work: () => Promise<T>,
  ): Promise<T> {
    const previous = slot.mutationTail ?? Promise.resolve();
    const execution = previous.then(work, work);
    const tail = execution.then(
      () => undefined,
      () => undefined,
    );
    slot.mutationTail = tail;
    void tail.finally(() => {
      if (slot.mutationTail === tail) {
        slot.mutationTail = undefined;
        this.pruneSlotIfIdle(slot);
      }
    });
    return execution;
  }

  private isGenerationLive(pluginId: string, generation: string): boolean {
    if (this.shuttingDown) return false;
    return !this.slots.get(pluginId)?.retiredGenerations.has(generation);
  }

  private assertGenerationLive(pluginId: string, generation: string): void {
    if (this.shuttingDown) {
      throw new Error("host plugin manager is shutting down");
    }
    if (!this.isGenerationLive(pluginId, generation)) {
      throw new Error(
        `host plugin ${pluginId} generation ${generation} is retired`,
      );
    }
  }

  private canContinueStartup(
    command: PluginHostCallCommand,
    control: StartupControl,
  ): boolean {
    return (
      this.isGenerationLive(command.pluginId, command.generation) &&
      !control.aborted &&
      control.liveWaiters.size > 0
    );
  }

  private assertStartupActive(
    command: PluginHostCallCommand,
    control: StartupControl,
  ): void {
    this.assertGenerationLive(command.pluginId, command.generation);
    if (control.aborted || control.liveWaiters.size === 0) {
      throw new WorkerStartupAbortedError(command.pluginId);
    }
  }

  private retireGeneration(slot: PluginSlot, generation: string): void {
    slot.retiredGenerations.add(generation);
    if (slot.retiredGenerations.size > MAX_RETIRED_GENERATIONS_PER_PLUGIN) {
      const oldest = slot.retiredGenerations.values().next().value;
      if (oldest !== undefined) {
        slot.retiredGenerations.delete(oldest);
      }
    }
  }

  private acquireStartup(
    slot: PluginSlot,
    command: PluginHostCallCommand,
  ): {
    readonly startup: Promise<WorkerSession>;
    readonly releaseWaiter: () => void;
  } {
    const waiter = Symbol("startup-waiter");
    let joinable: InFlightStartup | undefined;
    for (const existing of slot.startups) {
      if (existing.generation !== command.generation) {
        // A queued newer generation supersedes any earlier startup.
        joinable = undefined;
      } else if (
        !existing.control.aborted &&
        existing.digest === command.artifact.digest
      ) {
        joinable = existing;
      }
    }

    if (joinable !== undefined) {
      const target = joinable;
      target.control.liveWaiters.add(waiter);
      return {
        startup: target.promise,
        releaseWaiter: () => this.releaseStartupWaiter(slot, target, waiter),
      };
    }

    const control: StartupControl = {
      liveWaiters: new Set([waiter]),
      aborted: false,
      abortCurrentAttempt: null,
    };
    const promise = this.enqueueSlotMutation(slot, () =>
      this.ensureWorkerInSlot(slot, command, control),
    );
    const entry: InFlightStartup = {
      generation: command.generation,
      digest: command.artifact.digest,
      promise,
      control,
    };
    slot.startups.add(entry);
    const cleanup = (): void => {
      slot.startups.delete(entry);
      control.liveWaiters.clear();
      this.pruneSlotIfIdle(slot);
    };
    void promise.then(cleanup, cleanup);

    return {
      startup: promise,
      releaseWaiter: () => this.releaseStartupWaiter(slot, entry, waiter),
    };
  }

  private releaseStartupWaiter(
    slot: PluginSlot,
    entry: InFlightStartup,
    waiter: symbol,
  ): void {
    if (!entry.control.liveWaiters.delete(waiter)) return;
    if (entry.control.liveWaiters.size > 0 || entry.control.aborted) return;
    this.abortStartup(slot, entry);
  }

  private abortStartup(slot: PluginSlot, entry: InFlightStartup): void {
    slot.startups.delete(entry);
    entry.control.aborted = true;
    entry.control.abortCurrentAttempt?.();
  }

  private async ensureWorkerInSlot(
    slot: PluginSlot,
    command: PluginHostCallCommand,
    control: StartupControl,
  ): Promise<WorkerSession> {
    this.assertStartupActive(command, control);
    const existing = slot.worker;
    if (existing !== null) {
      if (
        existing.generation === command.generation &&
        existing.digest === command.artifact.digest &&
        !existing.disposing
      ) {
        this.cancelIdleTimer(existing);
        return existing;
      }
      if (
        existing.generation === command.generation &&
        existing.digest !== command.artifact.digest
      ) {
        throw new Error(
          `host plugin ${command.pluginId} generation ${command.generation} changed artifact digest`,
        );
      }
      this.retireGeneration(slot, existing.generation);
      await this.stopWorker(existing, "host artifact generation replaced");
      this.assertStartupActive(command, control);
    }

    const artifactPath = await fetchMaterializedArtifact({
      dataDir: this.options.dataDir,
      command,
      control,
      fetchArtifact: this.options.fetchArtifact,
      logger: this.options.logger,
      assertActive: () => this.assertStartupActive(command, control),
      canContinue: () => this.canContinueStartup(command, control),
    });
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
        const worker = await bootWorkerAttempt({
          options: this.options,
          command,
          artifactPath,
          dataDir,
          attempt,
          canRetry,
          control,
          hooks: {
            isGenerationLive: () =>
              this.isGenerationLive(command.pluginId, command.generation),
            canContinueStartup: () => this.canContinueStartup(command, control),
            assertStartupActive: () =>
              this.assertStartupActive(command, control),
            isCurrentWorker: (candidate) => slot.worker === candidate,
            registerWorker: (candidate) => {
              slot.worker = candidate;
            },
            detachWorker: (candidate) => {
              if (slot.worker === candidate) {
                slot.worker = null;
                this.pruneSlotIfIdle(slot);
              }
            },
            cancelIdleTimer: (candidate) => this.cancelIdleTimer(candidate),
            scheduleIdleTimer: (candidate) => this.scheduleIdleTimer(candidate),
            finishPendingCall: (candidate, callId, payload) =>
              this.finishPendingCall(candidate, callId, payload),
            rejectPendingCalls: (candidate, reason) =>
              this.rejectPendingCalls(candidate, reason),
            stopWorker: (candidate, reason) =>
              this.stopWorker(candidate, reason),
          },
        });
        if (!this.isGenerationLive(command.pluginId, command.generation)) {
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

  private dispatchToWorker(
    worker: WorkerSession,
    command: PluginHostCallCommand,
    deadlineMs: number,
  ): Promise<PluginHostCallResult> {
    const remainingMs = deadlineMs - performance.now();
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

    return new Promise<PluginHostCallResult>((resolve, reject) => {
      const deadlineTimer = setTimeout(
        () => {
          this.cancelPendingCall(
            worker,
            command.callId,
            new Error(
              `host plugin call ${command.callId} exceeded its deadline`,
            ),
          );
        },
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

      const sent = sendIpcMessage(worker.child, {
        type: "call",
        callId: command.callId,
        method: command.method,
        input: command.input,
        envVars: operationEnvironment(
          command.contributedEnv,
          this.options.shellEnv?.() ?? {},
        ),
      });
      if (!sent) {
        worker.pending.delete(command.callId);
        clearTimeout(deadlineTimer);
        reject(
          new Error(`host plugin ${command.pluginId} worker is unavailable`),
        );
      }
    });
  }

  private admitCall(
    slot: PluginSlot,
    command: PluginHostCallCommand,
  ): { readonly callKey: string; readonly callRecord: ActiveCallRecord } {
    const callKey = slotCallKey(command.generation, command.callId);
    if (slot.activeCalls.has(callKey)) {
      throw new Error(`duplicate host plugin call ${command.callId}`);
    }
    const serialized = JSON.stringify(command.input);
    if (serialized === undefined) {
      throw new Error(`host plugin call ${command.callId} has invalid input`);
    }
    const inputByteLength = Buffer.byteLength(serialized);
    const maxCalls =
      this.options.maxActiveCallsPerPlugin ?? MAX_ACTIVE_CALLS_PER_PLUGIN;
    if (slot.activeCallCount >= maxCalls) {
      throw new Error(
        `host plugin ${command.pluginId} has too many active calls (maximum ${maxCalls})`,
      );
    }
    const maxBytes =
      this.options.maxActiveCallInputBytesPerPlugin ??
      MAX_ACTIVE_CALL_INPUT_BYTES_PER_PLUGIN;
    if (slot.activeCallInputBytes + inputByteLength > maxBytes) {
      throw new Error(
        `host plugin ${command.pluginId} active call inputs exceed the ${maxBytes} byte budget`,
      );
    }

    const callRecord: ActiveCallRecord = { cancelled: false, inputByteLength };
    slot.activeCalls.set(callKey, callRecord);
    slot.activeCallCount += 1;
    slot.activeCallInputBytes += inputByteLength;
    return { callKey, callRecord };
  }

  private releaseCall(
    slot: PluginSlot,
    callKey: string,
    callRecord: ActiveCallRecord,
  ): void {
    if (slot.activeCalls.get(callKey) !== callRecord) return;
    slot.activeCalls.delete(callKey);
    slot.activeCallCount = Math.max(0, slot.activeCallCount - 1);
    slot.activeCallInputBytes = Math.max(
      0,
      slot.activeCallInputBytes - callRecord.inputByteLength,
    );
    this.pruneSlotIfIdle(slot);
  }

  private waitForStartup(
    startup: Promise<WorkerSession>,
    callRecord: ActiveCallRecord,
    callId: string,
    deadlineMs: number,
    releaseWaiter: () => void,
  ): Promise<WorkerSession> {
    if (callRecord.cancelled) {
      releaseWaiter();
      return Promise.reject(makeAbortError(callId));
    }
    const deadlineMessage = `host plugin call ${callId} reached its deadline before dispatch`;
    const remainingMs = deadlineMs - performance.now();
    if (remainingMs <= 0) {
      releaseWaiter();
      return Promise.reject(new Error(deadlineMessage));
    }

    return new Promise<WorkerSession>((resolve, reject) => {
      let settled = false;
      const settle = (done: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (callRecord.onCancel === onCancel) {
          callRecord.onCancel = undefined;
        }
        done();
      };
      const onCancel = (): void => {
        settle(() => {
          releaseWaiter();
          reject(makeAbortError(callId));
        });
      };
      callRecord.onCancel = onCancel;

      const timer = setTimeout(
        () => {
          settle(() => {
            releaseWaiter();
            reject(new Error(deadlineMessage));
          });
        },
        Math.max(1, remainingMs),
      );
      timer.unref?.();

      startup.then(
        (worker) => settle(() => resolve(worker)),
        (error) => settle(() => reject(error)),
      );
    });
  }

  private finishPendingCall(
    worker: WorkerSession,
    callId: string,
    payload: Record<string, unknown>,
  ): void {
    const pending = worker.pending.get(callId);
    if (pending === undefined) return;
    worker.pending.delete(callId);
    clearTimeout(pending.deadlineTimer);
    if (pending.forceTimer !== null) clearTimeout(pending.forceTimer);

    if (pending.cancellationError !== null) {
      pending.reject(pending.cancellationError);
      return;
    }
    if (payload.ok) {
      const parsed = jsonValueSchema.safeParse(payload.output);
      if (parsed.success) {
        pending.resolve({ output: parsed.data });
      } else {
        pending.reject(new Error("host handler returned invalid JSON"));
      }
      return;
    }
    pending.reject(
      new Error(
        typeof payload.error === "string"
          ? payload.error
          : "host handler failed",
      ),
    );
  }

  private rejectPendingCalls(worker: WorkerSession, reason: string): void {
    for (const pending of worker.pending.values()) {
      clearTimeout(pending.deadlineTimer);
      if (pending.forceTimer !== null) clearTimeout(pending.forceTimer);
      pending.reject(pending.cancellationError ?? new Error(reason));
    }
    worker.pending.clear();
  }

  private cancelPendingCall(
    worker: WorkerSession,
    callId: string,
    error: Error,
  ): void {
    const pending = worker.pending.get(callId);
    if (pending === undefined) return;
    sendIpcMessage(worker.child, { type: "cancel", callId });
    pending.cancellationError ??= error;
    if (pending.forceTimer === null) {
      pending.forceTimer = setTimeout(() => {
        if (worker.pending.has(callId)) {
          worker.child.kill("SIGKILL");
        }
      }, CANCEL_GRACE_MS);
      pending.forceTimer.unref?.();
    }
  }

  private async stopWorker(
    worker: WorkerSession,
    reason: string,
  ): Promise<void> {
    if (worker.disposing) return worker.closed;
    worker.disposing = true;
    this.cancelIdleTimer(worker);

    const slot = this.slots.get(worker.pluginId);
    if (slot !== undefined && slot.worker === worker) {
      slot.worker = null;
    }

    await worker.watches.stopAll();
    sendIpcMessage(worker.child, { type: "dispose" });

    let forceKilled = false;
    const graceTimer = setTimeout(() => {
      forceKilled = true;
      this.options.logger.warn(
        { ...formatWorkerLogContext(worker), reason },
        "Force-killing unresponsive host plugin worker",
      );
      worker.child.kill("SIGKILL");
    }, this.options.workerStopGraceMs ?? CANCEL_GRACE_MS);
    graceTimer.unref?.();

    await worker.closed;
    clearTimeout(graceTimer);

    this.options.logger.info(
      {
        pluginId: worker.pluginId,
        reason,
        uptimeMs: elapsedSince(worker.startedAtMs),
        exitCode: worker.child.exitCode,
        signal: worker.child.signalCode,
        forceKilled,
      },
      "Host plugin worker stopped",
    );
    this.rejectPendingCalls(worker, reason);
    await safeRemoveInsideRoot({
      rootDir: worker.tempRootDir,
      targetPath: worker.tempDir,
    });
    if (slot !== undefined) {
      this.pruneSlotIfIdle(slot);
    }
  }

  private cancelIdleTimer(worker: WorkerSession): void {
    if (worker.idleTimer === null) return;
    clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
  }

  private scheduleIdleTimer(worker: WorkerSession): void {
    const slot = this.slots.get(worker.pluginId);
    if (
      slot === undefined ||
      slot.worker !== worker ||
      worker.disposing ||
      this.shuttingDown ||
      worker.activeCallCount > 0 ||
      worker.watches.size > 0 ||
      worker.retainedLeaseIds.size > 0 ||
      worker.idleTimer !== null
    ) {
      return;
    }

    worker.idleTimer = setTimeout(() => {
      worker.idleTimer = null;
      void this.enqueueSlotMutation(slot, async () => {
        if (
          slot.worker !== worker ||
          worker.disposing ||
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
}
