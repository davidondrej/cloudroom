import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { forkSession, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  BRIDGE_JSON_RPC_ERRORS,
  THREAD_DELTA_NOTIFICATION_METHOD,
  createBridgeIo,
  createPendingToolCallTracker,
  type ThreadDelta,
  type decodeBridgeJsonRpcResponse,
  type threadStartParamsSchema as canonicalThreadStartParamsSchema,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type { z } from "zod";
import {
  buildClaudeSessionParams,
  buildClaudeTurnParams,
  type ClaudeCodeSkillRoot,
} from "../session-params.js";
import {
  claudeTurnStartParamsSchema,
  claudeTurnSteerParamsSchema,
  type ThreadForkParams,
  type ThreadResumeParams,
  type ThreadStartParams,
  type ThreadStopParams,
  type TurnStartParams,
  type TurnSteerParams,
} from "./commands.js";
import { claudeModelCliVersionError } from "./model-list.js";
import { logBridgeMessage } from "./sdk-message-helpers.js";
import { claudeAnswered } from "./sdk-session.js";
import { dispatchParsedBridgeMessage } from "./rpc-router.js";
import { buildThreadAttachment } from "./session-attachment.js";
import { buildPromptText } from "./session-env.js";
import { ClaudeSessionLifecycle } from "./session-lifecycle.js";
import type { SessionOptionRuntimeCache } from "./session-options.js";
import {
  collectTurnSettingsRestarts,
  toInitialLiveSessionSettings,
  toSessionConstructionConfig,
} from "./session-settings.js";
import {
  closeReplacedThreadSession,
  closeThreadSession,
  emitSessionReplacement,
  replaceThreadSession,
  retryUnconfirmedSessionStops,
  type TeardownRegistries,
} from "./session-teardown.js";
import {
  createClaudeSkillPluginsRoot,
  ensureClaudeSkillPlugin,
} from "./skill-plugins.js";
import {
  claudeConversationState,
  promptTaken,
  readUnsavedSession,
  rememberPrompt,
  rememberSavedSession,
  rememberUnsavedSession,
} from "./unsaved-sessions.js";
import {
  THREAD_STOP_CLOSE_TIMEOUT_MS,
  THREAD_STOPPED_MESSAGE,
  type BridgeIoChannel,
  type BridgeOutboundMessage,
  type CanonicalTurnAcceptance,
  type CanonicalTurnStartParams,
  type CanonicalTurnSteerParams,
  type ClaudeCodeThreadStopResult,
  type SessionConstructionParams,
  type ThreadAttachment,
} from "./types.js";

/**
 * Bridge instance owning thread registries, counters, skill plugin roots,
 * pending tool calls, and thread/turn lifecycle operations.
 */
export class ClaudeBridgeRuntime {
  private readonly io: BridgeIoChannel;
  private readonly toolCalls: ReturnType<typeof createPendingToolCallTracker>;
  private readonly attachments = new Map<string, ThreadAttachment>();
  private readonly closingSessions = new Map<string, Promise<void>>();
  private readonly stopRequestedThreads = new Set<string>();
  private readonly unconfirmedStops = new Map<
    string,
    Set<ClaudeSessionLifecycle>
  >();
  private readonly verifiedCliVersions = new Set<string>();
  private readonly optionCache: SessionOptionRuntimeCache = {
    keptTranscripts: new Set(),
  };

  private bridgeDataDir: string | null = null;
  private configuredSkillRoots: ClaudeCodeSkillRoot[] | null = null;
  private interactiveCounter = 0;
  private sessionSerial = 0;
  private shuttingDown = false;
  private skillPluginsRoot: string | null = null;

  constructor() {
    this.io = createBridgeIo<BridgeOutboundMessage>();
    this.toolCalls = createPendingToolCallTracker({
      sendToolCall: this.io.send,
    });
  }

  setDataDir(dataDir: string): void {
    this.bridgeDataDir = dataDir;
  }

  shutdownGracefully(message: string): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    const reg = this.teardownRegistries();
    const tasks = [...this.attachments.keys()].map((threadId) =>
      closeThreadSession(reg, { graceful: true, message, threadId }),
    );
    const done =
      process.platform === "win32"
        ? Promise.allSettled(tasks)
        : Promise.all(tasks);
    void done.finally(() => process.exit(0));
  }

  handleParsedMessage(parsed: unknown): void {
    dispatchParsedBridgeMessage(parsed, {
      closeThreadForStop: (threadId) => this.closeThreadForStop(threadId),
      dispatchInteractiveResponse: (res) =>
        this.dispatchInteractiveResponse(res),
      handleSkillsConfigure: (id, roots) =>
        this.handleSkillsConfigure(id, roots),
      handleStopRequested: (params) => this.handleStopRequested(params),
      handleThreadFork: (id, params) => this.handleThreadFork(id, params),
      handleThreadResume: (id, params) => this.handleThreadResume(id, params),
      handleThreadStart: (id, params) => this.handleThreadStart(id, params),
      handleThreadStop: (id, params) => this.handleThreadStop(id, params),
      handleToolCallResponse: (res) =>
        this.toolCalls.handleToolCallResponse(res),
      handleTurnStart: (id, params) => this.handleTurnStart(id, params),
      handleTurnSteer: (id, params) => this.handleTurnSteer(id, params),
      io: this.io,
      toClaudeSessionParams: (params) => this.toClaudeSessionParams(params),
    });
  }

  private teardownRegistries(): TeardownRegistries {
    return {
      attachments: this.attachments,
      closingSessions: this.closingSessions,
      createSession: (att) => this.createSession(att),
      io: this.io,
      sendSessionReset: (tid) => this.sendSessionReset(tid),
      sendThreadIdentity: (tid, ptid) => this.sendThreadIdentity(tid, ptid),
      startResidentSession: (att, resumeId) =>
        this.startResidentSession(att, resumeId),
      stopRequestedThreads: this.stopRequestedThreads,
      unconfirmedStops: this.unconfirmedStops,
    };
  }

  private handleStopRequested(params: {
    stop?: boolean;
    threadId: string;
  }): void {
    const attachment = this.attachments.get(params.threadId);
    // Ignore stops once a session is already closing or detached (#4168).
    if (params.stop !== true || !attachment || attachment.closing) return;
    if (!attachment.residentSession?.cancelActiveTurnSetup()) {
      this.stopRequestedThreads.add(params.threadId);
    }
  }

  private dispatchInteractiveResponse(
    response: NonNullable<ReturnType<typeof decodeBridgeJsonRpcResponse>>,
  ): boolean {
    for (const attachment of this.attachments.values()) {
      const session = attachment.residentSession;
      if (!session || !session.interactions.has(response.id)) continue;
      return session.interactions.handleResponse(response, {
        onPlanApproved: () => session.restoreApprovedPlanPermissionMode(),
        onSandboxHostApproved: (host) =>
          attachment.sandboxNetworkHosts.add(host),
      });
    }
    return false;
  }

  private handleSkillsConfigure(
    id: string | number,
    roots: readonly { id: string; path: string }[],
  ): void {
    const assembled = this.assembleSkillPlugins(roots);
    // Keep previously working skill roots if a later catalog fails partially (#4264).
    if (this.configuredSkillRoots !== null && assembled.length < roots.length) {
      this.io.sendError(
        id,
        BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
        "Could not assemble every skill root; keeping the previous ones",
      );
      return;
    }
    this.configuredSkillRoots = assembled;
    this.io.sendResult(id, { ok: true });
  }

  private assembleSkillPlugins(
    roots: readonly { id: string; path: string }[],
  ): ClaudeCodeSkillRoot[] {
    const takenNames = new Map<string, string>();
    const out: ClaudeCodeSkillRoot[] = [];
    for (const root of roots) {
      try {
        this.skillPluginsRoot ??= createClaudeSkillPluginsRoot(
          this.bridgeDataDir ?? undefined,
        );
        out.push({
          id: root.id,
          localPluginPath: ensureClaudeSkillPlugin({
            pluginsRoot: this.skillPluginsRoot,
            root: { id: root.id, path: root.path },
            takenNames,
          }),
        });
      } catch (err) {
        process.stderr.write(
          `claude bridge: skipping injected skill root "${root.id}": could not assemble its plugin: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }
    return out;
  }

  private toClaudeSessionParams(
    params: z.infer<typeof canonicalThreadStartParamsSchema>,
  ): Record<string, unknown> {
    return buildClaudeSessionParams({
      cwd: params.cwd,
      disallowedTools: params.disallowedTools,
      dynamicTools: params.dynamicTools,
      instructionMode: params.instructionMode,
      options: params.options,
      skillRoots: this.configuredSkillRoots ?? undefined,
      threadId: params.threadId,
    });
  }

  private createSession(attachment: ThreadAttachment): ClaudeSessionLifecycle {
    const serial = ++this.sessionSerial;
    return new ClaudeSessionLifecycle(attachment, serial, {
      allocateInteractionId: () => `interaction-${++this.interactiveCounter}`,
      io: this.io,
      isCurrentSession: (threadId, s) => {
        const current = this.attachments.get(threadId)?.residentSession;
        return (
          current !== null &&
          current !== undefined &&
          !current.closing &&
          current.sessionSerial === s
        );
      },
      resolvePendingToolCalls: (scope, msg) =>
        this.toolCalls.resolvePendingToolCalls(scope, msg),
      sendThreadIdentity: (threadId, providerThreadId) =>
        this.sendThreadIdentity(threadId, providerThreadId),
      trackUnsavedSession: (att, message) =>
        this.trackUnsavedSession(att, message),
    });
  }

  private startResidentSession(
    attachment: ThreadAttachment,
    resumeProviderThreadId?: string,
  ): ClaudeSessionLifecycle {
    const session = attachment.residentSession;
    if (!session) {
      throw new Error("Claude thread attachment has no resident session");
    }
    try {
      session.session.start(
        resumeProviderThreadId === undefined
          ? undefined
          : this.resumableSessionId(attachment, resumeProviderThreadId),
      );
    } catch (err) {
      session.closing = true;
      attachment.residentSession = null;
      throw err;
    }
    return session;
  }

  /**
   * The session to resume, or undefined after moving the thread to a new
   * session because Claude never saved the one Cloudroom started (#568).
   */
  private resumableSessionId(
    attachment: ThreadAttachment,
    sessionId: string,
  ): string | undefined {
    const env = attachment.sessionOptions.env ?? process.env;
    const threadId = attachment.threadIdRef.current;
    const note = attachment.unsavedSession?.sessionIds.includes(sessionId)
      ? attachment.unsavedSession
      : readUnsavedSession(env, threadId);
    if (!note?.sessionIds.includes(sessionId)) return sessionId;
    const newest = note.sessionIds.at(-1)!;
    // Claude answered in the newest session: every ID it replaced resumes it.
    if (note.saved) {
      attachment.providerThreadId = newest;
      return newest;
    }
    attachment.unsavedSession = note;
    const state = claudeConversationState(note, env);
    // Saved or unsure: resume the thread's newest session, even when the
    // server still asks for one it replaced, and keep checking after each turn.
    if (state !== "unsaved") {
      attachment.providerThreadId = newest;
      return newest;
    }
    // Claude refuses the old ID once it wrote anything for it, so take a new one.
    const freshId = randomUUID();
    logBridgeMessage(
      `Claude never saved session ${newest} of thread ${threadId}; starting session ${freshId} instead`,
    );
    attachment.providerThreadId = freshId;
    attachment.sessionOptions.sessionId = freshId;
    attachment.unsavedSession = rememberUnsavedSession(
      env,
      threadId,
      freshId,
      note.sessionIds,
    );
    return undefined;
  }

  /**
   * Notes when Claude takes a prompt in the thread's unsaved session or says it
   * has no conversation for it, and stops noting the session unsaved once
   * Claude answered or its transcript holds a conversation.
   */
  private trackUnsavedSession(
    attachment: ThreadAttachment,
    message: SDKMessage,
  ): void {
    let note = attachment.unsavedSession;
    if (!note) return;
    const env = attachment.sessionOptions.env ?? process.env;
    const threadId = attachment.threadIdRef.current;
    const newest = note.sessionIds.at(-1)!;
    const current = attachment.providerThreadId === newest;
    const answered = claudeAnswered(message);
    const taken =
      current && message.session_id === newest
        ? promptTaken(message, newest)
        : undefined;
    if (taken !== undefined) {
      note = rememberPrompt(env, threadId, note, taken);
      attachment.unsavedSession = note;
    }
    if (!answered && message.type !== "result") return;
    if (
      current &&
      !answered &&
      claudeConversationState(note, env) !== "saved"
    ) {
      return;
    }
    attachment.unsavedSession = undefined;
    if (current) rememberSavedSession(env, threadId, newest);
  }

  private attachThreadSession(
    id: string | number,
    params: SessionConstructionParams,
    providerThreadId: string,
    resume: boolean,
  ): void {
    const attachment = buildThreadAttachment({
      attachments: this.attachments,
      optionCache: this.optionCache,
      params,
      providerThreadId,
      resume,
      toolCalls: this.toolCalls,
    });
    attachment.residentSession = this.createSession(attachment);
    this.attachments.set(params.threadId, attachment);
    if (!resume) {
      const env = attachment.sessionOptions.env ?? process.env;
      const previous = readUnsavedSession(env, params.threadId);
      // Only IDs Claude never saved lead to the new session, never a saved one.
      attachment.unsavedSession = rememberUnsavedSession(
        env,
        params.threadId,
        providerThreadId,
        previous?.saved ? [] : previous?.sessionIds,
      );
    }
    this.startResidentSession(
      attachment,
      resume ? providerThreadId : undefined,
    );
    const startedId = attachment.providerThreadId ?? providerThreadId;
    this.sendThreadIdentity(params.threadId, startedId);
    this.sendSessionReset(params.threadId);
    this.io.sendResult(id, {
      providerThreadId: startedId,
      sessionRestorable: true,
    });
  }

  private async handleThreadStart(
    id: string | number,
    params: ThreadStartParams,
  ): Promise<void> {
    if (this.attachments.has(params.threadId)) {
      await closeReplacedThreadSession(
        this.teardownRegistries(),
        params.threadId,
      );
    }
    this.attachThreadSession(id, params, randomUUID(), false);
  }

  private async handleThreadResume(
    id: string | number,
    params: ThreadResumeParams,
  ): Promise<void> {
    const requestedId = params.providerThreadId ?? undefined;
    if (requestedId === undefined) {
      this.io.sendError(
        id,
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        "thread/resume requires a providerThreadId",
      );
      return;
    }

    const nextConfig = toSessionConstructionConfig(params);
    const existing = this.attachments.get(params.threadId);
    const resident = existing?.residentSession;
    if (
      existing &&
      !existing.closing &&
      !resident?.streamEnded &&
      existing.providerThreadId === requestedId &&
      isDeepStrictEqual(existing.sessionConstructionConfig, nextConfig)
    ) {
      if (resident) {
        await resident.applyLiveSettings(toInitialLiveSessionSettings(params));
      }
      existing.permissionEscalation = params.permissionEscalation;
      this.io.sendResult(id, {
        providerThreadId: requestedId,
        sessionRestorable: true,
      });
      return;
    }

    const reg = this.teardownRegistries();
    if (existing) {
      if (!existing.closing && resident) {
        emitSessionReplacement({
          io: this.io,
          providerThreadId: requestedId,
          reason:
            "Claude session restarted: construction-scoped settings changed",
          session: resident,
          threadId: params.threadId,
        });
      }
      await closeReplacedThreadSession(reg, params.threadId);
    }
    if (this.unconfirmedStops.has(params.threadId)) {
      await retryUnconfirmedSessionStops(reg, params.threadId, true);
      if (this.attachments.has(params.threadId)) {
        return this.handleThreadResume(id, params);
      }
    }
    this.attachThreadSession(id, params, requestedId, true);
  }

  private async handleThreadFork(
    id: string | number,
    params: ThreadForkParams,
  ): Promise<void> {
    if (this.attachments.has(params.threadId)) {
      await closeReplacedThreadSession(
        this.teardownRegistries(),
        params.threadId,
      );
    }
    let forkedId: string;
    try {
      const forked = await forkSession(params.sourceProviderThreadId, {
        ...(params.sourceProviderCheckpointId !== undefined
          ? { upToMessageId: params.sourceProviderCheckpointId }
          : {}),
      });
      forkedId = forked.sessionId;
    } catch (err) {
      this.io.sendError(
        id,
        -32000,
        err instanceof Error ? err.message : String(err),
      );
      return;
    }
    this.attachThreadSession(id, params, forkedId, true);
  }

  private async handleTurnStart(
    id: string | number,
    params: CanonicalTurnStartParams,
  ): Promise<void> {
    await this.runTurnInput(
      id,
      claudeTurnStartParamsSchema.parse(
        buildClaudeTurnParams({
          input: params.input,
          options: params.options,
          providerThreadId: params.providerThreadId,
          threadId: params.threadId,
        }),
      ),
      {
        clientRequestId: params.clientRequestId,
        providerThreadId: params.providerThreadId,
      },
      "new-turn",
    );
  }

  private async handleTurnSteer(
    id: string | number,
    params: CanonicalTurnSteerParams,
  ): Promise<void> {
    await this.runTurnInput(
      id,
      claudeTurnSteerParamsSchema.parse(
        buildClaudeTurnParams({
          expectedTurnId: params.expectedTurnId,
          input: params.input,
          options: params.options,
          providerThreadId: params.providerThreadId,
          threadId: params.threadId,
          ...(params.interrupt ? { interrupt: true } : {}),
        }),
      ),
      {
        clientRequestId: params.clientRequestId,
        providerThreadId: params.providerThreadId,
      },
      "steer",
    );
  }

  private async prepareWritableSessionForTurn(
    id: string | number,
    params: TurnStartParams | TurnSteerParams,
    intent: "new-turn" | "steer",
  ): Promise<ClaudeSessionLifecycle | null> {
    if (buildPromptText(params.input) === undefined) {
      this.io.sendError(
        id,
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        "Missing input text",
      );
      return null;
    }

    const attachment = this.attachments.get(params.threadId);
    if (attachment) {
      for (const req of collectTurnSettingsRestarts(
        attachment,
        params,
        intent,
        this.optionCache,
      )) {
        attachment.residentSession?.scheduleRestart(req);
      }
    }

    const session = await this.getWritableSession(params.threadId, intent);
    if (!session) {
      // Host daemon reopens the saved session on `no_active_session` (#3192).
      this.io.sendError(id, -32000, "No active session", {
        reason: "no_active_session",
      });
      return null;
    }
    if (!session.session.canPushInput()) {
      this.io.sendError(
        id,
        -32000,
        "Claude can no longer take messages in this thread. Try restarting Cloudroom on the computer running this thread, or start a new thread.",
      );
      return null;
    }

    const cliError = await claudeModelCliVersionError(
      params.model ?? session.attachment.liveSettings.model,
      session.attachment.sessionOptions.pathToClaudeCodeExecutable,
      this.verifiedCliVersions,
    );
    if (cliError !== null) {
      this.io.sendError(id, -32000, cliError);
      return null;
    }
    return session;
  }

  private async runTurnInput(
    id: string | number,
    params: TurnStartParams | TurnSteerParams,
    acceptance: CanonicalTurnAcceptance,
    intent: "new-turn" | "steer",
  ): Promise<void> {
    const session = await this.prepareWritableSessionForTurn(
      id,
      params,
      intent,
    );
    if (!session) return;

    const finishCancelled = () => {
      session.sendDeltas(
        session.translator.cancelInput(
          params.threadId,
          acceptance.clientRequestId,
        ),
      );
      this.io.sendResult(id, { threadId: params.threadId });
    };
    if (
      intent === "new-turn" &&
      this.stopRequestedThreads.delete(params.threadId)
    ) {
      finishCancelled();
      return;
    }

    try {
      await session.runTurnSetup({
        acceptance,
        intent,
        onCancelled: finishCancelled,
        onSent: () => this.io.sendResult(id, { threadId: params.threadId }),
        params,
        skillPluginPaths: (this.configuredSkillRoots ?? []).map(
          (r) => r.localPluginPath,
        ),
      });
    } catch (err) {
      this.io.sendError(
        id,
        -32000,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private async getWritableSession(
    threadId: string,
    intent: "new-turn" | "steer",
  ): Promise<ClaudeSessionLifecycle | undefined> {
    const attachment = this.attachments.get(threadId);
    if (!attachment || attachment.closing) return undefined;

    const session = attachment.residentSession;
    if (!session) {
      return intent === "new-turn"
        ? this.resumeMissingResidentSession(threadId, attachment)
        : undefined;
    }
    const restart = session.pendingRestartFor(intent);
    if (restart === null) return session;

    const providerThreadId =
      attachment.providerThreadId ?? session.session.getSessionId();
    if (!providerThreadId) return undefined;
    attachment.providerThreadId = providerThreadId;
    return replaceThreadSession(this.teardownRegistries(), {
      attachment,
      providerThreadId,
      restart,
      session,
      threadId,
    });
  }

  private async resumeMissingResidentSession(
    threadId: string,
    attachment: ThreadAttachment,
  ): Promise<ClaudeSessionLifecycle | undefined> {
    const providerThreadId = attachment.providerThreadId;
    if (!providerThreadId) return undefined;
    await retryUnconfirmedSessionStops(
      this.teardownRegistries(),
      threadId,
      true,
    );
    if (this.attachments.get(threadId) !== attachment || attachment.closing) {
      return undefined;
    }
    if (attachment.residentSession) return attachment.residentSession;
    attachment.residentSession = this.createSession(attachment);
    const session = this.startResidentSession(attachment, providerThreadId);
    this.sendThreadIdentity(
      threadId,
      attachment.providerThreadId ?? providerThreadId,
    );
    this.sendSessionReset(threadId);
    return session;
  }

  private async handleThreadStop(
    id: string | number,
    params: ThreadStopParams,
  ): Promise<void> {
    this.stopRequestedThreads.delete(params.threadId);
    const session = this.attachments.get(params.threadId)?.residentSession;

    if (params.intent === "interrupt" && session && !session.closing) {
      session.warnUnstartedSteers();
    }
    if (
      !session ||
      session.closing ||
      (params.intent !== "interrupt" && params.keepSession !== true)
    ) {
      this.io.sendResult(id, await this.closeThreadForStop(params.threadId));
      return;
    }

    const runningTaskIds = session.translator.runningTaskIds(params.threadId);
    if (params.intent === "interrupt" || session.isTurnRunning()) {
      session.sendDeltas(
        session.translator.buildSessionSettlementDeltas(params.threadId, true),
      );
    }

    const startedAt = Date.now();
    if (
      params.keepSession === true &&
      (await session.interruptRunningTurn()) &&
      (await session.stopRunningTasks(runningTaskIds)) &&
      !session.streamEnded
    ) {
      session.resetTurnRecoveryHint();
      session.restoreApprovedPlanPermissionMode();
      this.io.sendResult(id, { ok: true, sessionKept: true });
      return;
    }

    const remainingMs = Math.max(
      500,
      THREAD_STOP_CLOSE_TIMEOUT_MS - (Date.now() - startedAt),
    );
    this.io.sendResult(
      id,
      await this.closeThreadForStop(params.threadId, remainingMs),
    );
  }

  private async closeThreadForStop(
    threadId: string,
    gracefulTimeoutMs?: number,
  ): Promise<ClaudeCodeThreadStopResult> {
    await closeThreadSession(this.teardownRegistries(), {
      graceful: true,
      message: THREAD_STOPPED_MESSAGE,
      threadId,
      ...(gracefulTimeoutMs !== undefined ? { gracefulTimeoutMs } : {}),
    });
    return { ok: true };
  }

  private sendThreadDeltas(
    threadId: string,
    deltas: readonly ThreadDelta[],
  ): void {
    if (deltas.length === 0) return;
    this.io.send({
      jsonrpc: "2.0",
      method: THREAD_DELTA_NOTIFICATION_METHOD,
      params: { deltas: [...deltas], threadId },
    });
  }

  private sendThreadIdentity(threadId: string, providerThreadId: string): void {
    this.io.send({
      jsonrpc: "2.0",
      method: "thread/identity",
      params: { providerThreadId, sessionRestorable: true, threadId },
    });
  }

  private sendSessionReset(threadId: string): void {
    this.sendThreadDeltas(threadId, [
      { kind: "session.reset" },
      {
        attach: "currentOrLast",
        estimated: true,
        kind: "contextWindow",
        used: null,
      },
    ]);
  }
}
