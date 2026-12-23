import {
  experimental_COMPACTION_PRESENTATION as COMPACTION_PRESENTATION,
  type ThreadDelta,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { buildClaudeProviderErrorInfo } from "../error-info.js";
import {
  claudeApiRetryMessageSchema,
  claudeCompactBoundarySystemMessageSchema,
  claudeModelFallbackSystemMessageSchema,
  claudeModelRefusalNoFallbackSystemMessageSchema,
  claudePermissionDeniedSystemMessageSchema,
  claudeStatusSystemMessageSchema,
  claudeSystemMessageSchema,
} from "../schemas.js";
import { translateClaudeTaskMessage } from "../task-translation.js";
import {
  applyTurnMirror,
  isDuplicateModelFallback,
  isTurnStartSuppressed,
  noTurnFallbackFor,
  rememberModelFallback,
  unexpectedSdkEventDeltas,
  type ClaudeDeltaTranslationContext,
  type ClaudeThreadDialectState,
} from "./state.js";

type SystemSubtypeHandler = (
  state: ClaudeThreadDialectState,
  event: unknown,
  context: ClaudeDeltaTranslationContext | undefined,
) => ThreadDelta[];

function translateApiRetry(
  state: ClaudeThreadDialectState,
  event: unknown,
): ThreadDelta[] {
  const parsed = claudeApiRetryMessageSchema.safeParse(event);
  if (!parsed.success) return [];
  const msg = parsed.data;
  const httpTag = msg.error_status !== null ? ` HTTP ${msg.error_status}` : "";
  const errorInfo = buildClaudeProviderErrorInfo({
    code: msg.error,
    httpStatusCode: msg.error_status,
  });
  const baseDelta: ThreadDelta = {
    kind: "provider.error",
    message: "Provider error",
    detail: `Claude Code API retry ${msg.attempt}/${msg.max_retries} after ${msg.retry_delay_ms}ms:${httpTag} ${msg.error}`,
    willRetry: true,
    ...(errorInfo !== null ? { errorInfo } : {}),
  };
  return isTurnStartSuppressed(state)
    ? [{ ...baseDelta, threadScoped: true }]
    : applyTurnMirror(state, [{ kind: "turn.open" }, baseDelta]);
}

function translateStatusChange(
  state: ClaudeThreadDialectState,
  event: unknown,
): ThreadDelta[] {
  const parsed = claudeStatusSystemMessageSchema.safeParse(event);
  if (!parsed.success) return [];

  if (parsed.data.status === "compacting") {
    if (isTurnStartSuppressed(state)) return [];
    const opened = applyTurnMirror(state, [
      { kind: "turn.open" },
      {
        kind: "item.open",
        key: { channel: "compaction" },
        item: { type: "compaction" },
        presentation: COMPACTION_PRESENTATION,
      },
    ]);
    state.openCompaction = { segment: state.mirror.segment };
    return opened;
  }

  const prevCompaction = state.openCompaction;
  state.openCompaction = undefined;
  const sameSegment =
    prevCompaction !== undefined &&
    state.mirror.turnOpen &&
    prevCompaction.segment === state.mirror.segment;
  if (!sameSegment) return [];
  return [
    {
      kind: "item.close",
      key: { channel: "compaction" },
      status: "completed",
      item: { type: "compaction" },
      presentation: COMPACTION_PRESENTATION,
    },
  ];
}

function translateCompactBoundary(
  _state: ClaudeThreadDialectState,
  event: unknown,
  context: ClaudeDeltaTranslationContext | undefined,
): ThreadDelta[] {
  if (!claudeCompactBoundarySystemMessageSchema.safeParse(event).success) {
    return [];
  }
  return [
    {
      kind: "context.compacted",
      noTurnFallback: noTurnFallbackFor(event, context),
    },
  ];
}

function translateRefusalNoFallback(
  _state: ClaudeThreadDialectState,
  event: unknown,
): ThreadDelta[] {
  const parsed =
    claudeModelRefusalNoFallbackSystemMessageSchema.safeParse(event);
  if (!parsed.success) return [];
  return [
    {
      kind: "provider.warning",
      summary: "Model refused the request",
      details:
        parsed.data.content ??
        "The selected model refused the request and no fallback model was available.",
      vouchedTurn: true,
    },
  ];
}

function translatePermissionDenied(
  _state: ClaudeThreadDialectState,
  event: unknown,
): ThreadDelta[] {
  const parsed = claudePermissionDeniedSystemMessageSchema.safeParse(event);
  if (!parsed.success) return [];
  const { decision_reason, decision_reason_type, message, tool_name } =
    parsed.data;
  const coreDetail = decision_reason ?? message;
  return [
    {
      kind: "provider.warning",
      summary: `${tool_name} was denied automatically`,
      details: decision_reason_type
        ? `${coreDetail} (${decision_reason_type})`
        : coreDetail,
      vouchedTurn: true,
    },
  ];
}

function translateModelFallback(
  state: ClaudeThreadDialectState,
  event: unknown,
): ThreadDelta[] {
  const parsed = claudeModelFallbackSystemMessageSchema.safeParse(event);
  if (!parsed.success) return [];
  const { content, fallback_model, original_model, subtype } = parsed.data;
  const transition = {
    originalModel: original_model,
    fallbackModel: fallback_model,
  };
  if (isDuplicateModelFallback(state, transition)) return [];
  rememberModelFallback(state, transition);
  return [
    {
      kind: "provider.modelFallback",
      originalModel: transition.originalModel,
      fallbackModel: transition.fallbackModel,
      reason: subtype === "model_refusal_fallback" ? "refusal" : "provider",
      message:
        content ?? `Switched from ${original_model} to ${fallback_model}.`,
    },
  ];
}

const SYSTEM_SUBTYPE_HANDLERS = new Map<string, SystemSubtypeHandler>([
  ["api_retry", translateApiRetry],
  ["compact_boundary", translateCompactBoundary],
  ["model_fallback", translateModelFallback],
  ["model_refusal_fallback", translateModelFallback],
  ["model_refusal_no_fallback", translateRefusalNoFallback],
  ["permission_denied", translatePermissionDenied],
  ["status", translateStatusChange],
]);

export function translateSystemMessage(
  state: ClaudeThreadDialectState,
  event: unknown,
  context: ClaudeDeltaTranslationContext | undefined,
): ThreadDelta[] {
  const envelope = claudeSystemMessageSchema.safeParse(event);
  if (!envelope.success) return unexpectedSdkEventDeltas(event, context);

  const subtype =
    typeof envelope.data.subtype === "string"
      ? envelope.data.subtype
      : undefined;
  const handler =
    subtype !== undefined ? SYSTEM_SUBTYPE_HANDLERS.get(subtype) : undefined;
  if (handler !== undefined) {
    return handler(state, event, context);
  }

  const taskDeltas = translateClaudeTaskMessage({
    event,
    tasks: state.tasksById,
    turnStartSuppressed: isTurnStartSuppressed(state),
    hasForwardedToolUse: (id) => state.forwardedToolUseIds.has(id),
  });
  return taskDeltas !== null ? applyTurnMirror(state, taskDeltas) : [];
}
