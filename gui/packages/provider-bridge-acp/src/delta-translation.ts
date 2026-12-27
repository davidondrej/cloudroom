import type {
  ThreadEventItemStatus,
  ThreadEventPlanStep,
  ThreadEventTurnStatus,
} from "@cloudroom/domain";
import type { ThreadDelta } from "@cloudroom/provider-bridge-protocol";
import {
  COMPACTION_PRESENTATION,
  errorEnvelopeSchema,
  jsonRpcEnvelopeSchema,
  planStepsPresentation,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import type {
  JsonRpcMessage,
  ProviderRuntimeEvent,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import {
  ACP_COMPACTION_COMPLETED_METHOD,
  ACP_COMPACTION_STARTED_METHOD,
  ACP_FS_WRITE_METHOD,
  ACP_TURN_COMPLETED_METHOD,
  ACP_TURN_STARTED_METHOD,
  ACP_UPDATE_METHOD,
  ACP_WARNING_METHOD,
  acpCompactionCompletedNotificationParamsSchema,
  acpFsWriteNotificationParamsSchema,
  acpTurnCompletedNotificationParamsSchema,
  acpTurnStartedNotificationParamsSchema,
  acpUpdateNotificationParamsSchema,
  acpWarningNotificationParamsSchema,
} from "./bridge-protocol.js";
import {
  applyDialectToolIdentity,
  buildNoTurnFallback,
  buildSuppressedUnhandled,
  buildUnknownMethodUnhandled,
  buildUpdateRawEnvelope,
  categorizeAcpError,
  toItemStatusForTurn,
  toTurnStatus,
  type AcpDeltaTranslationContext,
} from "./delta-helpers.js";
import {
  createAcpToolCallTracker,
  type AcpBoundPermissionToolCall,
  type AcpPermissionToolCallInput,
} from "./delta-tool-tracker.js";
import { GENERIC_ACP_DIALECT, type AcpDialect } from "./dialect.js";
import { fileChangePresentation } from "./presentation.js";
import {
  acpAgentMessageChunkUpdateSchema,
  acpAgentThoughtChunkUpdateSchema,
  acpPlanUpdateSchema,
  acpToolCallUpdateEventSchema,
  acpUsageUpdateSchema,
  extractAcpContentText,
  type AcpSessionUpdate,
  type AcpStopReason,
} from "./wire.js";

export type { AcpBoundPermissionToolCall, AcpPermissionToolCallInput };

export interface AcpDeltaTranslatorOptions {
  cwd?: string | undefined;
  dialect?: AcpDialect | undefined;
}

const STREAM_CHANNEL_ASSISTANT = "assistant";
const STREAM_CHANNEL_THOUGHT = "thought";
const STREAM_CHANNEL_PLAN = "planSteps";

const PLAN_STATUS_MAP: Readonly<
  Record<"pending" | "in_progress" | "completed", ThreadEventPlanStep["status"]>
> = {
  pending: "pending",
  in_progress: "active",
  completed: "completed",
};

function closeReasoningChannel(): ThreadDelta {
  return {
    kind: "item.textClose",
    key: { channel: STREAM_CHANNEL_THOUGHT },
    channel: "reasoningText",
  };
}

export function createAcpDeltaTranslator(
  options: AcpDeltaTranslatorOptions = {},
) {
  const dialect = options.dialect ?? GENERIC_ACP_DIALECT;
  const tracker = createAcpToolCallTracker({
    dialect,
    pathOptions: { cwd: options.cwd },
  });

  const turnErrorByThread = new Map<string, string>();
  const cumulativeMessageByThread = new Map<string, string>();

  function closeAssistantChannel(threadKey?: string): ThreadDelta {
    if (threadKey !== undefined) {
      cumulativeMessageByThread.delete(threadKey);
    } else {
      cumulativeMessageByThread.clear();
    }
    return {
      kind: "item.textClose",
      key: { channel: STREAM_CHANNEL_ASSISTANT },
      channel: "agentMessage",
    };
  }

  function flushOpenStreamsAndTools(
    context: AcpDeltaTranslationContext | undefined,
    itemStatus: ThreadEventItemStatus,
  ): ThreadDelta[] {
    return [
      closeReasoningChannel(),
      closeAssistantChannel(context?.threadId ?? ""),
      ...tracker.drainOpenCalls(context, itemStatus),
    ];
  }

  function translateSessionUpdate(
    update: AcpSessionUpdate,
    context: AcpDeltaTranslationContext | undefined,
  ): ThreadDelta[] {
    const rawEnvelope = buildUpdateRawEnvelope(context, update);
    const threadKey = context?.threadId ?? "";

    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const parsed = acpAgentMessageChunkUpdateSchema.safeParse(update);
        const text = parsed.success
          ? extractAcpContentText(parsed.data.content)
          : undefined;
        if (text === undefined) {
          return buildSuppressedUnhandled(rawEnvelope);
        }
        if (dialect.isNotice?.(text)) {
          return [];
        }
        const mappedError = dialect.errorMessages?.[text.trim()];
        if (mappedError !== undefined) {
          turnErrorByThread.set(threadKey, mappedError);
        }
        const previous = cumulativeMessageByThread.get(threadKey);
        const extendsPrevious =
          previous !== undefined && text.startsWith(previous);
        const resetDeltas: ThreadDelta[] = [];
        if (dialect.cumulativeText) {
          if (previous !== undefined && !extendsPrevious) {
            resetDeltas.push(closeAssistantChannel(threadKey));
          }
          cumulativeMessageByThread.set(threadKey, text);
        }
        const chunkText =
          dialect.cumulativeText && extendsPrevious
            ? text.slice(previous.length)
            : text;
        if (chunkText === "") {
          return [];
        }
        return [
          closeReasoningChannel(),
          ...resetDeltas,
          {
            kind: "item.textDelta",
            key: { channel: STREAM_CHANNEL_ASSISTANT },
            channel: "agentMessage",
            text: mappedError ?? chunkText,
            noTurnFallback: buildNoTurnFallback(rawEnvelope),
          },
        ];
      }

      case "agent_thought_chunk": {
        const parsed = acpAgentThoughtChunkUpdateSchema.safeParse(update);
        const text = parsed.success
          ? extractAcpContentText(parsed.data.content)
          : undefined;
        if (text === undefined) {
          return buildSuppressedUnhandled(rawEnvelope);
        }
        return [
          {
            kind: "item.textDelta",
            key: { channel: STREAM_CHANNEL_THOUGHT },
            channel: "reasoningText",
            text,
            noTurnFallback: buildNoTurnFallback(rawEnvelope),
          },
        ];
      }

      case "tool_call": {
        const parsed = acpToolCallUpdateEventSchema.safeParse(update);
        if (!parsed.success) {
          return buildSuppressedUnhandled(rawEnvelope);
        }
        const event = applyDialectToolIdentity(dialect, parsed.data);
        return [
          closeReasoningChannel(),
          closeAssistantChannel(threadKey),
          tracker.handleToolCallStart(
            context,
            event,
            buildNoTurnFallback(rawEnvelope),
          ),
        ];
      }

      case "tool_call_update": {
        const parsed = acpToolCallUpdateEventSchema.safeParse(update);
        if (!parsed.success) {
          return buildSuppressedUnhandled(rawEnvelope);
        }
        const event = applyDialectToolIdentity(dialect, parsed.data);
        return tracker.handleToolCallUpdate(
          context,
          event,
          buildNoTurnFallback(rawEnvelope),
          () => buildSuppressedUnhandled(rawEnvelope),
        );
      }

      case "plan": {
        const parsed = acpPlanUpdateSchema.safeParse(update);
        if (!parsed.success) {
          return buildSuppressedUnhandled(rawEnvelope);
        }
        const steps: ThreadEventPlanStep[] = parsed.data.entries.map((e) => ({
          step: e.content,
          ...(e.status !== undefined
            ? { status: PLAN_STATUS_MAP[e.status] }
            : {}),
        }));
        return [
          {
            kind: "item.close",
            key: { channel: STREAM_CHANNEL_PLAN },
            status: "completed",
            item: { type: "planSteps", steps },
            presentation: planStepsPresentation(steps),
            noTurnFallback: buildNoTurnFallback(rawEnvelope),
          },
        ];
      }

      case "usage_update": {
        const parsed = acpUsageUpdateSchema.safeParse(update);
        if (!parsed.success) {
          return [];
        }
        return [
          {
            kind: "contextWindow",
            used: parsed.data.used,
            size: parsed.data.size,
            estimated: false,
            attach: "open",
          },
        ];
      }

      default:
        return buildUnknownMethodUnhandled(rawEnvelope);
    }
  }

  function finishTurn(
    stopReason: AcpStopReason,
    context: AcpDeltaTranslationContext | undefined,
  ): ThreadDelta[] {
    const threadKey = context?.threadId ?? "";
    const turnStatus = toTurnStatus(stopReason);
    const savedError = turnErrorByThread.get(threadKey);
    turnErrorByThread.delete(threadKey);
    cumulativeMessageByThread.delete(threadKey);

    const promotedBackground =
      dialect.id === "antigravity" && stopReason === "end_turn"
        ? tracker.promoteAntigravityBackgroundCommands(context)
        : [];

    return [
      ...flushOpenStreamsAndTools(context, toItemStatusForTurn(turnStatus)),
      ...promotedBackground,
      {
        kind: "turn.boundary",
        status: turnStatus,
        ...(turnStatus === "failed"
          ? {
              error: {
                message: savedError ?? `Agent stopped the turn: ${stopReason}`,
              },
            }
          : {}),
        claimIfIdle: true,
      },
    ];
  }

  function translateAcpEvent(
    event: ProviderRuntimeEvent,
    context?: AcpDeltaTranslationContext,
  ): ThreadDelta[] {
    const errParsed = errorEnvelopeSchema.safeParse(event);
    if (errParsed.success) {
      const threadKey = context?.threadId ?? "";
      const closedOpen = tracker.drainOpenCalls(context, "failed", true);
      tracker.clearThread(context);
      turnErrorByThread.delete(threadKey);
      cumulativeMessageByThread.delete(threadKey);

      const detail = errParsed.data.params?.message ?? "unknown error";
      const rawStatus = errParsed.data.params?.httpStatus;
      const httpStatusCode = typeof rawStatus === "number" ? rawStatus : null;
      const category = categorizeAcpError(detail, httpStatusCode);

      return [
        ...closedOpen,
        {
          kind: "provider.error",
          message: "Provider error",
          detail,
          ...(category !== undefined
            ? { errorInfo: { category, providerCode: null, httpStatusCode } }
            : {}),
          settlesTurn: true,
        },
      ];
    }

    const rpc = jsonRpcEnvelopeSchema.safeParse(event);
    if (!rpc.success) {
      return [];
    }

    const { method, params } = rpc.data;
    switch (method) {
      case ACP_TURN_STARTED_METHOD: {
        if (!acpTurnStartedNotificationParamsSchema.safeParse(params).success) {
          return [];
        }
        tracker.clearThread(context);
        return [{ kind: "turn.open" }];
      }

      case ACP_TURN_COMPLETED_METHOD: {
        const parsed =
          acpTurnCompletedNotificationParamsSchema.safeParse(params);
        return parsed.success
          ? finishTurn(parsed.data.stopReason, context)
          : [];
      }

      case ACP_COMPACTION_STARTED_METHOD: {
        if (!acpTurnStartedNotificationParamsSchema.safeParse(params).success) {
          return [];
        }
        tracker.clearThread(context);
        return [
          { kind: "turn.open" },
          {
            kind: "item.open",
            key: { channel: "compaction" },
            item: { type: "compaction" },
            presentation: COMPACTION_PRESENTATION,
          },
        ];
      }

      case ACP_COMPACTION_COMPLETED_METHOD: {
        const parsed =
          acpCompactionCompletedNotificationParamsSchema.safeParse(params);
        if (!parsed.success) {
          return [];
        }
        const status = parsed.data.status;
        const turnStatus: ThreadEventTurnStatus =
          status === "skipped" ? "completed" : status;
        const deltas: ThreadDelta[] = flushOpenStreamsAndTools(
          context,
          toItemStatusForTurn(turnStatus),
        );
        if (status === "completed") {
          deltas.push({ kind: "context.compacted" });
        } else if (status === "skipped") {
          deltas.push({
            kind: "provider.warning",
            category: "compaction-skipped",
            summary: "Context compaction skipped",
            details: parsed.data.detail,
            vouchedTurn: true,
          });
        }
        deltas.push({
          kind: "turn.boundary",
          status: turnStatus,
          ...(status === "failed"
            ? { error: { message: parsed.data.error } }
            : {}),
        });
        return deltas;
      }

      case ACP_UPDATE_METHOD: {
        const parsed = acpUpdateNotificationParamsSchema.safeParse(params);
        return parsed.success
          ? translateSessionUpdate(parsed.data.update, context)
          : [];
      }

      case ACP_FS_WRITE_METHOD: {
        const parsed = acpFsWriteNotificationParamsSchema.safeParse(params);
        if (!parsed.success) {
          return [];
        }
        if (tracker.mergeFsWrite(context, parsed.data)) {
          return [];
        }
        const rawMessage: JsonRpcMessage = {
          jsonrpc: "2.0",
          method: ACP_FS_WRITE_METHOD,
          params: parsed.data,
        };
        return [
          {
            kind: "item.close",
            key: { channel: "fs-write" },
            status: "completed",
            item: {
              type: "fileChange",
              changes: [
                {
                  path: parsed.data.path,
                  kind: parsed.data.kind,
                  ...(parsed.data.oldText !== undefined
                    ? { oldText: parsed.data.oldText }
                    : {}),
                  newText: parsed.data.content,
                },
              ],
            },
            presentation: fileChangePresentation({
              verb: parsed.data.kind,
              paths: [parsed.data.path],
            }),
            noTurnFallback: buildNoTurnFallback(rawMessage),
          },
        ];
      }

      case ACP_WARNING_METHOD: {
        const parsed = acpWarningNotificationParamsSchema.safeParse(params);
        if (!parsed.success) {
          return [];
        }
        return [
          {
            kind: "provider.warning",
            summary: parsed.data.summary,
            ...(parsed.data.details ? { details: parsed.data.details } : {}),
            vouchedTurn: true,
          },
        ];
      }

      default:
        return buildUnknownMethodUnhandled({
          jsonrpc: "2.0",
          method,
          ...(params !== undefined ? { params } : {}),
        });
    }
  }

  return {
    closeBackgroundCommands: tracker.closeBackgroundCommands,
    configureInjectedTools: tracker.configureInjectedTools,
    getInjectedToolBinding: tracker.getInjectedToolBinding,
    noteDelegationReport: tracker.noteDelegationReport,
    noteInjectedToolCall: tracker.noteInjectedToolCall,
    notePermissionToolCall: tracker.notePermissionToolCall,
    translateAcpEvent,
  };
}

export type AcpDeltaTranslator = ReturnType<typeof createAcpDeltaTranslator>;
