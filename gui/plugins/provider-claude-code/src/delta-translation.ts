import {
  errorEnvelopeSchema,
  jsonRpcEnvelopeSchema,
  sdkMessageEnvelopeSchema,
  threadIdentityEnvelopeSchema,
  type ClientTurnRequestId,
  type ProviderRuntimeEvent,
  type ThreadDelta,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { translateAssistantMessage } from "./delta/assistant-message.js";
import { translateRateLimitEvent } from "./delta/rate-limit-event.js";
import { translateResultMessage } from "./delta/result-message.js";
import {
  ASSISTANT_STREAM_KEY,
  applyTurnMirror,
  createThreadDialectState,
  isTurnStartSuppressed,
  unexpectedSdkEventDeltas,
  unhandledEnvelopeDeltas,
  type ClaudeDeltaTranslationContext,
  type ClaudeDeltaTranslatorOptions,
  type ClaudeThreadDialectState,
  type ClaudeTranslatorConfig,
} from "./delta/state.js";
import { translateStreamEvent } from "./delta/stream-event.js";
import { translateSystemMessage } from "./delta/system-message.js";
import { translateUserMessage } from "./delta/user-message.js";
import {
  claudeConversationResetMessageSchema,
  claudeSdkMessageTypeSchema,
} from "./schemas.js";
import {
  getNestedParentToolUseId,
  resolveClaudeModelContextWindowHint,
} from "./sdk-extraction.js";
import { buildInterruptedClaudeTaskDeltas } from "./task-translation.js";
import type { ClaudeInjectedTool } from "./tool-classification.js";

export type { ClaudeDeltaTranslationContext, ClaudeDeltaTranslatorOptions };

function translateConversationReset(
  state: ClaudeThreadDialectState,
  event: unknown,
  context: ClaudeDeltaTranslationContext | undefined,
): ThreadDelta[] {
  if (!claudeConversationResetMessageSchema.safeParse(event).success) {
    return unexpectedSdkEventDeltas(event, context);
  }
  if (isTurnStartSuppressed(state)) return [];
  return applyTurnMirror(state, [
    { kind: "turn.open" },
    { kind: "context.cleared" },
  ]);
}

function dispatchSdkPayload(
  state: ClaudeThreadDialectState,
  event: unknown,
  context: ClaudeDeltaTranslationContext | undefined,
  config: ClaudeTranslatorConfig,
): ThreadDelta[] {
  const kind = claudeSdkMessageTypeSchema.safeParse(event);
  if (!kind.success) return [];

  switch (kind.data.type) {
    case "conversation_reset":
      return translateConversationReset(state, event, context);
    case "system":
      return translateSystemMessage(state, event, context);
    case "assistant":
      return translateAssistantMessage(state, event, context, config);
    case "stream_event":
      return translateStreamEvent(state, event, context);
    case "user":
      return translateUserMessage(state, event, context, config);
    case "result":
      return translateResultMessage(state, event, context);
    case "rate_limit_event":
      return translateRateLimitEvent(state, event, context);
  }
}

class ClaudeDeltaTranslatorImpl {
  private readonly threads = new Map<string, ClaudeThreadDialectState>();
  private readonly config: ClaudeTranslatorConfig;

  constructor(options: ClaudeDeltaTranslatorOptions) {
    this.config = {
      injectedTools: new Map(),
      sandboxEnabled: options.sandboxEnabled,
      sessionCwd: options.cwd,
    };
  }

  private getOrCreateState(threadId: string | undefined) {
    const key = threadId ?? "";
    let state = this.threads.get(key);
    if (!state) {
      state = createThreadDialectState();
      this.threads.set(key, state);
    }
    return state;
  }

  translate(
    event: ProviderRuntimeEvent | unknown,
    context?: ClaudeDeltaTranslationContext,
  ): ThreadDelta[] {
    const sdkEnv = sdkMessageEnvelopeSchema.safeParse(event);
    if (sdkEnv.success) {
      const payload = sdkEnv.data.params.message;
      const nestedParentId = getNestedParentToolUseId(payload);
      const parentToolCallId = nestedParentId
        ? nestedParentId
        : (sdkEnv.data.params.parent_tool_use_id ?? context?.parentToolCallId);
      const deltas = this.translate(payload, {
        ...context,
        ...(parentToolCallId ? { parentToolCallId } : {}),
      });
      return deltas.length > 0
        ? deltas
        : unhandledEnvelopeDeltas(
            {
              jsonrpc: "2.0",
              method: sdkEnv.data.method,
              params: sdkEnv.data.params,
            },
            parentToolCallId,
          );
    }

    const identity = threadIdentityEnvelopeSchema.safeParse(event);
    if (identity.success) {
      const id = identity.data.params.providerThreadId;
      return id ? [{ kind: "thread.identity", providerThreadId: id }] : [];
    }

    const errorEnv = errorEnvelopeSchema.safeParse(event);
    if (errorEnv.success) {
      return this.translateErrorEnvelope(
        errorEnv.data.params?.message ?? "unknown error",
        context?.threadId,
      );
    }

    const genericEnv = jsonRpcEnvelopeSchema.safeParse(event);
    if (genericEnv.success) {
      return unhandledEnvelopeDeltas(
        {
          jsonrpc: "2.0",
          method: genericEnv.data.method,
          ...(genericEnv.data.params ? { params: genericEnv.data.params } : {}),
        },
        context?.parentToolCallId,
      );
    }

    return dispatchSdkPayload(
      this.getOrCreateState(context?.threadId),
      event,
      context,
      this.config,
    );
  }

  private translateErrorEnvelope(
    detail: string,
    threadId: string | undefined,
  ): ThreadDelta[] {
    if (!threadId) {
      return [
        {
          kind: "provider.error",
          message: "Provider error",
          detail,
          threadScoped: true,
        },
      ];
    }
    const state = this.getOrCreateState(threadId);
    if (isTurnStartSuppressed(state)) return [];
    return applyTurnMirror(state, [
      { kind: "turn.open" },
      {
        kind: "provider.error",
        message: "Provider error",
        detail,
        settlesTurn: true,
      },
    ]);
  }

  acceptInput(
    threadId: string,
    clientRequestId: ClientTurnRequestId,
    acceptOptions?: { openTurn?: boolean },
  ): ThreadDelta[] {
    const state = this.getOrCreateState(threadId);
    state.suppressUnacceptedTurnStart = false;
    if (acceptOptions?.openTurn === true && !state.mirror.turnOpen) {
      const deltas = applyTurnMirror(state, [
        { kind: "turn.open" },
        { kind: "input.accepted", clientRequestId },
      ]);
      state.awaitingProviderOutput = true;
      return deltas;
    }
    if (state.mirror.turnOpen) state.followUpQueued = true;
    return applyTurnMirror(state, [
      { kind: "input.accepted", clientRequestId },
    ]);
  }

  cancelInput(
    threadId: string,
    clientRequestId: ClientTurnRequestId,
  ): ThreadDelta[] {
    return applyTurnMirror(this.getOrCreateState(threadId), [
      { kind: "input.accepted", clientRequestId },
      { kind: "session.ended" },
    ]);
  }

  closeOpenStreamChannels(threadId: string): ThreadDelta[] {
    const state = this.threads.get(threadId);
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

  buildEndedTaskDeltas(threadId: string): ThreadDelta[] {
    // Claude exited: close its commands, agents, and workflows too (#2228).
    return buildInterruptedClaudeTaskDeltas({
      tasks: this.getOrCreateState(threadId).tasksById,
    });
  }

  buildSessionSettlementDeltas(
    threadId: string,
    includeUnopenedTurn = false,
  ): ThreadDelta[] {
    const state = this.getOrCreateState(threadId);
    const deltas: ThreadDelta[] = [];
    state.followUpQueued = false;
    if (
      state.mirror.turnOpen ||
      (includeUnopenedTurn && state.mirror.pendingInputs > 0)
    ) {
      deltas.push(...applyTurnMirror(state, [{ kind: "session.ended" }]));
    }
    if (includeUnopenedTurn) state.suppressUnacceptedTurnStart = true;
    deltas.push(...this.buildEndedTaskDeltas(threadId));
    return deltas;
  }

  configureInjectedTools(tools: readonly ClaudeInjectedTool[]): void {
    this.config.injectedTools = new Map(tools.map((tool) => [tool.name, tool]));
  }

  getClaudeModelContextWindow(threadId: string) {
    const state = this.threads.get(threadId);
    return {
      modelContextWindow: state?.selectedModelContextWindow ?? null,
      selectedModel: state?.selectedModel ?? null,
    };
  }

  hasOpenTurn(threadId: string): boolean {
    return this.threads.get(threadId)?.mirror.turnOpen === true;
  }

  runningTaskIds(threadId: string): string[] {
    const ids: string[] = [];
    for (const [taskId, task] of this.getOrCreateState(threadId).tasksById) {
      if (!task.terminal) ids.push(taskId);
    }
    return ids;
  }

  setClaudeModelContextWindowHint(threadId: string, model: string): void {
    const state = this.getOrCreateState(threadId);
    state.selectedModel = model;
    state.selectedModelContextWindow =
      resolveClaudeModelContextWindowHint(model);
  }
}

export function createClaudeDeltaTranslator(
  options: ClaudeDeltaTranslatorOptions,
): ClaudeDeltaTranslator {
  return new ClaudeDeltaTranslatorImpl(options);
}

export type ClaudeDeltaTranslator = ClaudeDeltaTranslatorImpl;
