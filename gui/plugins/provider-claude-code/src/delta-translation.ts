import {
  type DeltaItemShape,
  type DeltaNoTurnFallback,
  type JsonRpcMessage,
  type ProviderRateLimitState,
  type ProviderRateLimitStatus,
  type ProviderRuntimeEvent,
  type ThreadDelta,
  type ThreadEventPlanStep,
  type ThreadEventTokenUsageBreakdown,
  ZERO_TOKEN_USAGE,
  addTokenUsage,
  errorEnvelopeSchema,
  extractResultText,
  jsonRpcEnvelopeSchema,
  providerRawEventSchema,
  sdkMessageEnvelopeSchema,
  threadIdentityEnvelopeSchema,
  toOptionalRecord,
  type ClientTurnRequestId,
  type ProviderRawEvent,
  experimental_COMPACTION_PRESENTATION as COMPACTION_PRESENTATION,
  experimental_planStepsPresentation as planStepsPresentation,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  claudeApiRetryMessageSchema,
  claudeAssistantMessageSchema,
  claudeCompactBoundarySystemMessageSchema,
  claudeConversationResetMessageSchema,
  claudeModelFallbackSystemMessageSchema,
  claudeModelRefusalNoFallbackSystemMessageSchema,
  claudePermissionDeniedSystemMessageSchema,
  claudeRateLimitEventSchema,
  claudeResultMessageSchema,
  claudeSdkMessageTypeSchema,
  claudeStatusSystemMessageSchema,
  claudeStreamEventMessageSchema,
  claudeSystemMessageSchema,
  claudeUserMessageSchema,
  type ClaudeApiRetryMessage,
  type ClaudeAssistantMessage,
  type ClaudeAssistantMessageError,
  type ClaudeRateLimitEvent,
  type ClaudeResultMessage,
} from "./schemas.js";
import {
  buildClaudeProviderErrorInfo,
  requiresUsageCredits,
} from "./error-info.js";
import {
  foldClaudeTaskToolResult,
  type ClaudeTaskPlanState,
} from "./plan-fold.js";
import {
  classifyClaudeToolResultFallback,
  classifyClaudeToolUse,
  stripClaudeAgentOutputMetadata,
  type ClaudeClassifiedTool,
  type ClaudeInjectedTool,
} from "./tool-classification.js";
import {
  hasCompletionBlockingClaudeTasks,
  buildInterruptedClaudeTaskDeltas,
  translateClaudeTaskMessage,
  type ClaudeTaskMap,
} from "./task-translation.js";
import {
  extractAssistantText,
  extractClaudeCommandExecutionOutput,
  extractClaudeContextWindowUsage,
  extractClaudeRequestContextTokens,
  extractClaudeResultTokenUsage,
  extractStreamTextDelta,
  extractStreamThinkingDelta,
  extractStreamThinkingStart,
  extractThinkingBlocks,
  extractToolResults,
  extractToolUses,
  getNestedParentToolUseId,
  inferClaudeContextWindowFromUsage,
  resolveClaudeModelContextWindowHint,
} from "./sdk-extraction.js";
import { claudeCodeVisibilityMetadata } from "./visibility.js";

export interface ClaudeDeltaTranslationContext {
  threadId?: string;
  parentToolCallId?: string;
}

const ASSISTANT_STREAM_KEY = "assistant";

function thinkingStreamChannel(contentIndex: number): string {
  return `thinking-${contentIndex}`;
}

const PLAN_STEPS_CHANNEL = "planSteps";

function terminalToolShape(
  shape: DeltaItemShape,
  outputText: string | undefined,
): DeltaItemShape {
  if (shape.type === "delegation" && outputText !== undefined) {
    const summary = stripClaudeAgentOutputMetadata(outputText);
    return summary.length > 0 ? { ...shape, summary } : shape;
  }
  return shape;
}

// A hook that exits 2 blocks the call, and 2 is Python's exit for a script it can't open: on Windows, one whose path
// is 260 characters or more while long paths are off (#3859). Its error quotes the path, Python doubling backslashes.
function withLongPathHint(text: string | undefined): string | undefined {
  if (
    !text ||
    !/\bhook error: /.test(text) ||
    !/No such file or directory|cannot find the (?:path|file)/i.test(text)
  )
    return text;
  const longest = Math.max(
    0,
    ...Array.from(
      text.matchAll(/(['"])([A-Za-z]:[\\/][^'"\r\n]*)\1/g),
      (match) => match[2]!.replaceAll("\\\\", "\\").length,
    ),
  );
  return longest < 260
    ? text
    : `${text}\n\nThis hook's file path is ${longest} characters. Windows can't open paths that long unless long paths are on: set LongPathsEnabled to 1 and restart Windows, or remove the plugin.`;
}

function terminalCloseFields(
  shape: DeltaItemShape,
  outputText: string | undefined,
  isError: boolean,
): Pick<
  Extract<ThreadDelta, { kind: "item.close" }>,
  "exitCode" | "aggregatedOutput" | "resultText"
> {
  switch (shape.type) {
    case "command":
      return {
        exitCode: isError ? 1 : 0,
        ...(outputText === undefined ? {} : { aggregatedOutput: outputText }),
      };
    case "fileRead":
    case "search":
    case "delegation":
      return {};
    default:
      return outputText === undefined ? {} : { resultText: outputText };
  }
}

function planStepsSnapshotDelta(
  steps: ThreadEventPlanStep[],
  parentRefField: { parentRef?: string },
): ThreadDelta {
  return {
    kind: "item.close",
    key: { channel: PLAN_STEPS_CHANNEL, ...parentRefField },
    status: "completed",
    item: { type: "planSteps", steps },
    presentation: planStepsPresentation(steps),
  };
}

const claudeResultFallbackErrorDetails: Record<string, string> = {
  error_during_execution: "Claude Code failed during execution.",
  error_max_budget_usd: "Claude Code exceeded the configured budget.",
  error_max_structured_output_retries:
    "Claude Code exhausted structured output retries.",
  error_max_turns: "Claude Code reached the maximum number of turns.",
};

const CLAUDE_SYNTHETIC_MODEL = "<synthetic>";
const CLAUDE_NO_RESPONSE_REQUESTED_TEXT = "No response requested.";
const CLAUDE_SYNTHETIC_ZERO_USAGE_KEYS = [
  "input_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
  "output_tokens",
] as const;

function hasClaudeAssistantErrorMarker(
  message: ClaudeAssistantMessage,
): boolean {
  const messageRecord = toOptionalRecord(message);
  return (
    messageRecord?.error !== undefined ||
    messageRecord?.isApiErrorMessage === true ||
    messageRecord?.apiErrorStatus !== undefined
  );
}

function hasClaudeZeroUsage(usage: unknown): boolean {
  const usageRecord = toOptionalRecord(usage);
  return (
    usageRecord !== undefined &&
    CLAUDE_SYNTHETIC_ZERO_USAGE_KEYS.every((key) => usageRecord[key] === 0)
  );
}

function isClaudeNoResponseRequestedSyntheticMessage(
  message: ClaudeAssistantMessage,
): boolean {
  const nestedMessage = toOptionalRecord(message.message);
  return (
    nestedMessage?.model === CLAUDE_SYNTHETIC_MODEL &&
    nestedMessage.role === "assistant" &&
    nestedMessage.stop_reason === "stop_sequence" &&
    nestedMessage.stop_sequence === "" &&
    !hasClaudeAssistantErrorMarker(message) &&
    hasClaudeZeroUsage(nestedMessage.usage) &&
    extractAssistantText(message) === CLAUDE_NO_RESPONSE_REQUESTED_TEXT
  );
}

interface ClaudeModelFallbackTransition {
  fallbackModel: string;
  originalModel: string;
}

function extractClaudeFallbackOnlyAssistantMessage(
  message: ClaudeAssistantMessage,
): ClaudeModelFallbackTransition | null {
  const nestedMessage = toOptionalRecord(message.message);
  const content = nestedMessage?.content;
  if (
    !Array.isArray(content) ||
    content.length === 0 ||
    !content.every((block) => toOptionalRecord(block)?.type === "fallback")
  ) {
    return null;
  }
  const block = toOptionalRecord(content[0]);
  const from = toOptionalRecord(block?.from);
  const to = toOptionalRecord(block?.to);
  const originalModel = from?.model;
  const fallbackModel = to?.model;
  if (
    typeof originalModel !== "string" ||
    originalModel.length === 0 ||
    typeof fallbackModel !== "string" ||
    fallbackModel.length === 0
  ) {
    return null;
  }
  return { fallbackModel, originalModel };
}

function buildClaudeApiRetryDetail(message: ClaudeApiRetryMessage): string {
  const status =
    message.error_status !== null ? ` HTTP ${message.error_status}` : "";
  return `Claude Code API retry ${message.attempt}/${message.max_retries} after ${message.retry_delay_ms}ms:${status} ${message.error}`;
}

function buildClaudeRateLimitEventDetail(
  message: ClaudeRateLimitEvent,
): string {
  const info = message.rate_limit_info;
  const details: string[] = ["Claude Code rate limit rejected"];
  if (info.rateLimitType) {
    details.push(`type ${info.rateLimitType}`);
  }
  if (info.resetsAt !== undefined) {
    details.push(`resetsAt ${info.resetsAt}`);
  }
  if (info.overageStatus) {
    details.push(`overage ${info.overageStatus}`);
  }
  if (info.overageDisabledReason) {
    details.push(`overage disabled: ${info.overageDisabledReason}`);
  }
  return details.join("; ");
}

function normalizeClaudeRateLimitStatus(
  status: string,
): ProviderRateLimitStatus {
  switch (status) {
    case "allowed":
      return "allowed";
    case "allowed_warning":
      return "warning";
    case "rejected":
      return "blocked";
    default:
      return "unknown";
  }
}

function claudeRateLimitLabel(providerKey: string | undefined): string | null {
  switch (providerKey) {
    case "five_hour":
      return "Five-hour limit";
    case "seven_day":
      return "Weekly limit";
    case "seven_day_opus":
      return "Weekly Opus limit";
    case "seven_day_sonnet":
      return "Weekly Sonnet limit";
    case "seven_day_overage_included":
      return "Weekly included overage";
    case "overage":
      return "Overage";
    default:
      return null;
  }
}

function normalizeClaudeOverageStatus(
  status: string | undefined,
): ProviderRateLimitState["overageStatus"] {
  switch (status) {
    case undefined:
      return null;
    case "allowed":
      return "allowed";
    case "allowed_warning":
      return "warning";
    case "rejected":
      return "rejected";
    default:
      return "unavailable";
  }
}

function normalizeClaudeRateLimits(
  message: ClaudeRateLimitEvent,
): ProviderRateLimitState {
  const info = message.rate_limit_info;
  const windowStatus = normalizeClaudeRateLimitStatus(info.status);
  const overageStatus = normalizeClaudeOverageStatus(info.overageStatus);
  const status =
    windowStatus === "blocked" && overageStatus === "allowed"
      ? "allowed"
      : windowStatus === "blocked" && overageStatus === "warning"
        ? "warning"
        : windowStatus;
  const providerKey = info.rateLimitType ?? null;

  return {
    providerId: "claude-code",
    status,
    kind:
      providerKey === "overage"
        ? "credits"
        : providerKey === null
          ? "unknown"
          : "subscription-window",
    windows: [
      {
        providerKey,
        label: claudeRateLimitLabel(info.rateLimitType),
        status: windowStatus,
        resetsAtMs: info.resetsAt === undefined ? null : info.resetsAt * 1_000,
      },
    ],
    reachedReason:
      windowStatus === "blocked"
        ? (info.rateLimitType ?? "rate_limit_rejected")
        : null,
    overageStatus,
    overageReason: info.overageDisabledReason ?? null,
  };
}

function isHardClaudeRateLimitRejection(
  message: ClaudeRateLimitEvent,
): boolean {
  const info = message.rate_limit_info;
  if (info.status !== "rejected") {
    return false;
  }
  return (
    info.overageStatus !== "allowed" && info.overageStatus !== "allowed_warning"
  );
}

function isClaudeResultFailure(message: ClaudeResultMessage): boolean {
  return message.is_error === true || message.subtype.startsWith("error");
}

function getClaudeResultErrorDetail(message: ClaudeResultMessage, creditError?: string): string {
  if (message.is_error && typeof message.result === "string" && message.result.trim()) {
    return message.result;
  }

  const errors = (message.errors ?? [])
    .map((error) => error.trim())
    .filter((error) => error.length > 0);
  if (errors.length > 0) {
    return errors.join("\n");
  }

  return (
    creditError ??
    claudeResultFallbackErrorDetails[message.subtype] ??
    `Claude Code result failed: ${message.subtype}`
  );
}

interface ClaudeTurnMirror {
  turnOpen: boolean;
  pendingInputs: number;
  segment: number;
}

interface ClaudeThreadDialectState {
  mirror: ClaudeTurnMirror;
  /** True when the turn opened on input acceptance before any provider output arrived. */
  awaitingProviderOutput: boolean;
  cumulativeTokens: ThreadEventTokenUsageBreakdown;
  latestRequestContextTokens: number | undefined;
  latestProviderCheckpointId: string | undefined;
  lastModelFallback:
    | (ClaudeModelFallbackTransition & { segment: number })
    | undefined;
  armedHardRateLimitRejection: { detail: string; segment: number } | undefined;
  assistantError: { code: ClaudeAssistantMessageError; creditError?: string } | undefined;
  selectedModel: string | null;
  selectedModelContextWindow: number | null;
  suppressUnacceptedTurnStart: boolean;
  /** A follow-up came in after the last turn opened: Claude may run it as its own turn (#3518). */
  followUpQueued: boolean;
  /** This turn showed reply text, so a hook stop after it is not a silent turn (#1036). */
  turnReplied: boolean;
  openCompaction: { segment: number } | undefined;
  /** Open thinking channels keyed by `parent\0channel` -> whether non-whitespace text streamed. */
  openThinkingChannels: Map<string, boolean>;
  startedTools: Map<string, ClaudeClassifiedTool>;
  /** This turn's tool uses, kept after their result: Claude can move a Bash to the background and send its task_started after the result (#3600). */
  forwardedToolUseIds: Set<string>;
  tasksById: ClaudeTaskMap;
  taskPlan: ClaudeTaskPlanState;
}

function createThreadState(): ClaudeThreadDialectState {
  return {
    mirror: { turnOpen: false, pendingInputs: 0, segment: 0 },
    awaitingProviderOutput: false,
    cumulativeTokens: ZERO_TOKEN_USAGE,
    latestRequestContextTokens: undefined,
    latestProviderCheckpointId: undefined,
    lastModelFallback: undefined,
    armedHardRateLimitRejection: undefined,
    assistantError: undefined,
    selectedModel: null,
    selectedModelContextWindow: null,
    suppressUnacceptedTurnStart: false,
    followUpQueued: false,
    turnReplied: false,
    openCompaction: undefined,
    openThinkingChannels: new Map(),
    startedTools: new Map(),
    forwardedToolUseIds: new Set(),
    tasksById: new Map(),
    taskPlan: new Map(),
  };
}

export interface ClaudeDeltaTranslatorOptions {
  cwd?: string | undefined;
  sandboxEnabled: boolean;
}

export function createClaudeDeltaTranslator(
  options: ClaudeDeltaTranslatorOptions,
) {
  const sessionCwd = options.cwd;
  const sandboxEnabled = options.sandboxEnabled;
  const statesByThreadId = new Map<string, ClaudeThreadDialectState>();
  let injectedToolsByName = new Map<string, ClaudeInjectedTool>();

  function configureInjectedTools(tools: readonly ClaudeInjectedTool[]): void {
    injectedToolsByName = new Map(tools.map((tool) => [tool.name, tool]));
  }

  function stateFor(context: ClaudeDeltaTranslationContext | undefined) {
    const key = context?.threadId ?? "";
    const existing = statesByThreadId.get(key);
    if (existing) {
      return existing;
    }
    const created = createThreadState();
    statesByThreadId.set(key, created);
    return created;
  }

  function mirrorOpenTurn(state: ClaudeThreadDialectState): void {
    if (state.mirror.turnOpen) {
      return;
    }
    state.suppressUnacceptedTurnStart = false;
    state.followUpQueued = false;
    state.awaitingProviderOutput = false;
    state.mirror.turnOpen = true;
    state.mirror.segment += 1;
    state.mirror.pendingInputs = 0;
    state.turnReplied = false;
    state.latestRequestContextTokens = undefined;
    state.latestProviderCheckpointId = undefined;
    state.armedHardRateLimitRejection = undefined;
    state.openThinkingChannels.clear();
    state.startedTools.clear();
    state.forwardedToolUseIds.clear();
  }

  function mirrorCloseTurn(state: ClaudeThreadDialectState): void {
    state.mirror.turnOpen = false;
    state.awaitingProviderOutput = false;
    state.armedHardRateLimitRejection = undefined;
    state.assistantError = undefined;
    state.openThinkingChannels.clear();
    state.startedTools.clear();
    state.forwardedToolUseIds.clear();
  }

  function withMirror(
    state: ClaudeThreadDialectState,
    deltas: ThreadDelta[],
  ): ThreadDelta[] {
    for (const delta of deltas) {
      switch (delta.kind) {
        case "input.accepted":
          if (!state.mirror.turnOpen) {
            state.mirror.pendingInputs += 1;
          }
          break;
        case "turn.open":
          mirrorOpenTurn(state);
          state.awaitingProviderOutput = false;
          break;
        case "turn.boundary":
          if (
            state.mirror.turnOpen ||
            (delta.claimIfIdle === true && state.mirror.pendingInputs > 0)
          ) {
            mirrorOpenTurn(state);
            mirrorCloseTurn(state);
          }
          break;
        case "provider.error":
          if (delta.threadScoped === true) {
            break;
          }
          if (!state.mirror.turnOpen && state.mirror.pendingInputs > 0) {
            mirrorOpenTurn(state);
          }
          if (delta.settlesTurn === true && state.mirror.turnOpen) {
            mirrorCloseTurn(state);
          }
          break;
        case "session.ended":
          if (state.mirror.turnOpen || state.mirror.pendingInputs > 0) {
            mirrorOpenTurn(state);
            mirrorCloseTurn(state);
          }
          break;
        default:
          break;
      }
    }
    return deltas;
  }

  function isTurnStartSuppressed(
    state: ClaudeThreadDialectState,
    topLevelOutput = false,
  ): boolean {
    return (
      state.suppressUnacceptedTurnStart &&
      !state.mirror.turnOpen &&
      state.mirror.pendingInputs === 0 &&
      // Claude replying to a follow-up it held past a failed turn (#3518).
      !(topLevelOutput && state.followUpQueued)
    );
  }

  function toRawEvent(rawEvent: JsonRpcMessage): ProviderRawEvent {
    const parsed = providerRawEventSchema.safeParse(rawEvent);
    if (parsed.success) {
      return parsed.data;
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

  function sdkEnvelopeFor(
    rawMessage: unknown,
    context: ClaudeDeltaTranslationContext | undefined,
  ): JsonRpcMessage {
    return {
      jsonrpc: "2.0",
      method: "sdk/message",
      params: {
        ...(context?.threadId ? { threadId: context.threadId } : {}),
        message: rawMessage,
      },
    };
  }

  function noTurnFallbackFor(
    rawMessage: unknown,
    context: ClaudeDeltaTranslationContext | undefined,
  ): DeltaNoTurnFallback {
    const rawEvent = sdkEnvelopeFor(rawMessage, context);
    return {
      raw: toRawEvent(rawEvent),
      rawType: claudeCodeVisibilityMetadata.describeRawEvent(rawEvent).kind,
    };
  }

  function unexpectedSdkEventDeltas(
    rawMessage: unknown,
    context: ClaudeDeltaTranslationContext | undefined,
  ): ThreadDelta[] {
    const fallback = noTurnFallbackFor(rawMessage, context);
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

  function unhandledDeltas(
    rawEvent: JsonRpcMessage,
    parentRef: string | undefined,
  ): ThreadDelta[] {
    const description = claudeCodeVisibilityMetadata.describeRawEvent(rawEvent);
    if (description.coverage !== "unknown") {
      return [];
    }
    return [
      {
        kind: "unhandled",
        raw: toRawEvent(rawEvent),
        rawType: description.kind,
        vouchedTurn: true,
        ...(parentRef ? { parentRef } : {}),
      },
    ];
  }

  function translateSystemMessage(
    event: unknown,
    state: ClaudeThreadDialectState,
    context: ClaudeDeltaTranslationContext | undefined,
  ): ThreadDelta[] {
    const apiRetryMessage = claudeApiRetryMessageSchema.safeParse(event);
    if (apiRetryMessage.success) {
      const errorInfo = buildClaudeProviderErrorInfo({
        code: apiRetryMessage.data.error,
        httpStatusCode: apiRetryMessage.data.error_status,
      });
      const retryError: ThreadDelta = {
        kind: "provider.error",
        message: "Provider error",
        detail: buildClaudeApiRetryDetail(apiRetryMessage.data),
        willRetry: true,
        ...(errorInfo === null ? {} : { errorInfo }),
      };
      if (isTurnStartSuppressed(state)) {
        return [{ ...retryError, threadScoped: true }];
      }
      return withMirror(state, [{ kind: "turn.open" }, retryError]);
    }

    const statusMessage = claudeStatusSystemMessageSchema.safeParse(event);
    if (statusMessage.success && statusMessage.data.status === "compacting") {
      if (isTurnStartSuppressed(state)) {
        return [];
      }
      const deltas = withMirror(state, [
        { kind: "turn.open" },
        {
          kind: "item.open",
          key: { channel: "compaction" },
          item: { type: "compaction" },
          presentation: COMPACTION_PRESENTATION,
        },
      ]);
      state.openCompaction = { segment: state.mirror.segment };
      return deltas;
    }
    if (statusMessage.success) {
      const openCompaction = state.openCompaction;
      state.openCompaction = undefined;
      if (
        openCompaction !== undefined &&
        state.mirror.turnOpen &&
        openCompaction.segment === state.mirror.segment
      ) {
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
      return [];
    }

    const compactBoundaryMessage =
      claudeCompactBoundarySystemMessageSchema.safeParse(event);
    if (compactBoundaryMessage.success) {
      return [
        {
          kind: "context.compacted",
          noTurnFallback: noTurnFallbackFor(event, context),
        },
      ];
    }

    const modelFallbackMessage =
      claudeModelFallbackSystemMessageSchema.safeParse(event);
    if (modelFallbackMessage.success) {
      const message = modelFallbackMessage.data;
      const transition = {
        originalModel: message.original_model,
        fallbackModel: message.fallback_model,
      };
      if (isDuplicateClaudeModelFallback(state, transition)) {
        return [];
      }
      rememberClaudeModelFallback(state, transition);
      return [
        {
          kind: "provider.modelFallback",
          originalModel: transition.originalModel,
          fallbackModel: transition.fallbackModel,
          reason:
            message.subtype === "model_refusal_fallback"
              ? "refusal"
              : "provider",
          message:
            message.content ??
            `Switched from ${message.original_model} to ${message.fallback_model}.`,
        },
      ];
    }

    const noFallbackMessage =
      claudeModelRefusalNoFallbackSystemMessageSchema.safeParse(event);
    if (noFallbackMessage.success) {
      return [
        {
          kind: "provider.warning",
          summary: "Model refused the request",
          details:
            noFallbackMessage.data.content ??
            "The selected model refused the request and no fallback model was available.",
          vouchedTurn: true,
        },
      ];
    }

    const permissionDeniedMessage =
      claudePermissionDeniedSystemMessageSchema.safeParse(event);
    if (permissionDeniedMessage.success) {
      const message = permissionDeniedMessage.data;
      const reason = message.decision_reason ?? message.message;
      return [
        {
          kind: "provider.warning",
          summary: `${message.tool_name} was denied automatically`,
          details: message.decision_reason_type
            ? `${reason} (${message.decision_reason_type})`
            : reason,
          vouchedTurn: true,
        },
      ];
    }

    const taskDeltas = translateClaudeTaskMessage({
      event,
      tasks: state.tasksById,
      turnStartSuppressed: isTurnStartSuppressed(state),
      hasForwardedToolUse: (toolUseId) =>
        state.forwardedToolUseIds.has(toolUseId),
    });
    if (taskDeltas !== null) {
      return withMirror(state, taskDeltas);
    }

    return [];
  }

  function isDuplicateClaudeModelFallback(
    state: ClaudeThreadDialectState,
    transition: ClaudeModelFallbackTransition,
  ): boolean {
    return (
      state.lastModelFallback !== undefined &&
      state.lastModelFallback.segment === state.mirror.segment &&
      state.lastModelFallback.originalModel === transition.originalModel &&
      state.lastModelFallback.fallbackModel === transition.fallbackModel
    );
  }

  function rememberClaudeModelFallback(
    state: ClaudeThreadDialectState,
    transition: ClaudeModelFallbackTransition,
  ): void {
    if (state.mirror.segment === 0) {
      return;
    }
    state.lastModelFallback = { ...transition, segment: state.mirror.segment };
  }

  function translateAssistantMessage(
    event: unknown,
    state: ClaudeThreadDialectState,
    context: ClaudeDeltaTranslationContext | undefined,
  ): ThreadDelta[] {
    const parsedMessage = claudeAssistantMessageSchema.safeParse(event);
    if (!parsedMessage.success) {
      return unexpectedSdkEventDeltas(event, context);
    }
    const message = parsedMessage.data;
    const parentToolCallId = context?.parentToolCallId;
    if (isTurnStartSuppressed(state, parentToolCallId === undefined)) {
      return [];
    }
    if (parentToolCallId === undefined && message.error !== undefined) {
      const canRequireCredits = message.error === "rate_limit" || message.error === "billing_error";
      const text = canRequireCredits && !message.isReplay ? extractAssistantText(message) : null;
      state.assistantError = text && requiresUsageCredits(text)
        ? { code: message.error, creditError: text }
        : { code: message.error };
    }
    const parentRefField = parentToolCallId
      ? { parentRef: parentToolCallId }
      : {};
    const providerCheckpointId =
      parentToolCallId === undefined ? message.uuid : undefined;

    const fallbackTransition =
      extractClaudeFallbackOnlyAssistantMessage(message);
    if (fallbackTransition !== null) {
      const deltas = withMirror(state, [{ kind: "turn.open" }]);
      if (providerCheckpointId !== undefined) {
        state.latestProviderCheckpointId = providerCheckpointId;
      }
      if (!isDuplicateClaudeModelFallback(state, fallbackTransition)) {
        rememberClaudeModelFallback(state, fallbackTransition);
        deltas.push({
          kind: "provider.modelFallback",
          originalModel: fallbackTransition.originalModel,
          fallbackModel: fallbackTransition.fallbackModel,
          reason: "provider",
          message: `Switched from ${fallbackTransition.originalModel} to ${fallbackTransition.fallbackModel}.`,
        });
      }
      return deltas;
    }

    if (isClaudeNoResponseRequestedSyntheticMessage(message)) {
      if (!state.mirror.turnOpen && state.mirror.pendingInputs === 0) {
        return [];
      }
      const deltas = withMirror(state, [{ kind: "turn.open" }]);
      if (providerCheckpointId !== undefined) {
        state.latestProviderCheckpointId = providerCheckpointId;
      }
      if (hasCompletionBlockingClaudeTasks(state.tasksById)) {
        return deltas;
      }
      deltas.push(
        ...withMirror(state, [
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

    const deltas = withMirror(state, [{ kind: "turn.open" }]);
    if (providerCheckpointId !== undefined) {
      state.latestProviderCheckpointId = providerCheckpointId;
    }
    if (parentToolCallId === undefined) {
      const requestContextTokens = extractClaudeRequestContextTokens(message);
      if (requestContextTokens !== null) {
        state.latestRequestContextTokens = requestContextTokens;
        const modelContextWindow = inferClaudeContextWindowFromUsage(
          state.selectedModelContextWindow,
          requestContextTokens,
        );
        if (modelContextWindow !== null) {
          state.selectedModelContextWindow = modelContextWindow;
        }
        deltas.push({
          kind: "contextWindow",
          used: requestContextTokens,
          size: modelContextWindow,
          estimated: true,
          attach: "open",
        });
      }
    }

    const scopePrefix = `${parentToolCallId ?? ""}\0`;
    const closedThinkingChannels = new Set<string>();
    for (const thinkingBlock of extractThinkingBlocks(message)) {
      const channel = thinkingStreamChannel(thinkingBlock.contentIndex);
      const key = `${scopePrefix}${channel}`;
      closedThinkingChannels.add(key);
      state.openThinkingChannels.delete(key);
      deltas.push({
        kind: "item.textClose",
        key: {
          channel,
          ...parentRefField,
        },
        channel: "reasoningText",
        text: thinkingBlock.text,
      });
    }
    // Close any thinking block opened on content_block_start whose summary stayed empty/redacted.
    for (const openKey of [...state.openThinkingChannels.keys()]) {
      if (
        !openKey.startsWith(scopePrefix) ||
        closedThinkingChannels.has(openKey)
      ) {
        continue;
      }
      state.openThinkingChannels.delete(openKey);
      const channel = openKey.slice(scopePrefix.length);
      deltas.push({
        kind: "item.close",
        key: {
          channel,
          ...parentRefField,
        },
        status: "completed",
        item: { type: "reasoning", summary: [], content: [] },
      });
    }

    const tools = extractToolUses(message);
    const text = extractAssistantText(message);
    if (text) {
      if (parentToolCallId === undefined && text.trim() !== "") {
        state.turnReplied = true;
      }
      deltas.push({
        kind: "item.textClose",
        key: { channel: ASSISTANT_STREAM_KEY, ...parentRefField },
        channel: "agentMessage",
        text,
        ...(providerCheckpointId && tools.length === 0 && !message.error && message.isReplay !== true
          ? { providerCheckpointId }
          : {}),
      });
    }

    for (const toolUse of tools) {
      const classified = classifyClaudeToolUse({
        toolName: toolUse.name,
        toolUseId: toolUse.id,
        input: toolUse.input,
        injectedTools: injectedToolsByName,
        sandboxEnabled,
      });
      state.startedTools.set(toolUse.id, classified);
      state.forwardedToolUseIds.add(toolUse.id);
      deltas.push({
        kind: "item.open",
        key: { providerItemId: toolUse.id, ...parentRefField },
        item: classified.shape,
        presentation: classified.presentation,
      });
      if (classified.planSteps !== undefined) {
        deltas.push(
          planStepsSnapshotDelta(classified.planSteps, parentRefField),
        );
      }
    }
    return deltas;
  }

  function translateStreamEvent(
    event: unknown,
    state: ClaudeThreadDialectState,
    context: ClaudeDeltaTranslationContext | undefined,
  ): ThreadDelta[] {
    const parsedMessage = claudeStreamEventMessageSchema.safeParse(event);
    if (!parsedMessage.success) {
      return unexpectedSdkEventDeltas(event, context);
    }
    const message = parsedMessage.data;
    const parentToolCallId = context?.parentToolCallId;
    if (isTurnStartSuppressed(state, parentToolCallId === undefined)) {
      return [];
    }
    const parentRefField = parentToolCallId
      ? { parentRef: parentToolCallId }
      : {};
    const deltas: ThreadDelta[] = [];

    const reasoningStart = extractStreamThinkingStart(message);
    let openedThinkingKey: string | undefined;
    if (reasoningStart) {
      const channel = thinkingStreamChannel(reasoningStart.contentIndex);
      const key = `${parentToolCallId ?? ""}\0${channel}`;
      if (!state.openThinkingChannels.has(key)) {
        openedThinkingKey = key;
        deltas.push({ kind: "turn.open" });
        deltas.push({
          kind: "item.open",
          key: {
            channel,
            ...parentRefField,
          },
          item: { type: "reasoning", summary: [], content: [] },
        });
      }
    }

    const reasoningDelta = extractStreamThinkingDelta(message);
    if (reasoningDelta) {
      if (!openedThinkingKey) {
        deltas.push({ kind: "turn.open" });
      }
      deltas.push({
        kind: "item.textDelta",
        key: {
          channel: thinkingStreamChannel(reasoningDelta.contentIndex),
          ...parentRefField,
        },
        channel: "reasoningText",
        text: reasoningDelta.delta,
      });
    }

    const textDelta = extractStreamTextDelta(message);
    if (textDelta) {
      deltas.push({ kind: "turn.open" });
      deltas.push({
        kind: "item.textDelta",
        key: { channel: ASSISTANT_STREAM_KEY, ...parentRefField },
        channel: "agentMessage",
        text: textDelta.delta,
      });
    }

    const translated = withMirror(state, deltas);
    // Record after withMirror: mirrorOpenTurn clears openThinkingChannels on turn.open.
    if (openedThinkingKey !== undefined) {
      state.openThinkingChannels.set(openedThinkingKey, false);
    }
    if (reasoningDelta && reasoningDelta.delta.trim().length > 0) {
      const key = `${parentToolCallId ?? ""}\0${thinkingStreamChannel(reasoningDelta.contentIndex)}`;
      state.openThinkingChannels.set(key, true);
    }
    return translated;
  }

  function translateUserMessage(
    event: unknown,
    state: ClaudeThreadDialectState,
    context: ClaudeDeltaTranslationContext | undefined,
  ): ThreadDelta[] {
    const parsedMessage = claudeUserMessageSchema.safeParse(event);
    if (!parsedMessage.success) {
      return unexpectedSdkEventDeltas(event, context);
    }
    const toolResults = extractToolResults(parsedMessage.data);
    if (toolResults.length === 0) {
      return [];
    }
    if (!state.mirror.turnOpen || state.awaitingProviderOutput) {
      return unexpectedSdkEventDeltas(event, context);
    }
    const parentToolCallId = context?.parentToolCallId;
    const parentRefField = parentToolCallId
      ? { parentRef: parentToolCallId }
      : {};
    const envelopeToolUseResult =
      toolResults.length === 1
        ? (toOptionalRecord(parsedMessage.data)?.tool_use_result ?? undefined)
        : undefined;
    const deltas: ThreadDelta[] = [];
    for (const result of toolResults) {
      const started = state.startedTools.get(result.toolUseId);
      state.startedTools.delete(result.toolUseId);
      const startedShape = started?.shape;
      const isCommandResult =
        result.toolName === "Bash" || startedShape?.type === "command";
      const output = isCommandResult
        ? extractClaudeCommandExecutionOutput({
            content: result.content,
            toolUseResult: result.toolUseResult,
          })
        : extractResultText(result.content);
      const outputText = result.isError ? withLongPathHint(output) : output;
      const resultToolName =
        startedShape?.type === "tool" ? startedShape.tool : result.toolName;
      const base =
        started ??
        classifyClaudeToolResultFallback(result.toolName, sessionCwd);
      const status = result.isError ? "failed" : "completed";
      deltas.push({
        kind: "item.close",
        key: { providerItemId: result.toolUseId, ...parentRefField },
        status,
        ...terminalCloseFields(base.shape, outputText, result.isError),
        item: terminalToolShape(base.shape, outputText),
        presentation: base.presentation,
      });
      if (resultToolName !== undefined) {
        const planSteps = foldClaudeTaskToolResult({
          state: state.taskPlan,
          toolName: resultToolName,
          input: startedShape?.type === "tool" ? startedShape.args : undefined,
          output: envelopeToolUseResult ?? result.toolUseResult ?? outputText,
          failed: result.isError,
        });
        if (planSteps !== null) {
          deltas.push(planStepsSnapshotDelta(planSteps, parentRefField));
        }
      }
    }
    return deltas;
  }

  function translateResultMessage(
    event: unknown,
    state: ClaudeThreadDialectState,
    context: ClaudeDeltaTranslationContext | undefined,
  ): ThreadDelta[] {
    const parsedMessage = claudeResultMessageSchema.safeParse(event);
    if (!parsedMessage.success) {
      return unexpectedSdkEventDeltas(event, context);
    }
    const message = parsedMessage.data;
    const resultCanClaimPendingInput =
      message.origin === undefined || message.origin.kind === "human";
    if (
      (!state.mirror.turnOpen && state.mirror.pendingInputs === 0) ||
      (!resultCanClaimPendingInput &&
        (!state.mirror.turnOpen || state.awaitingProviderOutput))
    ) {
      return [];
    }
    const deltas = withMirror(state, [{ kind: "turn.open" }]);

    const contextWindowUsage = extractClaudeContextWindowUsage({
      fallbackModelContextWindow: state.selectedModelContextWindow,
      latestRequestContextTokens: state.latestRequestContextTokens,
      message,
      selectedModel: state.selectedModel,
    });
    if (
      contextWindowUsage !== undefined &&
      contextWindowUsage.modelContextWindow !== null
    ) {
      state.selectedModelContextWindow = contextWindowUsage.modelContextWindow;
    }
    if (contextWindowUsage) {
      deltas.push({
        kind: "contextWindow",
        used: contextWindowUsage.usedTokens,
        size: contextWindowUsage.modelContextWindow,
        estimated: true,
        attach: "open",
      });
    }
    const tokenUsage = extractClaudeResultTokenUsage(message);
    if (tokenUsage !== undefined) {
      state.cumulativeTokens = addTokenUsage(
        state.cumulativeTokens,
        tokenUsage.last,
      );
      deltas.push({
        kind: "usage",
        total: state.cumulativeTokens,
        last: tokenUsage.last,
        modelContextWindow:
          contextWindowUsage?.modelContextWindow ??
          tokenUsage.modelContextWindow,
      });
    }

    const pendingHardRateLimitRejection =
      state.armedHardRateLimitRejection?.segment === state.mirror.segment &&
      state.mirror.turnOpen
        ? state.armedHardRateLimitRejection
        : undefined;
    const resultFailed = isClaudeResultFailure(message);
    // A hook that stops Claude (`continue: false`) ends the turn as a "success"
    // with an empty result. With no reply shown, fail it with a reason (#1036).
    const hookStopped =
      !resultFailed && message.terminal_reason === "hook_stopped";
    const silentHookStop = hookStopped && !state.turnReplied;
    const failed =
      resultFailed ||
      silentHookStop ||
      pendingHardRateLimitRejection !== undefined;
    if (hookStopped && !failed) {
      deltas.push({
        kind: "provider.warning",
        summary: "A Claude Code hook stopped this turn",
        details: "Claude may not have finished. Check your Claude Code hooks.",
        vouchedTurn: true,
      });
    }
    if (failed) {
      const resultDetail = silentHookStop
        ? "A Claude Code hook stopped Claude before it replied. Check your Claude Code hooks."
        : getClaudeResultErrorDetail(message, state.assistantError?.creditError);
      const resultErrorInfo = buildClaudeProviderErrorInfo({
        ...(state.assistantError === undefined
          ? {}
          : { code: state.assistantError.code }),
        httpStatusCode: message.api_error_status,
        resultSubtype: message.subtype,
        detail: resultDetail,
      });
      let errorInfo =
        pendingHardRateLimitRejection === undefined
          ? resultErrorInfo
          : {
              category: "rate-limit" as const,
              providerCode: resultErrorInfo?.providerCode ?? "rate_limit_event",
              httpStatusCode: resultErrorInfo?.httpStatusCode ?? null,
            };
      // Claude also uses rate_limit when a model needs separately billed credits.
      if (requiresUsageCredits(resultDetail)) {
        errorInfo = {
          category: "billing",
          providerCode: "usage_credits_required",
          httpStatusCode: errorInfo?.httpStatusCode ?? null,
        };
      }
      deltas.push({
        kind: "provider.error",
        message: "Provider error",
        detail: resultFailed || requiresUsageCredits(resultDetail)
          ? resultDetail
          : (pendingHardRateLimitRejection?.detail ?? resultDetail),
        ...(errorInfo === null ? {} : { errorInfo }),
      });
    }
    state.armedHardRateLimitRejection = undefined;
    state.assistantError = undefined;
    if (!failed && hasCompletionBlockingClaudeTasks(state.tasksById)) {
      return deltas;
    }
    state.suppressUnacceptedTurnStart =
      resultFailed || pendingHardRateLimitRejection !== undefined;
    deltas.push(
      ...withMirror(state, [
        {
          kind: "turn.boundary",
          status: failed ? "failed" : "completed",
          ...(state.latestProviderCheckpointId !== undefined
            ? { providerCheckpointId: state.latestProviderCheckpointId }
            : {}),
        },
      ]),
    );
    return deltas;
  }

  function translateRateLimitEvent(
    event: unknown,
    state: ClaudeThreadDialectState,
    context: ClaudeDeltaTranslationContext | undefined,
  ): ThreadDelta[] {
    const parsedMessage = claudeRateLimitEventSchema.safeParse(event);
    if (!parsedMessage.success) {
      return unexpectedSdkEventDeltas(event, context);
    }
    const message = parsedMessage.data;
    const rateLimits = normalizeClaudeRateLimits(message);
    if (!isHardClaudeRateLimitRejection(message)) {
      if (
        rateLimits.status === "allowed" &&
        state.mirror.turnOpen &&
        state.armedHardRateLimitRejection?.segment === state.mirror.segment
      ) {
        state.armedHardRateLimitRejection = undefined;
      }
      return [{ kind: "provider.rateLimits", rateLimits }];
    }
    if (isTurnStartSuppressed(state)) {
      return [{ kind: "provider.rateLimits", rateLimits }];
    }
    const deltas = withMirror(state, [{ kind: "turn.open" }]);
    deltas.push({ kind: "provider.rateLimits", rateLimits });
    state.armedHardRateLimitRejection = {
      detail: buildClaudeRateLimitEventDetail(message),
      segment: state.mirror.segment,
    };
    return deltas;
  }

  function translateSdkMessage(
    event: unknown,
    context: ClaudeDeltaTranslationContext | undefined,
  ): ThreadDelta[] {
    const messageType = claudeSdkMessageTypeSchema.safeParse(event);
    if (!messageType.success) {
      return [];
    }
    const state = stateFor(context);

    switch (messageType.data.type) {
      case "conversation_reset": {
        const parsedMessage =
          claudeConversationResetMessageSchema.safeParse(event);
        if (!parsedMessage.success) {
          return unexpectedSdkEventDeltas(event, context);
        }
        if (isTurnStartSuppressed(state)) {
          return [];
        }
        return withMirror(state, [
          { kind: "turn.open" },
          { kind: "context.cleared" },
        ]);
      }
      case "system": {
        const parsedMessage = claudeSystemMessageSchema.safeParse(event);
        if (!parsedMessage.success) {
          return unexpectedSdkEventDeltas(event, context);
        }
        return translateSystemMessage(event, state, context);
      }
      case "assistant":
        return translateAssistantMessage(event, state, context);
      case "stream_event":
        return translateStreamEvent(event, state, context);
      case "user":
        return translateUserMessage(event, state, context);
      case "result":
        return translateResultMessage(event, state, context);
      case "rate_limit_event":
        return translateRateLimitEvent(event, state, context);
    }
  }

  function translate(
    event: ProviderRuntimeEvent | unknown,
    context?: ClaudeDeltaTranslationContext,
  ): ThreadDelta[] {
    const sdkEnvelope = sdkMessageEnvelopeSchema.safeParse(event);
    if (sdkEnvelope.success) {
      const sdkMessage = sdkEnvelope.data.params.message;
      const nestedParentToolCallId = getNestedParentToolUseId(sdkMessage);
      const parentToolCallId = nestedParentToolCallId
        ? nestedParentToolCallId
        : (sdkEnvelope.data.params.parent_tool_use_id ??
          context?.parentToolCallId);
      const translated = translate(sdkMessage, {
        ...context,
        ...(parentToolCallId ? { parentToolCallId } : {}),
      });
      return translated.length > 0
        ? translated
        : unhandledDeltas(
            {
              jsonrpc: "2.0",
              method: sdkEnvelope.data.method,
              params: sdkEnvelope.data.params,
            },
            parentToolCallId,
          );
    }

    const identityEnvelope = threadIdentityEnvelopeSchema.safeParse(event);
    if (identityEnvelope.success) {
      const { providerThreadId } = identityEnvelope.data.params;
      return providerThreadId
        ? [{ kind: "thread.identity", providerThreadId }]
        : [];
    }

    const errorEnvelope = errorEnvelopeSchema.safeParse(event);
    if (errorEnvelope.success) {
      const detail = errorEnvelope.data.params?.message ?? "unknown error";
      if (!context?.threadId) {
        return [
          {
            kind: "provider.error",
            message: "Provider error",
            detail,
            threadScoped: true,
          },
        ];
      }
      const state = stateFor(context);
      if (isTurnStartSuppressed(state)) {
        return [];
      }
      return withMirror(state, [
        { kind: "turn.open" },
        {
          kind: "provider.error",
          message: "Provider error",
          detail,
          settlesTurn: true,
        },
      ]);
    }

    const envelope = jsonRpcEnvelopeSchema.safeParse(event);
    if (envelope.success) {
      return unhandledDeltas(
        {
          jsonrpc: "2.0",
          method: envelope.data.method,
          ...(envelope.data.params ? { params: envelope.data.params } : {}),
        },
        context?.parentToolCallId,
      );
    }

    return translateSdkMessage(event, context);
  }

  function acceptInput(
    threadId: string,
    clientRequestId: ClientTurnRequestId,
    options?: { openTurn?: boolean },
  ): ThreadDelta[] {
    const state = stateFor({ threadId });
    state.suppressUnacceptedTurnStart = false;
    if (options?.openTurn === true && !state.mirror.turnOpen) {
      const deltas = withMirror(state, [
        { kind: "turn.open" },
        { kind: "input.accepted", clientRequestId },
      ]);
      state.awaitingProviderOutput = true;
      return deltas;
    }
    if (state.mirror.turnOpen) state.followUpQueued = true;
    return withMirror(state, [{ kind: "input.accepted", clientRequestId }]);
  }

  /** An input the user stopped before Claude took it: one turn, ended as interrupted. */
  function cancelInput(
    threadId: string,
    clientRequestId: ClientTurnRequestId,
  ): ThreadDelta[] {
    return withMirror(stateFor({ threadId }), [
      { kind: "input.accepted", clientRequestId },
      { kind: "session.ended" },
    ]);
  }

  /** Claude's IDs for the commands, agents, and workflows it still runs for this thread. */
  function runningTaskIds(threadId: string): string[] {
    return [...stateFor({ threadId }).tasksById]
      .filter(([, task]) => !task.terminal)
      .map(([taskId]) => taskId);
  }

  /** Closes any open root thinking/text streams after a steer-interrupt cuts a turn off before its assistant frame. */
  function closeOpenStreamChannels(threadId: string): ThreadDelta[] {
    const state = statesByThreadId.get(threadId);
    if (!state) return [];
    const deltas: ThreadDelta[] = [];
    for (const [openKey, hasText] of [...state.openThinkingChannels]) {
      if (!openKey.startsWith("\0")) continue;
      state.openThinkingChannels.delete(openKey);
      const channel = openKey.slice(1);
      deltas.push(
        hasText
          ? {
              kind: "item.textClose",
              key: { channel },
              channel: "reasoningText",
            }
          : {
              kind: "item.close",
              key: { channel },
              status: "completed",
              item: { type: "reasoning", summary: [], content: [] },
            },
      );
    }
    deltas.push({
      kind: "item.textClose",
      key: { channel: ASSISTANT_STREAM_KEY },
      channel: "agentMessage",
    });
    return deltas;
  }

  function buildSessionSettlementDeltas(
    threadId: string,
    includeUnopenedTurn = false,
  ): ThreadDelta[] {
    const state = stateFor({ threadId });
    const deltas: ThreadDelta[] = [];
    // Claude ended or was stopped: a follow-up it held never runs.
    state.followUpQueued = false;
    if (
      state.mirror.turnOpen ||
      (includeUnopenedTurn && state.mirror.pendingInputs > 0)
    ) {
      deltas.push(...withMirror(state, [{ kind: "session.ended" }]));
    }
    // A Stop: what a sub-agent still streams must not open a turn of its own.
    // The next input lifts this.
    if (includeUnopenedTurn) state.suppressUnacceptedTurnStart = true;
    deltas.push(...buildEndedTaskDeltas(threadId));
    return deltas;
  }

  /** Claude ended: its commands, agents, and workflows ended with it (#2228). */
  function buildEndedTaskDeltas(threadId: string): ThreadDelta[] {
    return buildInterruptedClaudeTaskDeltas({
      tasks: stateFor({ threadId }).tasksById,
    });
  }

  function hasOpenTurn(threadId: string): boolean {
    return statesByThreadId.get(threadId)?.mirror.turnOpen === true;
  }

  function getClaudeModelContextWindow(threadId: string): {
    selectedModel: string | null;
    modelContextWindow: number | null;
  } {
    const state = statesByThreadId.get(threadId);
    return {
      selectedModel: state?.selectedModel ?? null,
      modelContextWindow: state?.selectedModelContextWindow ?? null,
    };
  }

  function setClaudeModelContextWindowHint(
    threadId: string,
    model: string,
  ): void {
    const state = stateFor({ threadId });
    state.selectedModel = model;
    state.selectedModelContextWindow =
      resolveClaudeModelContextWindowHint(model);
  }

  return {
    acceptInput,
    buildEndedTaskDeltas,
    buildSessionSettlementDeltas,
    cancelInput,
    closeOpenStreamChannels,
    configureInjectedTools,
    getClaudeModelContextWindow,
    hasOpenTurn,
    runningTaskIds,
    setClaudeModelContextWindowHint,
    translate,
  };
}

export type ClaudeDeltaTranslator = ReturnType<
  typeof createClaudeDeltaTranslator
>;
