import {
  addTokenUsage,
  type ProviderErrorInfo,
  type ThreadDelta,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  buildClaudeProviderErrorInfo,
  requiresUsageCredits,
} from "../error-info.js";
import {
  claudeResultMessageSchema,
  type ClaudeResultMessage,
} from "../schemas.js";
import {
  extractClaudeContextWindowUsage,
  extractClaudeResultTokenUsage,
} from "../sdk-extraction.js";
import { hasCompletionBlockingClaudeTasks } from "../task-translation.js";
import {
  applyTurnMirror,
  unexpectedSdkEventDeltas,
  type ClaudeDeltaTranslationContext,
  type ClaudeThreadDialectState,
} from "./state.js";

const RESULT_SUBTYPE_MESSAGES: Readonly<Record<string, string>> = {
  error_during_execution: "Claude Code failed during execution.",
  error_max_budget_usd: "Claude Code exceeded the configured budget.",
  error_max_structured_output_retries:
    "Claude Code exhausted structured output retries.",
  error_max_turns: "Claude Code reached the maximum number of turns.",
};

function resolveResultErrorDetail(
  msg: ClaudeResultMessage,
  creditError: string | undefined,
): string {
  if (msg.is_error && typeof msg.result === "string" && msg.result.trim()) {
    return msg.result;
  }
  const nonEmptyErrors = (msg.errors ?? [])
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (nonEmptyErrors.length > 0) return nonEmptyErrors.join("\n");
  return (
    creditError ??
    RESULT_SUBTYPE_MESSAGES[msg.subtype] ??
    `Claude Code result failed: ${msg.subtype}`
  );
}

function appendUsageAndContextDeltas(
  state: ClaudeThreadDialectState,
  msg: ClaudeResultMessage,
  deltas: ThreadDelta[],
): void {
  const ctxUsage = extractClaudeContextWindowUsage({
    fallbackModelContextWindow: state.selectedModelContextWindow,
    latestRequestContextTokens: state.latestRequestContextTokens,
    message: msg,
    selectedModel: state.selectedModel,
  });
  if (ctxUsage !== undefined) {
    if (ctxUsage.modelContextWindow !== null) {
      state.selectedModelContextWindow = ctxUsage.modelContextWindow;
    }
    deltas.push({
      kind: "contextWindow",
      used: ctxUsage.usedTokens,
      size: ctxUsage.modelContextWindow,
      estimated: true,
      attach: "open",
    });
  }

  const tokenUsage = extractClaudeResultTokenUsage(msg);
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
        ctxUsage?.modelContextWindow ?? tokenUsage.modelContextWindow,
    });
  }
}

function buildFailureErrorDelta(args: {
  assistantError: ClaudeThreadDialectState["assistantError"];
  msg: ClaudeResultMessage;
  rateLimitRejection: { detail: string } | undefined;
  resultFailed: boolean;
  silentHookStop: boolean;
}): ThreadDelta {
  const detailText = args.silentHookStop
    ? "A Claude Code hook stopped Claude before it replied. Check your Claude Code hooks."
    : resolveResultErrorDetail(args.msg, args.assistantError?.creditError);
  const baseInfo = buildClaudeProviderErrorInfo({
    ...(args.assistantError !== undefined
      ? { code: args.assistantError.code }
      : {}),
    httpStatusCode: args.msg.api_error_status,
    resultSubtype: args.msg.subtype,
    detail: detailText,
  });
  let errorInfo: ProviderErrorInfo | null =
    args.rateLimitRejection === undefined
      ? baseInfo
      : {
          category: "rate-limit",
          providerCode: baseInfo?.providerCode ?? "rate_limit_event",
          httpStatusCode: baseInfo?.httpStatusCode ?? null,
        };
  // Models requiring separately billed usage credits report rate_limit; promote to billing.
  if (requiresUsageCredits(detailText)) {
    errorInfo = {
      category: "billing",
      providerCode: "usage_credits_required",
      httpStatusCode: errorInfo?.httpStatusCode ?? null,
    };
  }
  return {
    kind: "provider.error",
    message: "Provider error",
    detail:
      args.resultFailed || requiresUsageCredits(detailText)
        ? detailText
        : (args.rateLimitRejection?.detail ?? detailText),
    ...(errorInfo !== null ? { errorInfo } : {}),
  };
}

export function translateResultMessage(
  state: ClaudeThreadDialectState,
  event: unknown,
  context: ClaudeDeltaTranslationContext | undefined,
): ThreadDelta[] {
  const parsed = claudeResultMessageSchema.safeParse(event);
  if (!parsed.success) return unexpectedSdkEventDeltas(event, context);

  const msg = parsed.data;
  const mayClaimPending =
    msg.origin === undefined || msg.origin.kind === "human";
  if (
    (!state.mirror.turnOpen && state.mirror.pendingInputs === 0) ||
    (!mayClaimPending &&
      (!state.mirror.turnOpen || state.awaitingProviderOutput))
  ) {
    return [];
  }

  const deltas = applyTurnMirror(state, [{ kind: "turn.open" }]);
  appendUsageAndContextDeltas(state, msg, deltas);

  const rateLimitRejection =
    state.mirror.turnOpen &&
    state.armedHardRateLimitRejection?.segment === state.mirror.segment
      ? state.armedHardRateLimitRejection
      : undefined;
  const resultFailed = msg.is_error === true || msg.subtype.startsWith("error");
  // Hook stop (`continue: false`) reports success; fail when silent (#1036).
  const hookStopped = !resultFailed && msg.terminal_reason === "hook_stopped";
  const silentHookStop = hookStopped && !state.turnReplied;
  const failed =
    resultFailed || silentHookStop || rateLimitRejection !== undefined;

  if (hookStopped && !failed) {
    deltas.push({
      kind: "provider.warning",
      summary: "A Claude Code hook stopped this turn",
      details: "Claude may not have finished. Check your Claude Code hooks.",
      vouchedTurn: true,
    });
  }
  if (failed) {
    deltas.push(
      buildFailureErrorDelta({
        assistantError: state.assistantError,
        msg,
        rateLimitRejection,
        resultFailed,
        silentHookStop,
      }),
    );
  }

  state.armedHardRateLimitRejection = undefined;
  state.assistantError = undefined;
  if (!failed && hasCompletionBlockingClaudeTasks(state.tasksById)) {
    return deltas;
  }

  state.suppressUnacceptedTurnStart =
    resultFailed || rateLimitRejection !== undefined;
  deltas.push(
    ...applyTurnMirror(state, [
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
