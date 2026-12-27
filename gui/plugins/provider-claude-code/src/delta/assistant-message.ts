import {
  toOptionalRecord,
  type ThreadDelta,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { requiresUsageCredits } from "../error-info.js";
import {
  claudeAssistantMessageSchema,
  type ClaudeAssistantMessage,
} from "../schemas.js";
import {
  extractAssistantText,
  extractClaudeRequestContextTokens,
  extractThinkingBlocks,
  extractToolUses,
  inferClaudeContextWindowFromUsage,
} from "../sdk-extraction.js";
import { hasCompletionBlockingClaudeTasks } from "../task-translation.js";
import { classifyClaudeToolUse } from "../tool-classification.js";
import {
  ASSISTANT_STREAM_KEY,
  applyTurnMirror,
  isDuplicateModelFallback,
  isTurnStartSuppressed,
  planStepsSnapshotDelta,
  rememberModelFallback,
  thinkingStreamChannel,
  unexpectedSdkEventDeltas,
  type ClaudeDeltaTranslationContext,
  type ClaudeModelFallbackTransition,
  type ClaudeThreadDialectState,
  type ClaudeTranslatorConfig,
} from "./state.js";

const ZERO_USAGE_FIELDS = [
  "input_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
  "output_tokens",
] as const;

function isNoResponseSynthetic(message: ClaudeAssistantMessage): boolean {
  const envelope = toOptionalRecord(message);
  if (
    envelope?.error !== undefined ||
    envelope?.isApiErrorMessage === true ||
    envelope?.apiErrorStatus !== undefined
  ) {
    return false;
  }
  const inner = toOptionalRecord(message.message);
  const usage = toOptionalRecord(inner?.usage);
  return (
    inner?.model === "<synthetic>" &&
    inner.role === "assistant" &&
    inner.stop_reason === "stop_sequence" &&
    inner.stop_sequence === "" &&
    usage !== undefined &&
    ZERO_USAGE_FIELDS.every((field) => usage[field] === 0) &&
    extractAssistantText(message) === "No response requested."
  );
}

function readFallbackOnlyTransition(
  message: ClaudeAssistantMessage,
): ClaudeModelFallbackTransition | null {
  const content = toOptionalRecord(message.message)?.content;
  if (
    !Array.isArray(content) ||
    content.length === 0 ||
    !content.every((block) => toOptionalRecord(block)?.type === "fallback")
  ) {
    return null;
  }
  const first = toOptionalRecord(content[0]);
  const originalModel = toOptionalRecord(first?.from)?.model;
  const fallbackModel = toOptionalRecord(first?.to)?.model;
  if (
    typeof originalModel !== "string" ||
    !originalModel ||
    typeof fallbackModel !== "string" ||
    !fallbackModel
  ) {
    return null;
  }
  return { originalModel, fallbackModel };
}

function recordAssistantError(
  state: ClaudeThreadDialectState,
  message: ClaudeAssistantMessage,
): void {
  if (message.error === undefined) return;
  const mayNeedCredits =
    message.error === "rate_limit" || message.error === "billing_error";
  const text =
    mayNeedCredits && !message.isReplay ? extractAssistantText(message) : null;
  state.assistantError =
    text && requiresUsageCredits(text)
      ? { code: message.error, creditError: text }
      : { code: message.error };
}

function emitRequestContextDelta(
  state: ClaudeThreadDialectState,
  message: ClaudeAssistantMessage,
): ThreadDelta | null {
  const used = extractClaudeRequestContextTokens(message);
  if (used === null) return null;
  state.latestRequestContextTokens = used;
  const size = inferClaudeContextWindowFromUsage(
    state.selectedModelContextWindow,
    used,
  );
  if (size !== null) state.selectedModelContextWindow = size;
  return {
    kind: "contextWindow",
    used,
    size,
    estimated: true,
    attach: "open",
  };
}

function buildThinkingCloseDeltas(
  state: ClaudeThreadDialectState,
  message: ClaudeAssistantMessage,
  parentRef: string | undefined,
): ThreadDelta[] {
  const deltas: ThreadDelta[] = [];
  const scopePrefix = `${parentRef ?? ""}\0`;
  const parentField = parentRef ? { parentRef } : {};
  const closedKeys = new Set<string>();

  for (const block of extractThinkingBlocks(message)) {
    const channel = thinkingStreamChannel(block.contentIndex);
    const key = `${scopePrefix}${channel}`;
    closedKeys.add(key);
    state.openThinkingChannels.delete(key);
    deltas.push({
      kind: "item.textClose",
      key: { channel, ...parentField },
      channel: "reasoningText",
      text: block.text,
    });
  }

  // Close thinking channels started by stream_event whose summary stayed empty.
  for (const openKey of [...state.openThinkingChannels.keys()]) {
    if (!openKey.startsWith(scopePrefix) || closedKeys.has(openKey)) continue;
    state.openThinkingChannels.delete(openKey);
    deltas.push({
      kind: "item.close",
      key: { channel: openKey.slice(scopePrefix.length), ...parentField },
      status: "completed",
      item: { type: "reasoning", summary: [], content: [] },
    });
  }
  return deltas;
}

function buildToolOpenDeltas(
  state: ClaudeThreadDialectState,
  message: ClaudeAssistantMessage,
  parentRef: string | undefined,
  config: ClaudeTranslatorConfig,
): { deltas: ThreadDelta[]; count: number } {
  const uses = extractToolUses(message);
  const parentField = parentRef ? { parentRef } : {};
  const deltas: ThreadDelta[] = [];

  for (const call of uses) {
    const classified = classifyClaudeToolUse({
      toolName: call.name,
      toolUseId: call.id,
      input: call.input,
      injectedTools: config.injectedTools,
      sandboxEnabled: config.sandboxEnabled,
    });
    state.startedTools.set(call.id, classified);
    state.forwardedToolUseIds.add(call.id);
    deltas.push({
      kind: "item.open",
      key: { providerItemId: call.id, ...parentField },
      item: classified.shape,
      presentation: classified.presentation,
    });
    if (classified.planSteps !== undefined) {
      deltas.push(planStepsSnapshotDelta(classified.planSteps, parentRef));
    }
  }
  return { deltas, count: uses.length };
}

function translateSpecialAssistantMessage(
  state: ClaudeThreadDialectState,
  message: ClaudeAssistantMessage,
  checkpointId: string | undefined,
): ThreadDelta[] | null {
  const fallback = readFallbackOnlyTransition(message);
  if (fallback !== null) {
    const deltas = applyTurnMirror(state, [{ kind: "turn.open" }]);
    if (checkpointId !== undefined) {
      state.latestProviderCheckpointId = checkpointId;
    }
    if (!isDuplicateModelFallback(state, fallback)) {
      rememberModelFallback(state, fallback);
      deltas.push({
        kind: "provider.modelFallback",
        originalModel: fallback.originalModel,
        fallbackModel: fallback.fallbackModel,
        reason: "provider",
        message: `Switched from ${fallback.originalModel} to ${fallback.fallbackModel}.`,
      });
    }
    return deltas;
  }

  if (!isNoResponseSynthetic(message)) return null;
  if (!state.mirror.turnOpen && state.mirror.pendingInputs === 0) return [];
  const deltas = applyTurnMirror(state, [{ kind: "turn.open" }]);
  if (checkpointId !== undefined) {
    state.latestProviderCheckpointId = checkpointId;
  }
  if (hasCompletionBlockingClaudeTasks(state.tasksById)) return deltas;
  deltas.push(
    ...applyTurnMirror(state, [
      {
        kind: "turn.boundary",
        status: "completed",
        ...(state.latestProviderCheckpointId !== undefined
          ? { providerCheckpointId: state.latestProviderCheckpointId }
          : {}),
      },
    ]),
  );
  return deltas;
}

export function translateAssistantMessage(
  state: ClaudeThreadDialectState,
  event: unknown,
  context: ClaudeDeltaTranslationContext | undefined,
  config: ClaudeTranslatorConfig,
): ThreadDelta[] {
  const parsed = claudeAssistantMessageSchema.safeParse(event);
  if (!parsed.success) return unexpectedSdkEventDeltas(event, context);

  const message = parsed.data;
  const parentRef = context?.parentToolCallId;
  const isTopLevel = parentRef === undefined;
  if (isTurnStartSuppressed(state, isTopLevel)) return [];

  if (isTopLevel) recordAssistantError(state, message);
  const checkpointId = isTopLevel ? message.uuid : undefined;

  const special = translateSpecialAssistantMessage(
    state,
    message,
    checkpointId,
  );
  if (special !== null) return special;

  const deltas = applyTurnMirror(state, [{ kind: "turn.open" }]);
  if (checkpointId !== undefined) {
    state.latestProviderCheckpointId = checkpointId;
  }
  if (isTopLevel) {
    const ctxDelta = emitRequestContextDelta(state, message);
    if (ctxDelta !== null) deltas.push(ctxDelta);
  }
  deltas.push(...buildThinkingCloseDeltas(state, message, parentRef));

  const toolResult = buildToolOpenDeltas(state, message, parentRef, config);
  const text = extractAssistantText(message);
  if (text) {
    if (isTopLevel && text.trim().length > 0) state.turnReplied = true;
    deltas.push({
      kind: "item.textClose",
      key: {
        channel: ASSISTANT_STREAM_KEY,
        ...(parentRef ? { parentRef } : {}),
      },
      channel: "agentMessage",
      text,
      ...(checkpointId &&
      toolResult.count === 0 &&
      !message.error &&
      message.isReplay !== true
        ? { providerCheckpointId: checkpointId }
        : {}),
    });
  }
  deltas.push(...toolResult.deltas);
  return deltas;
}
