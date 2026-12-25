import { jsonRpcEnvelopeSchema } from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  codexThreadSchema,
  codexTurnErrorSchema,
  codexTurnSchema,
} from "./schemas-items.js";

function looseObj<T extends z.ZodRawShape>(shape: T) {
  return z.object(shape).passthrough();
}

function eventSchema<M extends string, P extends z.ZodObject<z.ZodRawShape>>(
  method: M,
  params: P,
) {
  return z.object({ method: z.literal(method), params });
}

function textDeltaEvent<M extends string>(method: M) {
  return eventSchema(
    method,
    looseObj({
      threadId: z.string(),
      turnId: z.string(),
      itemId: z.string(),
      delta: z.string(),
    }),
  );
}

const rateLimitWindowSchema = looseObj({
  usedPercent: z.number(),
  windowDurationMins: z.number().nullable().optional(),
  resetsAt: z.number().nullable().optional(),
}).transform((w) => ({
  usedPercent: w.usedPercent,
  windowDurationMins: w.windowDurationMins ?? null,
  resetsAt: w.resetsAt ?? null,
}));

const creditsSnapshotSchema = looseObj({
  hasCredits: z.boolean(),
  unlimited: z.boolean(),
  balance: z.string().nullable().optional(),
}).transform((c) => ({
  hasCredits: c.hasCredits,
  unlimited: c.unlimited,
  balance: c.balance ?? null,
}));

const spendControlLimitSchema = looseObj({
  limit: z.string(),
  used: z.string(),
  remainingPercent: z.number(),
  resetsAt: z.number(),
});

const rateLimitSnapshotUpdateSchema = looseObj({
  limitId: z.string().nullable().optional(),
  limitName: z.string().nullable().optional(),
  primary: rateLimitWindowSchema.nullable().optional(),
  secondary: rateLimitWindowSchema.nullable().optional(),
  credits: creditsSnapshotSchema.nullable().optional(),
  individualLimit: spendControlLimitSchema.nullable().optional(),
  spendControlReached: z.boolean().nullable().optional(),
  planType: z.string().nullable().optional(),
  rateLimitReachedType: z.string().nullable().optional(),
});
export type CodexRateLimitSnapshotUpdate = z.infer<
  typeof rateLimitSnapshotUpdateSchema
>;

export interface CodexRateLimitSnapshot {
  limitId: string | null;
  limitName: string | null;
  primary: z.output<typeof rateLimitWindowSchema> | null;
  secondary: z.output<typeof rateLimitWindowSchema> | null;
  credits: z.output<typeof creditsSnapshotSchema> | null;
  individualLimit: z.output<typeof spendControlLimitSchema> | null;
  spendControlReached: boolean | null;
  planType: string | null;
  rateLimitReachedType: string | null;
}

export const codexRateLimitReadResponseSchema = looseObj({
  rateLimits: rateLimitSnapshotUpdateSchema,
  rateLimitsByLimitId: z
    .record(z.string(), rateLimitSnapshotUpdateSchema)
    .nullable()
    .optional(),
}).transform(({ rateLimits, rateLimitsByLimitId }) => ({
  rateLimits,
  rateLimitsByLimitId: rateLimitsByLimitId ?? null,
}));

const tokenBreakdownSchema = looseObj({
  totalTokens: z.number(),
  inputTokens: z.number(),
  cachedInputTokens: z.number().nonnegative(),
  cacheWriteInputTokens: z.number().nonnegative().optional(),
  outputTokens: z.number(),
  reasoningOutputTokens: z.number(),
});

const tokenUsageSchema = looseObj({
  total: tokenBreakdownSchema,
  last: tokenBreakdownSchema,
  modelContextWindow: z.number().nullable(),
});

const goalPayloadSchema = looseObj({
  objective: z.string(),
  status: z.enum([
    "active",
    "paused",
    "blocked",
    "usageLimited",
    "budgetLimited",
    "complete",
  ]),
  tokenBudget: z.number().nullable(),
  tokensUsed: z.number(),
  timeUsedSeconds: z.number(),
});

const planEntrySchema = looseObj({
  step: z.string(),
  status: z.enum(["pending", "inProgress", "completed", "failed"]),
});

const warningPayloadSchema = looseObj({
  summary: z.string(),
  details: z.string().nullish(),
});

const itemEnvelopeSchema = looseObj({
  type: z.string(),
  id: z.string(),
});

const threadIdOnly = () => looseObj({ threadId: z.string() });
const turnLifecycleParams = () =>
  looseObj({ threadId: z.string(), turn: codexTurnSchema });
const itemLifecycleParams = () =>
  looseObj({
    threadId: z.string(),
    turnId: z.string(),
    item: itemEnvelopeSchema,
  });

export const codexThreadClosedParamsSchema = threadIdOnly();

export const codexBridgeEnvelopeSchema = z.union([
  jsonRpcEnvelopeSchema,
  looseObj({
    method: z.string(),
    params: z.record(z.string(), z.unknown()).optional(),
  }),
]);

export const codexHandledEventSchema = z.discriminatedUnion("method", [
  eventSchema(
    "account/rateLimits/updated",
    looseObj({ rateLimits: rateLimitSnapshotUpdateSchema }),
  ),
  eventSchema("turn/started", turnLifecycleParams()),
  eventSchema("turn/completed", turnLifecycleParams()),
  eventSchema("thread/started", looseObj({ thread: codexThreadSchema })),
  eventSchema("thread/archived", threadIdOnly()),
  eventSchema("thread/unarchived", threadIdOnly()),
  eventSchema(
    "thread/name/updated",
    looseObj({ threadId: z.string(), threadName: z.string().optional() }),
  ),
  eventSchema(
    "thread/compacted",
    looseObj({ threadId: z.string(), turnId: z.string() }),
  ),
  eventSchema(
    "thread/goal/updated",
    looseObj({ threadId: z.string(), goal: goalPayloadSchema }),
  ),
  eventSchema("thread/goal/cleared", threadIdOnly()),
  eventSchema("item/started", itemLifecycleParams()),
  eventSchema("item/completed", itemLifecycleParams()),
  textDeltaEvent("item/agentMessage/delta"),
  textDeltaEvent("item/commandExecution/outputDelta"),
  textDeltaEvent("item/fileChange/outputDelta"),
  textDeltaEvent("item/reasoning/summaryTextDelta"),
  textDeltaEvent("item/reasoning/textDelta"),
  textDeltaEvent("item/plan/delta"),
  eventSchema(
    "item/mcpToolCall/progress",
    looseObj({
      threadId: z.string(),
      turnId: z.string(),
      itemId: z.string(),
      message: z.string().optional(),
    }),
  ),
  eventSchema(
    "thread/tokenUsage/updated",
    looseObj({
      threadId: z.string(),
      turnId: z.string(),
      tokenUsage: tokenUsageSchema,
    }),
  ),
  eventSchema(
    "turn/plan/updated",
    looseObj({
      threadId: z.string(),
      turnId: z.string(),
      plan: z.array(planEntrySchema),
      explanation: z.string().nullish(),
    }),
  ),
  eventSchema(
    "turn/diff/updated",
    looseObj({ threadId: z.string(), turnId: z.string(), diff: z.string() }),
  ),
  eventSchema(
    "error",
    looseObj({
      threadId: z.string(),
      turnId: z.string().optional(),
      error: codexTurnErrorSchema,
      willRetry: z.boolean().optional(),
    }),
  ),
  // Keep fields unknown so malformed startup statuses parse instead of falling back to raw events (#1045).
  eventSchema(
    "mcpServer/startupStatus/updated",
    looseObj({
      name: z.unknown().optional(),
      status: z.unknown().optional(),
      error: z.unknown().optional(),
      failureReason: z.unknown().optional(),
    }),
  ),
  eventSchema("deprecationNotice", warningPayloadSchema),
  eventSchema("configWarning", warningPayloadSchema),
  eventSchema(
    "warning",
    looseObj({ threadId: z.string().nullable(), message: z.string() }),
  ),
]);

export type CodexHandledEvent = z.infer<typeof codexHandledEventSchema>;
type HandledMethodName = CodexHandledEvent["method"];

const HANDLED_METHODS = new Set<string>(
  codexHandledEventSchema.options.map((schema) => schema.shape.method.value),
);

export function isHandledCodexMethod(
  method: string,
): method is HandledMethodName {
  return HANDLED_METHODS.has(method);
}
