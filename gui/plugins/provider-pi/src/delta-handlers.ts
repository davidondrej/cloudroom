import {
  extractResultText,
  providerRawEventSchema,
  type DeltaItemShape,
  type DeltaNoTurnFallback,
  type JsonRpcMessage,
  type ProviderRawEvent,
  type ThreadDelta,
  type ThreadEventTokenUsageBreakdown,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { isLocalPiModel } from "./bridge/room-pi-extension.js";
import {
  classifyPiErrorDetail,
  formatCompactionFailureText,
  isCompactionNoopMessage,
} from "./delta-error-classifier.js";
import {
  callsTools,
  containsThinkingBlock,
  extractCustomPayloadText,
  findFinalAssistant,
  isAssistantFailure,
  joinTextContent,
  normalizeUsageBreakdown,
  parseAgentEnd,
  parseAssistantMessageEnd,
  parseCompactionEnd,
  parseCompactionStart,
  parseCustomBoundary,
  parseMessageUpdate,
  parseToolEnd,
  parseToolStart,
  parseToolUpdate,
  type PiAssistantMessage,
  type PiModelContextWindowResolver,
} from "./delta-schemas.js";
import {
  describeToolStartShape,
  extractCommandOutputText,
  formatToolProgressMessage,
  isShellCommandTool,
} from "./delta-tool-shapes.js";
import { piVisibilityMetadata } from "./visibility.js";

const ASSISTANT_CHANNEL = "assistant";

export interface PiDeltaTranslationContext {
  threadId?: string;
  parentToolCallId?: string;
  cwd?: string;
}

export interface DeltaThreadStore {
  clearToolShapes(context: PiDeltaTranslationContext | undefined): void;
  storeToolShape(
    context: PiDeltaTranslationContext | undefined,
    toolCallId: string,
    shape: DeltaItemShape,
  ): void;
  takeToolShape(
    context: PiDeltaTranslationContext | undefined,
    toolCallId: string,
    toolName: string,
  ): DeltaItemShape;
  markOverflowCompacting(context: PiDeltaTranslationContext | undefined): void;
  consumeOverflowCompaction(
    context: PiDeltaTranslationContext | undefined,
  ): boolean;
  accumulateUsage(
    context: PiDeltaTranslationContext | undefined,
    last: ThreadEventTokenUsageBreakdown,
  ): ThreadEventTokenUsageBreakdown;
  readonly resolveContextWindow: PiModelContextWindowResolver;
  readonly closeTextBeforeTools: boolean;
}

export function sanitizeRawEvent(rawEvent: JsonRpcMessage): ProviderRawEvent {
  try {
    const checked = providerRawEventSchema.safeParse(rawEvent);
    if (checked.success) return checked.data;
  } catch {
    // Deep JSON can exceed the validator's call stack; use the safe fallback.
  }
  return {
    jsonrpc: "2.0",
    ...(rawEvent.id !== undefined ? { id: rawEvent.id } : {}),
    method: rawEvent.method,
    params: {
      serializationError:
        "Provider raw event params were not JSON-serializable.",
    },
  };
}

export function buildUnhandledForRaw(
  rawEvent: JsonRpcMessage,
  parentToolCallId: string | undefined,
): ThreadDelta[] {
  const described = piVisibilityMetadata.describeRawEvent(rawEvent);
  if (described.coverage !== "unknown") return [];
  return [
    {
      kind: "unhandled",
      raw: sanitizeRawEvent(rawEvent),
      rawType: described.kind,
      vouchedTurn: true,
      ...(parentToolCallId ? { parentRef: parentToolCallId } : {}),
    },
  ];
}

function buildNoTurnFallback(
  rawMessage: unknown,
  context: PiDeltaTranslationContext | undefined,
): DeltaNoTurnFallback {
  const synthetic: JsonRpcMessage = {
    jsonrpc: "2.0",
    method: "sdk/message",
    params: {
      ...(context?.threadId ? { threadId: context.threadId } : {}),
      message: rawMessage,
    },
  };
  return {
    raw: sanitizeRawEvent(synthetic),
    rawType: piVisibilityMetadata.describeRawEvent(synthetic).kind,
  };
}

function buildUnexpectedSdkDelta(
  rawMessage: unknown,
  context: PiDeltaTranslationContext | undefined,
): ThreadDelta[] {
  const fallback = buildNoTurnFallback(rawMessage, context);
  return [
    {
      kind: "unhandled",
      raw: fallback.raw,
      rawType: fallback.rawType,
      vouchedTurn: true,
      ...(context?.parentToolCallId
        ? { parentRef: context.parentToolCallId }
        : {}),
    },
  ];
}

function closeAssistantText(
  text: string,
  context: PiDeltaTranslationContext | undefined,
): ThreadDelta {
  return {
    kind: "item.textClose",
    key: {
      channel: ASSISTANT_CHANNEL,
      ...(context?.parentToolCallId
        ? { parentRef: context.parentToolCallId }
        : {}),
    },
    channel: "agentMessage",
    text,
  };
}

/** Closes the text before a tool call, so it shows while the tools run instead of when the turn ends. */
export function translateAssistantMessageEndEvent(
  event: unknown,
  context: PiDeltaTranslationContext | undefined,
): ThreadDelta[] {
  const assistant = parseAssistantMessageEnd(event);
  const text =
    assistant && callsTools(assistant)
      ? joinTextContent(assistant.content)
      : undefined;
  return text ? [closeAssistantText(text, context)] : [];
}

function emitAssistantCloseAndUsage(
  store: DeltaThreadStore,
  lastAssistant: PiAssistantMessage | undefined,
  context: PiDeltaTranslationContext | undefined,
  preExtractedText?: string,
): ThreadDelta[] {
  const deltas: ThreadDelta[] = [];
  const text =
    preExtractedText !== undefined
      ? preExtractedText
      : lastAssistant
        ? joinTextContent(lastAssistant.content)
        : undefined;
  // With closeTextBeforeTools, a message that calls tools was closed when it ended.
  if (text && !(store.closeTextBeforeTools && callsTools(lastAssistant))) {
    deltas.push(closeAssistantText(text, context));
  }
  const lastUsage = normalizeUsageBreakdown(lastAssistant);
  if (lastUsage) {
    deltas.push({
      kind: "usage",
      total: store.accumulateUsage(context, lastUsage),
      last: lastUsage,
      modelContextWindow: store.resolveContextWindow(lastAssistant),
    });
  }
  return deltas;
}

export function translateCustomBoundaryEvent(
  event: unknown,
  context: PiDeltaTranslationContext | undefined,
): ThreadDelta[] {
  const parsed = parseCustomBoundary(event);
  if (!parsed || parsed.type !== "message_start" || !parsed.display) {
    return [];
  }
  const text = extractCustomPayloadText(parsed.content);
  if (!text) return [];
  return [
    {
      kind: "input.provider",
      text,
      ...(context?.parentToolCallId
        ? { parentRef: context.parentToolCallId }
        : {}),
    },
  ];
}

export function translateCompactionStartEvent(
  store: DeltaThreadStore,
  event: unknown,
  context: PiDeltaTranslationContext | undefined,
): ThreadDelta[] {
  const parsed = parseCompactionStart(event);
  if (!parsed) return buildUnexpectedSdkDelta(event, context);

  if (parsed.reason === "overflow") {
    store.markOverflowCompacting(context);
  }
  const isManual = parsed.reason === "manual";
  const openItem: ThreadDelta = {
    kind: "item.open",
    key: { channel: "compaction" },
    item: { type: "compaction" },
    ...(isManual ? {} : { attach: "currentOrLast" }),
    noTurnFallback: buildNoTurnFallback(event, context),
  };
  return isManual ? [{ kind: "turn.open" }, openItem] : [openItem];
}

export function translateCompactionEndEvent(
  store: DeltaThreadStore,
  event: unknown,
  context: PiDeltaTranslationContext | undefined,
): ThreadDelta[] {
  const parsed = parseCompactionEnd(event);
  if (!parsed) return buildUnexpectedSdkDelta(event, context);

  const { reason, aborted, errorMessage } = parsed;
  if (reason === "overflow") {
    store.consumeOverflowCompaction(context);
  }
  const succeeded = !aborted && !errorMessage;
  const compacted: ThreadDelta = {
    kind: "context.compacted",
    noTurnFallback: buildNoTurnFallback(event, context),
  };

  if (reason === "manual") {
    store.clearToolShapes(context);
    if (
      !aborted &&
      errorMessage !== undefined &&
      isCompactionNoopMessage(errorMessage)
    ) {
      return [
        {
          kind: "provider.warning",
          category: "compaction-skipped",
          summary: "Context compaction skipped",
          details: errorMessage,
          vouchedTurn: true,
        },
        { kind: "turn.boundary", status: "completed" },
      ];
    }
    return [
      ...(succeeded ? [compacted] : []),
      {
        kind: "turn.boundary",
        status: aborted ? "interrupted" : errorMessage ? "failed" : "completed",
        ...(errorMessage ? { error: { message: errorMessage } } : {}),
      },
    ];
  }

  if (succeeded) return [compacted];
  return [
    {
      kind: "provider.error",
      message: aborted
        ? "Context compaction interrupted"
        : "Context compaction failed",
      detail: errorMessage
        ? formatCompactionFailureText(errorMessage)
        : "Automatic context compaction was interrupted",
    },
  ];
}

export function translateAgentEndEvent(
  store: DeltaThreadStore,
  event: unknown,
  context: PiDeltaTranslationContext | undefined,
): ThreadDelta[] {
  const parsed = parseAgentEnd(event);
  if (!parsed) return buildUnexpectedSdkDelta(event, context);

  const hadOverflowCompaction = store.consumeOverflowCompaction(context);
  const lastAssistant = findFinalAssistant(parsed.messages);

  if (parsed.recoveryError !== undefined) {
    store.clearToolShapes(context);
    return [
      {
        kind: "provider.error",
        message: "Context compaction failed",
        detail: formatCompactionFailureText(parsed.recoveryError),
        settlesTurn: true,
      },
    ];
  }

  if (parsed.willRetry) {
    if (isAssistantFailure(lastAssistant)) {
      return [
        {
          kind: "provider.error",
          message: "Provider error",
          detail: lastAssistant.errorMessage,
          willRetry: true,
        },
      ];
    }
    return emitAssistantCloseAndUsage(store, lastAssistant, context);
  }

  if (isAssistantFailure(lastAssistant)) {
    store.clearToolShapes(context);
    return [
      {
        kind: "provider.error",
        message: "Provider error",
        detail: lastAssistant.errorMessage,
        settlesTurn: true,
        ...classifyPiErrorDetail(lastAssistant.errorMessage),
      },
    ];
  }

  const hitOutputLimit =
    lastAssistant?.stopReason === "length" &&
    !hadOverflowCompaction &&
    (lastAssistant.usage?.output ?? 0) > 0;
  store.clearToolShapes(context);

  const extractedText = lastAssistant
    ? joinTextContent(lastAssistant.content)
    : undefined;
  const deltas = emitAssistantCloseAndUsage(
    store,
    lastAssistant,
    context,
    extractedText,
  );

  if (hitOutputLimit) {
    const thinkingOnly = !extractedText && containsThinkingBlock(lastAssistant);
    const actor = isLocalPiModel({ provider: lastAssistant?.provider })
      ? "The local model"
      : "The model";
    deltas.push({
      kind: "provider.error",
      message: thinkingOnly
        ? "Thinking used the full output limit"
        : "Output limit reached",
      detail: thinkingOnly
        ? `${actor} spent its entire output budget thinking before answering. Try a simpler prompt or switch models.`
        : `${actor} hit its output token limit before it finished. Send "continue" to resume.`,
      errorInfo: {
        category: "max-output-tokens",
        providerCode: null,
        httpStatusCode: null,
      },
    });
  }

  deltas.push({
    kind: "turn.boundary",
    status: hitOutputLimit ? "failed" : "completed",
    ...(parsed.providerCheckpointId !== undefined
      ? { providerCheckpointId: parsed.providerCheckpointId }
      : {}),
    claimIfIdle: true,
  });
  return deltas;
}

export function translateMessageUpdateEvent(
  event: unknown,
  context: PiDeltaTranslationContext | undefined,
): ThreadDelta[] {
  const inner = parseMessageUpdate(event);
  if (!inner) return buildUnexpectedSdkDelta(event, context);

  const parentField = context?.parentToolCallId
    ? { parentRef: context.parentToolCallId }
    : {};

  if (inner.kind === "text_delta") {
    return inner.delta
      ? [
          {
            kind: "item.textDelta",
            key: { channel: ASSISTANT_CHANNEL, ...parentField },
            channel: "agentMessage",
            text: inner.delta,
          },
        ]
      : [];
  }

  if (inner.kind === "thinking_delta" || inner.kind === "thinking_end") {
    const text = inner.kind === "thinking_delta" ? inner.delta : inner.content;
    if (!text) return [];
    if (typeof inner.contentIndex !== "number") {
      return buildUnexpectedSdkDelta(event, context);
    }
    return [
      {
        kind:
          inner.kind === "thinking_delta" ? "item.textDelta" : "item.textClose",
        key: { channel: `thinking-${inner.contentIndex}`, ...parentField },
        channel: "reasoningText",
        text,
      },
    ];
  }

  return [];
}

export function translateToolStartEvent(
  store: DeltaThreadStore,
  event: unknown,
  context: PiDeltaTranslationContext | undefined,
): ThreadDelta[] {
  const parsed = parseToolStart(event);
  if (!parsed) return buildUnexpectedSdkDelta(event, context);

  const shape = describeToolStartShape(
    parsed.toolName,
    parsed.args,
    context?.cwd,
  );
  store.storeToolShape(context, parsed.toolCallId, shape);
  return [
    {
      kind: "item.open",
      key: {
        providerItemId: parsed.toolCallId,
        ...(context?.parentToolCallId
          ? { parentRef: context.parentToolCallId }
          : {}),
      },
      item: shape,
      noTurnFallback: buildNoTurnFallback(parsed.raw, context),
    },
  ];
}

export function translateToolEndEvent(
  store: DeltaThreadStore,
  event: unknown,
  context: PiDeltaTranslationContext | undefined,
): ThreadDelta[] {
  const parsed = parseToolEnd(event);
  if (!parsed) return buildUnexpectedSdkDelta(event, context);

  const { toolCallId, toolName, result, isError } = parsed;
  const aggregatedOutput = isShellCommandTool(toolName)
    ? extractCommandOutputText(result)
    : undefined;
  return [
    {
      kind: "item.close",
      key: {
        providerItemId: toolCallId,
        ...(context?.parentToolCallId
          ? { parentRef: context.parentToolCallId }
          : {}),
      },
      status: isError ? "failed" : "completed",
      resultText: extractResultText(result),
      exitCode: isError ? 1 : 0,
      ...(aggregatedOutput !== undefined ? { aggregatedOutput } : {}),
      item: store.takeToolShape(context, toolCallId, toolName),
      noTurnFallback: buildNoTurnFallback(parsed.raw, context),
    },
  ];
}

export function translateToolUpdateEvent(
  event: unknown,
  context: PiDeltaTranslationContext | undefined,
): ThreadDelta[] {
  const parsed = parseToolUpdate(event);
  if (!parsed) return buildUnexpectedSdkDelta(event, context);

  const { toolCallId, toolName, partialResult } = parsed;
  const key = {
    providerItemId: toolCallId,
    ...(context?.parentToolCallId
      ? { parentRef: context.parentToolCallId }
      : {}),
  };
  const noTurnFallback = buildNoTurnFallback(parsed.raw, context);

  if (isShellCommandTool(toolName)) {
    const snapshot = extractCommandOutputText(partialResult);
    return snapshot === undefined
      ? []
      : [
          {
            kind: "command.outputSnapshot",
            key,
            text: snapshot,
            noTurnFallback,
          },
        ];
  }

  return [
    {
      kind: "item.progress",
      key,
      message: formatToolProgressMessage(toolName, partialResult),
      noTurnFallback,
    },
  ];
}
