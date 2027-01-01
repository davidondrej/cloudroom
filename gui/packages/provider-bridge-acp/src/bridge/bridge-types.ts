import { reasoningEffortsForLevels } from "@cloudroom/domain";
import type {
  AvailableModel,
  PromptInput,
  ReasoningLevel,
} from "@cloudroom/domain";
import { BRIDGE_NOTIFICATION_METHODS } from "@cloudroom/provider-bridge-protocol";
import type { ThreadDelta } from "@cloudroom/provider-bridge-protocol";
import { isDeepStrictEqual } from "node:util";
import {
  ACP_DEFAULT_MODEL_ID,
  ACP_UPDATE_METHOD,
  type AcpBridgeNativeReasoning,
  type AcpBridgePermissionCli,
  type AcpBridgePermissionEnv,
  type AcpBridgeReasoningCli,
} from "../bridge-protocol.js";
import type { AcpContextEstimate } from "../context-estimate.js";
import type { AcpDeltaTranslator } from "../delta-translation.js";
import type { AcpDialect } from "../dialect.js";
import type { AcpSessionParams } from "../session-params.js";
import type {
  AcpConfigOption,
  AcpPermissionOption,
  AcpSessionModels,
  AcpStopReason,
  AcpUsageUpdate,
} from "../wire.js";
import type {
  AcpAgentConnection,
  AcpAgentRequestResponder,
} from "./agent-connection.js";
import type { CursorMcpApproval } from "./cursor-mcp-approval.js";
import { ACP_NATIVE_REASONING_EFFORTS } from "./model-catalog.js";
import type { AcpWake } from "./wake.js";

export type AcpBridgeRequestId = string | number;

export interface BridgeIoPort {
  sendNotification(method: string, params: Record<string, unknown>): void;
  sendResult(id: AcpBridgeRequestId, result: unknown): void;
  sendError(
    id: AcpBridgeRequestId,
    code: number,
    message: string,
    data?: unknown,
  ): void;
  sendRuntimeRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown>;
  sendThreadDeltas(threadId: string, deltas: readonly ThreadDelta[]): void;
}

export interface AcpSessionPolicy {
  permissionMode: "accept-edits" | "full";
  workspaceWriteRoots: string[];
}

export interface PendingAcpPermission {
  responder: AcpAgentRequestResponder;
  options: AcpPermissionOption[];
}

export interface AcpPendingTurnInput {
  clientRequestId: string;
  input: PromptInput[];
  requestId: AcpBridgeRequestId | null;
}

export type AcpDeferredStartEmitter = (
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
) => void;

export interface AcpTokenTotals {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export interface AcpThreadSession {
  readonly threadId: string;
  readonly generation: number;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly dialect: AcpDialect;
  readonly translator: AcpDeltaTranslator;
  readonly contextEstimate: AcpContextEstimate | undefined;
  readonly connection: AcpAgentConnection;
  readonly wake: AcpWake;
  readonly policy: AcpSessionPolicy;
  readonly pendingPermissions: Set<PendingAcpPermission>;
  readonly pendingToolCalls: Set<AbortController>;
  readonly joinedSteers: Promise<AcpStopReason | undefined>[];
  readonly queuedInputs: AcpPendingTurnInput[];

  construction: AcpSessionParams;
  providerThreadId: string;
  model: string | undefined;
  configOptions: readonly AcpConfigOption[] | undefined;
  models: AcpSessionModels | undefined;
  supportsImageInput: boolean;
  supportsLoadSession: boolean;
  manualRestoreError?: string;
  joinsSteering: boolean;
  pendingInstructions: string | undefined;
  lastExactContextWindow: number | undefined;
  tokenTotals: AcpTokenTotals | undefined;
  cursorMcpApproval: CursorMcpApproval | undefined;

  /** Mirrors the active prompt phase (`turn` / `compaction` / null) including across microtask crash reporting. */
  activePromptKind: "turn" | "compaction" | null;
  turnSettled: Promise<void> | undefined;
  promptRequestPending: boolean;
  promptErrorEmitted: boolean;
  exitReportPending: boolean;
  turnOutput: boolean;
  steerCancelWaiting: boolean;
  cancelRequested: boolean;
  replied: boolean;
  heldReply: { text: string; updates: unknown[] } | "decided" | null;
  lastAgentMessageText: string;
  compactionAgentMessage: string;

  /** Session-loss flags persisted across turns so the next turn triggers recovery. */
  providerStreamClosed: boolean;
  sessionLost: boolean;

  /** Restore-replay tracking while `session/load` or `session/resume` runs. */
  loading: boolean;
  beforeTurnResume: boolean;
  loadingSessionId: string | undefined;
  pendingLoadUsageUpdate: AcpUsageUpdate | undefined;
  deferStartEmit: AcpDeferredStartEmitter | undefined;

  /** Stop idempotency state owned by SessionRegistry.stopSession. */
  stopping: boolean;
  stopPromise: Promise<void> | undefined;
}

export type AcpSessionStartRequest =
  | { kind: "start"; params: AcpSessionParams }
  | {
      kind: "resume";
      params: AcpSessionParams;
      resumeProviderThreadId: string;
      beforeTurn?: true;
      recovery?: {
        reloadOnly: boolean;
        killOnAbort?: boolean;
        stopPreviousTree?: boolean;
      };
    }
  | {
      kind: "fork";
      params: AcpSessionParams;
      sourceProviderThreadId: string;
    };

export function startsWithCommand(input: readonly PromptInput[]): boolean {
  const first = input[0];
  return first?.type === "text" && first.text.startsWith("/");
}

export function emitForSession(
  io: BridgeIoPort,
  session: AcpThreadSession,
  method: string,
  params: Record<string, unknown>,
): void {
  const deltas = session.translator.translateAcpEvent(
    { jsonrpc: "2.0", method, params },
    { threadId: session.threadId },
  );
  io.sendThreadDeltas(session.threadId, deltas);
}

export function emitStoredContextUsage(
  io: BridgeIoPort,
  session: AcpThreadSession,
): boolean {
  if (session.providerThreadId === "") return false;
  const reading = session.dialect.readContextUsage?.({
    sessionId: session.providerThreadId,
    model: session.model,
    env: session.env,
  });
  if (reading === undefined) return false;
  session.lastExactContextWindow = reading.size;
  io.sendThreadDeltas(session.threadId, [
    {
      kind: "contextWindow",
      used: reading.used,
      size: reading.size,
      estimated: reading.estimated,
      ...(reading.snapshot ? { snapshot: reading.snapshot } : {}),
      attach: "open",
    },
  ]);
  return true;
}

export function emitContextEstimate(
  io: BridgeIoPort,
  session: AcpThreadSession,
): void {
  if (emitStoredContextUsage(io, session)) return;
  const estimate = session.contextEstimate;
  if (estimate === undefined) return;
  io.sendThreadDeltas(session.threadId, [
    {
      kind: "contextWindow",
      used: estimate.used(),
      size:
        session.lastExactContextWindow ?? estimate.windowSize(session.model),
      estimated: true,
      attach: "open",
    },
  ]);
}

function readNonNegativeTokenCount(
  record: Record<string, unknown>,
  key: string,
): number {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

/** Emits Antigravity per-turn prompt usage as cumulative token totals. */
export function emitPromptUsage(
  io: BridgeIoPort,
  session: AcpThreadSession,
  result: Record<string, unknown>,
): void {
  if (session.dialect.id !== "antigravity") return;
  const raw = result["usage"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const rec = raw as Record<string, unknown>;
  const totalTokens = readNonNegativeTokenCount(rec, "totalTokens");
  if (totalTokens <= 0) return;

  const cached = readNonNegativeTokenCount(rec, "cachedReadTokens");
  const last: AcpTokenTotals = {
    totalTokens,
    inputTokens: readNonNegativeTokenCount(rec, "inputTokens") + cached,
    cachedInputTokens: cached,
    cacheReadInputTokens: cached,
    cacheWriteInputTokens: readNonNegativeTokenCount(rec, "cachedWriteTokens"),
    outputTokens: readNonNegativeTokenCount(rec, "outputTokens"),
    reasoningOutputTokens: readNonNegativeTokenCount(rec, "thoughtTokens"),
  };
  const prev = session.tokenTotals;
  const total: AcpTokenTotals = prev
    ? {
        totalTokens: prev.totalTokens + last.totalTokens,
        inputTokens: prev.inputTokens + last.inputTokens,
        cachedInputTokens: prev.cachedInputTokens + last.cachedInputTokens,
        cacheReadInputTokens:
          prev.cacheReadInputTokens + last.cacheReadInputTokens,
        cacheWriteInputTokens:
          prev.cacheWriteInputTokens + last.cacheWriteInputTokens,
        outputTokens: prev.outputTokens + last.outputTokens,
        reasoningOutputTokens:
          prev.reasoningOutputTokens + last.reasoningOutputTokens,
      }
    : { ...last };
  session.tokenTotals = total;
  io.sendThreadDeltas(session.threadId, [
    {
      kind: "usage",
      total: { ...total },
      last,
      modelContextWindow: session.lastExactContextWindow ?? null,
    },
  ]);
}

export function matchLimitNoticePrefix(
  dialect: AcpDialect,
  text: string,
): string | null {
  const trimmed = text.replace(/^\s*⚠?\s*/u, "");
  const matches = dialect.limitNotices?.some(
    (prefix) => prefix.startsWith(trimmed) || trimmed.startsWith(prefix),
  );
  if (matches !== true) return null;
  if (dialect.mayBeLimitNotice?.(trimmed, text) === false) return null;
  return trimmed;
}

export function isCompleteLimitNotice(
  dialect: AcpDialect,
  trimmed: string,
): boolean {
  if (
    dialect.limitNotices?.some((prefix) => trimmed.startsWith(prefix)) !== true
  ) {
    return false;
  }
  return (
    dialect.limitError === undefined ||
    dialect.limitError(trimmed) !== undefined
  );
}

/** Reports a blocked rate-limit window until reset so provider-retry waits it out (#3217). */
export function emitLimitReset(
  io: BridgeIoPort,
  session: AcpThreadSession,
  notice: string,
): void {
  const resetsInMs = session.dialect.limitError?.(notice)?.resetsInMs;
  const providerId = session.construction.providerId;
  if (!resetsInMs || providerId === undefined) return;
  io.sendThreadDeltas(session.threadId, [
    {
      kind: "provider.rateLimits",
      rateLimits: {
        providerId,
        status: "blocked",
        kind: "subscription-window",
        windows: [
          {
            providerKey: null,
            label: null,
            status: "blocked",
            resetsAtMs: Date.now() + resetsInMs,
          },
        ],
        reachedReason: null,
        overageStatus: null,
        overageReason: null,
      },
    },
  ]);
}

export function releaseHeldUpdates(
  io: BridgeIoPort,
  session: AcpThreadSession,
  updates: readonly unknown[],
): void {
  for (const update of updates) {
    emitForSession(io, session, ACP_UPDATE_METHOD, {
      threadId: session.threadId,
      update,
    });
  }
}

export function emitSessionError(
  io: BridgeIoPort,
  session: AcpThreadSession,
  message: string,
  httpStatus?: number,
): void {
  for (const controller of session.pendingToolCalls) controller.abort();
  if (session.activePromptKind !== null) {
    emitForSession(io, session, "error", {
      threadId: session.threadId,
      message,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    });
  }
  io.sendNotification(BRIDGE_NOTIFICATION_METHODS.error, {
    threadId: session.threadId,
    ...(session.providerThreadId !== ""
      ? { providerThreadId: session.providerThreadId }
      : {}),
    message,
  });
}

/** Fallback synthetic model when discovery returns no list; carries the agent's model name if known (ADR 0249). */
export function acpDefaultModel(modelName: string | undefined): AvailableModel {
  return {
    id: ACP_DEFAULT_MODEL_ID,
    model: ACP_DEFAULT_MODEL_ID,
    displayName: modelName ?? "Agent default",
    description: "Model selection is managed by the connected ACP agent.",
    supportedReasoningEfforts: ACP_NATIVE_REASONING_EFFORTS,
    defaultReasoningEffort: "medium",
    isDefault: true,
  };
}

function buildReasoningSupportFromHint(
  hint:
    | Pick<AcpBridgeReasoningCli, "supportedLevels" | "defaultLevel">
    | undefined,
):
  | Pick<AvailableModel, "supportedReasoningEfforts" | "defaultReasoningEffort">
  | undefined {
  if (hint === undefined) return undefined;
  const levels = hint.supportedLevels;
  const defaultEffort =
    hint.defaultLevel !== undefined && levels.includes(hint.defaultLevel)
      ? hint.defaultLevel
      : levels.includes("medium")
        ? "medium"
        : levels[0];
  return {
    supportedReasoningEfforts: reasoningEffortsForLevels(levels),
    defaultReasoningEffort: defaultEffort,
  };
}

function hasOnlyDefaultMediumEffort(model: AvailableModel): boolean {
  return (
    model.supportedReasoningEfforts.length === 1 &&
    model.supportedReasoningEfforts[0]?.reasoningEffort === "medium" &&
    model.defaultReasoningEffort === "medium"
  );
}

export function applyConfiguredReasoningToModel(
  model: AvailableModel,
  config: {
    reasoningCli: AcpBridgeReasoningCli | undefined;
    nativeReasoning: AcpBridgeNativeReasoning | undefined;
  },
): AvailableModel {
  if (config.reasoningCli !== undefined) {
    const support = buildReasoningSupportFromHint(config.reasoningCli);
    return support ? { ...model, ...support } : model;
  }
  if (!hasOnlyDefaultMediumEffort(model)) return model;
  const support = buildReasoningSupportFromHint(config.nativeReasoning);
  return support ? { ...model, ...support } : model;
}

export function applyConfiguredReasoningToModels(
  models: readonly AvailableModel[],
  config: {
    reasoningCli: AcpBridgeReasoningCli | undefined;
    nativeReasoning: AcpBridgeNativeReasoning | undefined;
  },
): AvailableModel[] {
  return models.map((model) => applyConfiguredReasoningToModel(model, config));
}

export function resolveHintReasoningValue(args: {
  hint: Pick<AcpBridgeReasoningCli, "supportedLevels" | "levelValues">;
  reasoningLevel: ReasoningLevel;
}): string | undefined {
  const mapped = args.hint.levelValues?.[args.reasoningLevel];
  if (mapped !== undefined) return mapped;
  return args.hint.supportedLevels.includes(args.reasoningLevel)
    ? args.reasoningLevel
    : undefined;
}

export function nativeReasoningToThoughtLevelOption(
  nativeReasoning: AcpBridgeNativeReasoning | undefined,
): AcpConfigOption | undefined {
  if (nativeReasoning === undefined) return undefined;
  const options: { value: string; name: string }[] = [];
  for (const level of nativeReasoning.supportedLevels) {
    const value = resolveHintReasoningValue({
      hint: nativeReasoning,
      reasoningLevel: level,
    });
    if (value !== undefined) {
      options.push({ value, name: value });
    }
  }
  const currentValue =
    nativeReasoning.defaultLevel === undefined
      ? undefined
      : resolveHintReasoningValue({
          hint: nativeReasoning,
          reasoningLevel: nativeReasoning.defaultLevel,
        });
  return {
    id: nativeReasoning.configId,
    category: "thought_level",
    type: "select",
    ...(currentValue !== undefined ? { currentValue } : {}),
    options,
  };
}

export function permissionCliArgsForMode(
  permissionCli: AcpBridgePermissionCli | undefined,
  permissionMode: AcpSessionPolicy["permissionMode"],
): string[] {
  if (permissionCli === undefined) return [];
  return permissionMode === "full"
    ? (permissionCli.full ?? [])
    : (permissionCli.workspaceWrite ?? []);
}

export function permissionEnvForMode(
  permissionEnv: AcpBridgePermissionEnv | undefined,
  permissionMode: AcpSessionPolicy["permissionMode"],
): Record<string, string> {
  return permissionMode === "full"
    ? (permissionEnv?.full ?? {})
    : (permissionEnv?.workspaceWrite ?? {});
}

export function applyPermissionCliArgs(
  agentArgs: readonly string[],
  permissionCli: AcpBridgePermissionCli | undefined,
  permissionMode: AcpSessionPolicy["permissionMode"],
): string[] {
  const extra = permissionCliArgsForMode(permissionCli, permissionMode);
  if (extra.length === 0) return [...agentArgs];
  const insertAt = Math.min(
    permissionCli?.insertAfterArgs ?? 0,
    agentArgs.length,
  );
  return [
    ...agentArgs.slice(0, insertAt),
    ...extra,
    ...agentArgs.slice(insertAt),
  ];
}

function samePermissionLaunchEffects(
  current: AcpSessionParams,
  next: AcpSessionParams,
): boolean {
  return (
    isDeepStrictEqual(
      permissionCliArgsForMode(current.permissionCli, current.permissionMode),
      permissionCliArgsForMode(next.permissionCli, next.permissionMode),
    ) &&
    isDeepStrictEqual(
      permissionEnvForMode(current.permissionEnv, current.permissionMode),
      permissionEnvForMode(next.permissionEnv, next.permissionMode),
    )
  );
}

export function switchesPermissionModeInPlace(
  session: AcpThreadSession,
  next: AcpSessionParams,
): boolean {
  const current = session.construction;
  return (
    next.permissionMode !== current.permissionMode &&
    session.dialect.openSession === undefined &&
    isDeepStrictEqual(
      { ...current, permissionMode: next.permissionMode },
      next,
    ) &&
    samePermissionLaunchEffects(current, next)
  );
}

export function switchesModelInPlace(
  session: AcpThreadSession,
  next: AcpSessionParams,
): boolean {
  const current = session.construction;
  return (
    session.dialect.switchesModelInPlace === true &&
    session.dialect.openSession === undefined &&
    !session.wake.active &&
    next.modelSelection !== undefined &&
    "modelId" in next.modelSelection &&
    isDeepStrictEqual(
      {
        ...current,
        modelSelection: next.modelSelection,
        permissionMode: next.permissionMode,
      },
      next,
    ) &&
    samePermissionLaunchEffects(current, next)
  );
}

export function sessionSystemPrompt(
  dialect: AcpDialect,
  capability: unknown,
  instructions: string | undefined,
): { type: "text"; text: string }[] | undefined {
  const limit = dialect.systemPromptLimit;
  if (
    limit === undefined ||
    capability == null ||
    instructions === undefined ||
    Buffer.byteLength(instructions) > limit
  ) {
    return undefined;
  }
  return [{ type: "text", text: instructions }];
}
