import { randomUUID } from "node:crypto";
import type {
  ElicitationRequest,
  ElicitationResult,
  PermissionResult,
  SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  BRIDGE_NOTIFICATION_METHODS,
  THREAD_DELTA_NOTIFICATION_METHOD,
  type PermissionEscalation,
  type ThreadDelta,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type { ClaudeDeltaTranslator } from "../delta-translation.js";
import type { TurnStartParams, TurnSteerParams } from "./commands.js";
import { ClaudeContextUsageCollector } from "./context-usage.js";
import { SessionInteractionQueue } from "./interaction-queue.js";
import {
  assistantErrorText,
  assistantRecoveryKind,
  authFailureRestartReason,
  buildClosingPreToolUseGuard,
  CLAUDE_MISSING_SESSION_CODE,
  collectResultUserUuids,
  createSessionTranslator,
  isMissingResumedSession,
  logBridgeMessage,
  versionBlocksContextUsage,
} from "./sdk-message-helpers.js";
import { confirmedSessionId, SdkSession } from "./sdk-session.js";
import { buildPromptText, visibleSteerPreview } from "./session-env.js";
import { PermissionEscalationTracker } from "./session-hooks.js";
import type { PermissionEscalationWorkContext } from "./session-options.js";
import {
  applyLiveSettingsOnSession,
  mergeRestartRequests,
  withTurnLiveSessionSettings,
} from "./session-settings.js";
import { expandClaudeSkillInput } from "./skill-input.js";
import {
  decideCanUseTool,
  executeCanUseToolDecision,
  runElicitationInteraction,
} from "./tool-policy.js";
import {
  MCP_REFRESH_STOP_WAIT_MS,
  THREAD_STOP_CLOSE_TIMEOUT_MS,
  THREAD_STOPPED_MESSAGE,
  TURN_INTERRUPT_TIMEOUT_MS,
  UNDELIVERED_MESSAGE_WARNING,
  type BridgeIoChannel,
  type CanonicalTurnAcceptance,
  type ClaudeLiveSessionSettings,
  type ClaudeSessionRestart,
  type SettingsRestartRequest,
  type ThreadAttachment,
} from "./types.js";

export interface SessionLifecycleHost {
  allocateInteractionId: () => string;
  io: BridgeIoChannel;
  isCurrentSession: (threadId: string, serial: number) => boolean;
  resolvePendingToolCalls: (scope: object, message: string) => void;
  sendThreadIdentity: (threadId: string, providerThreadId: string) => void;
  trackUnsavedSession: (
    attachment: ThreadAttachment,
    message: SDKMessage,
  ) => void;
}

/**
 * Single owner of per-session SDK lifecycle, turn flags, interaction queue,
 * permission escalation tracking, and restart scheduling.
 */
export class ClaudeSessionLifecycle {
  readonly attachment: ThreadAttachment;
  readonly contextUsageCollector = new ClaudeContextUsageCollector();
  readonly escalations = new PermissionEscalationTracker();
  readonly interactions: SessionInteractionQueue;
  readonly session: SdkSession;
  readonly sessionSerial: number;
  readonly translator: ClaudeDeltaTranslator;

  closing = false;
  closeReason?: string;
  streamEnded = false;

  private appliedAutoCompactWindow?: string;
  private bypassDisabledByClaude = false;
  private cancelTurnSetup: (() => void) | null = null;
  private contextUsageBlocksInput = false;
  private interruptedTurn: (() => void) | null = null;
  private missingSessionDetail: string | undefined;
  private recoveryHintRaisedThisTurn: "authRequired" | "rateLimited" | null =
    null;
  private restartBeforeNextTurn: ClaudeSessionRestart | null = null;
  private steerInterrupt: { nextPromptId: string } | null = null;
  private turnRunning = false;
  private turnSetup: Promise<void> = Promise.resolve();
  private readonly unstartedSteers = new Map<
    string,
    { preview: string; queued: boolean }
  >();

  constructor(
    attachment: ThreadAttachment,
    sessionSerial: number,
    private readonly host: SessionLifecycleHost,
  ) {
    this.attachment = attachment;
    this.sessionSerial = sessionSerial;
    this.interactions = new SessionInteractionQueue(
      host.io.send,
      host.allocateInteractionId,
    );
    this.session = new SdkSession(
      attachment.sessionOptions,
      (message) => this.handleSdkMessage(message),
      (error) => this.handleSdkDone(error),
      buildClosingPreToolUseGuard(
        () => this.closing,
        () => this.closeReason,
      ),
    );
    this.translator = createSessionTranslator(attachment);
    this.seedModelContextWindowHint(attachment.liveSettings.model);
  }

  get threadId(): string {
    return this.attachment.threadIdRef.current;
  }

  isTurnRunning(): boolean {
    return this.turnRunning;
  }

  scheduleRestart(request: SettingsRestartRequest | null): void {
    this.restartBeforeNextTurn = mergeRestartRequests(
      this.restartBeforeNextTurn,
      request,
    );
  }

  pendingRestartFor(intent: "new-turn" | "steer"): ClaudeSessionRestart | null {
    if (this.streamEnded) {
      return {
        reason: "Thread session replaced after Claude SDK stream ended",
        showRuntimeNote: false,
      };
    }
    return intent === "new-turn" ? this.restartBeforeNextTurn : null;
  }

  cancelActiveTurnSetup(): boolean {
    const cancel = this.cancelTurnSetup;
    if (!cancel) return false;
    cancel();
    return true;
  }

  resolveEscalation(
    ctx: PermissionEscalationWorkContext,
  ): PermissionEscalation | null {
    return this.escalations.resolve(ctx, this.attachment.permissionEscalation);
  }

  seedModelContextWindowHint(model: string | undefined): void {
    if (model !== undefined) {
      this.translator.setClaudeModelContextWindowHint(this.threadId, model);
    }
  }

  sendDeltas(deltas: readonly ThreadDelta[]): void {
    if (deltas.length === 0) return;
    this.host.io.send({
      jsonrpc: "2.0",
      method: THREAD_DELTA_NOTIFICATION_METHOD,
      params: { deltas: [...deltas], threadId: this.threadId },
    });
  }

  sendEndedTasks(): void {
    this.sendDeltas(this.translator.buildEndedTaskDeltas(this.threadId));
  }

  resolvePendingWork(message: string, notifyHost = true): void {
    this.host.resolvePendingToolCalls(this, message);
    this.interactions.cancelAll(message, this.closing, notifyHost);
  }

  markClosing(reason: string, notifyHost: boolean): void {
    this.closing = true;
    this.closeReason = reason;
    this.resolvePendingWork(reason, notifyHost);
  }

  async closeTransport(
    graceful: boolean,
    gracefulTimeoutMs = THREAD_STOP_CLOSE_TIMEOUT_MS,
  ): Promise<void> {
    if (graceful) {
      await this.session.closeGracefully(gracefulTimeoutMs);
    } else {
      await this.session.stop();
    }
  }

  applyLiveSettings(next: ClaudeLiveSessionSettings): Promise<void> {
    return applyLiveSettingsOnSession({
      applyMutableSettings: (patch) => this.session.applyMutableSettings(patch),
      attachment: this.attachment,
      getAppliedAutoCompactWindow: () => this.appliedAutoCompactWindow,
      next,
      onAutoCompactWindowApplied: (window) => {
        this.appliedAutoCompactWindow = window;
      },
      onModelChanged: (model) => this.seedModelContextWindowHint(model),
      setModel: (model) => this.session.setModel(model),
    });
  }

  emitInputAccepted(
    acceptance: CanonicalTurnAcceptance,
    openTurn: boolean,
  ): void {
    this.contextUsageCollector.invalidate();
    this.sendDeltas(
      this.translator.acceptInput(this.threadId, acceptance.clientRequestId, {
        openTurn,
      }),
    );
  }

  warnUnstartedSteers(): void {
    const queued = [...this.unstartedSteers.values()].filter((s) => s.queued);
    this.unstartedSteers.clear();
    this.sendDeltas(
      queued.map((steer) => ({
        category: "general" as const,
        kind: "provider.warning" as const,
        summary: UNDELIVERED_MESSAGE_WARNING,
        vouchedTurn: true,
        ...(steer.preview ? { details: steer.preview } : {}),
      })),
    );
  }

  restoreApprovedPlanPermissionMode(): void {
    const target = this.attachment.approvedPlanPermissionMode;
    if (this.attachment.permissionMode === target) return;
    this.attachment.permissionMode = target;
    void this.session.setPermissionMode(target).catch((err: unknown) => {
      this.bypassDisabledByClaude = true;
      logBridgeMessage(
        `Failed to leave Plan mode: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  resetTurnRecoveryHint(): void {
    this.recoveryHintRaisedThisTurn = null;
  }

  async runTurnSetup(args: {
    acceptance: CanonicalTurnAcceptance;
    intent: "new-turn" | "steer";
    onCancelled: () => void;
    onSent: () => void;
    params: TurnStartParams | TurnSteerParams;
    skillPluginPaths: string[];
  }): Promise<void> {
    const promptId = randomUUID();
    const hardSteer =
      args.intent === "steer" &&
      "interrupt" in args.params &&
      args.params.interrupt === true;
    let cancelled = false;

    const work = this.turnSetup.then(async () => {
      const expanded = await expandClaudeSkillInput(
        args.params.input,
        this.attachment.sessionOptions,
        args.skillPluginPaths,
      );
      const text = buildPromptText(expanded)!;
      await this.applyLiveSettings(
        withTurnLiveSessionSettings(this.attachment.liveSettings, args.params),
      );
      if (cancelled) return text;
      await this.enterPlanModeIfRequested(args.params);
      if (hardSteer) await this.interruptTurnForSteer(promptId);
      if (cancelled) return text;
      await this.pushPromptInput(
        text,
        args.params.permissionEscalation,
        args.intent === "steer"
          ? visibleSteerPreview(args.params.input)
          : undefined,
        promptId,
      );
      this.turnRunning = true;
      return text;
    });
    this.turnSetup = work.then(
      () => undefined,
      () => undefined,
    );

    const stopSignal = new Promise<void>((resolve) => {
      if (args.intent === "new-turn") this.cancelTurnSetup = resolve;
    }).then(() => {
      cancelled = true;
    });

    try {
      const result = await Promise.race([work, stopSignal]);
      if (result === undefined) {
        args.onCancelled();
        return;
      }
    } catch (err) {
      if (this.steerInterrupt?.nextPromptId === promptId) {
        this.steerInterrupt = null;
      }
      throw err;
    } finally {
      this.cancelTurnSetup = null;
    }

    this.finishTurnSetup(args);
  }

  private finishTurnSetup(args: {
    acceptance: CanonicalTurnAcceptance;
    intent: "new-turn" | "steer";
    onSent: () => void;
    params: TurnStartParams | TurnSteerParams;
  }): void {
    // Emit acceptance on the exact microtask continuation after pushInput settles.
    if (args.intent === "new-turn") {
      void this.session.refreshMcpServers().catch((err) => {
        if (this.closing || this.streamEnded) return;
        logBridgeMessage(
          `Failed to refresh MCP servers: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
    this.emitInputAccepted(args.acceptance, args.intent === "new-turn");
    this.attachment.permissionEscalation = args.params.permissionEscalation;
    args.onSent();
  }

  async interruptRunningTurn(): Promise<boolean> {
    this.steerInterrupt = null;
    if (process.platform === "win32") return false;
    this.resolvePendingWork(THREAD_STOPPED_MESSAGE, true);
    if (!this.turnRunning) return true;

    const settled = new Promise<true>((resolve) => {
      this.interruptedTurn = () => resolve(true);
    });
    await this.session.mcpRefreshSettled(MCP_REFRESH_STOP_WAIT_MS);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), TURN_INTERRUPT_TIMEOUT_MS);
    });
    try {
      const clearQueue = await Promise.race([
        this.session.interrupt().catch(() => false),
        timeout,
      ]);
      return clearQueue && (await Promise.race([settled, timeout]));
    } finally {
      clearTimeout(timer);
    }
  }

  async stopRunningTasks(taskIds: readonly string[]): Promise<boolean> {
    if (taskIds.length === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.all(taskIds.map((id) => this.session.stopTask(id))).then(
          () => true,
          () => false,
        ),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), TURN_INTERRUPT_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  evaluateCanUseTool(
    toolName: string,
    input: Record<string, unknown>,
    options: {
      agentID?: string;
      blockedPath?: string;
      decisionReason?: string;
      description?: string;
      matchedAskRule?: unknown;
      signal: AbortSignal;
      suggestions?: unknown;
      title?: string;
      toolUseID: string;
    },
  ): Promise<PermissionResult> {
    const decision = decideCanUseTool({
      blockedPath: options.blockedPath,
      bypassDisabledByClaude: this.bypassDisabledByClaude,
      closeReason: this.closeReason,
      closing: this.closing,
      decisionReason: options.decisionReason,
      description: options.description,
      input,
      matchedAskRule: options.matchedAskRule,
      permissionEscalation: this.resolveEscalation({
        ...(options.agentID !== undefined ? { agentId: options.agentID } : {}),
        toolUseId: options.toolUseID,
      }),
      permissionMode: this.attachment.permissionMode,
      sandboxNetworkHosts: this.attachment.sandboxNetworkHosts,
      suggestions: options.suggestions,
      title: options.title,
      toolName,
    });
    return executeCanUseToolDecision({
      decision,
      interactions: this.interactions,
      providerThreadId: this.attachment.providerThreadId ?? this.threadId,
      signal: options.signal,
      threadId: this.threadId,
      toolUseId: options.toolUseID,
    });
  }

  handleElicitation(
    request: ElicitationRequest,
    options: { requestId?: string; signal: AbortSignal },
  ): Promise<ElicitationResult> {
    return runElicitationInteraction({
      interactions: this.interactions,
      providerThreadId: this.attachment.providerThreadId ?? this.threadId,
      request,
      requestId: options.requestId,
      signal: options.signal,
      threadId: this.threadId,
    });
  }

  private async enterPlanModeIfRequested(
    params: TurnStartParams | TurnSteerParams,
  ): Promise<void> {
    if (
      params.claudeCodePermissionMode !== "plan" ||
      this.attachment.permissionMode === "plan"
    ) {
      return;
    }
    await this.session.setPermissionMode("plan");
    this.attachment.permissionMode = "plan";
  }

  private pushPromptInput(
    input: string,
    escalation: PermissionEscalation | null,
    steerPreview: string | undefined,
    promptId: NonNullable<Parameters<SdkSession["pushInput"]>[1]>,
  ): Promise<void> {
    this.escalations.setPrompt(promptId, escalation);
    if (steerPreview !== undefined) {
      this.unstartedSteers.set(promptId, {
        preview: steerPreview,
        queued: false,
      });
    }
    return this.session.pushInput(input, promptId).catch((err) => {
      this.escalations.deletePrompt(promptId);
      this.unstartedSteers.delete(promptId);
      throw err;
    });
  }

  private async interruptTurnForSteer(nextPromptId: string): Promise<void> {
    await this.session.mcpRefreshSettled(MCP_REFRESH_STOP_WAIT_MS);
    if (
      this.closing ||
      this.streamEnded ||
      !this.turnRunning ||
      this.interruptedTurn !== null
    ) {
      return;
    }
    this.resolvePendingWork("Interrupted by follow-up message", true);
    const fence = { nextPromptId };
    this.steerInterrupt = fence;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        this.session.interrupt({ cancelQueued: false }).then(
          (ok) => (ok ? "ok" : "failed"),
          () => "failed",
        ),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(
            () => resolve("timeout"),
            TURN_INTERRUPT_TIMEOUT_MS,
          );
        }),
      ]);
      if (outcome === "failed" && this.steerInterrupt === fence) {
        this.steerInterrupt = null;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private handleSdkMessage(message: SDKMessage): void {
    if (!this.host.isCurrentSession(this.threadId, this.sessionSerial)) return;
    if (this.attachment.unsavedSession) {
      this.host.trackUnsavedSession(this.attachment, message);
    }

    this.trackCommandLifecycle(message);
    if (this.interceptTurnResultOrStop(message)) return;

    if (
      message.type === "assistant" ||
      message.type === "user" ||
      message.type === "stream_event"
    ) {
      this.contextUsageCollector.invalidate();
    }
    this.applySystemInitMetadata(message);

    const providerThreadId = message.session_id?.trim() ?? "";
    const confirmedId = confirmedSessionId(message);
    if (
      confirmedId !== undefined &&
      this.attachment.providerThreadId !== confirmedId
    ) {
      this.attachment.providerThreadId = confirmedId;
      this.host.sendThreadIdentity(this.threadId, confirmedId);
    }

    const authRestart = authFailureRestartReason(message);
    if (authRestart !== null) {
      this.scheduleRestart({
        mode: "replace",
        reason: authRestart,
        showRuntimeNote: false,
      });
    }

    this.escalations.trackAssistantMessage(
      message,
      this.attachment.permissionEscalation,
    );
    this.emitTranslated(
      "sdk/message",
      { message, threadId: this.threadId },
      isMissingResumedSession(message, this.session.resumedSessionId),
    );
    this.handlePostMessageEffects(message, providerThreadId);
  }

  private trackCommandLifecycle(message: SDKMessage): void {
    const raw = message as {
      command_uuid?: unknown;
      state?: unknown;
      type?: string;
    };
    if (
      raw.type !== "command_lifecycle" ||
      typeof raw.command_uuid !== "string"
    ) {
      return;
    }
    const steer = this.unstartedSteers.get(raw.command_uuid);
    if (steer && raw.state === "queued") {
      steer.queued = true;
    } else if (steer) {
      this.unstartedSteers.delete(raw.command_uuid);
    }
    if (
      this.steerInterrupt !== null &&
      raw.command_uuid === this.steerInterrupt.nextPromptId &&
      raw.state !== "queued"
    ) {
      this.steerInterrupt = null;
    }
  }

  private interceptTurnResultOrStop(message: SDKMessage): boolean {
    if (message.type === "result") {
      const uuids = collectResultUserUuids(message);
      if (
        this.interruptedTurn === null &&
        this.steerInterrupt !== null &&
        !uuids.includes(this.steerInterrupt.nextPromptId)
      ) {
        const stillQueued =
          this.unstartedSteers.get(this.steerInterrupt.nextPromptId)?.queued ===
          true;
        const aborted =
          message.subtype !== "success" || message.is_error === true;
        if (aborted || stillQueued) {
          if (!stillQueued) this.steerInterrupt = null;
          this.sendDeltas(
            this.translator.closeOpenStreamChannels(this.threadId),
          );
          return true;
        }
      }
      this.steerInterrupt = null;
      this.turnRunning = false;
    } else if (
      (message.type === "assistant" || message.type === "stream_event") &&
      message.parent_tool_use_id === null
    ) {
      this.turnRunning = true;
    }

    if (this.interruptedTurn !== null) {
      if (message.type === "result") {
        const done = this.interruptedTurn;
        this.interruptedTurn = null;
        done();
      }
      return true;
    }
    return false;
  }

  private applySystemInitMetadata(message: SDKMessage): void {
    if (message.type !== "system" || message.subtype !== "init") return;
    if (
      this.attachment.permissionMode === "bypassPermissions" &&
      typeof message.permissionMode === "string" &&
      message.permissionMode !== "bypassPermissions"
    ) {
      this.bypassDisabledByClaude = true;
    }
    this.contextUsageBlocksInput = versionBlocksContextUsage(
      message.claude_code_version,
    );
  }

  private handlePostMessageEffects(
    message: SDKMessage,
    providerThreadId: string,
  ): void {
    if (
      message.type === "tool_progress" &&
      message.subagent_retry === undefined
    ) {
      this.host.io.send({
        jsonrpc: "2.0",
        method: THREAD_DELTA_NOTIFICATION_METHOD,
        params: { deltas: [], threadId: this.threadId },
      });
    }

    const isCompactBoundary =
      message.type === "system" && message.subtype === "compact_boundary";
    if (message.type === "result" || isCompactBoundary) {
      if (isCompactBoundary) {
        this.sendDeltas([
          {
            attach: "currentOrLast",
            estimated: true,
            kind: "contextWindow",
            used: null,
          },
        ]);
      }
      if (providerThreadId && !this.contextUsageBlocksInput) {
        this.captureContextUsage(providerThreadId);
      }
      if (message.type === "result" && !this.closing) {
        void this.session.reconnectMcpServers().catch((err) => {
          if (this.closing || this.streamEnded) return;
          logBridgeMessage(
            `Failed to check MCP servers: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }
    }

    const recovery = assistantRecoveryKind(message);
    if (recovery !== null) {
      this.emitRecoveryHint(recovery, assistantErrorText(message));
    }
  }

  private captureContextUsage(providerSessionId: string): void {
    void this.contextUsageCollector.capture({
      isCurrent: () =>
        this.host.isCurrentSession(this.threadId, this.sessionSerial) &&
        !this.streamEnded,
      providerSessionId,
      publish: (snapshot) =>
        this.sendDeltas([
          {
            attach: "currentOrLast",
            estimated: snapshot.estimated,
            kind: "contextWindow",
            size: snapshot.contextWindowTokens,
            snapshot,
            used: snapshot.usedTokens,
          },
        ]),
      read: () => this.session.getContextUsage(),
      sessionModelContext: () =>
        this.translator.getClaudeModelContextWindow(this.threadId),
    });
  }

  private emitTranslated(
    method: string,
    params: Record<string, unknown>,
    missingSession = false,
  ): void {
    const deltas = this.translator
      .translate({ jsonrpc: "2.0", method, params }, { threadId: this.threadId })
      .map((delta) =>
        missingSession && delta.kind === "provider.error"
          ? {
              ...delta,
              errorInfo: {
                category: "unknown" as const,
                providerCode: CLAUDE_MISSING_SESSION_CODE,
                httpStatusCode: null,
              },
            }
          : delta,
      );
    this.sendDeltas(deltas);

    for (const delta of deltas) {
      if (delta.kind === "provider.error" && delta.willRetry !== true) {
        if (missingSession) this.missingSessionDetail = delta.detail;
        const category = delta.errorInfo?.category;
        if (category === "connection-failed") {
          this.scheduleRestart({
            mode: "replace",
            reason: "Thread session replaced after a network failure",
            showRuntimeNote: false,
          });
        }
        const hintKind =
          category === "unauthorized"
            ? "authRequired"
            : category === "rate-limit"
              ? "rateLimited"
              : null;
        if (hintKind !== null) {
          this.emitRecoveryHint(hintKind, delta.detail ?? delta.message);
        }
      }
      if (delta.kind === "turn.boundary" || delta.kind === "session.reset") {
        this.recoveryHintRaisedThisTurn = null;
        this.turnRunning = false;
      }
    }
  }

  private emitRecoveryHint(
    kind: "authRequired" | "rateLimited",
    message: string,
  ): void {
    if (this.recoveryHintRaisedThisTurn === kind) return;
    this.recoveryHintRaisedThisTurn = kind;
    this.host.io.send({
      jsonrpc: "2.0",
      method: BRIDGE_NOTIFICATION_METHODS.providerRecovery,
      params: { kind, message, retryable: false, threadId: this.threadId },
    });
  }

  private emitSessionError(message: string): void {
    if (this.translator.hasOpenTurn(this.threadId)) {
      this.emitTranslated("error", { message, threadId: this.threadId });
    }
    this.host.io.send({
      jsonrpc: "2.0",
      method: BRIDGE_NOTIFICATION_METHODS.error,
      params: {
        message,
        providerThreadId: this.attachment.providerThreadId ?? this.threadId,
        threadId: this.threadId,
      },
    });
  }

  private handleSdkDone(error?: unknown): void {
    if (!this.host.isCurrentSession(this.threadId, this.sessionSerial)) return;
    this.streamEnded = true;
    this.resolvePendingWork(
      "Claude SDK stream ended before pending work completed",
    );
    if (!error) {
      // Close an orphaned open turn when SDK exits cleanly mid-turn (#1075).
      if (this.translator.hasOpenTurn(this.threadId)) {
        this.emitSessionError(
          "Claude SDK stream ended before the turn finished",
        );
      }
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    // The SDK throws the same refusal again on exit, after the failed turn was delivered.
    if (
      this.missingSessionDetail &&
      message.split("\n", 1)[0] === `Claude Code returned an error result: ${this.missingSessionDetail}` &&
      !this.translator.hasOpenTurn(this.threadId)
    ) return;
    this.emitSessionError(message);
  }
}
