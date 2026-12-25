import {
  backgroundTaskStatusSchema,
  backgroundTaskUsageSchema,
  clientTurnRequestIdSchema,
  contextSnapshotSchema,
  extensionKindSchema,
  jsonValueSchema,
  providerErrorCategorySchema,
  providerErrorInfoSchema,
  providerRateLimitStateSchema,
  providerRawEventSchema,
  threadEventItemPresentationSchema,
  threadEventItemStatusSchema,
  threadEventPlanStepSchema,
  threadEventSearchModeSchema,
  threadEventTokenUsageBreakdownSchema,
  threadEventTurnStatusSchema,
  threadEventWarningCategorySchema,
  workflowProgressSnapshotSchema,
} from "@cloudroom/domain";
import { z } from "zod";

export const THREAD_DELTA_NOTIFICATION_METHOD = "thread/delta";
export const THREAD_DELTA_KEY_SEPARATOR = "\u001f";

export const deltaPresentationSchema = threadEventItemPresentationSchema;
export type DeltaPresentation = z.infer<typeof deltaPresentationSchema>;

const keySegmentSchema = z
  .string()
  .min(1)
  .refine((segment) => !segment.includes(THREAD_DELTA_KEY_SEPARATOR), {
    message:
      "provider keys must not contain the internal key separator (\\u001f)",
  });

export const deltaItemKeySchema = z.object({
  providerItemId: keySegmentSchema.optional(),
  channel: keySegmentSchema.optional(),
  parentRef: keySegmentSchema.optional(),
});
export type DeltaItemKey = z.infer<typeof deltaItemKeySchema>;

export const deltaFileChangeSchema = z.object({
  path: z.string(),
  kind: z.enum(["add", "update", "delete"]),
  movePath: z.string().optional(),
  diff: z.string().optional(),
  oldText: z.string().optional(),
  newText: z.string().optional(),
});
export type DeltaFileChange = z.infer<typeof deltaFileChangeSchema>;

export const deltaBackgroundTaskShapeSchema = z.object({
  type: z.literal("backgroundTask"),
  familyId: z.string().min(1),
  taskType: z.string(),
  description: z.string(),
  status: threadEventItemStatusSchema,
  taskStatus: backgroundTaskStatusSchema,
  skipTranscript: z.boolean(),
  workflowName: z.string().optional(),
  workflow: workflowProgressSnapshotSchema.optional(),
  usage: backgroundTaskUsageSchema.optional(),
  summary: z.string().optional(),
  error: z.string().optional(),
  outputFile: z.string().optional(),
});
export type DeltaBackgroundTaskShape = z.infer<
  typeof deltaBackgroundTaskShapeSchema
>;

export const deltaFileReadShapeSchema = z.object({
  type: z.literal("fileRead"),
  path: z.string(),
  cmd: z.string().optional(),
});
export type DeltaFileReadShape = z.infer<typeof deltaFileReadShapeSchema>;

export const deltaSearchShapeSchema = z.object({
  type: z.literal("search"),
  mode: threadEventSearchModeSchema,
  query: z.string(),
  path: z.string().optional(),
  cmd: z.string().optional(),
});
export type DeltaSearchShape = z.infer<typeof deltaSearchShapeSchema>;

export const deltaDelegationShapeSchema = z.object({
  type: z.literal("delegation"),
  childRef: keySegmentSchema,
  label: z.string(),
  background: z.boolean(),
  summary: z.string().optional(),
});
export type DeltaDelegationShape = z.infer<typeof deltaDelegationShapeSchema>;

export const deltaPlanStepsShapeSchema = z.object({
  type: z.literal("planSteps"),
  steps: z.array(threadEventPlanStepSchema),
  explanation: z.string().optional(),
});
export type DeltaPlanStepsShape = z.infer<typeof deltaPlanStepsShapeSchema>;

export const deltaExtensionShapeSchema = z.object({
  type: z.literal("extension"),
  kind: extensionKindSchema,
  payload: jsonValueSchema,
});
export type DeltaExtensionShape = z.infer<typeof deltaExtensionShapeSchema>;

export const deltaItemShapeSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("command"),
    command: z.string(),
    cwd: z.string(),
    aggregatedOutput: z.string().optional(),
    exitCode: z.number().optional(),
    durationMs: z.number().optional(),
  }),
  z.object({
    type: z.literal("fileChange"),
    changes: z.array(deltaFileChangeSchema),
  }),
  z.object({
    type: z.literal("tool"),
    tool: z.string(),
    server: z.string().optional(),
    args: z.unknown().optional(),
    result: z.unknown().optional(),
    error: z.string().optional(),
    durationMs: z.number().optional(),
  }),
  z.object({ type: z.literal("compaction") }),
  z.object({ type: z.literal("agentMessage"), text: z.string() }),
  z.object({
    type: z.literal("reasoning"),
    summary: z.array(z.string()),
    content: z.array(z.string()),
  }),
  z.object({ type: z.literal("plan"), text: z.string() }),
  z.object({
    type: z.literal("webSearch"),
    queries: z.array(z.string()).min(1),
  }),
  z.object({
    type: z.literal("webFetch"),
    url: z.string(),
    prompt: z.string().nullable().optional(),
    pattern: z.string().nullable(),
  }),
  z.object({ type: z.literal("imageView"), path: z.string() }),
  z.object({
    type: z.literal("imageGeneration"),
    prompt: z.string().nullable(),
    path: z.string().nullable(),
    result: z.string().optional(),
    error: z.string().nullable(),
    transparentBackground: z.boolean(),
  }),
  deltaBackgroundTaskShapeSchema,
  deltaFileReadShapeSchema,
  deltaSearchShapeSchema,
  deltaDelegationShapeSchema,
  deltaPlanStepsShapeSchema,
  deltaExtensionShapeSchema,
]);
export type DeltaItemShape = z.infer<typeof deltaItemShapeSchema>;
export type DeltaItemShapeType = DeltaItemShape["type"];

export const deltaProgressSnapshotSchema = z.discriminatedUnion("type", [
  deltaBackgroundTaskShapeSchema,
  deltaDelegationShapeSchema,
]);
export type DeltaProgressSnapshot = z.infer<typeof deltaProgressSnapshotSchema>;

export const deltaTextChannelSchema = z.enum([
  "agentMessage",
  "reasoningSummary",
  "reasoningText",
  "plan",
]);
export type DeltaTextChannel = z.infer<typeof deltaTextChannelSchema>;

export const deltaOutputChannelSchema = z.enum(["command", "fileChange"]);
export type DeltaOutputChannel = z.infer<typeof deltaOutputChannelSchema>;

export const deltaNoTurnFallbackSchema = z.object({
  raw: providerRawEventSchema,
  rawType: z.string(),
});
export type DeltaNoTurnFallback = z.infer<typeof deltaNoTurnFallbackSchema>;

const turnAttachModeSchema = z.enum(["open", "currentOrLast"]);
const turnErrorPayloadSchema = z.object({ message: z.string() });

function enforceExtensionPresentation(
  value: { item: DeltaItemShape; presentation?: DeltaPresentation },
  ctx: z.RefinementCtx,
): void {
  if (value.item.type === "extension" && value.presentation === undefined) {
    ctx.addIssue({
      code: "custom",
      message: "extension items require a presentation on item.open/item.close",
      path: ["presentation"],
    });
  }
}

const optionalTurnAndFallback = () => ({
  providerTurnId: keySegmentSchema.optional(),
  noTurnFallback: deltaNoTurnFallbackSchema.optional(),
});

export const threadDeltaSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("input.accepted"),
    clientRequestId: clientTurnRequestIdSchema,
    providerTurnId: keySegmentSchema.optional(),
  }),
  z.object({
    kind: z.literal("input.provider"),
    text: z.string().min(1),
    parentRef: keySegmentSchema.optional(),
  }),
  z.object({
    kind: z.literal("turn.open"),
    providerTurnId: keySegmentSchema.optional(),
    parentRef: keySegmentSchema.optional(),
  }),
  z.object({
    kind: z.literal("turn.boundary"),
    status: threadEventTurnStatusSchema,
    error: turnErrorPayloadSchema.optional(),
    providerCheckpointId: z.string().min(1).optional(),
    claimIfIdle: z.boolean().optional(),
    providerTurnId: keySegmentSchema.optional(),
  }),
  z
    .object({
      kind: z.literal("item.open"),
      key: deltaItemKeySchema,
      item: deltaItemShapeSchema,
      presentation: deltaPresentationSchema.optional(),
      attach: turnAttachModeSchema.optional(),
      ...optionalTurnAndFallback(),
    })
    .superRefine(enforceExtensionPresentation),
  z
    .object({
      kind: z.literal("item.close"),
      key: deltaItemKeySchema,
      status: threadEventItemStatusSchema,
      resultText: z.string().optional(),
      exitCode: z.number().optional(),
      aggregatedOutput: z.string().optional(),
      approvalStatus: z.literal("denied").optional(),
      item: deltaItemShapeSchema,
      presentation: deltaPresentationSchema.optional(),
      ...optionalTurnAndFallback(),
    })
    .superRefine(enforceExtensionPresentation),
  z.object({
    kind: z.literal("item.progress"),
    key: deltaItemKeySchema,
    message: z.string().optional(),
    snapshot: deltaProgressSnapshotSchema.optional(),
    flush: z.boolean().optional(),
    ...optionalTurnAndFallback(),
  }),
  z.object({
    kind: z.literal("item.textDelta"),
    key: deltaItemKeySchema,
    channel: deltaTextChannelSchema,
    text: z.string(),
    ...optionalTurnAndFallback(),
  }),
  z.object({
    kind: z.literal("item.textClose"),
    providerCheckpointId: z.string().min(1).optional(),
    key: deltaItemKeySchema,
    channel: deltaTextChannelSchema,
    text: z.string().optional(),
    ...optionalTurnAndFallback(),
  }),
  z.object({
    kind: z.literal("item.outputDelta"),
    key: deltaItemKeySchema,
    channel: deltaOutputChannelSchema,
    text: z.string(),
    ...optionalTurnAndFallback(),
  }),
  z.object({
    kind: z.literal("command.outputSnapshot"),
    key: deltaItemKeySchema,
    text: z.string(),
    noTurnFallback: deltaNoTurnFallbackSchema.optional(),
  }),
  z.object({
    kind: z.literal("usage"),
    total: threadEventTokenUsageBreakdownSchema,
    last: threadEventTokenUsageBreakdownSchema,
    modelContextWindow: z.number().nullable(),
    providerTurnId: keySegmentSchema.optional(),
  }),
  z.object({
    kind: z.literal("contextWindow"),
    snapshot: contextSnapshotSchema.optional(),
    used: z.number().nullable(),
    size: z.number().nullable().optional(),
    estimated: z.boolean(),
    attach: turnAttachModeSchema,
    providerTurnId: keySegmentSchema.optional(),
  }),
  z.object({
    kind: z.literal("context.compacted"),
    ...optionalTurnAndFallback(),
  }),
  z.object({ kind: z.literal("context.cleared") }),
  z.object({
    kind: z.literal("turn.diff"),
    diff: z.string(),
    providerTurnId: keySegmentSchema.optional(),
  }),
  z.object({ kind: z.literal("thread.started") }),
  z.object({
    kind: z.literal("thread.identity"),
    providerThreadId: z.string().min(1),
  }),
  z.object({ kind: z.literal("thread.name"), name: z.string().min(1) }),
  z.object({
    kind: z.literal("extension.state"),
    extensionKind: extensionKindSchema,
    payload: jsonValueSchema,
  }),
  z.object({
    kind: z.literal("provider.rateLimits"),
    rateLimits: providerRateLimitStateSchema,
  }),
  z.object({
    kind: z.literal("provider.error"),
    message: z.string(),
    detail: z.string().optional(),
    willRetry: z.boolean().optional(),
    category: providerErrorCategorySchema.optional(),
    errorInfo: providerErrorInfoSchema.optional(),
    settlesTurn: z.boolean().optional(),
    providerTurnId: keySegmentSchema.optional(),
    threadScoped: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("provider.modelFallback"),
    originalModel: z.string().min(1),
    fallbackModel: z.string().min(1),
    reason: z.enum(["refusal", "provider"]),
    message: z.string(),
  }),
  z.object({
    kind: z.literal("provider.warning"),
    summary: z.string().optional(),
    details: z.string().optional(),
    category: threadEventWarningCategorySchema.optional(),
    vouchedTurn: z.boolean().optional(),
    providerTurnId: keySegmentSchema.optional(),
  }),
  z.object({
    kind: z.literal("unhandled"),
    raw: providerRawEventSchema,
    rawType: z.string(),
    vouchedTurn: z.boolean(),
    onlyIfNoTurn: z.boolean().optional(),
    parentRef: keySegmentSchema.optional(),
    providerTurnId: keySegmentSchema.optional(),
  }),
  z.object({ kind: z.literal("session.ended") }),
  z.object({ kind: z.literal("session.reset") }),
]);
export type ThreadDelta = z.infer<typeof threadDeltaSchema>;
export type ThreadDeltaKind = ThreadDelta["kind"];

export const threadDeltaNotificationParamsSchema = z
  .object({
    threadId: z.string().min(1),
    deltas: z.array(threadDeltaSchema),
  })
  .passthrough();
export type ThreadDeltaNotificationParams = z.infer<
  typeof threadDeltaNotificationParamsSchema
>;
