import { z } from "zod";
import {
  approvalPendingInteractionResolutionSchema,
  interactionLifecycleSchema,
  pendingInteractionPermissionGrantApprovalSubjectSchema,
  pendingInteractionStatusSchema,
  userQuestionPendingInteractionPayloadSchema,
  userQuestionPendingInteractionResolutionSchema,
} from "./interactions.js";
import { jsonValueSchema } from "./json.js";
import {
  promptInputSchema,
  reasoningLevelSchema,
  recordedThreadExecutionOptionsSchema,
} from "./prompts.js";
import { clientTurnRequestIdSchema } from "./request-ids.js";
import { count, flag, nonEmpty, num, positive, text } from "./shapes.js";

export const systemEventTypeValues = [
  "client/thread/start",
  "client/turn/requested",
  "client/turn/rejected",
  "client/turn/start",
  "system/error",
  "system/manager/user_message",
  "system/thread/interrupted",
  "system/operation",
  "system/interaction/lifecycle",
  "system/permissionGrant/lifecycle",
  "system/userQuestion/lifecycle",
  "system/thread-provisioning",
  "system/provider-turn-watchdog",
] as const;

// Operations of `system/operation` events. The timeline hides most of them.
export const THREAD_CONTEXT_CLEAR_OPERATION = "context_clear";
/** An edited message rewound history into a fresh or forked session. */
export const THREAD_EDIT_MESSAGE_OPERATION = "edit_message";
/** A saved Local model pick supersedes the last provider fallback. */
export const THREAD_MODEL_SELECTION_OPERATION = "model_selection";
/** Another harness or model: the next turn starts a fresh session (ADR 0211). */
export const THREAD_HARNESS_SWITCH_OPERATION = "harness_switch";
/** Another account continued a turn its plan limit stopped (ADR 20261107-082836). */
export const THREAD_ACCOUNT_SWITCH_OPERATION = "account_switch";
export const THREAD_IMPORT_OPERATION = "import";
/** Only this ends a Codex thread's Plan mode, not a Stop (#3077). */
export const THREAD_PLAN_EXIT_OPERATION = "plan_exit";
/** Moved from Cloud to this computer; its seed tells the next turn what moved (#1818). */
export const THREAD_TELEPORT_LOCAL_OPERATION = "teleport_local";

/** The hidden message a switch with resend sends the new agent. Loops read its turn as continuing the one before (#3682). */
export const HARNESS_SWITCH_CONTINUE_TEXT =
  "[Cloudroom] Continue the conversation: answer the user's last message if it has no reply yet, or finish the task that was in progress.";
/** For a message a Stop may have ended the agent before it read (#2137). */
export const UNDELIVERED_MESSAGE_WARNING =
  "May not have been delivered: the agent stopped before reading it";
export const WORKSPACE_PROVISIONING_STEP_KEYS = {
  workspacePath: "workspace-path",
  workspaceBranch: "workspace-branch",
} as const;

export const threadTurnInitiatorSchema = z.enum(["user", "agent", "system"]);
export type ThreadTurnInitiator = z.infer<typeof threadTurnInitiatorSchema>;

const expectedTurnId = text.nullable();

export const turnRequestTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("thread-start") }),
  z.object({ kind: z.literal("new-turn") }),
  z.object({ kind: z.literal("auto"), expectedTurnId }),
  z.object({ kind: z.literal("steer"), expectedTurnId }),
]);
export type TurnRequestTarget = z.infer<typeof turnRequestTargetSchema>;

export const systemMessageKindSchema = z.enum([
  "ownership-assigned",
  "ownership-removed",
  "child-needs-attention",
  "child-completed",
  "child-failed",
  "child-interrupted",
  "child-outcome-batch",
  "unlabeled",
]);
export type SystemMessageKind = z.infer<typeof systemMessageKindSchema>;

export const systemMessageSubjectSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("thread"), threadId: text, threadName: text }),
  z.object({ kind: z.literal("thread-batch"), count: num }),
]);
export type SystemMessageSubject = z.infer<typeof systemMessageSubjectSchema>;

const unknownFields = z.record(z.string(), z.unknown());
const direction = z.literal("outbound");
const sender = {
  source: z.enum(["spawn", "tell"]),
  initiator: threadTurnInitiatorSchema,
};
const request = z.object({
  method: z.enum(["thread/start", "turn/start"]),
  params: unknownFields,
});

export const clientTurnLifecycleEventDataSchema = z.object({
  direction,
  ...sender,
  request,
});
export type ClientTurnLifecycleEventData = z.infer<
  typeof clientTurnLifecycleEventDataSchema
>;

export const turnRequestEventDataSchema = z.object({
  direction,
  requestId: clientTurnRequestIdSchema,
  retryOfRequestId: clientTurnRequestIdSchema.optional(),
  retryAttempt: z.number().int().min(2).optional(),
  queueDelivered: z.literal(true).optional(),
  /** The queued row this request delivered; older events lack it. */
  queuedMessageId: text.optional(),
  ...sender,
  senderThreadId: text.nullable(),
  /** A teammate the owner let type in this Cloud thread sent it (Multiplayer threads): a person, but not the owner. */
  guest: z.literal(true).optional(),
  /** `desktop`, `web`, `mobile` or `api`: tells a person from a script in telemetry. */
  appSurface: text.optional(),
  systemMessageKind: systemMessageKindSchema.optional(),
  systemMessageSubject: systemMessageSubjectSchema.nullable().optional(),
  input: z.array(promptInputSchema),
  inputGroups: z.array(z.array(promptInputSchema).min(1)).min(1).optional(),
  target: turnRequestTargetSchema,
  request,
  execution: recordedThreadExecutionOptionsSchema,
});
export type TurnRequestEventData = z.infer<typeof turnRequestEventDataSchema>;

const isMissing = (value: unknown) => value === undefined;

/** For `.superRefine`: both retry fields or neither. */
export function refineTurnRequestRetryMarker(
  retry: Pick<TurnRequestEventData, "retryAttempt" | "retryOfRequestId">,
  ctx: z.RefinementCtx,
): void {
  if (isMissing(retry.retryOfRequestId) !== isMissing(retry.retryAttempt))
    ctx.addIssue({
      code: "custom",
      message:
        "retryOfRequestId and retryAttempt must be present together or absent together",
    });
}

export const turnRequestRejectedEventDataSchema = z.object({
  requestId: clientTurnRequestIdSchema,
  reason: nonEmpty,
  message: nonEmpty,
});

export const systemErrorEventDataSchema = z
  .object({
    code: text.optional(),
    /** The host's own code under a generic `code`, for telemetry. */
    cause: text.optional(),
    message: text,
    detail: text.optional(),
    reconnectAttempt: positive.optional(),
    reconnectTotal: positive.optional(),
  })
  .superRefine(({ reconnectAttempt, reconnectTotal }, ctx) => {
    if (isMissing(reconnectAttempt) !== isMissing(reconnectTotal))
      ctx.addIssue({
        code: "custom",
        message:
          "system/error reconnectAttempt and reconnectTotal must be provided together",
      });
    else if ((reconnectAttempt ?? 0) > (reconnectTotal ?? 0))
      ctx.addIssue({
        code: "custom",
        message:
          "system/error reconnectAttempt cannot be greater than reconnectTotal",
      });
  });
export type SystemErrorEventData = z.infer<typeof systemErrorEventDataSchema>;

const reconnectMessage = /^Reconnecting\.\.\.\s+(\d+)\/(\d+)$/;

export function resolveSystemErrorReconnectProgress({
  code,
  message,
  reconnectAttempt,
  reconnectTotal,
}: Omit<SystemErrorEventData, "cause" | "detail">) {
  if (reconnectAttempt !== undefined && reconnectTotal !== undefined)
    return { attempt: reconnectAttempt, total: reconnectTotal };
  if (code !== "provider_reconnect") return null;
  const numbers = reconnectMessage.exec(message.trim())?.slice(1).map(Number);
  if (!numbers) return null;
  const [attempt = 0, total = 0] = numbers;
  const valid = attempt > 0 && attempt <= total && Number.isFinite(total);
  return valid ? { attempt, total } : null;
}

const parentThread = text.nullable();

export const ownershipChangeOperationMetadataSchema = z.object({
  action: z.enum(["assign", "release", "transfer"]),
  nextParentThreadId: parentThread,
  nextParentThreadTitle: parentThread,
  previousParentThreadId: parentThread,
  previousParentThreadTitle: parentThread,
});
export type OwnershipChangeOperationMetadata = z.infer<
  typeof ownershipChangeOperationMetadataSchema
>;
export type OwnershipChangeOperationAction =
  OwnershipChangeOperationMetadata["action"];

const agent = z.object({ providerId: text, model: text });

/** Only the Director's thread records and shows its switches (ADR 20261216-234100). */
export const agentSwitchSchema = z.object({ from: agent, to: agent });
export type AgentSwitch = z.infer<typeof agentSwitchSchema>;

/** Automatic credit refund notice recorded as a quiet `system/operation` row. */
export const creditRefundKindSchema = z.enum([
  "gpu_preempt",
  "sandbox_wake",
  "sandbox_frozen",
  "sandbox_crashed",
  "sandbox_locked",
]);
export const creditRefundSchema = z.object({
  id: nonEmpty,
  kind: creditRefundKindSchema,
  reason: nonEmpty,
  credits: z.number().int().positive(),
  detail: text,
  at: nonEmpty,
});
export type CreditRefund = z.infer<typeof creditRefundSchema>;

const limit = { resetsAtMs: num.nullable(), limitLabel: text.nullable() };

/** Never Stop metadata on `harness_switch` operations. */
export const neverStopBridgeSchema = z.object({
  kind: z.enum(["bridge", "return"]),
  auto: flag,
  fromProvider: nonEmpty,
  fromModel: text.nullable(),
  fromReasoning: reasoningLevelSchema.nullable(),
  toProvider: nonEmpty,
  toModel: nonEmpty,
  ...limit,
  /** Set when the first message to `fromProvider` failed, so this one answers it and stays. */
  firstFailure: z
    .object({
      kind: z.enum(["signed_out", "missing", "limit", "failed"]),
      detail: text.nullable(),
    })
    .optional(),
  bridgedAt: num,
});
export type NeverStopBridge = z.infer<typeof neverStopBridgeSchema>;

/** Client hint on `PATCH /threads/:id`: an opt-in bridge or a model swap. */
export const neverStopSwitchInputSchema = z.union([
  z.object({
    kind: z.literal("bridge"),
    auto: flag.optional(),
    resetsAtMs: limit.resetsAtMs.optional(),
    limitLabel: limit.limitLabel.optional(),
  }),
  z.object({ keepBridge: z.literal(true) }),
]);

export const systemOperationEventDataSchema = z.object({
  operation: text,
  status: text,
  message: text,
  operationId: text,
  metadata: z.record(text, jsonValueSchema).optional(),
});

export const systemInteractionLifecycleEventDataSchema = z.object({
  interaction: interactionLifecycleSchema,
});

const oldInteraction = {
  interactionId: text,
  providerId: text,
  providerRequestId: text,
  status: pendingInteractionStatusSchema,
};
const statusReason = text.nullable().default(null);

export const systemPermissionGrantLifecycleEventDataSchema = z.object({
  ...oldInteraction,
  resolution: approvalPendingInteractionResolutionSchema
    .nullable()
    .default(null),
  statusReason,
  subject: pendingInteractionPermissionGrantApprovalSubjectSchema,
});

export const systemUserQuestionLifecycleEventDataSchema = z.object({
  ...oldInteraction,
  resolution: userQuestionPendingInteractionResolutionSchema
    .nullable()
    .default(null),
  statusReason,
  payload: userQuestionPendingInteractionPayloadSchema,
});

export const systemThreadInterruptedReasonSchema = z.enum([
  "manual-stop",
  "host-daemon-restarted",
  "provider-turn-idle",
  "memory-limit",
]);
export type SystemThreadInterruptedReason = z.infer<
  typeof systemThreadInterruptedReasonSchema
>;

export const systemThreadInterruptedEventDataSchema = z.object({
  reason: systemThreadInterruptedReasonSchema,
  cause: z.literal("host-connection-lost").optional(),
  /** What the memory guard measured, so the banner can say it (#1965). */
  memory: z.object({ usedBytes: num, totalBytes: num }).optional(),
  /** Archiving the thread stopped it, not a Stop (#2880). */
  archived: z.literal(true).optional(),
});
export type SystemThreadInterruptedEventData = z.infer<
  typeof systemThreadInterruptedEventDataSchema
>;

export const formatGb = (
  bytes: number,
  round: (n: number) => number = Math.round,
) => `${round((bytes / 2 ** 30) * 10) / 10} GB`;

const interruptionText: Record<SystemThreadInterruptedReason, string> = {
  "manual-stop": "stopped by the user or an agent",
  "host-daemon-restarted": "host restarted",
  "provider-turn-idle": "provider went silent",
  "memory-limit": "memory protection",
};

/**
 * For parent notices and `thread show` (#1159). The memory is the whole
 * thread's, so the text names no process (#2659).
 */
export function describeThreadInterruption({
  reason,
  cause,
  memory,
}: SystemThreadInterruptedEventData): string {
  if (cause) return "host connection lost";
  if (reason !== "memory-limit" || !memory) return interruptionText[reason];
  return `memory protection: its processes used ${formatGb(memory.usedBytes, Math.ceil)} of the computer's ${formatGb(memory.totalBytes)}`;
}

export const systemThreadProvisioningEventDataSchema = z.object({
  provisioningId: text,
  status: z.enum(["active", "completed", "failed", "cancelled"]),
  environmentId: text.nullable(),
  entries: z.array(
    z.object({
      type: z.enum(["step", "output"]),
      key: text,
      text,
      startedAt: num.optional(),
      status: z.enum(["started", "completed", "failed"]).optional(),
      metadata: unknownFields.optional(),
    }),
  ),
});
type SystemThreadProvisioningEventData = z.infer<
  typeof systemThreadProvisioningEventDataSchema
>;
export type SystemThreadProvisioningStatus =
  SystemThreadProvisioningEventData["status"];
export type ProvisioningTranscriptEntry =
  SystemThreadProvisioningEventData["entries"][number];

export const systemLegacyUserMessageEventDataSchema = z.object({
  text,
  toolCallId: text.optional(),
  turnId: text.optional(),
});

export const systemProviderTurnWatchdogEventDataSchema = z.object({
  reason: z.literal("provider-turn-idle"),
  thresholdMs: positive,
  elapsedMs: count,
  activeTurnId: nonEmpty,
  activeTurnStartedAt: count,
  lastActivityEventSequence: positive,
  lastActivityEventType: nonEmpty,
  lastActivityEventAt: count,
  providerId: nonEmpty,
  providerThreadId: nonEmpty.nullable(),
  firedAt: count,
});
