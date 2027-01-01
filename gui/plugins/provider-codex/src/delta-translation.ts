import { commandGuardBlockReason } from "@cloudroom/plugin-sdk/internal/command-guard";
import {
  experimental_presentationTitle as presentationTitle,
  providerRawEventSchema,
  type JsonRpcMessage,
  type ProviderRawEvent,
  type ProviderRuntimeEvent,
  type ThreadDelta,
  type ThreadEventTurnStatus,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  buildCodexProviderErrorDelta,
  blockedHookTurn,
  buildHookFailureWarning,
  checkAndRecordTerminalErrorDuplicate,
  clearErrorTrackingForThread,
  codexMcpStartupReason,
  codexPluginMcpWarning,
  detectPreModelFailureHint,
  maybeWindowsSandboxWarning,
  MCP_COMMAND_NOT_FOUND,
  popCodexRetryError,
  recoverUnparseableTurnCompletion,
  SAFE_MCP_SERVER_NAME_RE,
  type CodexErrorTrackingState,
} from "./delta-errors.js";
import { translateCodexItem, type CodexInjectedTool } from "./delta-items.js";
import {
  applyCodexRateLimitUpdate,
  codexRateLimitsDelta,
  resolveCodexRateLimits,
  type CodexRateLimitStore,
} from "./delta-rate-limits.js";
import {
  CODEX_GOAL_EXTENSION_KIND,
  type CodexGoalState,
} from "./extension-kinds.js";
import { planStepsPresentation } from "./presentation.js";
import {
  codexBridgeEnvelopeSchema,
  codexHandledEventSchema,
  isHandledCodexMethod,
  type CodexHandledEvent,
  type CodexTurnStatus,
} from "./schemas.js";
import { codexVisibilityMetadata } from "./visibility.js";

export {
  applyCodexRateLimitUpdate,
  codexMcpStartupReason,
  codexPluginMcpWarning,
  codexRateLimitsDelta,
  type CodexInjectedTool,
};

export interface CodexEventTranslationState
  extends CodexRateLimitStore, CodexErrorTrackingState {
  injectedToolsByName: Map<string, CodexInjectedTool>;
}

export function createCodexEventTranslationState(): CodexEventTranslationState {
  return {
    rateLimitsByLimitId: new Map(),
    codexSentRateLimits: false,
    injectedToolsByName: new Map(),
    retryErrorsByTurnKey: new Map(),
    lastTerminalErrorByThreadId: new Map(),
    windowsSandboxWarned: false,
  };
}

export function setCodexInjectedTools(
  state: CodexEventTranslationState,
  tools: readonly CodexInjectedTool[],
): void {
  state.injectedToolsByName = new Map(tools.map((tool) => [tool.name, tool]));
}

export function clearCodexEventTranslationThreadState(
  state: CodexEventTranslationState,
  threadId: string,
): void {
  clearErrorTrackingForThread(state, threadId);
}

const TURN_STATUS_MAP: Readonly<
  Record<CodexTurnStatus, ThreadEventTurnStatus>
> = {
  completed: "completed",
  failed: "failed",
  interrupted: "interrupted",
  inProgress: "completed",
};

const TEXT_DELTA_CHANNELS = {
  "item/agentMessage/delta": "agentMessage",
  "item/reasoning/summaryTextDelta": "reasoningSummary",
  "item/reasoning/textDelta": "reasoningText",
  "item/plan/delta": "plan",
} as const;

const OUTPUT_DELTA_CHANNELS = {
  "item/commandExecution/outputDelta": "command",
  "item/fileChange/outputDelta": "fileChange",
} as const;

function serializeRawEvent(message: JsonRpcMessage): ProviderRawEvent {
  const parsed = providerRawEventSchema.safeParse(message);
  if (parsed.success) return parsed.data;
  return {
    jsonrpc: "2.0",
    ...(message.id !== undefined ? { id: message.id } : {}),
    method: message.method,
    params: {
      serializationError:
        "Provider raw event params were not JSON-serializable.",
    },
  };
}

function buildUnhandledDeltas(args: {
  rawEvent: JsonRpcMessage;
  rawType?: string;
  providerTurnId?: string;
}): ThreadDelta[] {
  const described = codexVisibilityMetadata.describeRawEvent(args.rawEvent);
  if (described.coverage !== "unknown" && args.rawType === undefined) return [];
  return [
    {
      kind: "unhandled",
      raw: serializeRawEvent(args.rawEvent),
      rawType: args.rawType ?? described.kind,
      vouchedTurn: args.providerTurnId !== undefined,
      ...(args.providerTurnId !== undefined
        ? { providerTurnId: args.providerTurnId }
        : {}),
    },
  ];
}

function mapTokenBreakdown(
  raw: Extract<
    CodexHandledEvent,
    { method: "thread/tokenUsage/updated" }
  >["params"]["tokenUsage"]["total"],
) {
  return {
    totalTokens: raw.totalTokens,
    inputTokens: raw.inputTokens,
    cachedInputTokens: raw.cachedInputTokens,
    cacheReadInputTokens: raw.cachedInputTokens,
    ...(raw.cacheWriteInputTokens !== undefined
      ? { cacheWriteInputTokens: raw.cacheWriteInputTokens }
      : {}),
    outputTokens: raw.outputTokens,
    reasoningOutputTokens: raw.reasoningOutputTokens,
  };
}

function translateTurnCompleted(
  params: Extract<CodexHandledEvent, { method: "turn/completed" }>["params"],
  state: CodexEventTranslationState,
): ThreadDelta[] {
  const { threadId, turn } = params;
  const status = TURN_STATUS_MAP[turn.status];
  const failure =
    status === "failed" && turn.error
      ? { threadId, turnId: turn.id, error: turn.error, willRetry: false }
      : null;
  const hint = turn.error ? detectPreModelFailureHint(turn.error) : null;

  const out: ThreadDelta[] = [];
  if (failure) {
    if (!checkAndRecordTerminalErrorDuplicate(state, failure, true)) {
      out.push(buildCodexProviderErrorDelta(state, failure));
    }
  } else {
    state.lastTerminalErrorByThreadId.delete(threadId);
  }
  popCodexRetryError(state, threadId, turn.id);

  // Put the retry note ahead of the raw error because batched parent notifications truncate at 300 chars (#2771).
  let boundaryError: { message: string } | undefined;
  if (turn.error?.message) {
    const formatted = hint
      ? [
          hint.retry,
          turn.error.message,
          [hint.cause, hint.check].filter(Boolean).join(" "),
        ]
          .filter(Boolean)
          .join("\n")
      : turn.error.message;
    boundaryError = { message: formatted };
  }

  out.push({
    kind: "turn.boundary",
    providerTurnId: turn.id,
    status,
    ...(boundaryError ? { error: boundaryError } : {}),
    ...(status === "completed" || status === "interrupted"
      ? { providerCheckpointId: turn.id }
      : {}),
  });
  return out;
}

function translateMcpStartupFailure(
  params: Extract<
    CodexHandledEvent,
    { method: "mcpServer/startupStatus/updated" }
  >["params"],
): ThreadDelta[] {
  if (params.status !== "failed") return [];
  const reason = codexMcpStartupReason(params);
  const name = params.name;
  const hasSafeName =
    typeof name === "string" && SAFE_MCP_SERVER_NAME_RE.test(name);
  const subject = hasSafeName ? `MCP server ${name}` : "An MCP server";
  let inspectCmd = hasSafeName
    ? `Check its setup with \`codex mcp get ${name}\``
    : "See your servers with `codex mcp list`";
  if (hasSafeName && reason !== MCP_COMMAND_NOT_FOUND) {
    inspectCmd += ` or sign in again with \`codex mcp login ${name}\``;
  }
  const followUp =
    name === "codex_apps"
      ? ""
      : ` ${inspectCmd}. A new thread picks up the fix. With Codex 0.147 or newer, this thread retries it too, at most once a minute.`;

  return [
    {
      kind: "provider.warning",
      category: "general",
      summary:
        presentationTitle(`${subject} did not start. ${reason}`) ??
        `${subject} did not start`,
      details: `${reason} Run \`codex\` in a terminal to see the full error.${followUp}`,
    },
  ];
}

function translateItemLifecycleEvent(
  event: Extract<
    CodexHandledEvent,
    { method: "item/started" | "item/completed" }
  >,
  rawEvent: JsonRpcMessage,
  state: CodexEventTranslationState,
): ThreadDelta[] {
  const translated = translateCodexItem(
    event.params.item,
    state.injectedToolsByName,
  );
  if (translated.kind === "ignored") return [];
  if (translated.kind === "unhandled") {
    return buildUnhandledDeltas({
      rawEvent,
      rawType: event.method,
      providerTurnId: event.params.turnId,
    });
  }
  const key = { providerItemId: event.params.item.id };
  if (event.method === "item/started") {
    return [
      {
        kind: "item.open",
        key,
        item: translated.shape,
        presentation: translated.presentation,
        providerTurnId: event.params.turnId,
      },
    ];
  }
  const winWarn = maybeWindowsSandboxWarning(
    state,
    translated.shape.type,
    translated.status,
    translated.shape.type === "command"
      ? translated.shape.aggregatedOutput
      : undefined,
  );
  return [
    {
      kind: "item.close",
      key,
      status: translated.status,
      ...(translated.approvalDenied ? { approvalStatus: "denied" } : {}),
      item: translated.shape,
      presentation: translated.presentation,
      providerTurnId: event.params.turnId,
    },
    ...winWarn,
  ];
}

function translateTokenUsageEvent(
  params: Extract<
    CodexHandledEvent,
    { method: "thread/tokenUsage/updated" }
  >["params"],
): ThreadDelta[] {
  const { tokenUsage, turnId } = params;
  return [
    {
      kind: "usage",
      total: mapTokenBreakdown(tokenUsage.total),
      last: mapTokenBreakdown(tokenUsage.last),
      modelContextWindow: tokenUsage.modelContextWindow,
      providerTurnId: turnId,
    },
    {
      kind: "contextWindow",
      used: tokenUsage.last.totalTokens,
      size: tokenUsage.modelContextWindow,
      estimated: false,
      attach: "currentOrLast",
      providerTurnId: turnId,
    },
  ];
}

function translatePlanUpdatedEvent(
  params: Extract<CodexHandledEvent, { method: "turn/plan/updated" }>["params"],
): ThreadDelta[] {
  const steps = params.plan.map((entry) => ({
    step: entry.step,
    status: entry.status === "inProgress" ? ("active" as const) : entry.status,
  }));
  const explanation = params.explanation;
  return [
    {
      kind: "item.close",
      key: { channel: "planSteps" },
      status: "completed",
      item: {
        type: "planSteps",
        steps,
        ...(explanation ? { explanation } : {}),
      },
      presentation: planStepsPresentation({
        steps,
        explanation: explanation ?? null,
      }),
      providerTurnId: params.turnId,
    },
  ];
}

function translateWarningEvent(
  event: Extract<
    CodexHandledEvent,
    {
      method:
        | "deprecationNotice"
        | "configWarning"
        | "warning"
        | "mcpServer/startupStatus/updated";
    }
  >,
): ThreadDelta[] {
  switch (event.method) {
    case "deprecationNotice":
      return [
        {
          kind: "provider.warning",
          category: "deprecation",
          summary: event.params.summary,
          ...(event.params.details ? { details: event.params.details } : {}),
        },
      ];
    case "configWarning":
      return [
        {
          kind: "provider.warning",
          category: "config",
          summary: event.params.summary,
          ...(event.params.details ? { details: event.params.details } : {}),
        },
      ];
    case "warning":
      return [
        {
          kind: "provider.warning",
          category: "general",
          summary: event.params.message,
        },
      ];
    case "mcpServer/startupStatus/updated":
      return translateMcpStartupFailure(event.params);
  }
}

function translateHandledEvent(
  event: CodexHandledEvent,
  rawEvent: JsonRpcMessage,
  state: CodexEventTranslationState,
): ThreadDelta[] {
  switch (event.method) {
    case "account/rateLimits/updated": {
      state.codexSentRateLimits = true;
      const snap = applyCodexRateLimitUpdate(state, event.params.rateLimits);
      return [
        {
          kind: "provider.rateLimits",
          rateLimits: resolveCodexRateLimits(state, snap.limitId ?? "codex"),
        },
      ];
    }
    case "turn/started":
      state.lastTerminalErrorByThreadId.delete(event.params.threadId);
      return [{ kind: "turn.open", providerTurnId: event.params.turn.id }];
    case "turn/completed":
      return translateTurnCompleted(event.params, state);
    case "thread/started": {
      const deltas: ThreadDelta[] = [
        { kind: "thread.started" },
        { kind: "thread.identity", providerThreadId: event.params.thread.id },
      ];
      if (event.params.thread.preview) {
        deltas.push({ kind: "thread.name", name: event.params.thread.preview });
      }
      return deltas;
    }
    case "thread/archived":
    case "thread/unarchived":
      return [];
    case "thread/name/updated":
      return event.params.threadName
        ? [{ kind: "thread.name", name: event.params.threadName }]
        : [];
    case "thread/compacted":
      return [
        { kind: "context.compacted", providerTurnId: event.params.turnId },
      ];
    case "thread/goal/updated": {
      const g = event.params.goal;
      const payload: CodexGoalState = {
        objective: g.objective,
        status: g.status,
        tokenBudget: g.tokenBudget,
        tokensUsed: g.tokensUsed,
        timeUsedSeconds: g.timeUsedSeconds,
      };
      return [
        {
          kind: "extension.state",
          extensionKind: CODEX_GOAL_EXTENSION_KIND,
          payload,
        },
      ];
    }
    case "thread/goal/cleared":
      return [
        {
          kind: "extension.state",
          extensionKind: CODEX_GOAL_EXTENSION_KIND,
          payload: null,
        },
      ];
    case "item/started":
    case "item/completed":
      return translateItemLifecycleEvent(event, rawEvent, state);
    case "item/agentMessage/delta":
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta":
    case "item/plan/delta":
      return [
        {
          kind: "item.textDelta",
          key: { providerItemId: event.params.itemId },
          channel: TEXT_DELTA_CHANNELS[event.method],
          text: event.params.delta,
          providerTurnId: event.params.turnId,
        },
      ];
    case "item/commandExecution/outputDelta":
    case "item/fileChange/outputDelta":
      return [
        {
          kind: "item.outputDelta",
          key: { providerItemId: event.params.itemId },
          channel: OUTPUT_DELTA_CHANNELS[event.method],
          text: event.params.delta,
          providerTurnId: event.params.turnId,
        },
      ];
    case "item/mcpToolCall/progress":
      return [
        {
          kind: "item.progress",
          key: { providerItemId: event.params.itemId },
          ...(event.params.message ? { message: event.params.message } : {}),
          providerTurnId: event.params.turnId,
        },
      ];
    case "thread/tokenUsage/updated":
      return translateTokenUsageEvent(event.params);
    case "turn/plan/updated":
      return translatePlanUpdatedEvent(event.params);
    case "turn/diff/updated":
      return [
        {
          kind: "turn.diff",
          diff: event.params.diff,
          providerTurnId: event.params.turnId,
        },
      ];
    case "error":
      if (
        event.params.willRetry !== true &&
        checkAndRecordTerminalErrorDuplicate(state, event.params, false)
      ) {
        return [];
      }
      return [buildCodexProviderErrorDelta(state, event.params)];
    case "deprecationNotice":
    case "configWarning":
    case "warning":
    case "mcpServer/startupStatus/updated":
      return translateWarningEvent(event);
  }
}

export function translateCodexEventToDeltas(
  event: ProviderRuntimeEvent,
  state: CodexEventTranslationState,
): ThreadDelta[] {
  const envelope = codexBridgeEnvelopeSchema.safeParse(event);
  if (!envelope.success) return [];

  if (envelope.data.method === "hook/completed") {
    const blocked = commandGuardBlockReason(envelope.data.params);
    if (blocked) {
      return [
        {
          kind: "provider.warning",
          category: "general",
          summary: blocked,
          ...blockedHookTurn(envelope.data.params),
        },
      ];
    }
    const hookWarn = buildHookFailureWarning(envelope.data.params);
    if (hookWarn) return [hookWarn];
  }

  const rawEvent: JsonRpcMessage = {
    jsonrpc: "2.0",
    method: envelope.data.method,
    ...(envelope.data.params ? { params: envelope.data.params } : {}),
  };

  const parsed = codexHandledEventSchema.safeParse(rawEvent);
  if (!parsed.success) {
    return [
      ...(isHandledCodexMethod(rawEvent.method)
        ? buildUnhandledDeltas({ rawEvent, rawType: rawEvent.method })
        : buildUnhandledDeltas({ rawEvent })),
      ...recoverUnparseableTurnCompletion(state, rawEvent),
    ];
  }

  return translateHandledEvent(parsed.data, rawEvent, state);
}
