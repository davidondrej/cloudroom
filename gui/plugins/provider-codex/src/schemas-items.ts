import { z } from "zod";
import type { CodexErrorInfo as GeneratedCodexErrorInfo } from "./generated/codex-app-server/schema/v2/CodexErrorInfo.js";

function looseObj<T extends z.ZodRawShape>(shape: T) {
  return z.object(shape).passthrough();
}

function taggedLoose<K extends string, T extends z.ZodRawShape>(
  type: K,
  shape: T,
) {
  return z.object({ type: z.literal(type), ...shape }).passthrough();
}

export const codexTurnStatusSchema = z.enum([
  "completed",
  "failed",
  "interrupted",
  "inProgress",
]);
export type CodexTurnStatus = z.infer<typeof codexTurnStatusSchema>;

export const codexItemStatusSchema = z.enum([
  "inProgress",
  "completed",
  "failed",
  "declined",
]);
export type CodexItemStatus = z.infer<typeof codexItemStatusSchema>;

const userInputEntrySchema = z.discriminatedUnion("type", [
  taggedLoose("text", {
    text: z.string(),
    text_elements: z.array(z.unknown()).optional(),
  }),
  taggedLoose("image", { url: z.string() }),
  taggedLoose("localImage", { path: z.string() }),
  taggedLoose("skill", { name: z.string(), path: z.string() }),
  taggedLoose("mention", { name: z.string(), path: z.string() }),
]);

const fileChangePatchKindSchema = z.discriminatedUnion("type", [
  taggedLoose("add", {}),
  taggedLoose("delete", {}),
  taggedLoose("update", { move_path: z.string().nullable().optional() }),
]);

const fileChangeEntrySchema = looseObj({
  path: z.string(),
  kind: fileChangePatchKindSchema,
  diff: z.string(),
});

const dynamicToolContentSchema = z.discriminatedUnion("type", [
  taggedLoose("inputText", { text: z.string() }),
  taggedLoose("inputImage", { imageUrl: z.string() }),
]);
export type CodexDynamicToolCallContentItem = z.infer<
  typeof dynamicToolContentSchema
>;

const webSearchActionSchema = z.discriminatedUnion("type", [
  taggedLoose("search", {
    query: z.string().nullable(),
    queries: z.array(z.string()).nullable(),
  }),
  taggedLoose("openPage", { url: z.string().nullable() }),
  taggedLoose("findInPage", {
    url: z.string().nullable(),
    pattern: z.string().nullable(),
  }),
  taggedLoose("other", {}),
]);

export const codexSubAgentActivityItemSchema = taggedLoose("subAgentActivity", {
  id: z.string(),
  kind: z.enum(["started", "interacted", "interrupted", "completed"]),
  agentThreadId: z.string(),
  agentPath: z.string(),
});
export type CodexSubAgentActivityItem = z.infer<
  typeof codexSubAgentActivityItemSchema
>;

export const codexHandledThreadItemSchema = z.discriminatedUnion("type", [
  taggedLoose("agentMessage", { id: z.string(), text: z.string() }),
  taggedLoose("userMessage", {
    id: z.string(),
    content: z.array(userInputEntrySchema),
  }),
  taggedLoose("commandExecution", {
    id: z.string(),
    command: z.string(),
    cwd: z.string(),
    status: codexItemStatusSchema,
    aggregatedOutput: z.string().nullable(),
    exitCode: z.number().nullable(),
    durationMs: z.number().nullable(),
  }),
  taggedLoose("fileChange", {
    id: z.string(),
    changes: z.array(fileChangeEntrySchema),
    status: codexItemStatusSchema,
  }),
  taggedLoose("mcpToolCall", {
    id: z.string(),
    server: z.string(),
    tool: z.string(),
    status: codexItemStatusSchema,
    arguments: z.unknown(),
    error: looseObj({ message: z.string().optional() }).nullable().optional(),
    durationMs: z.number().nullable(),
  }),
  taggedLoose("dynamicToolCall", {
    id: z.string(),
    tool: z.string(),
    arguments: z.unknown(),
    status: codexItemStatusSchema,
    contentItems: z.array(dynamicToolContentSchema).nullable(),
    success: z.boolean().nullable(),
    durationMs: z.number().nullable(),
  }),
  taggedLoose("collabAgentToolCall", {
    id: z.string(),
    tool: z.string(),
    status: codexItemStatusSchema,
    senderThreadId: z.string(),
    receiverThreadIds: z.array(z.string()),
    prompt: z.string().nullable(),
    model: z.string().nullable(),
    reasoningEffort: z.string().nullable(),
    agentsStates: z.record(z.string(), z.unknown()),
  }),
  codexSubAgentActivityItemSchema,
  taggedLoose("webSearch", {
    id: z.string(),
    query: z.string(),
    action: webSearchActionSchema.nullable(),
  }),
  taggedLoose("imageView", { id: z.string(), path: z.string() }),
  taggedLoose("sleep", { id: z.string(), durationMs: z.number().nullish() }),
  taggedLoose("imageGeneration", {
    id: z.string(),
    status: z.union([
      codexItemStatusSchema,
      z.literal("in_progress").transform(() => "inProgress" as const),
    ]),
    revisedPrompt: z.string().nullable(),
    result: z.string(),
    transparentBackground: z.boolean().nullish(),
    failure: z
      .object({
        type: z.literal("usageLimitExceeded"),
        limitId: z.string(),
        resetsAt: z.number().nullable(),
      })
      .nullable(),
    savedPath: z.string().optional(),
  }),
  taggedLoose("reasoning", {
    id: z.string(),
    summary: z.array(z.string()),
    content: z.array(z.string()),
  }),
  taggedLoose("plan", { id: z.string(), text: z.string() }),
  taggedLoose("contextCompaction", { id: z.string() }),
]);
export type CodexHandledThreadItem = z.infer<
  typeof codexHandledThreadItemSchema
>;

const httpStatusPayloadSchema = z
  .object({ httpStatusCode: z.number().nullable() })
  .strip();

export const knownCodexErrorInfoSchema = z.union([
  z.enum([
    "contextWindowExceeded",
    "sessionBudgetExceeded",
    "usageLimitExceeded",
    "rateLimitExceeded",
    "flexUnavailable",
    "serverOverloaded",
    "modelNotFound",
    "policyCapacityUnavailable",
    "cyberPolicy",
    "misalignmentPolicyViolation",
    "tooManyDenials",
    "internalServerError",
    "unauthorized",
    "badRequest",
    "threadRollbackFailed",
    "sandboxError",
    "other",
  ]),
  z.object({ httpConnectionFailed: httpStatusPayloadSchema }),
  z.object({ responseStreamConnectionFailed: httpStatusPayloadSchema }),
  z.object({ responseStreamDisconnected: httpStatusPayloadSchema }),
  z.object({ responseTooManyFailedAttempts: httpStatusPayloadSchema }),
  z.object({
    activeTurnNotSteerable: z
      .object({ turnKind: z.enum(["review", "compact"]) })
      .strip(),
  }),
]);
export type KnownCodexErrorInfo = z.infer<typeof knownCodexErrorInfoSchema>;

// Keep open-ended so unknown future Codex error codes still parse instead of stalling turns.
export const codexErrorInfoSchema = z.union([
  knownCodexErrorInfoSchema,
  z.string(),
  z.record(z.string(), z.unknown()),
]);
export type CodexErrorInfo = z.infer<typeof codexErrorInfoSchema>;

type AssertExact<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : false
  : false;
const _verifyGeneratedErrorInfoParity: AssertExact<
  GeneratedCodexErrorInfo,
  CodexErrorInfo
> = true;
void _verifyGeneratedErrorInfoParity;

export const codexTurnErrorSchema = looseObj({
  message: z.string(),
  codexErrorInfo: codexErrorInfoSchema.nullish(),
  additionalDetails: z.string().nullish(),
});

export const codexTurnSchema = looseObj({
  id: z.string(),
  status: codexTurnStatusSchema,
  error: codexTurnErrorSchema.nullable().optional(),
});

export const codexThreadSchema = looseObj({
  id: z.string(),
  preview: z.string().optional(),
});

const toolCallOutputContentSchema = z.discriminatedUnion("type", [
  taggedLoose("input_text", { text: z.string() }),
  taggedLoose("input_image", { image_url: z.string() }),
]);

const toolCallOutputBodySchema = z.union([
  z.string(),
  z.array(toolCallOutputContentSchema),
]);

const rawResponseItemSchema = z.discriminatedUnion("type", [
  taggedLoose("message", {}),
  taggedLoose("reasoning", {}),
  taggedLoose("local_shell_call", {
    call_id: z.string().nullable(),
    status: z.enum(["completed", "in_progress", "incomplete"]),
    action: taggedLoose("exec", {
      command: z.array(z.string()),
      timeout_ms: z.number().int().nullable(),
      working_directory: z.string().nullable(),
      env: z.record(z.string(), z.string()).nullable(),
      user: z.string().nullable(),
    }),
  }),
  taggedLoose("function_call", {
    name: z.string(),
    arguments: z.string(),
    call_id: z.string(),
  }),
  taggedLoose("function_call_output", {
    call_id: z.string(),
    output: toolCallOutputBodySchema,
  }),
  taggedLoose("custom_tool_call", {
    call_id: z.string(),
    name: z.string(),
    input: z.string(),
  }),
  taggedLoose("custom_tool_call_output", {
    call_id: z.string(),
    output: toolCallOutputBodySchema,
  }),
  taggedLoose("tool_search_call", {}),
  taggedLoose("tool_search_output", {}),
  taggedLoose("web_search_call", {}),
  taggedLoose("image_generation_call", {}),
  taggedLoose("ghost_snapshot", {}),
  taggedLoose("compaction", {}),
  taggedLoose("other", {}),
]);

export const codexRawResponseItemCompletedParamsSchema = looseObj({
  threadId: z.string(),
  turnId: z.string(),
  item: rawResponseItemSchema,
});
