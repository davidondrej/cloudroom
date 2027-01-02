import { experimental_buildBridgeToolCallContent as buildBridgeToolCallContent } from "@cloudroom/plugin-sdk/provider-bridge";
import type { ImageContent } from "@earendil-works/pi-ai";
import { buildPiLocalProvidersEnv } from "./local-providers.js";
import {
  NO_REQUEST_TIMEOUT,
  PiRpcChild,
  PiRpcChildExitedError,
  PiRpcRequestTimeoutError,
  buildPiChildEnv,
  formatPiStartupTimeoutError,
  piReadinessTimeoutMs,
  type PiRpcChildExitInfo,
} from "./rpc-child.js";
import {
  TRANSIENT_RETRY_LIMIT,
  buildSessionSpawnArgs,
  extractRunOutcome,
  isPiLockContention,
  makeDeferred,
  runPiTransientAuthConstruction,
  sleepJitteredRetry,
  stageSessionScratchFiles,
  verifySessionModel,
  type ConstructionAttemptResult,
  type DeferredSignal,
  type PiInputDispatch,
  type PiPromptRunOutcome,
  type PiRpcEvent,
  type PiRpcSessionOptions,
  type PiRpcSessionState,
  type ToolCallForwarder,
} from "./session-bootstrap.js";
import { PiSessionEventSequencer } from "./session-event-sequencer.js";
import { PiSessionInputTracker } from "./session-input-tracker.js";

export {
  isPiLockContention,
  runPiTransientAuthConstruction,
  type DynamicToolDefinition,
  type PiInputDispatch,
  type PiPromptRunOutcome,
  type PiRpcEvent,
  type PiRpcSessionOptions,
  type PiRpcSessionState,
  type ToolCallForwarder,
} from "./session-bootstrap.js";

const EXTENSION_CHANNEL_TIMEOUT_MS = 30_000;
const MANUAL_COMPACTION_TIMEOUT_MS = 10 * 60_000;
/** How long routine compaction pauses after the same compaction error twice in a row (#5151). */
const COMPACTION_HOLD_MS = 10 * 60_000;
const freshCompaction = () => ({ started: false, error: "", count: 0, heldUntil: 0 });

interface PendingChannelCall {
  readonly finish: (value: unknown) => void;
  readonly fail: (error: Error) => void;
}

/** Tracks every spawned child attempt (including discarded startup retries) until confirmed exit. */
class ChildAttemptPool {
  active: PiRpcChild | undefined;
  private readonly live = new Set<PiRpcChild>();

  adopt(child: PiRpcChild): void {
    this.active = child;
    this.live.add(child);
    void child.waitForExit().finally(() => {
      this.live.delete(child);
    });
  }

  discardActive(): void {
    const prior = this.active;
    this.active = undefined;
    prior?.kill();
  }

  killAll(): void {
    for (const child of this.live) {
      child.kill();
    }
  }

  allExited(): boolean {
    return this.live.size === 0;
  }

  async waitForAllToExit(timeoutMs: number): Promise<boolean> {
    if (this.live.size === 0) return true;
    const targets = [...this.live];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.all(targets.map((child) => child.waitForExit())).then(
          () => true,
        ),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}

class ExtensionChannelBroker {
  private readonly inflight = new Map<string, PendingChannelCall>();
  private seq = 0;

  request(
    child: PiRpcChild,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    const id = `cr-${++this.seq}`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.inflight.delete(id);
        reject(
          new Error(`pi extension did not answer ${String(payload["method"])}`),
        );
      }, timeoutMs);
      timer.unref?.();
      this.inflight.set(id, {
        finish: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        fail: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      child.sendChannel({ kind: "request", id, ...payload });
    });
  }

  handleReply(message: Record<string, unknown>): void {
    const key = String(message["id"]);
    const waiter = this.inflight.get(key);
    if (!waiter) return;
    this.inflight.delete(key);
    if (typeof message["error"] === "string") {
      waiter.fail(new Error(message["error"]));
    } else {
      waiter.finish(message["result"]);
    }
  }

  rejectAll(error: Error): void {
    for (const waiter of this.inflight.values()) {
      waiter.fail(error);
    }
    this.inflight.clear();
  }
}

function toErrorInstance(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function buildPromptCommand(
  behavior: "followUp" | "steer",
  message: string,
  images?: ImageContent[],
): Record<string, unknown> {
  return {
    type: "prompt",
    message,
    streamingBehavior: behavior,
    ...(images && images.length > 0 ? { images } : {}),
  };
}

function isRetryableAuthError(error: unknown): boolean {
  return (
    error instanceof Error &&
    !(error instanceof PiRpcChildExitedError) &&
    error.message.startsWith("No API key found for ")
  );
}

export class PiRpcSession {
  // Retained field name for retry unit tests that inspect `session.isProcessing`.
  private isProcessing = false;
  private manualCompactionActive = false;
  private autoCompactionGate: DeferredSignal | undefined;
  onAutoCompaction?: (active: boolean) => void;

  private readonly attempts = new ChildAttemptPool();
  private readonly channelBroker = new ExtensionChannelBroker();
  private readonly stopController = new AbortController();
  private readonly inputTracker: PiSessionInputTracker;
  private readonly sequencer: PiSessionEventSequencer;

  private readonly pendingRuns: Array<(outcome: PiPromptRunOutcome) => void> =
    [];
  private manualCompactionEpoch = 0;
  private manualCompactionBarrier: Promise<void> = Promise.resolve();
  private latestLeafId: string | null = null;
  private extensionReady: DeferredSignal = makeDeferred();
  private observedContextUsage: {
    tokens: number | null;
    contextWindow: number;
  } | null = null;
  private pendingPostCompactTokens: number | null = null;
  private observedModel: PiRpcSessionState["model"] | undefined;
  private registeredLocalProviders: string | undefined;
  private compaction = freshCompaction();

  constructor(
    private readonly options: PiRpcSessionOptions,
    private readonly forwardToolCall: ToolCallForwarder,
    private readonly onEvent: (event: PiRpcEvent) => void,
    private readonly onDone: (error?: unknown) => void,
  ) {
    this.inputTracker = new PiSessionInputTracker(() =>
      this.checkChildStreaming(),
    );
    this.sequencer = new PiSessionEventSequencer((event, leafId) => {
      this.routeReleasedEvent(event, leafId);
    });
  }

  getIsCompacting(): boolean {
    return this.manualCompactionActive;
  }

  get compacting(): Promise<void> | undefined {
    return this.autoCompactionGate?.promise;
  }

  get exited(): boolean {
    const active = this.attempts.active;
    return !active || active.exited;
  }

  get allAttemptsExited(): boolean {
    return this.attempts.allExited();
  }

  getLiveModel(): PiRpcSessionState["model"] | undefined {
    return this.observedModel;
  }

  /** The local models this Pi registered at spawn. */
  getLocalProvidersEnv(): string | undefined {
    return this.registeredLocalProviders;
  }

  getContextUsage(): { tokens: number | null; contextWindow: number } | null {
    return this.observedContextUsage;
  }

  respondToExtensionUi(
    id: string | number,
    fields: Record<string, unknown>,
  ): void {
    this.attempts.active?.respondToExtensionUi(id, fields);
  }

  async start(): Promise<void> {
    await runPiTransientAuthConstruction({
      attempt: (isLast) => this.runSpawnAttempt(isLast),
      discardFailedAttempt: () => this.attempts.discardActive(),
      isClosed: () => this.stopController.signal.aborted,
      waitBeforeRetry: () => sleepJitteredRetry(this.stopController.signal),
    });
  }

  async getState(timeoutMs?: number): Promise<PiRpcSessionState> {
    const reply = await this.activeChildOrThrow().requestOk(
      { type: "get_state" },
      timeoutMs,
    );
    const snapshot = (reply ?? {}) as PiRpcSessionState;
    this.observedModel = snapshot.model;
    return snapshot;
  }

  prompt(text: string, images?: ImageContent[]): PiInputDispatch {
    const child = this.attempts.active;
    if (!child || child.exited || this.stopController.signal.aborted) {
      const consumed = Promise.reject(new Error("No active Pi session"));
      void consumed.catch(() => undefined);
      return { consumed, settled: Promise.resolve(null) };
    }

    this.isProcessing = true;
    const tracked = this.inputTracker.register("followUp");
    const runPromise = new Promise<PiPromptRunOutcome>((resolve) => {
      this.pendingRuns.push(resolve);
    });

    const settled = this.sendWithAuthRetry(
      child,
      buildPromptCommand("followUp", text, images),
      NO_REQUEST_TIMEOUT,
    ).then(
      async (): Promise<PiPromptRunOutcome | null> => {
        if (tracked.item.queuedText !== null) {
          this.pendingRuns.pop();
          return null;
        }
        this.inputTracker.resolveItem(tracked.item);
        return await runPromise;
      },
      (error: unknown): PiPromptRunOutcome | null => {
        this.isProcessing = false;
        this.pendingRuns.pop();
        const wasQueued = tracked.item.queuedText !== null;
        this.inputTracker.rejectItem(tracked.item, toErrorInstance(error));
        this.inputTracker.rejectAll(
          "Pi prompt failed before input was consumed",
        );
        if (!this.stopController.signal.aborted) {
          this.onDone(error);
        }
        return wasQueued ? null : { error };
      },
    );

    return { consumed: tracked.promise, settled };
  }

  async steer(text: string, images?: ImageContent[]): Promise<void> {
    const child = this.activeChildOrThrow();
    const tracked = this.inputTracker.register("steering");
    try {
      await this.sendWithAuthRetry(
        child,
        buildPromptCommand("steer", text, images),
      );
    } catch (error) {
      this.inputTracker.rejectItem(tracked.item, toErrorInstance(error));
      if (!this.stopController.signal.aborted) {
        this.onDone(error);
      }
      throw error;
    }

    if (tracked.item.queuedText === null) {
      this.inputTracker.resolveItem(tracked.item);
      return;
    }
    void tracked.promise.catch((error) => {
      if (!this.stopController.signal.aborted) this.onDone(error);
    });
  }

  async compact(): Promise<void> {
    const child = this.activeChildOrThrow();
    if (this.isProcessing || (await this.getState()).isStreaming) {
      throw new Error("Cannot compact context while Pi is processing a turn");
    }
    const startEpoch = this.manualCompactionEpoch;
    this.isProcessing = true;
    this.manualCompactionActive = true;
    try {
      await child.requestOk({ type: "compact" }, MANUAL_COMPACTION_TIMEOUT_MS);
    } catch (error) {
      if (this.manualCompactionEpoch === startEpoch) throw error;
    } finally {
      this.isProcessing = false;
      this.manualCompactionActive = false;
    }
    await this.manualCompactionBarrier;
  }

  async closeGracefully(timeoutMs: number): Promise<string | undefined> {
    this.stopController.abort();
    this.autoCompactionGate?.reject(new Error("Pi session closed"));
    this.inputTracker.rejectAll("Pi session closed before input was consumed");

    const child = this.attempts.active;
    if (!child || child.exited) {
      this.attempts.killAll();
      return this.latestLeafId ?? undefined;
    }

    const deadline = Date.now() + timeoutMs;
    await child
      .request({ type: "abort" }, Math.max(1, Math.floor(timeoutMs / 2)))
      .catch(() => undefined);
    await this.fetchCurrentLeaf(Math.max(1, deadline - Date.now())).catch(
      () => undefined,
    );
    child.closeGracefully();
    this.isProcessing = false;
    this.manualCompactionActive = false;
    return this.latestLeafId ?? undefined;
  }

  kill(): void {
    this.stopController.abort();
    this.attempts.killAll();
  }

  waitForExit(timeoutMs: number): Promise<boolean> {
    return this.attempts.waitForAllToExit(timeoutMs);
  }

  static async forkSessionFile(args: {
    sourceFile: string;
    targetFile: string;
    cwd: string;
    sessionDir: string;
    checkpointId?: string;
    extensionPath: string;
    scratchDir: string;
    recordThreadId: string;
  }): Promise<void> {
    const worker = new PiRpcSession(
      {
        cwd: args.cwd,
        sessionFilePath: args.sourceFile,
        sessionDir: args.sessionDir,
        scratchDir: args.scratchDir,
        extensionPath: args.extensionPath,
        recordThreadId: args.recordThreadId,
        noSession: true,
      },
      () =>
        Promise.resolve({ content: "fork helper has no tools", isError: true }),
      () => undefined,
      () => undefined,
    );
    try {
      await worker.start();
      await worker.channelBroker.request(
        worker.activeChildOrThrow(),
        {
          method: "fork",
          sourceFile: args.sourceFile,
          targetFile: args.targetFile,
          cwd: args.cwd,
          sessionDir: args.sessionDir,
          ...(args.checkpointId !== undefined
            ? { checkpointId: args.checkpointId }
            : {}),
        },
        EXTENSION_CHANNEL_TIMEOUT_MS,
      );
    } finally {
      worker.kill();
    }
  }

  private activeChildOrThrow(): PiRpcChild {
    const child = this.attempts.active;
    if (!child || child.exited || this.stopController.signal.aborted) {
      throw new Error("No active Pi session");
    }
    return child;
  }

  private isCancelledFor(child: PiRpcChild): boolean {
    return (
      this.stopController.signal.aborted ||
      this.attempts.active !== child ||
      child.exited
    );
  }

  private async checkChildStreaming(): Promise<boolean> {
    const child = this.attempts.active;
    if (!child || child.exited || this.stopController.signal.aborted) {
      return false;
    }
    const reply = await child.request({ type: "get_state" });
    return (
      ((reply.data ?? {}) as Partial<PiRpcSessionState>).isStreaming === true
    );
  }

  private async runSpawnAttempt(
    isFinalAttempt: boolean,
  ): Promise<ConstructionAttemptResult> {
    const staged = stageSessionScratchFiles(this.options);
    let ownedByChild = false;
    let booting = true;

    try {
      const spawnArgs = buildSessionSpawnArgs(this.options, staged.promptArgs);
      this.extensionReady = makeDeferred();
      this.compaction = freshCompaction();

      const localProvidersEnv =
        this.options.localProvidersEnv ?? (await buildPiLocalProvidersEnv());
      this.registeredLocalProviders = localProvidersEnv;
      if (this.stopController.signal.aborted) {
        throw new Error("Pi session stopped");
      }

      const uiCallback = this.options.onExtensionUiRequest;
      const child = new PiRpcChild({
        cwd: this.options.cwd,
        env: buildPiChildEnv({
          ...(this.options.shellEnvOverrides ?? {}),
          ...(localProvidersEnv
            ? { ROOM_PI_LOCAL_PROVIDERS: localProvidersEnv }
            : {}),
          PI_BB_TOOLS_FILE: staged.toolsFile,
        }),
        args: spawnArgs,
        recordThreadId: this.options.recordThreadId,
        onEvent: (event) => {
          if (
            child === this.attempts.active &&
            typeof event["type"] === "string"
          ) {
            this.trackCompaction(child, event as PiRpcEvent);
            this.sequencer.acceptStdoutEvent(event as PiRpcEvent);
          }
        },
        onChannelMessage: (message) => {
          if (child === this.attempts.active) {
            this.routeChannelFrame(child, message);
          }
        },
        onExit: (info) => {
          staged.cleanup();
          if (child !== this.attempts.active) return;
          if (
            booting &&
            !isFinalAttempt &&
            isPiLockContention(info.stderrTail)
          ) {
            this.extensionReady.reject(new PiRpcChildExitedError(info));
            return;
          }
          this.handleActiveChildExit(info);
        },
        onExtensionUiRequest: uiCallback
          ? (request) => {
              if (child === this.attempts.active) uiCallback(request);
            }
          : undefined,
      });
      ownedByChild = true;
      this.attempts.adopt(child);

      const budgetMs = piReadinessTimeoutMs();
      const deadline = Date.now() + budgetMs;
      let initialState: PiRpcSessionState;
      try {
        initialState = await this.getState(budgetMs);
        await this.waitForExtensionReady(
          Math.max(1, deadline - Date.now()),
          child,
        );
      } catch (error) {
        if (error instanceof PiRpcRequestTimeoutError) {
          throw formatPiStartupTimeoutError(budgetMs, child.recentStderr);
        }
        if (
          error instanceof PiRpcChildExitedError &&
          isPiLockContention(error.message)
        ) {
          return { ok: false, error };
        }
        throw error;
      } finally {
        booting = false;
      }

      return verifySessionModel(this.options.model, initialState);
    } catch (error) {
      if (!ownedByChild) staged.cleanup();
      throw error;
    }
  }

  private waitForExtensionReady(
    timeoutMs: number,
    child: PiRpcChild,
  ): Promise<void> {
    if (child.exited) {
      return Promise.reject(
        new Error("pi exited before its extension reported ready"),
      );
    }
    const signal = this.extensionReady;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("pi extension did not report ready in time"));
      }, timeoutMs);
      timer.unref?.();
      signal.promise.then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  private async sendWithAuthRetry(
    child: PiRpcChild,
    command: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      if (this.isCancelledFor(child)) {
        throw new Error("Pi session stopped");
      }
      try {
        await child.requestOk(command, timeoutMs);
        return;
      } catch (error) {
        if (
          this.isCancelledFor(child) ||
          !isRetryableAuthError(error) ||
          attempt >= TRANSIENT_RETRY_LIMIT
        ) {
          throw error;
        }
        await sleepJitteredRetry(this.stopController.signal);
        if (this.isCancelledFor(child)) {
          throw new Error("Pi session stopped");
        }
      }
    }
  }

  private routeReleasedEvent(
    event: PiRpcEvent,
    pairedLeafId: string | null,
  ): void {
    this.syncLifecycleFlags(event);
    this.inputTracker.observeEvent(event);

    if (event.type === "agent_end") {
      void this.sequencer.enqueueDelivery(() => {
        if (pairedLeafId !== null) this.latestLeafId = pairedLeafId;
        this.onEvent({
          ...event,
          ...(this.latestLeafId !== null
            ? { providerCheckpointId: this.latestLeafId }
            : {}),
        });
        if (event["willRetry"] !== true) {
          this.pendingRuns.shift()?.(extractRunOutcome(event));
        }
      });
      return;
    }

    if (event.type === "turn_end" || event.type === "compaction_end") {
      const delivery = this.sequencer.enqueueDelivery(async () => {
        await this.syncSessionStats(event).catch(() => undefined);
        this.onEvent(event);
      });
      if (event.type === "compaction_end" && event["reason"] === "manual") {
        this.manualCompactionEpoch += 1;
        this.manualCompactionBarrier = delivery;
      }
      return;
    }

    void this.sequencer.enqueueDelivery(() => this.onEvent(event));
  }

  private syncLifecycleFlags(event: PiRpcEvent): void {
    const manual = event["reason"] === "manual";
    switch (event.type) {
      case "compaction_start":
        if (manual) {
          this.isProcessing = true;
        } else {
          this.autoCompactionGate ??= makeDeferred();
          this.onAutoCompaction?.(true);
        }
        break;
      case "compaction_end":
        if (this.autoCompactionGate) {
          this.autoCompactionGate.resolve();
          this.autoCompactionGate = undefined;
          this.onAutoCompaction?.(false);
        }
        if (manual) this.isProcessing = false;
        break;
      case "agent_start":
        this.isProcessing = true;
        break;
      case "agent_end":
        if (event["willRetry"] !== true) this.isProcessing = false;
        break;
    }
  }

  /** Pi retries a failing routine compaction on every turn (#5151). After the same error twice in a row, the
   *  extension skips threshold compaction for a while. Overflow and /compact always run. Pi also ends a cut-off
   *  reply's second retry with an error but no compaction_start; that, and an aborted one, count for nothing. */
  private trackCompaction(child: PiRpcChild, event: PiRpcEvent): void {
    const state = this.compaction;
    if (event.type === "compaction_start") state.started = true;
    if (event.type !== "compaction_end") return;
    const started = state.started;
    state.started = false;
    if (!started || event["aborted"] === true) return;
    const message = event["errorMessage"];
    if (typeof message !== "string") {
      if (state.heldUntil > 0) child.sendChannel({ kind: "compaction-hold", until: 0 });
      this.compaction = freshCompaction();
      return;
    }
    // A pause keeps its deadline; once it ends, the streak starts over. A failed /compact only ends a streak.
    if (Date.now() < state.heldUntil) return;
    const error = message.replace(/^(Auto-compaction|Context overflow recovery) failed: /, "");
    const count = state.heldUntil === 0 && error === state.error ? state.count + 1 : 1;
    const next = (this.compaction = freshCompaction());
    if (event["reason"] === "manual") return;
    Object.assign(next, { error, count });
    if (count < 2) return;
    next.heldUntil = Date.now() + COMPACTION_HOLD_MS;
    child.sendChannel({ kind: "compaction-hold", until: next.heldUntil });
  }

  private async fetchCurrentLeaf(timeoutMs: number): Promise<void> {
    const child = this.attempts.active;
    if (!child || child.exited) return;
    const reply = (await this.channelBroker.request(
      child,
      { method: "leaf" },
      timeoutMs,
    )) as { leafId?: unknown } | undefined;
    if (typeof reply?.leafId === "string") {
      this.latestLeafId = reply.leafId;
    }
  }

  private async syncSessionStats(event: PiRpcEvent): Promise<void> {
    const afterEstimate = (
      event["result"] as { estimatedTokensAfter?: unknown } | undefined
    )?.estimatedTokensAfter;
    if (event.type === "compaction_end" && typeof afterEstimate === "number") {
      this.pendingPostCompactTokens = afterEstimate;
    }
    const fallbackTokens = this.pendingPostCompactTokens;
    if (event.type === "turn_end") this.pendingPostCompactTokens = null;

    const child = this.attempts.active;
    if (!child || child.exited) return;
    const stats = (await child.requestOk({ type: "get_session_stats" })) as
      | { contextUsage?: { tokens?: unknown; contextWindow?: unknown } }
      | undefined;
    const usage = stats?.contextUsage;
    if (usage && typeof usage.contextWindow === "number") {
      this.observedContextUsage = {
        tokens:
          typeof usage.tokens === "number" ? usage.tokens : fallbackTokens,
        contextWindow: usage.contextWindow,
      };
    }
  }

  private routeChannelFrame(
    child: PiRpcChild,
    message: Record<string, unknown>,
  ): void {
    switch (message["kind"]) {
      case "ready":
        this.extensionReady.resolve();
        break;
      case "agent-end-leaf":
        this.sequencer.acceptLeafReport({
          leafId:
            typeof message["leafId"] === "string" ? message["leafId"] : null,
          continuing: message["continuing"] === true,
        });
        break;
      case "tool-call":
        this.dispatchToolCallFrame(child, message);
        break;
      case "reply":
        this.channelBroker.handleReply(message);
        break;
    }
  }

  private dispatchToolCallFrame(
    child: PiRpcChild,
    message: Record<string, unknown>,
  ): void {
    const id = String(message["id"]);
    const toolName = String(message["toolName"]);
    const rawArgs = message["arguments"];
    const toolArgs =
      typeof rawArgs === "object" && rawArgs !== null
        ? (rawArgs as Record<string, unknown>)
        : {};

    void this.forwardToolCall(toolName, toolArgs).then(
      (result) => {
        child.sendChannel({
          kind: "tool-result",
          id,
          content: buildBridgeToolCallContent(result),
          isError: result.isError === true,
        });
      },
      (error: unknown) => {
        child.sendChannel({
          kind: "tool-result",
          id,
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
          isError: true,
        });
      },
    );
  }

  private handleActiveChildExit(info: PiRpcChildExitInfo): void {
    const exitError = new PiRpcChildExitedError(info);
    this.autoCompactionGate?.reject(exitError);
    this.sequencer.reset();
    this.extensionReady.reject(exitError);
    this.channelBroker.rejectAll(exitError);
    this.inputTracker.rejectAll("Pi exited before input was consumed");

    for (const resolveRun of this.pendingRuns.splice(0)) {
      resolveRun({ error: exitError });
    }

    this.isProcessing = false;
    this.manualCompactionActive = false;
    if (!this.stopController.signal.aborted) {
      this.onDone(exitError);
    }
  }
}
