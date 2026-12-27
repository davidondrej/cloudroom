import { z } from "zod";
import {
  clientTurnLifecycleEventDataSchema,
  systemErrorEventDataSchema,
  systemEventTypeValues,
  systemInteractionLifecycleEventDataSchema,
  systemLegacyUserMessageEventDataSchema,
  systemOperationEventDataSchema,
  systemPermissionGrantLifecycleEventDataSchema,
  systemProviderTurnWatchdogEventDataSchema,
  systemThreadInterruptedEventDataSchema,
  systemThreadProvisioningEventDataSchema,
  systemUserQuestionLifecycleEventDataSchema,
  turnRequestEventDataSchema,
  turnRequestRejectedEventDataSchema,
} from "./event-data.js";
import {
  backgroundTaskStatusSchema,
  backgroundTaskUsageSchema,
  contextSnapshotSchema,
  extensionKindSchema,
  threadEventItemPresentationSchema,
  threadTimelineGoalSchema,
  threadTimelineModelFallbackSchema,
  workflowProgressSnapshotSchema,
} from "./event-items.js";
import { jsonValueSchema } from "./json.js";
import { clientTurnRequestIdSchema } from "./request-ids.js";
import { count, flag, nonEmpty, num, text } from "./shapes.js";

export const threadEventScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("thread") }),
  z.object({ kind: z.literal("turn"), turnId: nonEmpty }),
]);
export type ThreadEventScope = z.infer<typeof threadEventScopeSchema>;
export type ThreadEventScopeKind = ThreadEventScope["kind"];

export const threadEventItemStatusSchema = z.enum([
  "pending",
  "completed",
  "failed",
  "interrupted",
]);
export type ThreadEventItemStatus = z.infer<typeof threadEventItemStatusSchema>;

export const threadEventTurnStatusSchema = z.enum([
  "completed",
  "failed",
  "interrupted",
]);
export type ThreadEventTurnStatus = z.infer<typeof threadEventTurnStatusSchema>;

export const providerErrorCategorySchema = z.enum([
  "active-turn-not-steerable",
  "bad-request",
  "connection-failed",
  "context-window-exceeded",
  "billing",
  "budget-exceeded",
  "internal",
  "max-output-tokens",
  "max-turns",
  "overloaded",
  "policy",
  "rate-limit",
  "sandbox",
  "stream-disconnected",
  "structured-output-retries",
  "thread-rollback-failed",
  "too-many-failed-attempts",
  "unauthorized",
  "unknown",
]);
export type ProviderErrorCategory = z.infer<typeof providerErrorCategorySchema>;

export const providerErrorInfoSchema = z.object({
  category: providerErrorCategorySchema,
  providerCode: text.nullable(),
  httpStatusCode: num.nullable(),
});
export type ProviderErrorInfo = z.infer<typeof providerErrorInfoSchema>;

const rateLimitStatus = z.enum(["allowed", "warning", "blocked", "unknown"]);
const nonEmptyOrNull = nonEmpty.nullable();

export const providerRateLimitStateSchema = z.object({
  providerId: nonEmpty,
  status: rateLimitStatus,
  kind: z.enum(["subscription-window", "credits", "spend-control", "unknown"]),
  windows: z.array(
    z.object({
      providerKey: nonEmptyOrNull,
      label: nonEmptyOrNull,
      status: rateLimitStatus,
      resetsAtMs: count.nullable(),
      usedPercent: num.min(0).max(100).optional(),
      model: nonEmpty.optional(),
    }),
  ),
  reachedReason: nonEmptyOrNull,
  overageStatus: z
    .enum(["allowed", "warning", "rejected", "unavailable"])
    .nullable(),
  overageReason: nonEmptyOrNull,
  isUsingOverage: flag.optional(),
});
export type ProviderRateLimitState = z.infer<
  typeof providerRateLimitStateSchema
>;
export type ProviderRateLimitStatus = ProviderRateLimitState["status"];
export type ProviderRateLimitWindow = ProviderRateLimitState["windows"][number];

export const threadEventPlanStepSchema = z.object({
  step: text,
  status: z.enum(["pending", "active", "completed", "failed"]).optional(),
});
export type ThreadEventPlanStep = z.infer<typeof threadEventPlanStepSchema>;

export const threadEventSearchModeSchema = z.enum(["content", "path", "list"]);
export type ThreadEventSearchMode = z.infer<typeof threadEventSearchModeSchema>;

export const threadEventTokenUsageBreakdownSchema = z.object({
  totalTokens: num,
  inputTokens: num,
  cachedInputTokens: num,
  cacheReadInputTokens: num.min(0).optional(),
  cacheWriteInputTokens: num.min(0).optional(),
  outputTokens: num,
  reasoningOutputTokens: num,
});
export type ThreadEventTokenUsageBreakdown = z.infer<
  typeof threadEventTokenUsageBreakdownSchema
>;

export const threadEventWarningCategorySchema = z.enum([
  "deprecation",
  "config",
  "general",
  "compaction-skipped",
]);
export type ThreadEventWarningCategory = z.infer<
  typeof threadEventWarningCategorySchema
>;

export const providerRawEventSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([text, num]).optional(),
  method: text,
  params: jsonValueSchema.optional(),
});
export type ProviderRawEvent = z.infer<typeof providerRawEventSchema>;

const inToolCall = { parentToolCallId: text.optional() };
const shown = {
  presentation: threadEventItemPresentationSchema.optional(),
  ...inToolCall,
};
const status = threadEventItemStatusSchema;
const approvalStatus = z.enum(["waiting_for_approval", "denied"]).nullable();

const cut = z
  .object({
    originalLength: num,
    retainedHeadLength: num,
    retainedTailLength: num,
    truncatedAt: num,
  })
  .optional();
const truncation = z
  .object({ aggregatedOutput: cut, result: cut, resultText: cut })
  .optional();

const item = <Type extends string, Fields extends z.ZodRawShape>(
  type: Type,
  fields: Fields,
) => z.object({ type: z.literal(type), id: text, ...fields, ...shown });

export const threadEventBackgroundTaskItemSchema = item("backgroundTask", {
  familyId: text.optional(),
  taskType: text,
  description: text,
  status,
  taskStatus: backgroundTaskStatusSchema,
  skipTranscript: flag,
  workflowName: text.optional(),
  workflow: workflowProgressSnapshotSchema.optional(),
  usage: backgroundTaskUsageSchema.optional(),
  summary: text.optional(),
  error: text.optional(),
  outputFile: text.optional(),
});
export type ThreadEventBackgroundTaskItem = z.infer<
  typeof threadEventBackgroundTaskItemSchema
>;

export const threadEventDelegationItemSchema = item("delegation", {
  childRef: nonEmpty,
  label: text,
  status,
  background: flag,
  summary: text.optional(),
});
export type ThreadEventDelegationItem = z.infer<
  typeof threadEventDelegationItemSchema
>;

const userContent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text }),
  z.object({ type: z.literal("image"), url: text }),
  z.object({ type: z.literal("localImage"), path: text }),
  z.object({ type: z.literal("localFile"), path: text }),
]);
export type ThreadEventUserContent = z.infer<typeof userContent>;

export const threadEventItemSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("userMessage"),
    id: text,
    content: z.array(userContent),
    clientRequestId: clientTurnRequestIdSchema.optional(),
    ...inToolCall,
  }),
  z.object({
    type: z.literal("agentMessage"),
    providerCheckpointId: nonEmpty.optional(),
    id: text,
    text,
    ...shown,
  }),
  item("commandExecution", {
    command: text,
    cwd: text,
    status,
    approvalStatus,
    aggregatedOutput: text.optional(),
    exitCode: num.optional(),
    durationMs: num.optional(),
    truncation,
  }),
  item("fileChange", {
    changes: z.array(
      z.object({
        path: text,
        kind: z.enum(["add", "delete", "update"]),
        movePath: text.optional(),
        diff: text.optional(),
        /** Line counts in place of `diff`; only compact event reads set it (#3254). */
        diffStats: z.object({ added: count, removed: count }).optional(),
      }),
    ),
    status,
    approvalStatus,
  }),
  item("webSearch", {
    queries: z.array(text).min(1),
    resultText: text.nullable(),
  }),
  item("webFetch", {
    url: text,
    prompt: text.nullable(),
    pattern: text.nullable(),
    resultText: text.nullable(),
  }),
  item("imageView", { path: text }),
  item("imageGeneration", {
    status,
    prompt: text.nullable(),
    path: text.nullable(),
    result: text.optional(),
    error: text.nullable(),
    transparentBackground: flag,
    truncation,
  }),
  item("fileRead", { path: text, cmd: text.optional(), status }),
  item("search", {
    mode: threadEventSearchModeSchema,
    query: text,
    path: text.optional(),
    cmd: text.optional(),
    status,
  }),
  item("toolCall", {
    server: text.optional(),
    tool: text,
    arguments: z.record(z.string(), z.unknown()).optional(),
    status,
    result: z.unknown().optional(),
    error: text.optional(),
    durationMs: num.optional(),
    truncation,
  }),
  item("reasoning", { summary: z.array(text), content: z.array(text) }),
  item("plan", { text }),
  item("planSteps", {
    steps: z.array(threadEventPlanStepSchema),
    explanation: text.optional(),
    status,
  }),
  item("contextCompaction", {}),
  threadEventBackgroundTaskItemSchema,
  threadEventDelegationItemSchema,
  item("extension", {
    kind: extensionKindSchema,
    payload: jsonValueSchema,
    status,
  }).extend({ presentation: threadEventItemPresentationSchema }),
]);
export type ThreadEventItem = z.infer<typeof threadEventItemSchema>;
export type ThreadEventItemType = ThreadEventItem["type"];
export const threadEventItemTypeValues: readonly ThreadEventItemType[] =
  threadEventItemSchema.options.map(({ shape }) => shape.type.value);

type ItemOf<Type extends ThreadEventItemType> = Extract<
  ThreadEventItem,
  { type: Type }
>;
export type ThreadEventItemApprovalStatus =
  ItemOf<"commandExecution">["approvalStatus"];
export type ThreadEventFileChange = ItemOf<"fileChange">["changes"][number];
export type ThreadEventWebSearchItem = ItemOf<"webSearch">;
export type ThreadEventWebFetchItem = ItemOf<"webFetch">;
export type ThreadEventFileReadItem = ItemOf<"fileRead">;
export type ThreadEventSearchItem = ItemOf<"search">;
export type ThreadEventPlanStepsItem = ItemOf<"planSteps">;
export type ThreadEventExtensionItem = ItemOf<"extension">;

const contextWindowUsage = z.object({
  snapshot: contextSnapshotSchema.optional(),
  usedTokens: num.nullable(),
  modelContextWindow: num.nullable(),
  estimated: flag,
});
export type ThreadEventContextWindowUsage = z.infer<typeof contextWindowUsage>;

const event = <Type extends string, Fields extends z.ZodRawShape>(
  type: Type,
  fields: Fields,
) => z.object({ type: z.literal(type), threadId: text, ...fields });

const providerEvent = <Type extends string, Fields extends z.ZodRawShape>(
  type: Type,
  fields: Fields,
) => event(type, { providerThreadId: text, ...fields });

const delta = { itemId: text, delta: text, ...inToolCall };
const progress = { itemId: text, message: text.optional(), ...inToolCall };
const anyItem = { item: threadEventItemSchema };
const taskItem = { item: threadEventBackgroundTaskItemSchema };
const delegationItem = { item: threadEventDelegationItemSchema };

const providerEventSchema = z.discriminatedUnion("type", [
  event("thread/started", {}),
  providerEvent("thread/identity", {}),
  providerEvent("turn/started", inToolCall),
  event("turn/completed", {
    providerThreadId: text.nullable(),
    status: threadEventTurnStatusSchema,
    error: z.object({ message: text }).optional(),
    providerCheckpointId: nonEmpty.optional(),
  }),
  providerEvent("turn/input/accepted", {
    clientRequestId: clientTurnRequestIdSchema,
    scope: threadEventScopeSchema,
  }).strict(),
  providerEvent("thread/name/updated", { threadName: text }),
  providerEvent("thread/compacted", {}),
  providerEvent("thread/context/cleared", {}),
  providerEvent(
    "thread/goal/updated",
    threadTimelineGoalSchema.omit({ sourceSeq: true, updatedAt: true }).shape,
  ),
  providerEvent("thread/goal/cleared", {}),
  providerEvent("item/started", anyItem),
  providerEvent("item/completed", anyItem),
  providerEvent("item/agentMessage/delta", delta),
  providerEvent("item/commandExecution/outputDelta", {
    itemId: text,
    delta: text,
    reset: flag.optional(),
    ...inToolCall,
  }),
  providerEvent("item/fileChange/outputDelta", delta),
  providerEvent("item/reasoning/summaryTextDelta", delta),
  providerEvent("item/reasoning/textDelta", delta),
  providerEvent("item/plan/delta", delta),
  providerEvent("item/mcpToolCall/progress", progress),
  providerEvent("item/toolCall/progress", progress),
  providerEvent("item/backgroundTask/progress", taskItem),
  providerEvent("item/backgroundTask/completed", taskItem),
  providerEvent("item/delegation/progress", delegationItem),
  providerEvent("item/delegation/completed", delegationItem),
  providerEvent("thread/tokenUsage/updated", {
    tokenUsage: z.object({
      total: threadEventTokenUsageBreakdownSchema,
      last: threadEventTokenUsageBreakdownSchema,
      modelContextWindow: num.nullable(),
    }),
  }),
  providerEvent("thread/contextWindowUsage/updated", { contextWindowUsage }),
  providerEvent("turn/plan/updated", {
    plan: z.array(threadEventPlanStepSchema),
    explanation: text.optional(),
  }),
  providerEvent("turn/diff/updated", { diff: text.optional() }),
  providerEvent("provider/error", {
    message: text,
    detail: text.optional(),
    willRetry: flag.optional(),
    errorInfo: providerErrorInfoSchema.optional(),
  }),
  providerEvent("provider/rateLimits/updated", {
    rateLimits: providerRateLimitStateSchema,
  }),
  providerEvent("provider.env-resolved", {
    entries: z.array(
      z.strictObject({
        name: text,
        source: z.union([
          z.literal("shell"),
          z.strictObject({ plugin: text }),
          z.strictObject({
            core: z.enum(["machine-git", "machine-environment"]),
          }),
        ]),
        value: z.union([text, z.strictObject({ masked: z.literal(true) })]),
        reason: text.optional(),
      }),
    ),
  }),
  providerEvent("thread/extensionState/updated", {
    kind: extensionKindSchema,
    payload: jsonValueSchema,
  }),
  providerEvent("provider/warning", {
    category: threadEventWarningCategorySchema,
    summary: text.optional(),
    details: text.optional(),
  }),
  providerEvent(
    "provider/modelFallback",
    threadTimelineModelFallbackSchema.omit({
      sourceSeq: true,
      detectedAt: true,
    }).shape,
  ),
  providerEvent("provider/unhandled", {
    providerId: text,
    rawType: text,
    rawEvent: providerRawEventSchema,
    ...inToolCall,
  }),
]);

const systemEventSchema = z.discriminatedUnion("type", [
  event("client/thread/start", clientTurnLifecycleEventDataSchema.shape),
  event("client/turn/requested", turnRequestEventDataSchema.shape),
  event("client/turn/rejected", turnRequestRejectedEventDataSchema.shape),
  event("client/turn/start", clientTurnLifecycleEventDataSchema.shape),
  // `.shape` drops the reconnect checks, so add them again.
  event("system/error", systemErrorEventDataSchema.shape).check(
    ...(systemErrorEventDataSchema.def.checks as z.core.$ZodCheck<unknown>[]),
  ),
  event(
    "system/manager/user_message",
    systemLegacyUserMessageEventDataSchema.shape,
  ),
  event(
    "system/thread/interrupted",
    systemThreadInterruptedEventDataSchema.shape,
  ),
  event("system/operation", systemOperationEventDataSchema.shape),
  event(
    "system/interaction/lifecycle",
    systemInteractionLifecycleEventDataSchema.shape,
  ),
  event(
    "system/permissionGrant/lifecycle",
    systemPermissionGrantLifecycleEventDataSchema.shape,
  ),
  event(
    "system/userQuestion/lifecycle",
    systemUserQuestionLifecycleEventDataSchema.shape,
  ),
  event(
    "system/thread-provisioning",
    systemThreadProvisioningEventDataSchema.shape,
  ),
  event(
    "system/provider-turn-watchdog",
    systemProviderTurnWatchdogEventDataSchema.shape,
  ),
]);

export type ThreadEventType = z.infer<
  typeof providerEventSchema | typeof systemEventSchema
>["type"];

const scopePolicies: Record<
  ThreadEventType,
  ThreadEventScopeKind | "thread-or-turn"
> = {
  "thread/started": "thread",
  "thread/identity": "thread",
  "turn/started": "turn",
  "turn/completed": "turn",
  "turn/input/accepted": "turn",
  "thread/name/updated": "thread",
  "thread/compacted": "turn",
  "thread/context/cleared": "turn",
  "thread/goal/updated": "thread",
  "thread/goal/cleared": "thread",
  "item/started": "turn",
  "item/completed": "turn",
  "item/agentMessage/delta": "turn",
  "item/commandExecution/outputDelta": "turn",
  "item/fileChange/outputDelta": "turn",
  "item/reasoning/summaryTextDelta": "turn",
  "item/reasoning/textDelta": "turn",
  "item/plan/delta": "turn",
  "item/mcpToolCall/progress": "turn",
  "item/toolCall/progress": "turn",
  "item/backgroundTask/progress": "thread",
  "item/backgroundTask/completed": "thread",
  "item/delegation/progress": "thread",
  "item/delegation/completed": "thread",
  "thread/tokenUsage/updated": "turn",
  "thread/contextWindowUsage/updated": "thread-or-turn",
  "turn/plan/updated": "turn",
  "turn/diff/updated": "turn",
  "provider/error": "thread-or-turn",
  "provider/rateLimits/updated": "thread",
  "provider.env-resolved": "thread",
  "thread/extensionState/updated": "thread",
  "provider/warning": "thread-or-turn",
  "provider/modelFallback": "thread-or-turn",
  "provider/unhandled": "thread-or-turn",
  "client/thread/start": "thread",
  "client/turn/requested": "thread",
  "client/turn/rejected": "thread",
  "client/turn/start": "thread",
  "system/error": "thread-or-turn",
  "system/manager/user_message": "thread-or-turn",
  "system/thread/interrupted": "thread",
  "system/operation": "thread-or-turn",
  "system/interaction/lifecycle": "thread-or-turn",
  "system/permissionGrant/lifecycle": "turn",
  "system/userQuestion/lifecycle": "turn",
  "system/thread-provisioning": "thread",
  "system/provider-turn-watchdog": "thread",
};

export const threadEventTypeValues = [
  ...providerEventSchema.options.map(({ shape }) => shape.type.value),
  ...systemEventTypeValues,
] as const;
export const threadEventTypeSchema = text.refine(
  (type): type is ThreadEventType => Object.hasOwn(scopePolicies, type),
  "Invalid thread event type",
);

interface ScopedType {
  scope: ThreadEventScope;
  type: ThreadEventType;
}

export function validateThreadEventScope({ scope, type }: ScopedType): {
  message?: string;
  valid: boolean;
} {
  const policy = scopePolicies[type];
  if (policy === "thread-or-turn" || policy === scope.kind)
    return { valid: true };
  const message = `${type} requires ${policy} scope but received ${scope.kind} scope`;
  return { valid: false, message };
}

export const threadScope = (): ThreadEventScope => ({ kind: "thread" });
export const turnScope = (turnId: string): ThreadEventScope => ({
  kind: "turn",
  turnId,
});

export const getThreadEventScopeTurnId = (scope: ThreadEventScope) =>
  scope.kind === "turn" ? scope.turnId : undefined;

export function requireThreadEventScopeTurnId({
  scope,
  type,
}: ScopedType): string {
  if (scope.kind === "turn") return scope.turnId;
  throw new Error(
    `${type} requires turn scope but received ${scope.kind} scope`,
  );
}

const hasRetiredSequence = (value: unknown) =>
  typeof value === "object" &&
  value !== null &&
  "clientRequestSequence" in value;

const scoped = z.object({ scope: threadEventScopeSchema });

export const threadEventSchema = z
  .unknown()
  .refine((stored) => !hasRetiredSequence(stored), {
    path: ["clientRequestSequence"],
    error: "legacy request sequence field is no longer accepted",
  })
  .refine(
    (stored) => {
      const { item } = (stored ?? {}) as { item?: { type?: unknown } | null };
      return item?.type !== "userMessage" || !hasRetiredSequence(item);
    },
    {
      path: ["item", "clientRequestSequence"],
      error: "legacy user-message request sequence field is no longer accepted",
    },
  )
  .pipe(
    z
      .union([providerEventSchema.and(scoped), systemEventSchema.and(scoped)])
      .superRefine((parsed, ctx) => {
        const { message } = validateThreadEventScope(parsed);
        if (message) ctx.addIssue({ code: "custom", message, path: ["scope"] });
      }),
  );
export type ThreadEvent = z.infer<typeof threadEventSchema>;
export type ThreadEventWithItem = Extract<ThreadEvent, { item: unknown }>;
export type ProviderUnhandledEvent = Extract<
  ThreadEvent,
  { type: "provider/unhandled" }
>;

export const isThreadEventWithItem = (
  threadEvent: ThreadEvent,
): threadEvent is ThreadEventWithItem => "item" in threadEvent;

/** Every other shell value is masked: it can hold a synced secret such as GH_TOKEN (#1938). */
const SHOWN_SHELL_ENV_NAMES = new Set([
  "FNM_MULTISHELL_PATH",
  "HOME",
  "LANG",
  "PATH",
  "ROOM_ENVIRONMENT_ID",
  "ROOM_PROJECT_ID",
  "ROOM_THREAD_ID",
  "ROOM_THREAD_STORAGE",
  "SHELL",
  "TMPDIR",
  "USER",
]);

export function diagnosticShellEnvValue(
  name: string,
  value: unknown,
): string | { masked: true } {
  // Windows names ignore case.
  const isShown = SHOWN_SHELL_ENV_NAMES.has(name.toUpperCase());
  return isShown && typeof value === "string" ? value : { masked: true };
}

/** Masks shell values in a stored `provider.env-resolved` payload; older rows kept them raw. */
export function maskStoredShellEnvValues<T>(type: string, data: T): T {
  if (type !== "provider.env-resolved") return data;
  const entries = (data as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(entries)) return data;
  return {
    ...data,
    entries: entries.map((entry: Record<string, unknown> | null) =>
      entry?.source === "shell" && typeof entry.name === "string"
        ? { ...entry, value: diagnosticShellEnvValue(entry.name, entry.value) }
        : entry,
    ),
  };
}
