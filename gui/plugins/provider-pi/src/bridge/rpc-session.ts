import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { experimental_buildBridgeToolCallContent as buildBridgeToolCallContent } from "@cloudroom/plugin-sdk/provider-bridge";
import type { ImageContent } from "@earendil-works/pi-ai";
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
import { buildPiLocalProvidersEnv } from "./local-providers.js";

export interface PiRpcSessionOptions {
  commandGuardEnabled?: boolean;
  cwd: string;
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  additionalSkillPaths?: readonly string[];
  shellEnvOverrides?: Record<string, string>;
  dynamicTools?: readonly DynamicToolDefinition[];
  sessionFilePath: string;
  sessionDir: string;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  scratchDir: string;
  extensionPath: string;
  recordThreadId: string;
  noSession?: boolean;
  onExtensionUiRequest?: (request: Record<string, unknown>) => void;
}

export interface DynamicToolDefinition {
  name: string;
  description: string;
  inputSchema: unknown;
}

export type ToolCallForwarder = (
  toolName: string,
  args: Record<string, unknown>,
) => Promise<
  Parameters<typeof buildBridgeToolCallContent>[0] & { isError?: boolean }
>;

export type PiRpcEvent = Record<string, unknown> & { type: string };
type PiSessionEventHandler = (event: PiRpcEvent) => void;
type PiSessionDoneHandler = (error?: unknown) => void;

type PiInputQueue = "followUp" | "steering";

interface PendingInputConsumption {
  queue: PiInputQueue;
  queuedText: string | null;
  reject: (error: Error) => void;
  resolve: () => void;
}

interface TrackedInputConsumption {
  pending: PendingInputConsumption;
  promise: Promise<void>;
}

export interface PiPromptRunOutcome {
  error?: unknown;
}

export interface PiInputDispatch {
  consumed: Promise<void>;
  settled: Promise<PiPromptRunOutcome | null>;
}

interface PendingRunSettlement {
  resolve: (outcome: PiPromptRunOutcome) => void;
}

interface AgentEndLeafReport {
  leafId: string | null;
  continuing: boolean;
}

interface ChannelReply {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

const PI_TRANSIENT_AUTH_RETRY_DELAY_MS = 250;
const PI_TRANSIENT_AUTH_MAX_RETRIES = 8;
const CHANNEL_REQUEST_TIMEOUT_MS = 30_000;
const AGENT_END_LEAF_TIMEOUT_MS = 5_000;
/** Pi starts overflow compaction right after agent_end; past this, it won't. */
const OVERFLOW_DECISION_WAIT_MS = 2_000;

type PiSessionConstructionOutcome = { ok: true } | { ok: false; error: Error };

/**
 * Pi gives up on a busy lock in its shared agent dir (trust.json, settings)
 * after ~200ms and crashes at startup. Parallel children hit it (#2154).
 * The stack trace can push the message out of the stderr tail; the code
 * stays. Colored stderr (FORCE_COLOR) wraps it in ANSI escapes.
 */
export function isPiLockContention(stderr: string): boolean {
  const plain = stderr.replace(/\u001b\[[\d;]*m/gu, "");
  return (
    plain.includes("Lock file is already being held") ||
    plain.includes("code: 'ELOCKED'")
  );
}

function waitForPiTransientAuthRetry(): Promise<void> {
  // Jitter, so children that crashed together don't retry in lockstep.
  return new Promise((resolve) =>
    setTimeout(
      resolve,
      PI_TRANSIENT_AUTH_RETRY_DELAY_MS * (1 + Math.random()),
    ),
  );
}

export async function runPiTransientAuthConstruction(args: {
  attempt: (isLastAttempt: boolean) => Promise<PiSessionConstructionOutcome>;
  discardFailedAttempt: () => void;
  isClosed: () => boolean;
  waitBeforeRetry: () => Promise<void>;
}): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const outcome = await args.attempt(
      attempt >= PI_TRANSIENT_AUTH_MAX_RETRIES,
    );
    if (outcome.ok) {
      return;
    }
    if (attempt >= PI_TRANSIENT_AUTH_MAX_RETRIES || args.isClosed()) {
      throw outcome.error;
    }
    args.discardFailedAttempt();
    await args.waitBeforeRetry();
    // Closed during the wait: never spawn a child nothing can stop.
    if (args.isClosed()) throw outcome.error;
  }
}

export interface PiRpcSessionState {
  model?: { provider?: string; id?: string; contextWindow?: number };
  thinkingLevel?: string;
  isStreaming: boolean;
  isCompacting: boolean;
  sessionFile?: string;
}

export class PiRpcSession {
  private child: PiRpcChild | undefined;
  private isProcessing = false;
  private isCompacting = false;
  private autoCompaction: ReturnType<typeof createDeferred> | undefined;
  /** Only the pending turn/start request needs deadline updates. */
  onAutoCompaction?: (active: boolean) => void;
  private manualCompactionCompletionCount = 0;
  private lastCompactionEndDelivery: Promise<void> = Promise.resolve();
  private deliveryChain: Promise<void> = Promise.resolve();
  private readonly pendingInputConsumptions: PendingInputConsumption[] = [];
  private lastObservedQueues: Record<PiInputQueue, string[]> = {
    followUp: [],
    steering: [],
  };
  private autoRetryInProgress = false;
  private heldOverflowEnd: {
    event: PiRpcEvent;
    leafId: string | null;
    timer: ReturnType<typeof setTimeout> | null;
  } | null = null;
  private pendingAgentEnd: {
    event: PiRpcEvent;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private readonly deferredEvents: PiRpcEvent[] = [];
  private terminalSteerSettlement: Promise<void> | null = null;
  private readonly pendingRunSettlements: PendingRunSettlement[] = [];
  private readonly channelReplies = new Map<string, ChannelReply>();
  private nextChannelRequestId = 0;
  private lastKnownLeafId: string | null = null;
  private readonly agentEndLeafReports: AgentEndLeafReport[] = [];
  private ready: {
    promise: Promise<void>;
    resolve: () => void;
    reject: (error: Error) => void;
  } = createDeferred();
  private lastContextUsage: {
    tokens: number | null;
    contextWindow: number;
  } | null = null;
  /** Pi's estimate from the last compaction, until the turn_end after it. */
  private compactionEstimate: number | null = null;
  private liveModel: PiRpcSessionState["model"] | undefined;
  private closed = false;

  constructor(
    private readonly options: PiRpcSessionOptions,
    private readonly forwardToolCall: ToolCallForwarder,
    private readonly onEvent: PiSessionEventHandler,
    private readonly onDone: PiSessionDoneHandler,
  ) {}

  getIsCompacting(): boolean {
    return this.isCompacting;
  }

  get compacting(): Promise<void> | undefined {
    return this.autoCompaction?.promise;
  }

  respondToExtensionUi(
    id: string | number,
    fields: Record<string, unknown>,
  ): void {
    this.child?.respondToExtensionUi(id, fields);
  }

  getLiveModel(): PiRpcSessionState["model"] | undefined {
    return this.liveModel;
  }

  getContextUsage(): { tokens: number | null; contextWindow: number } | null {
    return this.lastContextUsage;
  }

  async start(): Promise<void> {
    await runPiTransientAuthConstruction({
      attempt: (isLastAttempt) => this.spawnAndVerify(isLastAttempt),
      discardFailedAttempt: () => {
        const failed = this.child;
        this.child = undefined;
        failed?.kill();
      },
      isClosed: () => this.closed,
      waitBeforeRetry: waitForPiTransientAuthRetry,
    });
  }

  private async spawnAndVerify(
    isLastAttempt: boolean,
  ): Promise<PiSessionConstructionOutcome> {
    const toolsFilePath = join(
      this.options.scratchDir,
      `pi-tools-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`,
    );
    mkdirSync(dirname(toolsFilePath), { recursive: true, mode: 0o700 });
    writeFileSync(
      toolsFilePath,
      JSON.stringify({ tools: this.options.dynamicTools ?? [], commandGuardEnabled: this.options.commandGuardEnabled !== false }),
      "utf8",
    );
    const promptFiles = this.writePromptFiles();
    const scratchFiles = [toolsFilePath, ...promptFiles.paths];

    const args: string[] = ["--mode", "rpc"];
    if (this.options.noSession) {
      args.push("--no-session");
    } else {
      mkdirSync(dirname(this.options.sessionFilePath), { recursive: true });
      args.push("--session", this.options.sessionFilePath);
    }
    args.push(
      "--session-dir",
      this.options.sessionDir,
      "--extension",
      this.options.extensionPath,
      ...promptFiles.args,
    );
    for (const skillPath of this.options.additionalSkillPaths ?? []) {
      args.push("--skill", skillPath);
    }
    if (this.options.model) {
      args.push(
        "--model",
        `${this.options.model.provider}/${this.options.model.id}`,
      );
    }
    if (this.options.thinkingLevel) {
      args.push("--thinking", this.options.thinkingLevel);
    }

    this.ready = createDeferred();
    let constructing = true;
    const onExtensionUiRequest = this.options.onExtensionUiRequest;
    const localProvidersEnv = await buildPiLocalProvidersEnv();
    if (this.closed) {
      for (const file of scratchFiles) rmSync(file, { force: true });
      throw new Error("Pi session stopped");
    }
    const child = new PiRpcChild({
      cwd: this.options.cwd,
      env: buildPiChildEnv({
        ...(this.options.shellEnvOverrides ?? {}),
        ...(localProvidersEnv
          ? { ROOM_PI_LOCAL_PROVIDERS: localProvidersEnv }
          : {}),
        PI_BB_TOOLS_FILE: toolsFilePath,
      }),
      args,
      onEvent: (event) => {
        if (child === this.child) this.handleEvent(event);
      },
      onChannelMessage: (message) => {
        if (child === this.child) this.handleChannelMessage(message);
      },
      onExit: (info) => {
        for (const file of scratchFiles) rmSync(file, { force: true });
        if (child !== this.child) return;
        if (constructing && !isLastAttempt && isPiLockContention(info.stderrTail)) {
          // Retried below: no session error for this attempt.
          this.ready.reject(new PiRpcChildExitedError(info));
          return;
        }
        this.handleExit(info);
      },
      recordThreadId: this.options.recordThreadId,
      onExtensionUiRequest: onExtensionUiRequest
        ? (request) => {
            if (child === this.child) onExtensionUiRequest(request);
          }
        : undefined,
    });
    this.child = child;

    const readinessBudgetMs = piReadinessTimeoutMs();
    const readinessDeadline = Date.now() + readinessBudgetMs;
    let state: PiRpcSessionState;
    try {
      state = await this.getState(readinessBudgetMs);
      await this.awaitReady(Math.max(1, readinessDeadline - Date.now()), child);
    } catch (error) {
      if (error instanceof PiRpcRequestTimeoutError) {
        throw formatPiStartupTimeoutError(
          readinessBudgetMs,
          child.recentStderr,
        );
      }
      if (
        error instanceof PiRpcChildExitedError &&
        isPiLockContention(error.message)
      ) {
        return { ok: false, error };
      }
      throw error;
    } finally {
      constructing = false;
    }
    if (state.model?.provider === "unknown") {
      return {
        ok: false,
        error: new Error("Pi has no authenticated model provider available."),
      };
    }
    const wanted = this.options.model;
    if (
      wanted &&
      (state.model?.provider !== wanted.provider ||
        state.model?.id !== wanted.id)
    ) {
      return {
        ok: false,
        error: new Error(
          `Pi did not start with model "${wanted.provider}/${wanted.id}"` +
            (state.model?.id
              ? ` (it chose "${String(state.model.provider)}/${String(state.model.id)}")`
              : "") +
            ". Check that the provider is authenticated.",
        ),
      };
    }
    return { ok: true };
  }

  private awaitReady(timeoutMs: number, child: PiRpcChild): Promise<void> {
    if (child.exited) {
      return Promise.reject(
        new Error("pi exited before its extension reported ready"),
      );
    }
    const ready = this.ready;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("pi extension did not report ready in time"));
      }, timeoutMs);
      timer.unref?.();
      ready.promise.then(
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

  async getState(timeoutMs?: number): Promise<PiRpcSessionState> {
    const data = await this.requireChild().requestOk(
      { type: "get_state" },
      timeoutMs,
    );
    const state = (data ?? {}) as PiRpcSessionState;
    this.liveModel = state.model;
    return state;
  }

  prompt(text: string, images?: ImageContent[]): PiInputDispatch {
    const child = this.child;
    if (!child || child.exited) {
      const consumed = Promise.reject(new Error("No active Pi session"));
      void consumed.catch(() => undefined);
      return { consumed, settled: Promise.resolve(null) };
    }
    this.isProcessing = true;
    const tracked = this.trackPendingInputConsumption("followUp");
    const settlement = new Promise<PiPromptRunOutcome>((resolve) => {
      this.pendingRunSettlements.push({ resolve });
    });
    const settled = this.dispatchWithTransientAuthRetry(
      child,
      {
        type: "prompt",
        message: text,
        ...(images && images.length > 0 ? { images } : {}),
        streamingBehavior: "followUp",
      },
      NO_REQUEST_TIMEOUT,
    ).then(
      async (): Promise<PiPromptRunOutcome | null> => {
        if (tracked.pending.queuedText !== null) {
          this.dropRunSettlement();
          return null;
        }
        this.resolvePendingInputConsumption(tracked.pending);
        const outcome = await settlement;
        return outcome;
      },
      (error: unknown): PiPromptRunOutcome | null => {
        this.isProcessing = false;
        this.dropRunSettlement();
        const queued = tracked.pending.queuedText !== null;
        this.rejectPendingInputConsumption(tracked.pending, asError(error));
        this.rejectPendingInputConsumptions(
          "Pi prompt failed before input was consumed",
        );
        this.onDone(error);
        return queued ? null : { error };
      },
    );
    return { consumed: tracked.promise, settled };
  }

  async steer(text: string, images?: ImageContent[]): Promise<void> {
    const child = this.requireChild();
    const tracked = this.trackPendingInputConsumption("steering");
    try {
      await this.dispatchWithTransientAuthRetry(child, {
        type: "prompt",
        message: text,
        ...(images && images.length > 0 ? { images } : {}),
        streamingBehavior: "steer",
      });
    } catch (error) {
      this.rejectPendingInputConsumption(tracked.pending, asError(error));
      this.onDone(error);
      throw error;
    }
    if (tracked.pending.queuedText === null) {
      this.resolvePendingInputConsumption(tracked.pending);
      return;
    }
    void tracked.promise.catch((error) => {
      this.onDone(error);
    });
  }

  async compact(): Promise<void> {
    const child = this.requireChild();
    if (this.isProcessing) {
      throw new Error("Cannot compact context while Pi is processing a turn");
    }
    if ((await this.getState()).isStreaming) {
      throw new Error("Cannot compact context while Pi is processing a turn");
    }
    const completionCount = this.manualCompactionCompletionCount;
    this.isProcessing = true;
    this.isCompacting = true;
    try {
      await child.requestOk({ type: "compact" }, 10 * 60_000);
    } catch (error) {
      if (this.manualCompactionCompletionCount === completionCount) {
        throw error;
      }
    } finally {
      this.isProcessing = false;
      this.isCompacting = false;
    }
    await this.lastCompactionEndDelivery;
  }

  async closeGracefully(timeoutMs: number): Promise<string | undefined> {
    const child = this.child;
    this.autoCompaction?.reject(new Error("Pi session closed"));
    this.rejectPendingInputConsumptions(
      "Pi session closed before input was consumed",
    );
    this.closed = true;
    if (!child || child.exited) {
      return this.lastKnownLeafId ?? undefined;
    }
    const deadline = Date.now() + timeoutMs;
    await child
      .request({ type: "abort" }, Math.max(1, Math.floor(timeoutMs / 2)))
      .catch(() => undefined);
    await this.refreshLeafId(Math.max(1, deadline - Date.now())).catch(
      () => undefined,
    );
    child.closeGracefully();
    this.isProcessing = false;
    this.isCompacting = false;
    return this.lastKnownLeafId ?? undefined;
  }

  kill(): void {
    this.closed = true;
    this.child?.kill();
  }

  get exited(): boolean {
    return !this.child || this.child.exited;
  }

  /** Whether this session's pi has exited, waiting up to timeoutMs for it. */
  async waitForExit(timeoutMs: number): Promise<boolean> {
    const child = this.child;
    if (!child || child.exited) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        child.waitForExit().then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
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
    const session = new PiRpcSession(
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
      await session.start();
      await session.channelRequest({
        method: "fork",
        sourceFile: args.sourceFile,
        targetFile: args.targetFile,
        cwd: args.cwd,
        sessionDir: args.sessionDir,
        ...(args.checkpointId === undefined
          ? {}
          : { checkpointId: args.checkpointId }),
      });
    } finally {
      session.kill();
    }
  }

  private requireChild(): PiRpcChild {
    if (!this.child || this.child.exited) {
      throw new Error("No active Pi session");
    }
    return this.child;
  }

  private writePromptFiles(): { args: string[]; paths: string[] } {
    const args: string[] = [];
    const paths: string[] = [];
    const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    if (this.options.systemPrompt !== undefined) {
      const file = join(this.options.scratchDir, `pi-system-${stamp}.md`);
      writeFileSync(file, this.options.systemPrompt, "utf8");
      args.push("--system-prompt", file);
      paths.push(file);
    }
    if (this.options.appendSystemPrompt !== undefined) {
      const file = join(this.options.scratchDir, `pi-append-${stamp}.md`);
      writeFileSync(file, this.options.appendSystemPrompt, "utf8");
      args.push("--append-system-prompt", file);
      paths.push(file);
    }
    return { args, paths };
  }

  private async dispatchWithTransientAuthRetry(
    child: PiRpcChild,
    command: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await child.requestOk(command, timeoutMs);
        return;
      } catch (error) {
        if (
          !(error instanceof Error) ||
          error instanceof PiRpcChildExitedError ||
          !error.message.startsWith("No API key found for ") ||
          attempt >= PI_TRANSIENT_AUTH_MAX_RETRIES
        ) {
          throw error;
        }
        await waitForPiTransientAuthRetry();
      }
    }
  }

  private handleEvent(
    raw: Record<string, unknown>,
    released = false,
    pairedLeafId: string | null = null,
  ): void {
    if (typeof raw.type !== "string") {
      return;
    }
    const event = raw as PiRpcEvent;
    if (!released && this.pendingAgentEnd !== null) {
      this.deferredEvents.push(event);
      return;
    }
    if (!released && event.type === "agent_end") {
      const report = this.agentEndLeafReports.shift();
      if (report !== undefined) {
        this.handlePairedAgentEnd(event, report);
      } else {
        const timer = setTimeout(
          () => this.resolvePendingAgentEnd({ leafId: null, continuing: false }),
          AGENT_END_LEAF_TIMEOUT_MS,
        );
        timer.unref?.();
        this.pendingAgentEnd = { event, timer };
      }
      return;
    }
    if (!released && this.holdPossibleOverflowEnd(event)) {
      return;
    }
    this.trackProcessingState(event);
    this.observeInputConsumption(event);
    this.observeTerminalSteerSettlement(event);
    if (event.type === "agent_end") {
      this.deliverInOrder(() => {
        if (pairedLeafId !== null) {
          this.lastKnownLeafId = pairedLeafId;
        }
        this.onEvent({
          ...event,
          ...(this.lastKnownLeafId === null
            ? {}
            : { providerCheckpointId: this.lastKnownLeafId }),
        });
        this.settleRun(event);
      });
      return;
    }
    if (event.type === "turn_end" || event.type === "compaction_end") {
      const delivery = this.deliverInOrder(async () => {
        await this.refreshContextUsage(event).catch(() => undefined);
        this.onEvent(event);
      });
      if (event.type === "compaction_end" && event.reason === "manual") {
        this.manualCompactionCompletionCount += 1;
        this.lastCompactionEndDelivery = delivery;
      }
      return;
    }
    this.deliverInOrder(() => {
      this.onEvent(event);
    });
  }

  private handlePairedAgentEnd(
    event: PiRpcEvent,
    report: AgentEndLeafReport,
  ): void {
    if (report.continuing) {
      this.handleEvent({ ...event, willRetry: true }, true, report.leafId);
      return;
    }
    if (this.holdPossibleOverflowEnd(event, report.leafId)) {
      return;
    }
    this.handleEvent(event, true, report.leafId);
  }

  private resolvePendingAgentEnd(report: AgentEndLeafReport): void {
    const pending = this.pendingAgentEnd;
    if (pending === null) {
      return;
    }
    this.pendingAgentEnd = null;
    clearTimeout(pending.timer);
    this.handlePairedAgentEnd(pending.event, report);
    while (this.pendingAgentEnd === null && this.deferredEvents.length > 0) {
      const next = this.deferredEvents.shift()!;
      this.handleEvent(next);
    }
  }

  /**
   * Pi reports a context overflow as a failed run, then may compact and retry
   * on its own. Hold a failed agent_end until Pi decides: a retry is passed on
   * as `willRetry`, so the turn stays open and stoppable like Pi's other
   * retries. A failed overflow compaction attaches its error, so the run
   * fails even when Pi's reply was only cut off. Anything else releases it
   * unchanged.
   */
  private holdPossibleOverflowEnd(
    event: PiRpcEvent,
    leafId: string | null = null,
  ): boolean {
    const held = this.heldOverflowEnd;
    if (held === null) {
      if (event.type !== "agent_end" || event.willRetry === true) {
        return false;
      }
      const messages = Array.isArray(event.messages) ? event.messages : [];
      const last = messages[messages.length - 1] as
        | { role?: string; stopReason?: string }
        | undefined;
      if (
        last?.role !== "assistant" ||
        (last.stopReason !== "error" && last.stopReason !== "length")
      ) {
        return false;
      }
      this.heldOverflowEnd = {
        event,
        leafId,
        timer: setTimeout(
          () => this.releaseOverflowEnd(false),
          OVERFLOW_DECISION_WAIT_MS,
        ),
      };
      return true;
    }
    if (event.reason === "overflow" && event.type === "compaction_start") {
      if (held.timer !== null) {
        clearTimeout(held.timer);
        held.timer = null;
      }
      return false;
    }
    if (event.reason === "overflow" && event.type === "compaction_end") {
      const willRetry = event.willRetry === true && event.aborted !== true;
      this.releaseOverflowEnd(
        willRetry,
        willRetry || event.aborted === true ? undefined : event.errorMessage,
      );
      return false;
    }
    if (
      event.type === "agent_start" ||
      event.type === "agent_end" ||
      event.type === "compaction_start"
    ) {
      this.releaseOverflowEnd(false);
    }
    return false;
  }

  private releaseOverflowEnd(
    willRetry: boolean,
    recoveryError?: unknown,
  ): void {
    const held = this.heldOverflowEnd;
    if (held === null) {
      return;
    }
    this.heldOverflowEnd = null;
    if (held.timer !== null) {
      clearTimeout(held.timer);
    }
    this.handleEvent(
      willRetry
        ? { ...held.event, willRetry }
        : typeof recoveryError === "string"
          ? { ...held.event, recoveryError }
          : held.event,
      true,
      held.leafId,
    );
  }

  private deliverInOrder(deliver: () => void | Promise<void>): Promise<void> {
    const next = this.deliveryChain.then(deliver, deliver);
    this.deliveryChain = next.catch(() => undefined);
    return this.deliveryChain;
  }

  private settleRun(event: PiRpcEvent): void {
    if (event.willRetry === true) {
      return;
    }
    const pending = this.pendingRunSettlements.shift();
    if (!pending) {
      return;
    }
    const messages = Array.isArray(event.messages) ? event.messages : [];
    const last = messages[messages.length - 1] as
      | { role?: string; stopReason?: string; errorMessage?: string }
      | undefined;
    if (typeof event.recoveryError === "string") {
      pending.resolve({ error: new Error(event.recoveryError) });
      return;
    }
    if (
      last?.role === "assistant" &&
      last.stopReason === "error" &&
      typeof last.errorMessage === "string"
    ) {
      pending.resolve({ error: new Error(last.errorMessage) });
      return;
    }
    pending.resolve({});
  }

  private dropRunSettlement(): void {
    this.pendingRunSettlements.pop();
  }

  private async refreshLeafId(
    timeoutMs = CHANNEL_REQUEST_TIMEOUT_MS,
  ): Promise<void> {
    const child = this.child;
    if (!child || child.exited) {
      return;
    }
    const data = (await this.channelRequest({ method: "leaf" }, timeoutMs)) as
      | { leafId?: string | null }
      | undefined;
    if (data && typeof data.leafId === "string") {
      this.lastKnownLeafId = data.leafId;
    }
  }

  /**
   * Pi reports null tokens from compaction_end through the first reply after
   * it, which hid the context ring during a long local prefill (#4322). Until
   * that reply's turn_end, Pi's own estimate stands in; then Pi's value again.
   */
  private async refreshContextUsage(event: PiRpcEvent): Promise<void> {
    const estimate = (
      event.result as { estimatedTokensAfter?: unknown } | undefined
    )?.estimatedTokensAfter;
    if (event.type === "compaction_end" && typeof estimate === "number") {
      this.compactionEstimate = estimate;
    }
    const carried = this.compactionEstimate;
    if (event.type === "turn_end") this.compactionEstimate = null;
    const child = this.child;
    if (!child || child.exited) {
      return;
    }
    const data = (await child.requestOk({ type: "get_session_stats" })) as
      | {
          contextUsage?: { tokens?: number | null; contextWindow?: number };
        }
      | undefined;
    const usage = data?.contextUsage;
    if (usage && typeof usage.contextWindow === "number") {
      this.lastContextUsage = {
        tokens: typeof usage.tokens === "number" ? usage.tokens : carried,
        contextWindow: usage.contextWindow,
      };
    }
  }

  private handleChannelMessage(message: Record<string, unknown>): void {
    const child = this.child;
    if (message.kind === "ready") {
      this.ready.resolve();
      return;
    }
    if (message.kind === "agent-end-leaf") {
      const report: AgentEndLeafReport = {
        leafId: typeof message.leafId === "string" ? message.leafId : null,
        continuing: message.continuing === true,
      };
      if (this.pendingAgentEnd !== null) {
        this.resolvePendingAgentEnd(report);
      } else {
        this.agentEndLeafReports.push(report);
      }
      return;
    }
    if (message.kind === "tool-call" && child) {
      const id = String(message.id);
      const toolName = String(message.toolName);
      const toolArgs =
        typeof message.arguments === "object" && message.arguments !== null
          ? (message.arguments as Record<string, unknown>)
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
      return;
    }
    if (message.kind === "reply") {
      const reply = this.channelReplies.get(String(message.id));
      if (!reply) {
        return;
      }
      this.channelReplies.delete(String(message.id));
      if (typeof message.error === "string") {
        reply.reject(new Error(message.error));
      } else {
        reply.resolve(message.result);
      }
    }
  }

  private channelRequest(
    request: Record<string, unknown>,
    timeoutMs = CHANNEL_REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    const child = this.requireChild();
    this.nextChannelRequestId += 1;
    const id = `cr-${this.nextChannelRequestId}`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.channelReplies.delete(id);
        reject(
          new Error(`pi extension did not answer ${String(request.method)}`),
        );
      }, timeoutMs);
      timer.unref?.();
      this.channelReplies.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      child.sendChannel({ kind: "request", id, ...request });
    });
  }

  private handleExit(info: PiRpcChildExitInfo): void {
    this.autoCompaction?.reject(new PiRpcChildExitedError(info));
    if (this.heldOverflowEnd?.timer) {
      clearTimeout(this.heldOverflowEnd.timer);
    }
    this.heldOverflowEnd = null;
    if (this.pendingAgentEnd !== null) {
      clearTimeout(this.pendingAgentEnd.timer);
      this.pendingAgentEnd = null;
    }
    this.deferredEvents.length = 0;
    this.agentEndLeafReports.length = 0;
    this.ready.reject(new PiRpcChildExitedError(info));
    for (const [, reply] of this.channelReplies) {
      reply.reject(new PiRpcChildExitedError(info));
    }
    this.channelReplies.clear();
    this.rejectPendingInputConsumptions("Pi exited before input was consumed");
    for (const pending of this.pendingRunSettlements.splice(0)) {
      pending.resolve({ error: new PiRpcChildExitedError(info) });
    }
    this.isProcessing = false;
    this.isCompacting = false;
    if (!this.closed) {
      this.onDone(new PiRpcChildExitedError(info));
    }
  }

  private trackProcessingState(event: PiRpcEvent): void {
    if (event.type === "compaction_start" && event.reason !== "manual") {
      this.autoCompaction ??= createDeferred();
      this.onAutoCompaction?.(true);
    } else if (event.type === "compaction_end" && this.autoCompaction) {
      this.autoCompaction.resolve();
      this.autoCompaction = undefined;
      this.onAutoCompaction?.(false);
    }
    if (
      event.type === "agent_start" ||
      (event.type === "compaction_start" && event.reason === "manual")
    ) {
      this.isProcessing = true;
    }
    if (event.type === "agent_end" && event.willRetry !== true) {
      this.isProcessing = false;
    }
    if (event.type === "compaction_end" && event.reason === "manual") {
      this.isProcessing = false;
    }
  }

  private trackPendingInputConsumption(
    queue: PiInputQueue,
  ): TrackedInputConsumption {
    let resolvePromise: () => void = () => undefined;
    let rejectPromise: (error: Error) => void = () => undefined;
    const promise = new Promise<void>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    const pending: PendingInputConsumption = {
      queue,
      queuedText: null,
      reject: rejectPromise,
      resolve: resolvePromise,
    };
    this.pendingInputConsumptions.push(pending);
    void promise.catch(() => undefined);
    return { pending, promise };
  }

  private observeInputConsumption(event: PiRpcEvent): void {
    if (event.type !== "queue_update") {
      return;
    }
    this.observeQueue("steering", toStringArray(event.steering));
    this.observeQueue("followUp", toStringArray(event.followUp));
  }

  private observeQueue(
    queue: PiInputQueue,
    queuedTexts: readonly string[],
  ): void {
    const lastObserved = this.lastObservedQueues[queue];
    const added = listMultisetDifference(queuedTexts, lastObserved);
    const removed = listMultisetDifference(lastObserved, queuedTexts);
    this.lastObservedQueues[queue] = [...queuedTexts];
    for (const queuedText of added) {
      const pending = this.pendingInputConsumptions.find(
        (entry) => entry.queue === queue && entry.queuedText === null,
      );
      if (!pending) {
        break;
      }
      pending.queuedText = queuedText;
    }
    for (const queuedText of removed) {
      const pending = this.pendingInputConsumptions.find(
        (entry) => entry.queue === queue && entry.queuedText === queuedText,
      );
      if (pending) {
        this.resolvePendingInputConsumption(pending);
      }
    }
  }

  private observeTerminalSteerSettlement(event: PiRpcEvent): void {
    if (event.type === "agent_end") {
      if (event.willRetry !== true) {
        this.scheduleTerminalSteerSettlement();
      }
      return;
    }
    if (event.type === "auto_retry_start") {
      this.autoRetryInProgress = true;
      this.clearTerminalSteerSettlement();
      return;
    }
    if (event.type === "auto_retry_end") {
      this.autoRetryInProgress = false;
      if (event.success !== true) {
        this.rejectPendingInputConsumptions(
          "Pi auto retry ended before steer was consumed",
          "steering",
        );
      }
    }
  }

  private scheduleTerminalSteerSettlement(): void {
    if (
      !this.pendingInputConsumptions.some(
        (entry) => entry.queue === "steering",
      ) ||
      this.terminalSteerSettlement !== null
    ) {
      return;
    }
    const child = this.child;
    if (!child || child.exited) {
      return;
    }
    const settlement = child
      .request({ type: "get_state" })
      .then((response) => {
        const state = (response.data ?? {}) as Partial<PiRpcSessionState>;
        return state.isStreaming === true;
      })
      .catch(() => false)
      .then((streaming) => {
        if (this.terminalSteerSettlement !== settlement) {
          return;
        }
        this.terminalSteerSettlement = null;
        if (this.autoRetryInProgress || streaming) {
          return;
        }
        this.rejectPendingInputConsumptions(
          "Pi turn ended before steer was consumed",
          "steering",
        );
      });
    this.terminalSteerSettlement = settlement;
  }

  private clearTerminalSteerSettlement(): void {
    this.terminalSteerSettlement = null;
  }

  private resolvePendingInputConsumption(
    pending: PendingInputConsumption,
  ): void {
    const index = this.pendingInputConsumptions.indexOf(pending);
    if (index === -1) {
      return;
    }
    this.pendingInputConsumptions.splice(index, 1);
    pending.resolve();
  }

  private rejectPendingInputConsumption(
    pending: PendingInputConsumption,
    error: Error,
  ): void {
    const index = this.pendingInputConsumptions.indexOf(pending);
    if (index === -1) {
      return;
    }
    this.pendingInputConsumptions.splice(index, 1);
    pending.reject(error);
  }

  private rejectPendingInputConsumptions(
    message: string,
    queue?: PiInputQueue,
  ): void {
    this.clearTerminalSteerSettlement();
    for (const pending of this.pendingInputConsumptions.splice(0)) {
      if (queue !== undefined && pending.queue !== queue) {
        this.pendingInputConsumptions.push(pending);
        continue;
      }
      pending.reject(new Error(message));
    }
  }
}

function createDeferred(): {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
} {
  let resolve: () => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function listMultisetDifference(
  source: readonly string[],
  subtract: readonly string[],
): string[] {
  const remaining = [...subtract];
  const difference: string[] = [];
  for (const entry of source) {
    const index = remaining.indexOf(entry);
    if (index === -1) {
      difference.push(entry);
      continue;
    }
    remaining.splice(index, 1);
  }
  return difference;
}
