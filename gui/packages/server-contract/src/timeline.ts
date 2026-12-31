import {
  agentSwitchSchema,
  backgroundTaskStatusSchema,
  backgroundTaskUsageSchema,
  creditRefundSchema,
  extensionKindSchema,
  type JsonObject,
  jsonObjectSchema,
  jsonValueSchema,
  pendingInteractionUserAnswerSchema,
  pendingInteractionUserQuestionQuestionSchema,
  promptTextMentionSchema,
  systemMessageKindSchema,
  systemMessageSubjectSchema,
  type ThreadEventItemPresentation,
  threadEventItemPresentationSchema,
  threadEventPlanStepSchema,
  threadEventSearchModeSchema,
  threadTurnInitiatorSchema,
  workflowProgressSnapshotSchema,
} from "@cloudroom/domain";
import { count, flag, nonEmpty, num, text } from "@cloudroom/domain/shapes";
import { z } from "zod";

const whole = z.number().int();
const textOrNull = text.nullable();
const completedAt = num.nullable();

const rowBaseSchema = z.object({
  id: text,
  threadId: text,
  turnId: textOrNull,
  sourceSeqStart: whole,
  sourceSeqEnd: whole,
  startedAt: num,
  createdAt: num,
});
export type TimelineRowBase = z.infer<typeof rowBaseSchema>;
const base = rowBaseSchema.shape;

const rowStatusSchema = z.enum([
  "pending",
  "completed",
  "error",
  "interrupted",
]);
export type TimelineRowStatus = z.infer<typeof rowStatusSchema>;

const conversationBase = {
  ...base,
  kind: z.literal("conversation"),
  text,
  attachments: z
    .object({
      webImages: count,
      localImages: count,
      localFiles: count,
      imageUrls: z.array(text),
      localImagePaths: z.array(text),
      localFilePaths: z.array(text),
    })
    .nullable(),
};

const conversationRowSchema = z.discriminatedUnion("role", [
  z.object({
    ...conversationBase,
    role: z.literal("user"),
    initiator: threadTurnInitiatorSchema,
    senderThreadId: textOrNull,
    sender: z
      .object({
        projectId: text,
        title: textOrNull,
        pluginId: textOrNull,
        isSideChat: flag,
      })
      .optional(),
    systemMessageKind: systemMessageKindSchema,
    systemMessageSubject: systemMessageSubjectSchema.nullable(),
    turnRequest: z.object({
      isGrouped: flag,
      kind: z.enum(["message", "steer"]),
      status: z.enum(["pending", "accepted", "rejected"]),
    }),
    mentions: z.array(promptTextMentionSchema),
  }),
  z.object({
    ...conversationBase,
    role: z.literal("assistant"),
    turnRequest: z.null(),
  }),
]);
type UserRow = Extract<TimelineConversationRow, { role: "user" }>;
export type TimelineConversationRow = z.infer<typeof conversationRowSchema>;
export type TimelineUserConversationRow = UserRow;
export type TimelineConversationAttachments = NonNullable<
  UserRow["attachments"]
>;
export type TimelineConversationTurnRequest = UserRow["turnRequest"];
export type TimelineSenderThread = NonNullable<UserRow["sender"]>;

const systemBase = {
  ...base,
  kind: z.literal("system"),
  title: text,
  detail: textOrNull,
  status: rowStatusSchema.nullable(),
};
const operationBase = { ...systemBase, systemKind: z.literal("operation") };

export const timelineParentChangeSystemRowSchema = z.object({
  ...operationBase,
  status: rowStatusSchema,
  operationKind: z.literal("parent-change"),
  parentChange: z.object({
    action: z.enum(["assign", "release", "transfer"]),
    previousParentThreadId: textOrNull,
    previousParentThreadTitle: textOrNull,
    nextParentThreadId: textOrNull,
    nextParentThreadTitle: textOrNull,
  }),
  completedAt,
});
export type TimelineParentChangeSystemRow = z.infer<
  typeof timelineParentChangeSystemRowSchema
>;
export type TimelineParentChange =
  TimelineParentChangeSystemRow["parentChange"];

/** The first message to `provider` failed, so `model` took over. */
const firstFailureSchema = z.object({
  provider: text,
  model: text,
  kind: z.enum(["signed_out", "missing", "limit", "failed"]),
});
export type TimelineFirstFailure = z.infer<typeof firstFailureSchema>;

export const timelineSystemRowSchema = z.union([
  z.object({
    ...systemBase,
    systemKind: z.enum(["debug", "error", "reconnect"]),
    /** The provider's plan or usage limit stopped the turn. */
    planLimit: flag.optional(),
    /** The model needs separately billed credits, so there is no timed reset. */
    usageCreditsRequired: flag.optional(),
    /** The agent that stopped here, even if a later turn preceded the switch. */
    planLimitProvider: text.optional(),
    /** The agent that produced this error, before any later harness switch. */
    errorProvider: text.optional(),
    /** The provider refused the work, say OpenAI's cybersecurity filter. */
    refusal: flag.optional(),
    /** The model that ran the refusing turn (used to name the model on multi-model harnesses like Cloudroom). */
    refusalModel: text.optional(),
    /** Google had no capacity for the model (Antigravity's 503 retries); not a stop. */
    outage: flag.optional(),
    /** The agent had no internet: `now` until it gets an answer again, then `past`. */
    offline: z.enum(["now", "past"]).optional(),
    /** The thread moved to another agent: `to` took over from `from` at `at` (ms). */
    planLimitSwitch: z
      .object({
        from: text,
        to: text,
        resend: flag,
        at: num,
        auto: flag.optional(),
        model: text.optional(),
        resetsAtMs: num.nullable().optional(),
        limitLabel: textOrNull.optional(),
      })
      .optional(),
    /** The thread continued on another account of the same agent. */
    planLimitAccountSwitch: z
      .object({ provider: text, from: text, to: text })
      .optional(),
  }),
  z.discriminatedUnion("operationKind", [
    z.object({
      ...operationBase,
      operationKind: z.enum([
        "generic",
        "reasoning",
        "compaction",
        "context-clear",
        "thread-provisioning",
        "thread-interrupted",
        "provider-unhandled",
        "warning",
        "deprecation",
      ]),
      reasoningId: text.optional(),
      /** The Director's model changed here. */
      agentSwitch: agentSwitchSchema.optional(),
      /** Never Stop returned the thread after its plan limit reset. */
      neverStopReturn: z
        .object({ fromProvider: text, toProvider: text, toModel: textOrNull })
        .optional(),
      firstFailure: firstFailureSchema.optional(),
      /** Automatic credit refund for broken compute or spot GPU reclaim. */
      creditRefund: creditRefundSchema.optional(),
      completedAt,
    }),
    timelineParentChangeSystemRowSchema,
  ]),
]);
export type TimelineSystemRow = z.infer<typeof timelineSystemRowSchema>;
type OperationRow = Extract<TimelineSystemRow, { systemKind: "operation" }>;
export type TimelineSystemOperationKind = OperationRow["operationKind"];
export type TimelineNonOperationSystemRow = Exclude<
  TimelineSystemRow,
  OperationRow
>;

const workBase = { ...base, kind: z.literal("work"), status: rowStatusSchema };
const presentation = threadEventItemPresentationSchema.optional();
const approvalStatus = z.enum(["waiting_for_approval", "denied"]).nullable();
const outputPreview = z
  .object({
    experimental_fullOutputAvailability: z.enum([
      "available",
      "detail-limit",
      "retention-expired",
    ]),
    totalChars: count,
  })
  .optional();

const callRow = <Kind extends string, Fields extends z.ZodRawShape>(
  kind: Kind,
  fields: Fields,
) =>
  z.object({
    ...workBase,
    workKind: z.literal(kind),
    callId: text,
    ...fields,
    completedAt,
    presentation,
  });

export const timelineCommandWorkRowSchema = z.object({
  ...workBase,
  workKind: z.literal("command"),
  callId: text,
  command: text,
  cwd: textOrNull,
  source: textOrNull,
  output: text,
  outputPreview,
  exitCode: num.nullable(),
  completedAt,
  approvalStatus,
  activityIntents: z.array(
    z.discriminatedUnion("type", [
      z.object({
        type: z.literal("read"),
        command: text,
        name: text,
        path: textOrNull,
      }),
      z.object({
        type: z.literal("list_files"),
        command: text,
        path: textOrNull,
      }),
      z.object({
        type: z.literal("search"),
        command: text,
        query: textOrNull,
        path: textOrNull,
      }),
      z.object({ type: z.literal("unknown"), command: text }),
    ]),
  ),
  presentation,
});

export const timelineWorkflowWorkRowSchema = z.object({
  ...workBase,
  workKind: z.literal("workflow"),
  itemId: text,
  taskType: text,
  workflowName: textOrNull,
  description: text,
  model: textOrNull,
  taskStatus: backgroundTaskStatusSchema,
  workflow: workflowProgressSnapshotSchema.nullable(),
  usage: backgroundTaskUsageSchema.nullable(),
  summary: textOrNull,
  error: textOrNull,
  completedAt,
  presentation,
});

const approvalBase = {
  ...workBase,
  workKind: z.literal("approval"),
  interactionId: text,
  target: z.object({ itemId: text, toolName: textOrNull }),
};

const nestedRows: z.ZodType<TimelineRow[]> = z.array(
  z.lazy(() => timelineRowSchema),
);
const delegationFields = z.object({
  ...workBase,
  workKind: z.literal("delegation"),
  callId: text,
  toolName: text,
  childRef: textOrNull,
  background: flag,
  subagentType: textOrNull,
  description: textOrNull,
  output: text,
  completedAt,
});
export type TimelineDelegationWorkRow = z.infer<typeof delegationFields> & {
  childRows: TimelineRow[];
  presentation?: TimelineRowPresentation;
};
const delegationRow: z.ZodType<TimelineDelegationWorkRow> =
  delegationFields.extend({ childRows: nestedRows, presentation });

const workRowSchema = z.union([
  timelineCommandWorkRowSchema,
  z.object({
    ...workBase,
    workKind: z.literal("tool"),
    callId: text,
    toolName: text,
    toolArgs: jsonObjectSchema.nullable(),
    output: text,
    outputPreview,
    completedAt,
    approvalStatus,
    presentation,
  }),
  z.object({
    ...workBase,
    workKind: z.literal("file-change"),
    callId: text,
    change: z.object({
      path: text,
      kind: textOrNull,
      movePath: textOrNull,
      diff: textOrNull,
      diffStats: z.object({ added: count, removed: count }),
    }),
    stdout: textOrNull,
    stderr: textOrNull,
    approvalStatus,
    presentation,
  }),
  callRow("web-search", { queries: z.array(text) }),
  callRow("web-fetch", { url: text, prompt: textOrNull, pattern: textOrNull }),
  callRow("image-generation", {
    prompt: textOrNull,
    path: textOrNull,
    error: textOrNull,
    transparentBackground: flag,
  }),
  callRow("image-view", { path: text }),
  callRow("file-read", { path: text, cmd: textOrNull }),
  callRow("search", {
    mode: threadEventSearchModeSchema,
    query: text,
    path: textOrNull,
    cmd: textOrNull,
  }),
  callRow("plan-steps", {
    steps: z.array(threadEventPlanStepSchema),
    explanation: textOrNull,
  }),
  z.object({
    ...workBase,
    workKind: z.literal("extension"),
    callId: text,
    extensionKind: extensionKindSchema,
    payload: jsonValueSchema,
    completedAt,
    presentation: threadEventItemPresentationSchema,
  }),
  z.discriminatedUnion("approvalKind", [
    z.object({
      ...approvalBase,
      approvalKind: z.literal("file-edit"),
      lifecycle: z.enum(["waiting", "denied"]),
    }),
    z.object({
      ...approvalBase,
      approvalKind: z.literal("permission-grant"),
      lifecycle: z.enum([
        "pending",
        "resolving",
        "granted",
        "denied",
        "interrupted",
      ]),
      grantScope: z.enum(["turn", "session"]).nullable(),
      statusReason: textOrNull,
    }),
  ]),
  z.object({
    ...workBase,
    workKind: z.literal("question"),
    interactionId: text,
    lifecycle: z.enum(["pending", "resolving", "answered", "interrupted"]),
    questions: z.array(pendingInteractionUserQuestionQuestionSchema),
    answers: z.record(text, pendingInteractionUserAnswerSchema).nullable(),
    statusReason: textOrNull,
  }),
  delegationRow,
  timelineWorkflowWorkRowSchema,
]);
export type TimelineWorkRow = z.infer<typeof workRowSchema>;

type WorkRow<Kind> = Extract<TimelineWorkRow, { workKind: Kind }>;
export type TimelineCommandWorkRow = WorkRow<"command">;
export type TimelineToolWorkRow = WorkRow<"tool">;
export type TimelineFileChangeWorkRow = WorkRow<"file-change">;
export type TimelineWebSearchWorkRow = WorkRow<"web-search">;
export type TimelineWebFetchWorkRow = WorkRow<"web-fetch">;
export type TimelineImageGenerationWorkRow = WorkRow<"image-generation">;
export type TimelineImageViewWorkRow = WorkRow<"image-view">;
export type TimelineFileReadWorkRow = WorkRow<"file-read">;
export type TimelineSearchWorkRow = WorkRow<"search">;
export type TimelinePlanStepsWorkRow = WorkRow<"plan-steps">;
export type TimelineExtensionWorkRow = WorkRow<"extension">;
export type TimelineApprovalWorkRow = WorkRow<"approval">;
export type TimelineQuestionWorkRow = WorkRow<"question">;
export type TimelineWorkflowWorkRow = WorkRow<"workflow">;

export type TimelineRowPresentation = ThreadEventItemPresentation;
export type TimelineApprovalStatus = z.infer<typeof approvalStatus>;
export type TimelineOutputPreview = NonNullable<z.infer<typeof outputPreview>>;
export type TimelineActivityIntent =
  TimelineCommandWorkRow["activityIntents"][number];
export type TimelineToolArgs = JsonObject | null;
export type TimelineFileChange = TimelineFileChangeWorkRow["change"];
export type TimelineDiffStats = TimelineFileChange["diffStats"];
export type TimelinePermissionGrantApprovalGrantScope = "turn" | "session";

const turnFields = z.object({
  ...base,
  turnId: nonEmpty,
  kind: z.literal("turn"),
  status: rowStatusSchema,
  summaryCount: count,
  completedAt,
});
export type TimelineTurnRow = z.infer<typeof turnFields> & {
  children: TimelineRow[] | null;
};
const turnRowSchema: z.ZodType<TimelineTurnRow> = turnFields.extend({
  children: nestedRows.nullable(),
});

export type TimelineSourceRow =
  | TimelineConversationRow
  | TimelineWorkRow
  | TimelineSystemRow;
export type TimelineRow = TimelineSourceRow | TimelineTurnRow;
export const timelineRowSchema: z.ZodType<TimelineRow> = z.union([
  conversationRowSchema,
  workRowSchema,
  timelineSystemRowSchema,
  turnRowSchema,
]);

export const timelineDeltaSchema = z.object({
  upsertRows: z.array(timelineRowSchema),
  /** All current row ids, only when the list of ids changed. */
  rowOrder: z.array(text).optional(),
});
type TimelineDelta = z.infer<typeof timelineDeltaSchema>;
type Rows = readonly TimelineRow[];

const rowIds = (rows: Rows) => rows.map((row) => row.id);

export function computeTimelineRowDelta(
  prevRows: Rows,
  currentRows: Rows,
): TimelineDelta {
  const known = new Map(prevRows.map((row) => [row.id, JSON.stringify(row)]));
  const upsertRows = currentRows.filter(
    (row) => known.get(row.id) !== JSON.stringify(row),
  );
  const rowOrder = rowIds(currentRows);
  const sameOrder =
    JSON.stringify(rowOrder) === JSON.stringify(rowIds(prevRows));
  return sameOrder ? { upsertRows } : { upsertRows, rowOrder };
}

/** Null when the delta names a row nobody has, so the client reloads. */
export function applyTimelineDelta(
  prevRows: Rows,
  delta: TimelineDelta,
): TimelineRow[] | null {
  const rows = new Map(
    [...prevRows, ...delta.upsertRows].map((row) => [row.id, row]),
  );
  const order = delta.rowOrder ?? rowIds(prevRows);
  const next = order.flatMap((id) => rows.get(id) ?? []);
  return next.length === order.length ? next : null;
}
