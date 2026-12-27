import {
  ZERO_TOKEN_USAGE,
  experimental_planStepsPresentation as planStepsPresentation,
  providerRawEventSchema,
  type DeltaNoTurnFallback,
  type JsonRpcMessage,
  type ProviderRawEvent,
  type ThreadDelta,
  type ThreadEventPlanStep,
  type ThreadEventTokenUsageBreakdown,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type { ClaudeTaskPlanState } from "../plan-fold.js";
import type { ClaudeAssistantMessageError } from "../schemas.js";
import type { ClaudeTaskMap } from "../task-translation.js";
import type {
  ClaudeClassifiedTool,
  ClaudeInjectedTool,
} from "../tool-classification.js";
import { claudeCodeVisibilityMetadata } from "../visibility.js";

export interface ClaudeDeltaTranslationContext {
  threadId?: string;
  parentToolCallId?: string;
}

export interface ClaudeDeltaTranslatorOptions {
  cwd?: string | undefined;
  sandboxEnabled: boolean;
}

export interface ClaudeModelFallbackTransition {
  originalModel: string;
  fallbackModel: string;
}

export interface ClaudeTranslatorConfig {
  sessionCwd: string | undefined;
  sandboxEnabled: boolean;
  injectedTools: ReadonlyMap<string, ClaudeInjectedTool>;
}

export interface ClaudeTurnMirror {
  turnOpen: boolean;
  pendingInputs: number;
  segment: number;
}

export interface ClaudeThreadDialectState {
  mirror: ClaudeTurnMirror;
  awaitingProviderOutput: boolean;
  cumulativeTokens: ThreadEventTokenUsageBreakdown;
  latestRequestContextTokens: number | undefined;
  latestProviderCheckpointId: string | undefined;
  lastModelFallback:
    | (ClaudeModelFallbackTransition & { segment: number })
    | undefined;
  lastRateLimitsSignature: string | undefined;
  armedHardRateLimitRejection: { detail: string; segment: number } | undefined;
  assistantError:
    | { code: ClaudeAssistantMessageError; creditError?: string }
    | undefined;
  selectedModel: string | null;
  selectedModelContextWindow: number | null;
  suppressUnacceptedTurnStart: boolean;
  /** Follow-up queued while a turn is open; Claude may run it as its own turn (#3518). */
  followUpQueued: boolean;
  /** Visible assistant text already appeared this turn, so a hook stop is not silent (#1036). */
  turnReplied: boolean;
  openCompaction: { segment: number } | undefined;
  /** Open thinking channels keyed by `parent\0channel` -> whether non-whitespace streamed. */
  openThinkingChannels: Map<string, boolean>;
  startedTools: Map<string, ClaudeClassifiedTool>;
  /** Kept past tool_result because Claude can background Bash and emit task_started late (#3600). */
  forwardedToolUseIds: Set<string>;
  tasksById: ClaudeTaskMap;
  taskPlan: ClaudeTaskPlanState;
}

export const ASSISTANT_STREAM_KEY = "assistant";
export const PLAN_STEPS_CHANNEL = "planSteps";

export function thinkingStreamChannel(contentIndex: number): string {
  return `thinking-${contentIndex}`;
}

export function createThreadDialectState(): ClaudeThreadDialectState {
  return {
    mirror: { turnOpen: false, pendingInputs: 0, segment: 0 },
    awaitingProviderOutput: false,
    cumulativeTokens: ZERO_TOKEN_USAGE,
    latestRequestContextTokens: undefined,
    latestProviderCheckpointId: undefined,
    lastModelFallback: undefined,
    lastRateLimitsSignature: undefined,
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

function openMirrorTurn(state: ClaudeThreadDialectState): void {
  if (state.mirror.turnOpen) return;
  state.suppressUnacceptedTurnStart = false;
  state.followUpQueued = false;
  state.awaitingProviderOutput = false;
  state.lastRateLimitsSignature = undefined;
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

function closeMirrorTurn(state: ClaudeThreadDialectState): void {
  state.mirror.turnOpen = false;
  state.awaitingProviderOutput = false;
  state.armedHardRateLimitRejection = undefined;
  state.assistantError = undefined;
  state.openThinkingChannels.clear();
  state.startedTools.clear();
  state.forwardedToolUseIds.clear();
}

export function applyTurnMirror(
  state: ClaudeThreadDialectState,
  deltas: ThreadDelta[],
): ThreadDelta[] {
  for (const delta of deltas) {
    if (delta.kind === "input.accepted") {
      if (!state.mirror.turnOpen) state.mirror.pendingInputs += 1;
    } else if (delta.kind === "turn.open") {
      openMirrorTurn(state);
      state.awaitingProviderOutput = false;
    } else if (delta.kind === "turn.boundary") {
      if (
        state.mirror.turnOpen ||
        (delta.claimIfIdle === true && state.mirror.pendingInputs > 0)
      ) {
        openMirrorTurn(state);
        closeMirrorTurn(state);
      }
    } else if (delta.kind === "provider.error") {
      if (delta.threadScoped === true) continue;
      if (!state.mirror.turnOpen && state.mirror.pendingInputs > 0) {
        openMirrorTurn(state);
      }
      if (delta.settlesTurn === true && state.mirror.turnOpen) {
        closeMirrorTurn(state);
      }
    } else if (delta.kind === "session.ended") {
      if (state.mirror.turnOpen || state.mirror.pendingInputs > 0) {
        openMirrorTurn(state);
        closeMirrorTurn(state);
      }
    }
  }
  return deltas;
}

export function isTurnStartSuppressed(
  state: ClaudeThreadDialectState,
  topLevelOutput = false,
): boolean {
  if (!state.suppressUnacceptedTurnStart) return false;
  if (state.mirror.turnOpen || state.mirror.pendingInputs > 0) return false;
  // Allow Claude's top-level reply to a queued follow-up held past a failed turn (#3518).
  return !(topLevelOutput && state.followUpQueued);
}

export function isDuplicateModelFallback(
  state: ClaudeThreadDialectState,
  transition: ClaudeModelFallbackTransition,
): boolean {
  const prev = state.lastModelFallback;
  return (
    prev !== undefined &&
    prev.segment === state.mirror.segment &&
    prev.originalModel === transition.originalModel &&
    prev.fallbackModel === transition.fallbackModel
  );
}

export function rememberModelFallback(
  state: ClaudeThreadDialectState,
  transition: ClaudeModelFallbackTransition,
): void {
  if (state.mirror.segment === 0) return;
  state.lastModelFallback = { ...transition, segment: state.mirror.segment };
}

export function sanitizeRawEvent(rawEvent: JsonRpcMessage): ProviderRawEvent {
  const parsed = providerRawEventSchema.safeParse(rawEvent);
  if (parsed.success) return parsed.data;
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

export function noTurnFallbackFor(
  rawMessage: unknown,
  context: ClaudeDeltaTranslationContext | undefined,
): DeltaNoTurnFallback {
  const envelope: JsonRpcMessage = {
    jsonrpc: "2.0",
    method: "sdk/message",
    params: {
      ...(context?.threadId ? { threadId: context.threadId } : {}),
      message: rawMessage,
    },
  };
  return {
    raw: sanitizeRawEvent(envelope),
    rawType: claudeCodeVisibilityMetadata.describeRawEvent(envelope).kind,
  };
}

export function unexpectedSdkEventDeltas(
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

export function unhandledEnvelopeDeltas(
  rawEvent: JsonRpcMessage,
  parentRef: string | undefined,
): ThreadDelta[] {
  const description = claudeCodeVisibilityMetadata.describeRawEvent(rawEvent);
  if (description.coverage !== "unknown") return [];
  return [
    {
      kind: "unhandled",
      raw: sanitizeRawEvent(rawEvent),
      rawType: description.kind,
      vouchedTurn: true,
      ...(parentRef ? { parentRef } : {}),
    },
  ];
}

export function planStepsSnapshotDelta(
  steps: ThreadEventPlanStep[],
  parentRef: string | undefined,
): ThreadDelta {
  return {
    kind: "item.close",
    key: {
      channel: PLAN_STEPS_CHANNEL,
      ...(parentRef ? { parentRef } : {}),
    },
    status: "completed",
    item: { type: "planSteps", steps },
    presentation: planStepsPresentation(steps),
  };
}
