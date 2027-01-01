import { DSH, followModel } from "@cloudroom/domain";
import { BRIDGE_NOTIFICATION_METHODS } from "@cloudroom/provider-bridge-protocol";
import { withoutBridgeRuntimeEnv } from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  ACP_TURN_STARTED_METHOD,
  ACP_UPDATE_METHOD,
  ACP_WARNING_METHOD,
  type AcpBridgeNativeReasoning,
} from "../bridge-protocol.js";
import { createAcpContextEstimate } from "../context-estimate.js";
import { createAcpDeltaTranslator } from "../delta-translation.js";
import { acpJoinsSteering, resolveAcpDialect } from "../dialect.js";
import { prepareDsh } from "../dsh.js";
import type { AcpSessionParams } from "../session-params.js";
import {
  acpConfigStateResultSchema,
  acpSessionForkResultSchema,
  acpSessionNewResultSchema,
  type AcpConfigOption,
  type AcpConfigStateResult,
  type AcpSessionModels,
} from "../wire.js";
import {
  AcpAgentResponseError,
  createAcpAgentConnection,
  requestAcpInitialize,
  type AcpAgentConnection,
} from "./agent-connection.js";
import {
  AcpModelRejectedError,
  AcpStartAbortedError,
  authenticateAcpAgent,
  isAcpAuthRequiredResponse,
  isAcpMethodNotFound,
  throwIfAgentUnreachable,
} from "./bridge-errors.js";
import {
  emitForSession,
  emitSessionError,
  emitStoredContextUsage,
  nativeReasoningToThoughtLevelOption,
  permissionEnvForMode,
  sessionSystemPrompt,
  type AcpDeferredStartEmitter,
  type AcpSessionStartRequest,
  type AcpThreadSession,
  type BridgeIoPort,
} from "./bridge-types.js";
import {
  cancelPendingPermissions,
  handleAgentClientRequest,
  type ClientRequestDeps,
} from "./client-requests.js";
import { approveCursorSessionMcpServer } from "./cursor-mcp-approval.js";
import {
  acpNativeReasoningLevelToValue,
  findAcpModelConfigOption,
  findAcpThoughtLevelConfigOption,
} from "./model-catalog.js";
import type { ModelDiscoveryService } from "./model-discovery.js";
import {
  releaseCursorMcpApproval,
  type SessionRegistry,
} from "./session-registry.js";
import type { DynamicToolSocket } from "./tool-socket.js";
import {
  finishTurn,
  handleAgentNotification,
  retryWhileSessionBusy,
  type TurnRunnerDeps,
} from "./turn-runner.js";
import { createAcpWake } from "./wake.js";

const MODEL_SELECT_ATTEMPTS = 3;
const MODEL_SELECT_RETRY_MS = 1_000;
const REJECTED_SWITCH_RESTORE_TIMEOUT_MS = 15_000;

export interface SessionLifecycleDeps {
  readonly io: BridgeIoPort;
  readonly registry: SessionRegistry;
  readonly discovery: ModelDiscoveryService;
  readonly toolSocket: DynamicToolSocket;
  readonly clientRequestDeps: ClientRequestDeps;
  readonly turnRunnerDeps: TurnRunnerDeps;
}

export interface SelectAcpNativeModelResult {
  model: string | undefined;
  configOptions: readonly AcpConfigOption[] | undefined;
  models: AcpSessionModels | undefined;
}

async function applyNativeReasoningSelection(args: {
  connection: AcpAgentConnection;
  dialectId: string;
  sessionId: string;
  configOptions: readonly AcpConfigOption[] | undefined;
  modelSelection: Extract<
    AcpSessionParams["modelSelection"],
    { modelId: string }
  >;
  nativeReasoning: AcpBridgeNativeReasoning | undefined;
}): Promise<void> {
  const level = args.modelSelection.reasoningLevel;
  if (level === undefined) return;

  const option =
    findAcpThoughtLevelConfigOption(args.configOptions) ??
    nativeReasoningToThoughtLevelOption(args.nativeReasoning);
  if (!option) return;

  const value = acpNativeReasoningLevelToValue(level, option);
  if (value === undefined) return;

  const set = (configId: string, next: string) =>
    args.connection.request({
      method: "session/set_config_option",
      params: { sessionId: args.sessionId, configId, value: next },
      resultSchema: acpConfigStateResultSchema,
    });
  try {
    await set(option.id, value);
  } catch (refused) {
    if (args.dialectId !== "grok") {
      console.error(`ACP reasoning level ${value} was not applied:`, refused);
      return;
    }
    // Grok 5 Beta has Max only at its larger context window. Grok's own name `grok-5-beta-max` sets both.
    // If that fails too, the user sees why, instead of a turn at a lower level.
    await set("model", `${args.modelSelection.modelId}-${value}`).catch(() => {
      throw refused;
    });
  }
}

async function applyNativeServiceTierSelection(args: {
  connection: AcpAgentConnection;
  sessionId: string;
  configOptions: readonly AcpConfigOption[] | undefined;
  modelSelection: Extract<
    AcpSessionParams["modelSelection"],
    { modelId: string }
  >;
}): Promise<void> {
  const tier = args.modelSelection.serviceTier;
  if (tier === undefined) return;

  const fastOption = (args.configOptions ?? []).find(
    (option) => option.id === "fast" && option.type === "select",
  );
  const value = tier === "fast" ? "true" : "false";
  if (!fastOption?.options?.some((entry) => entry.value === value)) return;

  await args.connection.request({
    method: "session/set_config_option",
    params: {
      sessionId: args.sessionId,
      configId: fastOption.id,
      value,
    },
    resultSchema: acpConfigStateResultSchema,
  });
}

export async function selectAcpNativeModel(args: {
  connection: AcpAgentConnection;
  dialectId: string;
  sessionId: string;
  configOptions: readonly AcpConfigOption[] | undefined;
  models: AcpSessionModels | undefined;
  modelSelection: AcpSessionParams["modelSelection"];
  nativeReasoning: AcpBridgeNativeReasoning | undefined;
  signal: AbortSignal;
  unlistedModelConfigId: string | undefined;
  allowUnlistedSetModel?: boolean;
}): Promise<SelectAcpNativeModelResult> {
  let selection = args.modelSelection;
  if (!selection || !("modelId" in selection)) {
    return {
      model:
        findAcpModelConfigOption(args.configOptions)?.currentValue ??
        args.models?.currentModelId,
      configOptions: args.configOptions,
      models: args.models,
    };
  }

  let configOptions = args.configOptions;
  let models = args.models;
  const modelOption = findAcpModelConfigOption(args.configOptions);
  const availableSessionModels = args.models?.availableModels ?? [];
  const offered = modelOption
    ? (modelOption.options ?? []).map((entry) => entry.value)
    : availableSessionModels.map((entry) => entry.modelId);
  // A Local loop can reach agy with a family name before the picker has loaded its models.
  if (
    args.dialectId === "antigravity" &&
    /^[a-z]+$/u.test(selection.modelId) &&
    !offered.includes(selection.modelId)
  ) {
    selection = { ...selection, modelId: followModel(selection.modelId, offered) };
  }
  // Cursor's CLI still lists Auto as "auto", but newer ACP sessions call it "auto-smart".
  if (
    args.dialectId === "cursor" &&
    selection.modelId === "default" &&
    (modelOption?.currentValue ?? models?.currentModelId) !== "default" &&
    !offered.includes("default") &&
    offered.includes("auto-smart")
  ) {
    selection = { ...selection, modelId: "auto-smart" };
  }
  const listedInModels = availableSessionModels.some(
    (entry) => entry.modelId === selection.modelId,
  );
  const unlisted =
    args.unlistedModelConfigId !== undefined &&
    !modelOption &&
    availableSessionModels.length === 0;
  const modelConfigId =
    modelOption?.id ?? (unlisted ? args.unlistedModelConfigId : undefined);

  const needsSwitch =
    (modelOption !== undefined &&
      modelOption.currentValue !== selection.modelId) ||
    (modelOption === undefined &&
      (listedInModels || unlisted || args.allowUnlistedSetModel === true) &&
      args.models?.currentModelId !== selection.modelId);

  if (needsSwitch) {
    const requestSwitch = async (): Promise<AcpConfigStateResult | null> => {
      let configError: unknown;
      if (modelConfigId !== undefined) {
        try {
          return await args.connection.request({
            method: "session/set_config_option",
            params: {
              sessionId: args.sessionId,
              configId: modelConfigId,
              value: selection.modelId,
            },
            resultSchema: z.union([acpConfigStateResultSchema, z.null()]),
          });
        } catch (error) {
          configError = error;
        }
      }
      try {
        return await args.connection.request({
          method: "session/set_model",
          params: { sessionId: args.sessionId, modelId: selection.modelId },
          resultSchema: z.union([acpConfigStateResultSchema, z.null()]),
        });
      } catch (error) {
        // Agents without session/set_model (OpenCode, omp) already reported the real config error (#711).
        throw configError instanceof AcpAgentResponseError &&
          isAcpMethodNotFound(error)
          ? configError
          : error;
      }
    };

    let configState: AcpConfigStateResult | null = null;
    for (let attempt = 1; ; attempt += 1) {
      try {
        configState = await requestSwitch();
        break;
      } catch (reason) {
        if (
          !(reason instanceof AcpAgentResponseError) ||
          isAcpAuthRequiredResponse(reason) ||
          (args.allowUnlistedSetModel === true && isAcpMethodNotFound(reason))
        ) {
          throw reason;
        }
        // Agents like agy can reject a listed model while their model list is still loading (#3036).
        if (
          attempt < MODEL_SELECT_ATTEMPTS &&
          (unlisted || offered.includes(selection.modelId)) &&
          !isAcpMethodNotFound(reason)
        ) {
          await delay(MODEL_SELECT_RETRY_MS, undefined, {
            signal: args.signal,
          }).catch(() => {});
          if (!args.signal.aborted || args.connection.exited) continue;
        }
        const offeredSummary =
          offered.length === 0
            ? "This session offers no models."
            : `This session offers: ${offered.join(", ")}.`;
        throw new AcpModelRejectedError(
          selection.modelId,
          `Model "${selection.modelId}" rejected: ${reason.message.replace(/\.?$/, ".")} ${offeredSummary}`,
          reason,
        );
      }
    }

    configOptions =
      configState?.configOptions ??
      (modelOption && configOptions
        ? configOptions.map((entry) =>
            entry.id === modelOption.id
              ? { ...entry, currentValue: selection.modelId }
              : entry,
          )
        : configOptions);
    if (configState?.models !== undefined) {
      models = configState.models;
    } else if (models !== undefined) {
      models = { ...models, currentModelId: selection.modelId };
    } else if (!modelOption) {
      models = { currentModelId: selection.modelId, availableModels: [] };
    }
  }

  await applyNativeReasoningSelection({
    connection: args.connection,
    dialectId: args.dialectId,
    sessionId: args.sessionId,
    configOptions,
    modelSelection: selection,
    nativeReasoning: args.nativeReasoning,
  });
  await applyNativeServiceTierSelection({
    connection: args.connection,
    sessionId: args.sessionId,
    configOptions,
    modelSelection: selection,
  });

  return {
    model:
      findAcpModelConfigOption(configOptions)?.currentValue ??
      selection.modelId,
    configOptions,
    models,
  };
}

interface DeferredStartNotification {
  method: string;
  params: Record<string, unknown>;
  sessionId: string | undefined;
}

function createConnectedSession(args: {
  deps: SessionLifecycleDeps;
  request: AcpSessionStartRequest;
  generation: number;
  dialect: ReturnType<typeof resolveAcpDialect>;
  translator: ReturnType<typeof createAcpDeltaTranslator>;
  launchArgs: string[];
  childEnv: Record<string, string | undefined>;
  agentLabel: string;
  agentExitAbort: AbortController;
  deferStartEmit: AcpDeferredStartEmitter;
}): AcpThreadSession {
  const {
    deps,
    request,
    generation,
    dialect,
    translator,
    launchArgs,
    childEnv,
    agentLabel,
    agentExitAbort,
    deferStartEmit,
  } = args;
  const { io, registry, clientRequestDeps, turnRunnerDeps } = deps;
  const params = request.params;
  const threadId = params.threadId;

  let session!: AcpThreadSession;
  const connection = createAcpAgentConnection({
    command: params.agent.command,
    args: launchArgs,
    cwd: params.cwd,
    env: childEnv,
    recordThreadId: threadId,
    onNotification: (method, notificationParams) =>
      handleAgentNotification(
        turnRunnerDeps,
        session,
        method,
        notificationParams,
      ),
    onRequest: (method, requestParams, responder) =>
      handleAgentClientRequest(
        clientRequestDeps,
        session,
        method,
        requestParams,
        responder,
      ),
    onExit: (info) => {
      agentExitAbort.abort();
      const wasCurrent = registry.isCurrentSession(session);
      const hadPendingPrompt = session.promptRequestPending;
      cancelPendingPermissions(session);
      // During startup (`providerThreadId === ""`), startAgentSession's catch owns slot cleanup and recovery fallback.
      if (!session.stopping && session.providerThreadId !== "") {
        registry.removeOnExit(session);
      }
      if (!wasCurrent || session.stopping || session.providerThreadId === "") {
        return;
      }
      void releaseCursorMcpApproval(session);
      const reportExit = (): void => {
        session.exitReportPending = false;
        if (session.stopping) return;
        const backgroundDeltas = session.translator.closeBackgroundCommands(
          session.threadId,
          "failed",
        );
        if (backgroundDeltas.length > 0) {
          io.sendThreadDeltas(session.threadId, backgroundDeltas);
        }
        if (session.promptErrorEmitted) return;
        emitSessionError(
          io,
          session,
          `ACP agent "${agentLabel}" exited unexpectedly` +
            `${info.code !== null ? ` (code ${info.code})` : ""}` +
            `${info.stderrTail ? `: ${info.stderrTail}` : ""}`,
        );
        session.activePromptKind = null;
        session.wake.disarm();
      };
      if (hadPendingPrompt) {
        // Allow an already-delivered JSON-RPC error response one microtask to settle first.
        session.exitReportPending = true;
        queueMicrotask(reportExit);
      } else {
        reportExit();
      }
    },
  });

  const combinedInstructions =
    [params.instructions, dialect.workspaceInstructions?.(params.cwd)]
      .filter(Boolean)
      .join("\n\n") || undefined;

  session = {
    threadId,
    generation,
    cwd: params.cwd,
    env: childEnv,
    dialect,
    translator,
    contextEstimate:
      dialect.contextEstimate === undefined
        ? undefined
        : createAcpContextEstimate(dialect.contextEstimate),
    connection,
    wake: createAcpWake({
      // Only open an agent-started turn when the slot is genuinely idle (never during an in-place switch).
      isIdle: () => registry.getPhaseKind(threadId, generation) === "idle",
      isHeld: () =>
        session.pendingPermissions.size > 0 ||
        session.pendingToolCalls.size > 0,
      isNotice: dialect.isNotice,
      openTurn: () => {
        if (registry.getPhaseKind(threadId, generation) !== "idle") return;
        session.activePromptKind = "turn";
        session.promptErrorEmitted = false;
        registry.setPromptPhase(threadId, generation, "turn");
        emitForSession(io, session, ACP_TURN_STARTED_METHOD, { threadId });
      },
      closeTurn: () => finishTurn(turnRunnerDeps, session, "end_turn"),
    }),
    policy: {
      permissionMode: params.permissionMode,
      workspaceWriteRoots: params.workspaceWriteRoots,
    },
    pendingPermissions: new Set(),
    pendingToolCalls: new Set(),
    joinedSteers: [],
    queuedInputs: [],
    construction: params,
    providerThreadId: "",
    model: undefined,
    configOptions: undefined,
    models: undefined,
    supportsImageInput: false,
    supportsLoadSession: false,
    joinsSteering: false,
    pendingInstructions: combinedInstructions,
    lastExactContextWindow: undefined,
    tokenTotals: undefined,
    cursorMcpApproval: undefined,
    activePromptKind: null,
    turnSettled: undefined,
    promptRequestPending: false,
    promptErrorEmitted: false,
    exitReportPending: false,
    turnOutput: false,
    steerCancelWaiting: false,
    cancelRequested: false,
    // A fork carries prior history even though replay arrives before its session id (#3107).
    replied: request.kind === "fork",
    heldReply: null,
    lastAgentMessageText: "",
    compactionAgentMessage: "",
    providerStreamClosed: false,
    sessionLost: false,
    loading: false,
    beforeTurnResume: request.kind === "resume" && request.beforeTurn === true,
    loadingSessionId: undefined,
    pendingLoadUsageUpdate: undefined,
    deferStartEmit,
    stopping: false,
    stopPromise: undefined,
  };
  return session;
}

async function openOrRestoreProviderSession(args: {
  deps: SessionLifecycleDeps;
  request: AcpSessionStartRequest;
  session: AcpThreadSession;
  agentLabel: string;
  mcpServers: Awaited<ReturnType<DynamicToolSocket["buildSessionMcpServers"]>>;
  sessionCapabilities:
    | {
        fork?: unknown;
        resume?: unknown;
        systemPrompt?: unknown;
      }
    | undefined;
  startSignal: AbortSignal;
  deferStartEmit: AcpDeferredStartEmitter;
}): Promise<{
  sessionId: string;
  loadedExisting: boolean;
  emittedLoadUsage: boolean;
}> {
  const {
    deps,
    request,
    session,
    agentLabel,
    mcpServers,
    sessionCapabilities,
    startSignal,
    deferStartEmit,
  } = args;
  const params = request.params;
  const threadId = params.threadId;
  const dialect = session.dialect;
  const connection = session.connection;
  const recovery = request.kind === "resume" ? request.recovery : undefined;

  const requireRestore = request.kind === "resume" && params.providerId === DSH.providerId;
  let sessionId: string | undefined;
  let loadedConfigOptions: readonly AcpConfigOption[] | undefined;
  let loadedModels: AcpSessionModels | undefined;
  const customOpenSession =
    request.kind === "fork" ? undefined : dialect.openSession;

  if (customOpenSession) {
    const selection = params.modelSelection;
    const openBase = {
      command: params.agent.command,
      env: session.env,
      cwd: params.cwd,
      fullAccess: params.permissionMode === "full",
      ...(selection && "modelId" in selection
        ? {
            model: selection.modelId,
            reasoningLevel: selection.reasoningLevel,
          }
        : {}),
    };
    const openWithResume = async (resumeId?: string) => {
      const openedId = await customOpenSession({
        ...openBase,
        ...(resumeId === undefined ? {} : { resumeId }),
      });
      const state = await connection.request({
        method: "session/resume",
        params: { sessionId: openedId, cwd: params.cwd, mcpServers },
        resultSchema: z.union([acpConfigStateResultSchema, z.null()]),
      });
      return { id: openedId, state };
    };

    let opened: Awaited<ReturnType<typeof openWithResume>> | undefined;
    if (request.kind === "resume") {
      try {
        opened = await openWithResume(request.resumeProviderThreadId);
      } catch (error) {
        if (recovery?.reloadOnly) throw error;
        console.error(
          `ACP session restore failed for ${request.resumeProviderThreadId}; starting a new session:`,
          error,
        );
        deferStartEmit(ACP_WARNING_METHOD, {
          threadId,
          summary: `${agentLabel} could not restore the previous session; continuing in a fresh session without in-agent history.`,
        });
      }
    }
    opened ??= await openWithResume();
    sessionId = opened.id;
    loadedConfigOptions = opened.state?.configOptions;
    loadedModels = opened.state?.models;
  } else if (request.kind === "fork") {
    const forked = await connection.request({
      method: "session/fork",
      params: {
        sessionId: request.sourceProviderThreadId,
        cwd: params.cwd,
        mcpServers,
      },
      resultSchema: acpSessionForkResultSchema,
    });
    if (
      forked.sessionId === request.sourceProviderThreadId ||
      deps.registry.hasActiveProviderThreadId(forked.sessionId)
    ) {
      throw new Error(
        `ACP agent "${agentLabel}" returned an active session ID for session/fork.`,
      );
    }
    sessionId = forked.sessionId;
    loadedConfigOptions = forked.configOptions;
    loadedModels = forked.models;
  } else if (request.kind === "resume" && session.supportsLoadSession) {
    const manualRestoreError = dialect.prepareRestore?.(
      request.resumeProviderThreadId,
      params.cwd,
      session.env,
    );
    session.loading = true;
    session.loadingSessionId = request.resumeProviderThreadId;
    session.pendingLoadUsageUpdate = undefined;
    try {
      const restoreMethod =
        dialect.resumeSession === true && sessionCapabilities?.resume != null
          ? "session/resume"
          : "session/load";
      const state = await retryWhileSessionBusy(dialect, () =>
        connection.request({
          method: restoreMethod,
          params: {
            sessionId: request.resumeProviderThreadId,
            cwd: params.cwd,
            mcpServers,
          },
          resultSchema: z.union([acpConfigStateResultSchema, z.null()]),
        }),
      );
      loadedConfigOptions = state?.configOptions;
      loadedModels = state?.models;
      sessionId = request.resumeProviderThreadId;
      if (manualRestoreError) session.manualRestoreError = manualRestoreError;
    } catch (error) {
      if (requireRestore) {
        // Only a definitive refusal before any prompt was sent can restart with the transcript.
        if (error instanceof AcpAgentResponseError && error.code === -32602 &&
            /session (?:cwd does not match|is not resumable):/.test(error.message)) {
          throw new Error(DSH.missingSession, { cause: error });
        }
        throw error;
      }
      if (session.beforeTurnResume) {
        throwIfAgentUnreachable(dialect, error);
      }
      const blocked = dialect.restoreError?.(String(error));
      if (blocked) throw new Error(blocked, { cause: error });
      console.error(
        `ACP session restore failed for ${request.resumeProviderThreadId}; starting a new session:`,
        error,
      );
      sessionId = undefined;
      session.loading = false;
      session.loadingSessionId = undefined;
      session.pendingLoadUsageUpdate = undefined;
    }
  }

  if (sessionId === undefined && (requireRestore || recovery?.reloadOnly)) {
    throw new Error(`ACP agent "${agentLabel}" could not reload the session`);
  }

  if (sessionId === undefined) {
    session.loading = false;
    session.loadingSessionId = undefined;
    session.pendingLoadUsageUpdate = undefined;
    session.replied = false;

    const systemPrompt = sessionSystemPrompt(
      dialect,
      sessionCapabilities?.systemPrompt,
      session.pendingInstructions,
    );
    const created = await connection
      .request({
        method: "session/new",
        params: {
          cwd: params.cwd,
          mcpServers,
          ...(systemPrompt === undefined ? {} : { systemPrompt }),
        },
        resultSchema: acpSessionNewResultSchema,
      })
      .catch((error: unknown) => {
        // Fresh thread start sent no user message yet, so the daemon retries transient outages (#3282).
        if (request.kind === "start") throwIfAgentUnreachable(dialect, error);
        throw error;
      });

    if (systemPrompt !== undefined) {
      session.pendingInstructions = undefined;
    }
    sessionId = created.sessionId;
    session.contextEstimate?.reset();
    const selected = await selectAcpNativeModel({
      connection,
      dialectId: dialect.id,
      sessionId,
      configOptions: created.configOptions,
      models: created.models,
      modelSelection: params.modelSelection,
      nativeReasoning: params.nativeReasoning,
      signal: startSignal,
      unlistedModelConfigId: dialect.unlistedModelConfigId,
    });
    session.model = selected.model;
    session.configOptions = selected.configOptions;
    session.models = selected.models;
    if (request.kind === "resume") {
      deferStartEmit(ACP_WARNING_METHOD, {
        threadId,
        summary: `${agentLabel} could not restore the previous session; continuing in a fresh session without in-agent history.`,
      });
    }
    return { sessionId, loadedExisting: false, emittedLoadUsage: false };
  }

  const selected = await selectAcpNativeModel({
    connection,
    dialectId: dialect.id,
    sessionId,
    configOptions: loadedConfigOptions,
    models: loadedModels,
    modelSelection: params.modelSelection,
    nativeReasoning: params.nativeReasoning,
    signal: startSignal,
    unlistedModelConfigId: undefined,
  });
  session.model = selected.model;
  session.configOptions = selected.configOptions;
  session.models = selected.models;

  const loadUsage = session.pendingLoadUsageUpdate;
  session.loading = false;
  session.loadingSessionId = undefined;
  session.pendingLoadUsageUpdate = undefined;
  let emittedLoadUsage = false;
  if (loadUsage) {
    emittedLoadUsage = true;
    session.lastExactContextWindow = loadUsage.size;
    deferStartEmit(ACP_UPDATE_METHOD, { threadId, update: loadUsage });
  }
  return { sessionId, loadedExisting: true, emittedLoadUsage };
}

function publishStartedSession(args: {
  io: BridgeIoPort;
  session: AcpThreadSession;
  sessionId: string;
  deferredEmits: DeferredStartNotification[];
  loadedExisting: boolean;
  emittedLoadUsage: boolean;
}): void {
  const {
    io,
    session,
    sessionId,
    deferredEmits,
    loadedExisting,
    emittedLoadUsage,
  } = args;
  // Preserve strict startup order: threadIdentity -> session.reset -> filtered deferred emits -> stored usage.
  io.sendNotification(BRIDGE_NOTIFICATION_METHODS.threadIdentity, {
    threadId: session.threadId,
    providerThreadId: sessionId,
    sessionRestorable: session.supportsLoadSession,
  });
  io.sendThreadDeltas(session.threadId, [{ kind: "session.reset" }]);
  session.deferStartEmit = undefined;
  for (const deferred of deferredEmits) {
    if (deferred.sessionId !== undefined && deferred.sessionId !== sessionId) {
      continue;
    }
    emitForSession(io, session, deferred.method, deferred.params);
  }
  deferredEmits.length = 0;
  if (loadedExisting && !emittedLoadUsage) {
    emitStoredContextUsage(io, session);
  }
}

export async function startAgentSession(
  deps: SessionLifecycleDeps,
  request: AcpSessionStartRequest,
  internal?: {
    existingClaim?: ReturnType<SessionRegistry["beginStart"]>;
    fallbackOnFailure?: AcpThreadSession;
  },
): Promise<AcpThreadSession> {
  const { io, registry, discovery, toolSocket } = deps;
  const params = request.params;
  const threadId = params.threadId;
  const recovery = request.kind === "resume" ? request.recovery : undefined;

  const claim =
    internal?.existingClaim ??
    registry.beginStart(threadId, {
      beforeTurnResume:
        request.kind === "resume" && request.beforeTurn === true,
      killOnStopRequested: recovery?.killOnAbort === true,
      stopPreviousTree: recovery?.stopPreviousTree === true,
    });

  const dialect = resolveAcpDialect({
    ...(params.dialectId === undefined ? {} : { dialectId: params.dialectId }),
    command: params.agent.command,
  });
  const translator = createAcpDeltaTranslator({ cwd: params.cwd, dialect });
  translator.configureInjectedTools(
    (params.dynamicTools ?? []).map((tool) => ({
      name: tool.name,
      ...(tool.presentation === undefined
        ? {}
        : { presentation: tool.presentation }),
    })),
  );

  const deferredEmits: DeferredStartNotification[] = [];
  const deferStartEmit: AcpDeferredStartEmitter = (
    method,
    notificationParams,
    sessionId,
  ) => {
    deferredEmits.push({ method, params: notificationParams, sessionId });
  };

  const agentLabel = [params.agent.command, ...params.agent.args].join(" ");
  let session: AcpThreadSession | undefined;

  const checkStillCurrent = (): void => {
    if (claim.abort.signal.aborted && recovery !== undefined) {
      throw new AcpStartAbortedError("Stopped before the agent restarted");
    }
    if (
      claim.abort.signal.aborted ||
      !registry.isCurrent(threadId, claim.generation)
    ) {
      throw new Error(
        `ACP session for thread "${threadId}" was released during construction`,
      );
    }
  };

  const onKillAbort = (): void => {
    if (recovery?.killOnAbort && session) {
      session.stopping = true;
      void session.connection.kill();
    }
  };
  claim.abort.signal.addEventListener("abort", onKillAbort, { once: true });
  let clearDshOverlay: (() => void) | undefined;

  try {
    await claim.waitForPrevious();
    checkStillCurrent();

    const launch = await discovery.resolveAgentLaunchArgs(params);
    checkStillCurrent();
    if (launch.warning) {
      deferStartEmit(ACP_WARNING_METHOD, { threadId, summary: launch.warning });
    }

    const childEnv = {
      ...withoutBridgeRuntimeEnv(process.env),
      ...params.envVars,
      ...permissionEnvForMode(params.permissionEnv, params.permissionMode),
    };
    if (params.providerId === DSH.providerId) {
      const selection = params.modelSelection;
      const model = selection && "modelId" in selection ? selection.modelId : undefined;
      clearDshOverlay = prepareDsh(childEnv, launch.args, model, request.kind === "resume");
    }
    await dialect.prepareLaunch?.(params.agent.command, childEnv);
    checkStillCurrent();

    const agentExitAbort = new AbortController();
    const startSignal =
      recovery !== undefined
        ? AbortSignal.any([agentExitAbort.signal, claim.abort.signal])
        : agentExitAbort.signal;

    const liveSession = createConnectedSession({
      deps,
      request,
      generation: claim.generation,
      dialect,
      translator,
      launchArgs: launch.args,
      childEnv,
      agentLabel,
      agentExitAbort,
      deferStartEmit,
    });
    session = liveSession;

    if (!registry.attachSession(threadId, claim.generation, liveSession)) {
      checkStillCurrent();
      throw new Error(
        `ACP session for thread "${threadId}" was released during construction`,
      );
    }

    const initializeResult = await requestAcpInitialize(
      liveSession.connection,
      {
        parameterizedModelPicker: params.parameterizedModelPicker,
        fsAccess: true,
      },
    );
    await authenticateAcpAgent({
      connection: liveSession.connection,
      env: childEnv,
      initializeResult,
    });

    liveSession.supportsImageInput =
      initializeResult.agentCapabilities?.promptCapabilities?.image ?? false;
    liveSession.supportsLoadSession =
      initializeResult.agentCapabilities?.loadSession === true ||
      (dialect.resumeSession === true &&
        initializeResult.agentCapabilities?.sessionCapabilities?.["resume"] != null);
    const supportsFork =
      initializeResult.agentCapabilities?.sessionCapabilities?.fork != null;
    if (request.kind === "fork" && !supportsFork) {
      throw new Error(
        `ACP agent "${agentLabel}" does not advertise session/fork support.`,
      );
    }
    liveSession.joinsSteering = acpJoinsSteering(
      dialect,
      initializeResult.agentCapabilities,
    );

    const mcpServers =
      dialect.sessionMcpServers === false
        ? []
        : await toolSocket.buildSessionMcpServers(params, claim.generation);
    const primaryMcpServer = mcpServers[0];
    if (primaryMcpServer) {
      liveSession.cursorMcpApproval = await approveCursorSessionMcpServer({
        agentCommand: params.agent.command,
        config: primaryMcpServer,
        cwd: params.cwd,
        env: childEnv,
      });
      if (liveSession.cursorMcpApproval?.installedByBb) {
        process.stderr.write(
          `acp bridge: installed Cursor session MCP approval for thread "${threadId}"\n`,
        );
      }
    }

    const { sessionId, loadedExisting, emittedLoadUsage } =
      await openOrRestoreProviderSession({
        deps,
        request,
        session: liveSession,
        agentLabel,
        mcpServers,
        sessionCapabilities:
          initializeResult.agentCapabilities?.sessionCapabilities,
        startSignal,
        deferStartEmit,
      });

    liveSession.providerThreadId = sessionId;
    if (!registry.markReady(threadId, claim.generation, liveSession)) {
      checkStillCurrent();
      throw new Error(
        `ACP session for thread "${threadId}" was released during construction`,
      );
    }

    publishStartedSession({
      io,
      session: liveSession,
      sessionId,
      deferredEmits,
      loadedExisting,
      emittedLoadUsage,
    });
    return liveSession;
  } catch (error) {
    const stillCurrentBeforeCleanup = registry.isCurrent(
      threadId,
      claim.generation,
    );
    await registry.cleanupFailedStart(threadId, claim.generation, session);
    if (
      internal?.fallbackOnFailure &&
      stillCurrentBeforeCleanup &&
      !claim.abort.signal.aborted
    ) {
      registry.restoreFailedRecovery(internal.fallbackOnFailure);
    }
    if (claim.abort.signal.aborted && recovery !== undefined) {
      throw new AcpStartAbortedError("Stopped before the agent restarted");
    }
    const rewritten =
      error instanceof Error
        ? dialect.startError?.(error.message, params.agent.command)
        : undefined;
    if (rewritten === undefined) throw error;
    // Keep AcpModelRejectedError type intact so mid-thread switch failures restore the previous session (#2822).
    throw error instanceof AcpModelRejectedError
      ? new AcpModelRejectedError(error.rejectedModelId, rewritten, error)
      : new Error(rewritten);
  } finally {
    claim.abort.signal.removeEventListener("abort", onKillAbort);
    clearDshOverlay?.();
  }
}

export async function recoverSession(
  deps: SessionLifecycleDeps,
  previous: AcpThreadSession,
  params: AcpSessionParams,
): Promise<AcpThreadSession | string> {
  try {
    return await startAgentSession(
      deps,
      {
        kind: "resume",
        params,
        resumeProviderThreadId: previous.providerThreadId,
        recovery: {
          reloadOnly: previous.providerStreamClosed,
          stopPreviousTree: true,
        },
      },
      { fallbackOnFailure: previous },
    );
  } catch (error) {
    if (error instanceof AcpStartAbortedError) {
      return "Stopped before the agent restarted; your message was not sent.";
    }
    console.error("ACP session recovery failed:", error);
    return previous.providerStreamClosed
      ? "The agent lost its connection and could not reload this conversation. Your message was not sent; send it again to retry."
      : "The agent lost this session and could not restart. Your message was not sent; send it again to retry.";
  }
}

export function scheduleRejectedSwitchRestore(
  deps: SessionLifecycleDeps,
  args: {
    threadId: string;
    previousProviderThreadId: string;
    previousConstruction: AcpSessionParams;
  },
): void {
  const { threadId, previousProviderThreadId, previousConstruction } = args;
  const claim = deps.registry.beginStart(threadId, {
    killOnStopRequested: true,
  });

  const timeout = setTimeout(() => {
    claim.abort.abort();
  }, REJECTED_SWITCH_RESTORE_TIMEOUT_MS);
  timeout.unref?.();

  const work = (async () => {
    try {
      await startAgentSession(
        deps,
        {
          kind: "resume",
          params: previousConstruction,
          resumeProviderThreadId: previousProviderThreadId,
          recovery: {
            reloadOnly: true,
            killOnAbort: true,
          },
        },
        { existingClaim: claim },
      );
    } catch (error) {
      if (
        !(error instanceof AcpStartAbortedError) &&
        !claim.abort.signal.aborted
      ) {
        console.error(
          `ACP background restore after rejected model switch failed for ${threadId}:`,
          error,
        );
      }
    } finally {
      clearTimeout(timeout);
    }
  })();

  deps.registry.setBackgroundRestore(threadId, claim.generation, work);
}
