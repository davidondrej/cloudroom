import {
  BRIDGE_NOTIFICATION_METHODS,
  THREAD_DELTA_NOTIFICATION_METHOD,
  type ThreadDelta,
  type ThreadEventContextWindowUsage,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  createPiDeltaTranslator,
  type PiModelContextWindowResolver,
} from "../delta-translation.js";
import type { PiSessionParams } from "../session-params.js";
import type { ExtensionUiCoordinator } from "./extension-ui.js";
import { PiRpcChildExitedError, SIGKILL_ESCALATION_MS } from "./rpc-child.js";
import {
  PiRpcSession,
  type PiRpcSessionOptions,
  type ToolCallForwarder,
} from "./rpc-session.js";

export const THREAD_STOP_CLOSE_TIMEOUT_MS = 8_000;

export type SessionPhase = "starting" | "active" | "closing" | "closed";

export interface SessionGeneration {
  readonly serial: number;
  readonly threadId: string;
  readonly providerThreadId: string;
  readonly session: PiRpcSession;
  readonly cwd: string;
  readonly construction: PiSessionParams;
  readonly constructionModel: { provider: string; id: string } | undefined;
  readonly scopeToken: object;
  inFlightPrompts: number;
}

export interface PendingTurnStartGate {
  stopped: boolean;
}

/**
 * Single lifecycle owner for a Pi thread: owns the active generation, any
 * in-flight replacement, pending turn-start gate, close promise, retired
 * children awaiting exit, and this thread's delta translator state.
 */
export class ThreadSessionOwner {
  phase: SessionPhase = "starting";
  active: SessionGeneration;
  pendingReplacement: SessionGeneration | null = null;
  previousExitedDuringReplacement: Error | null = null;
  pendingTurnStart: PendingTurnStartGate | null = null;
  closeTask: Promise<string | undefined> | null = null;
  retired: PiRpcSession[] = [];
  readonly translator: ReturnType<typeof createPiDeltaTranslator>;

  constructor(
    readonly threadId: string,
    initial: SessionGeneration,
    resolveSharedContextWindow: PiModelContextWindowResolver,
    closeTextBeforeTools = false,
  ) {
    this.active = initial;
    this.translator = createPiDeltaTranslator({
      closeTextBeforeTools,
      resolveModelContextWindow: (lastAssistant) => {
        const live = this.active.session.getLiveModel();
        if (
          live &&
          typeof live.contextWindow === "number" &&
          live.contextWindow > 0 &&
          (!lastAssistant?.model || lastAssistant.model === live.id) &&
          (!lastAssistant?.provider ||
            !live.provider ||
            lastAssistant.provider === live.provider)
        ) {
          return live.contextWindow;
        }
        return resolveSharedContextWindow(lastAssistant);
      },
    });
  }

  isCurrentGeneration(gen: SessionGeneration): boolean {
    return this.active === gen && this.phase === "active";
  }

  pruneExitedRetired(): void {
    this.retired = this.retired.filter((child) => !child.allAttemptsExited);
  }

  allLiveSessions(): PiRpcSession[] {
    const list: PiRpcSession[] = [this.active.session];
    if (this.pendingReplacement) {
      list.push(this.pendingReplacement.session);
    }
    list.push(...this.retired);
    return list;
  }

  releaseTranslatorState(): void {
    this.translator.resetThread(this.threadId);
  }
}

export interface SessionRegistryHooks {
  sendNotification: (notification: {
    jsonrpc: "2.0";
    method: string;
    params: Record<string, unknown>;
  }) => void;
  forwardToolCall: (args: {
    arguments: Record<string, unknown>;
    providerThreadId: string;
    scope: object;
    threadId: string;
    toolName: string;
  }) => ReturnType<ToolCallForwarder>;
  resolvePendingToolCalls: (scope: object, message: string) => void;
  extensionUi: ExtensionUiCoordinator;
  resolveContextWindow: PiModelContextWindowResolver;
  closeTextBeforeTools?: () => boolean;
  onLiveModelDiscovered: (model: {
    id: string;
    provider: string;
    contextWindow?: number;
  }) => void;
}

function buildContextWindowPayload(
  usage: { tokens: number | null; contextWindow: number } | null,
): ThreadEventContextWindowUsage | null {
  if (!usage) return null;
  return {
    usedTokens: usage.tokens,
    modelContextWindow: usage.contextWindow > 0 ? usage.contextWindow : null,
    estimated: true,
  };
}

export class ThreadSessionRegistry {
  private readonly owners = new Map<string, ThreadSessionOwner>();
  private readonly threadEpochs = new Map<string, number>();
  private readonly drainingByThread = new Map<string, Set<PiRpcSession>>();
  private readonly exitedThreads = new Set<string>();
  private nextSerial = 0;

  constructor(private readonly hooks: SessionRegistryHooks) {}

  claimOperationTicket(threadId: string): number {
    this.exitedThreads.delete(threadId);
    const next = (this.threadEpochs.get(threadId) ?? 0) + 1;
    this.threadEpochs.set(threadId, next);
    return next;
  }

  invalidateThread(threadId: string): void {
    const next = (this.threadEpochs.get(threadId) ?? 0) + 1;
    this.threadEpochs.set(threadId, next);
  }

  isTicketValid(threadId: string, ticket: number): boolean {
    return this.threadEpochs.get(threadId) === ticket;
  }

  isDeadThread(threadId: string): boolean {
    return this.exitedThreads.has(threadId);
  }

  get(threadId: string): ThreadSessionOwner | undefined {
    return this.owners.get(threadId);
  }

  getActive(threadId: string): ThreadSessionOwner | undefined {
    const owner = this.owners.get(threadId);
    return owner && owner.phase === "active" ? owner : undefined;
  }

  activeCount(): number {
    return this.owners.size;
  }

  retainedTranslatorThreadCount(): number {
    let count = 0;
    for (const owner of this.owners.values()) {
      count += owner.translator.activeThreadCount();
    }
    return count;
  }

  emitDeltas(threadId: string, deltas: readonly ThreadDelta[]): void {
    if (deltas.length === 0) return;
    this.hooks.sendNotification({
      jsonrpc: "2.0",
      method: THREAD_DELTA_NOTIFICATION_METHOD,
      params: { threadId, deltas: [...deltas] },
    });
  }

  emitThreadIdentity(threadId: string, providerThreadId: string): void {
    this.hooks.sendNotification({
      jsonrpc: "2.0",
      method: BRIDGE_NOTIFICATION_METHODS.threadIdentity,
      params: { threadId, providerThreadId, sessionRestorable: true },
    });
  }

  emitResetBoundary(owner: ThreadSessionOwner): void {
    owner.releaseTranslatorState();
    this.emitDeltas(owner.threadId, [{ kind: "session.reset" }]);
  }

  emitScopedError(
    threadId: string,
    providerThreadId: string,
    message: string,
  ): void {
    this.hooks.sendNotification({
      jsonrpc: "2.0",
      method: BRIDGE_NOTIFICATION_METHODS.error,
      params: { threadId, providerThreadId, message },
    });
  }

  translateAndEmit(
    owner: ThreadSessionOwner,
    gen: SessionGeneration,
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (!owner.isCurrentGeneration(gen)) return;
    const deltas = owner.translator.translate(
      { jsonrpc: "2.0", method, params },
      { threadId: owner.threadId, cwd: gen.cwd },
    );
    this.emitDeltas(owner.threadId, deltas);
  }

  reportPromptSettled(
    owner: ThreadSessionOwner,
    gen: SessionGeneration,
    error?: unknown,
  ): void {
    if (!owner.isCurrentGeneration(gen)) return;
    const errorMessage =
      error === undefined
        ? undefined
        : error instanceof Error
          ? error.message
          : String(error);
    this.translateAndEmit(owner, gen, "pi/prompt/settled", {
      threadId: owner.threadId,
      status: errorMessage === undefined ? "completed" : "failed",
      ...(errorMessage !== undefined ? { error: errorMessage } : {}),
    });
  }

  /** Interrupts an unaccepted turn/start immediately when `thread/stopRequested` arrives. */
  handleStopRequested(threadId: string): void {
    const owner = this.owners.get(threadId);
    if (!owner || !owner.pendingTurnStart || owner.phase !== "active") {
      return;
    }
    owner.pendingTurnStart.stopped = true;
    owner.phase = "closing";
    this.cancelGenerationInteractions(
      owner.active,
      "Pi thread stopped while tool call was pending",
    );
    owner.active.session.kill();
    if (owner.pendingReplacement) {
      this.cancelGenerationInteractions(
        owner.pendingReplacement,
        "Pi thread stopped while tool call was pending",
      );
      owner.pendingReplacement.session.kill();
    }
  }

  async openFreshSession(args: {
    threadId: string;
    providerThreadId: string;
    cwd: string;
    params: PiSessionParams;
    sessionOptions: Omit<PiRpcSessionOptions, "onExtensionUiRequest">;
    operationTicket: number;
  }): Promise<ThreadSessionOwner> {
    if (!this.isTicketValid(args.threadId, args.operationTicket)) {
      throw new Error("Pi session stopped");
    }

    const existing = this.owners.get(args.threadId);
    if (existing) {
      await this.closeThread({
        threadId: args.threadId,
        message: "Pi thread session replaced while tool call was pending",
        preserveTicket: args.operationTicket,
      });
      if (!this.isTicketValid(args.threadId, args.operationTicket)) {
        throw new Error("Pi session stopped");
      }
    }

    let ownerRef!: ThreadSessionOwner;
    const gen = this.createGeneration(
      () => ownerRef,
      args.threadId,
      args.providerThreadId,
      args.cwd,
      args.params,
      args.sessionOptions,
    );
    const owner = new ThreadSessionOwner(
      args.threadId,
      gen,
      this.hooks.resolveContextWindow,
      this.hooks.closeTextBeforeTools?.(),
    );
    ownerRef = owner;
    this.owners.set(args.threadId, owner);

    try {
      await gen.session.start();
      if (
        !this.isTicketValid(args.threadId, args.operationTicket) ||
        this.owners.get(args.threadId) !== owner ||
        owner.phase !== "starting"
      ) {
        gen.session.kill();
        throw new Error("Pi session stopped");
      }
      owner.phase = "active";
      this.exitedThreads.delete(args.threadId);
      this.recordLiveModel(gen.session);
      return owner;
    } catch (error) {
      this.cancelGenerationInteractions(
        gen,
        "Pi session failed to start while tool call was pending",
      );
      gen.session.kill();
      this.trackDrainingSession(args.threadId, gen.session);
      owner.releaseTranslatorState();
      owner.phase = "closed";
      if (this.owners.get(args.threadId) === owner) {
        this.owners.delete(args.threadId);
      }
      throw error;
    }
  }

  /**
   * Builds and starts a replacement generation without evicting the live one.
   * Terminal exits on the previous generation are fenced while replacement runs.
   * On failure, kills only the candidate and preserves the previous session if still alive.
   */
  async replaceGeneration(args: {
    owner: ThreadSessionOwner;
    expectedActive: SessionGeneration;
    cwd: string;
    params: PiSessionParams;
    sessionOptions: Omit<PiRpcSessionOptions, "onExtensionUiRequest">;
  }): Promise<SessionGeneration> {
    const { owner, expectedActive } = args;
    if (
      this.owners.get(owner.threadId) !== owner ||
      owner.phase !== "active" ||
      owner.active !== expectedActive
    ) {
      throw new Error("Pi session stopped");
    }

    const candidate = this.createGeneration(
      () => owner,
      owner.threadId,
      expectedActive.providerThreadId,
      args.cwd,
      args.params,
      args.sessionOptions,
    );
    owner.pendingReplacement = candidate;
    owner.previousExitedDuringReplacement = null;

    try {
      await candidate.session.start();
    } catch (error) {
      if (owner.pendingReplacement === candidate) {
        owner.pendingReplacement = null;
      }
      this.cancelGenerationInteractions(
        candidate,
        "Pi replacement session failed while tool call was pending",
      );
      candidate.session.kill();
      if (!candidate.session.allAttemptsExited) {
        owner.retired.push(candidate.session);
        owner.pruneExitedRetired();
      }
      const priorExit = owner.previousExitedDuringReplacement;
      owner.previousExitedDuringReplacement = null;
      if (priorExit !== null || expectedActive.session.exited) {
        this.evictDeadOwner(
          owner,
          expectedActive,
          "Pi session exited during replacement",
        );
      }
      throw error;
    }

    if (
      this.owners.get(owner.threadId) !== owner ||
      owner.phase !== "active" ||
      owner.active !== expectedActive ||
      owner.pendingReplacement !== candidate
    ) {
      if (owner.pendingReplacement === candidate) {
        owner.pendingReplacement = null;
      }
      this.cancelGenerationInteractions(
        candidate,
        "Pi session stopped during replacement",
      );
      candidate.session.kill();
      if (!candidate.session.allAttemptsExited) {
        owner.retired.push(candidate.session);
        owner.pruneExitedRetired();
      }
      throw new Error("Pi session stopped");
    }

    owner.previousExitedDuringReplacement = null;
    owner.active = candidate;
    owner.pendingReplacement = null;
    this.recordLiveModel(candidate.session);

    this.retireReplacedGeneration(owner, expectedActive);
    return candidate;
  }

  async closeThread(args: {
    threadId: string;
    message: string;
    preserveTicket?: number;
  }): Promise<string | undefined> {
    if (args.preserveTicket === undefined) {
      this.invalidateThread(args.threadId);
    }
    this.exitedThreads.delete(args.threadId);

    const owner = this.owners.get(args.threadId);
    const deadline = Date.now() + THREAD_STOP_CLOSE_TIMEOUT_MS;
    let checkpointId: string | undefined;

    if (owner) {
      if (!owner.closeTask) {
        owner.phase = "closing";
        this.cancelGenerationInteractions(owner.active, args.message);
        if (owner.pendingReplacement) {
          this.cancelGenerationInteractions(
            owner.pendingReplacement,
            args.message,
          );
          owner.pendingReplacement.session.kill();
        }
        owner.closeTask = Promise.resolve()
          .then(() =>
            owner.active.session.closeGracefully(THREAD_STOP_CLOSE_TIMEOUT_MS),
          )
          .catch(() => undefined);
      }
      checkpointId = await owner.closeTask;
    }

    const draining = this.drainingByThread.get(args.threadId);
    const allChildren = new Set<PiRpcSession>([
      ...(owner ? owner.allLiveSessions() : []),
      ...(draining ? draining : []),
    ]);

    if (allChildren.size > 0) {
      const targets = [...allChildren];
      const gracefulExits = await Promise.all(
        targets.map((child) => child.waitForExit(deadline - Date.now())),
      );
      if (gracefulExits.includes(false)) {
        for (const child of targets) child.kill();
        const forcedExits = await Promise.all(
          targets.map((child) =>
            child.waitForExit(SIGKILL_ESCALATION_MS + 1_000),
          ),
        );
        if (forcedExits.includes(false)) {
          throw new Error(
            "Pi is still shutting down. Try again in a few seconds.",
          );
        }
      }
    }

    if (draining) {
      for (const child of [...draining]) {
        if (child.allAttemptsExited) draining.delete(child);
      }
      if (draining.size === 0) this.drainingByThread.delete(args.threadId);
    }

    if (owner) {
      owner.releaseTranslatorState();
      owner.phase = "closed";
      owner.pendingReplacement = null;
      owner.retired = [];
      if (this.owners.get(args.threadId) === owner) {
        this.owners.delete(args.threadId);
      }
    }

    return checkpointId;
  }

  async closeAll(message: string): Promise<void> {
    const threadIds = new Set<string>([
      ...this.owners.keys(),
      ...this.drainingByThread.keys(),
    ]);
    this.exitedThreads.clear();
    await Promise.all(
      [...threadIds].map((threadId) =>
        this.closeThread({ threadId, message }).catch(() => undefined),
      ),
    );
  }

  private trackDrainingSession(threadId: string, session: PiRpcSession): void {
    if (session.allAttemptsExited) return;
    let bucket = this.drainingByThread.get(threadId);
    if (!bucket) {
      bucket = new Set();
      this.drainingByThread.set(threadId, bucket);
    }
    bucket.add(session);
    void session
      .waitForExit(THREAD_STOP_CLOSE_TIMEOUT_MS + SIGKILL_ESCALATION_MS + 2_000)
      .finally(() => {
        const current = this.drainingByThread.get(threadId);
        current?.delete(session);
        if (current && current.size === 0) {
          this.drainingByThread.delete(threadId);
        }
      });
  }

  private evictDeadOwner(
    owner: ThreadSessionOwner,
    gen: SessionGeneration,
    reason: string,
  ): void {
    owner.phase = "closed";
    this.cancelGenerationInteractions(gen, reason);
    if (owner.pendingReplacement) {
      this.cancelGenerationInteractions(owner.pendingReplacement, reason);
      owner.pendingReplacement.session.kill();
    }
    for (const live of owner.allLiveSessions()) {
      this.trackDrainingSession(owner.threadId, live);
    }
    owner.releaseTranslatorState();
    owner.pendingReplacement = null;
    owner.retired = [];
    if (this.owners.get(owner.threadId) === owner) {
      this.owners.delete(owner.threadId);
    }
    this.exitedThreads.add(owner.threadId);
  }

  private createGeneration(
    getOwner: () => ThreadSessionOwner,
    threadId: string,
    providerThreadId: string,
    cwd: string,
    params: PiSessionParams,
    sessionOptions: Omit<PiRpcSessionOptions, "onExtensionUiRequest">,
  ): SessionGeneration {
    const serial = ++this.nextSerial;
    const scopeToken = {};
    let genRef!: SessionGeneration;

    const forwardTool: ToolCallForwarder = (toolName, toolArgs) => {
      const owner = getOwner();
      if (!owner.isCurrentGeneration(genRef) || genRef.session.exited) {
        return Promise.resolve({
          content: "Thread session not found",
          isError: true,
        });
      }
      return this.hooks.forwardToolCall({
        arguments: toolArgs,
        providerThreadId: genRef.providerThreadId,
        scope: genRef.scopeToken,
        threadId,
        toolName,
      });
    };

    const onEvent = (event: Record<string, unknown>) => {
      const owner = getOwner();
      if (!owner.isCurrentGeneration(genRef)) return;
      this.translateAndEmit(owner, genRef, "sdk/message", {
        threadId,
        message: event,
      });
      if (event["type"] === "turn_end" || event["type"] === "compaction_end") {
        const payload = buildContextWindowPayload(
          genRef.session.getContextUsage(),
        );
        if (payload) {
          this.translateAndEmit(
            owner,
            genRef,
            "thread/contextWindowUsage/updated",
            { threadId, contextWindowUsage: payload },
          );
        }
      }
    };

    const onDone = (error?: unknown) => {
      const owner = getOwner();
      // Fence terminal exits on the old generation while a replacement is booting.
      if (owner.pendingReplacement !== null && owner.active === genRef) {
        owner.previousExitedDuringReplacement =
          error instanceof Error
            ? error
            : new Error(String(error ?? "Pi exited"));
        this.cancelGenerationInteractions(
          genRef,
          "Pi session exited during replacement",
        );
        return;
      }

      if (!owner.isCurrentGeneration(genRef)) return;
      if (error !== undefined) {
        const message = error instanceof Error ? error.message : String(error);
        this.translateAndEmit(owner, genRef, "error", { threadId, message });
        this.emitScopedError(threadId, genRef.providerThreadId, message);
        if (error instanceof PiRpcChildExitedError || genRef.session.exited) {
          if (genRef.inFlightPrompts > 0) {
            genRef.inFlightPrompts = 0;
            this.reportPromptSettled(owner, genRef, error);
          }
          this.evictDeadOwner(
            owner,
            genRef,
            "Pi session exited while tool call was pending",
          );
        }
        return;
      }

      void this.closeThread({
        threadId,
        message: "Pi session ended while tool call was pending",
      }).catch((shutdownError: unknown) => {
        this.emitScopedError(
          threadId,
          genRef.providerThreadId,
          shutdownError instanceof Error
            ? shutdownError.message
            : String(shutdownError),
        );
      });
    };

    const onExtensionUiRequest = (request: Record<string, unknown>) => {
      const owner = getOwner();
      if (!owner.isCurrentGeneration(genRef) || genRef.session.exited) {
        const rawId = request["id"];
        if (typeof rawId === "string" || typeof rawId === "number") {
          genRef.session.respondToExtensionUi(rawId, { cancelled: true });
        }
        return;
      }
      this.hooks.extensionUi.handle({
        scope: genRef.scopeToken,
        request,
        threadId,
        providerThreadId: genRef.providerThreadId,
        respond: (requestId, fields) => {
          genRef.session.respondToExtensionUi(requestId, fields);
        },
      });
    };

    const session = new PiRpcSession(
      { ...sessionOptions, onExtensionUiRequest },
      forwardTool,
      onEvent,
      onDone,
    );

    genRef = {
      serial,
      threadId,
      providerThreadId,
      session,
      cwd,
      construction: params,
      constructionModel: sessionOptions.model,
      scopeToken,
      inFlightPrompts: 0,
    };
    return genRef;
  }

  private retireReplacedGeneration(
    owner: ThreadSessionOwner,
    replaced: SessionGeneration,
  ): void {
    this.cancelGenerationInteractions(
      replaced,
      "Pi thread session replaced while tool call was pending",
    );
    void replaced.session
      .closeGracefully(THREAD_STOP_CLOSE_TIMEOUT_MS)
      .catch(() => undefined);
    owner.retired.push(replaced.session);
    owner.pruneExitedRetired();
  }

  private cancelGenerationInteractions(
    gen: SessionGeneration,
    reason: string,
  ): void {
    this.hooks.resolvePendingToolCalls(gen.scopeToken, reason);
    this.hooks.extensionUi.cancelPendingForScope(gen.scopeToken);
  }

  private recordLiveModel(session: PiRpcSession): void {
    const model = session.getLiveModel();
    if (
      model &&
      typeof model.id === "string" &&
      typeof model.provider === "string"
    ) {
      this.hooks.onLiveModelDiscovered({
        id: model.id,
        provider: model.provider,
        contextWindow: model.contextWindow,
      });
    }
  }
}
