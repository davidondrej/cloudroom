import { z } from "zod";

function openObject<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.object(shape).passthrough();
}

function systemEnvelope<
  Subtype extends z.ZodTypeAny,
  Extra extends z.ZodRawShape,
>(subtype: Subtype, extra: Extra) {
  return openObject({
    type: z.literal("system"),
    subtype,
    ...extra,
  });
}

// ---------------------------------------------------------------------------
// Tool argument & content block schemas
// ---------------------------------------------------------------------------

export const claudeFileEditArgsSchema = openObject({
  content: z.string().optional(),
  file_path: z.string().optional(),
  new_string: z.string().optional(),
  old_string: z.string().optional(),
  path: z.string().optional(),
});
export type ClaudeFileEditArgs = z.infer<typeof claudeFileEditArgsSchema>;

export const claudeWebSearchArgsSchema = openObject({
  query: z.string().optional(),
});

export const claudeWebFetchArgsSchema = openObject({
  prompt: z.string().optional(),
  url: z.string().optional(),
});

export const toolUseBlockSchema = z.object({
  id: z.string(),
  input: z.unknown(),
  name: z.string(),
  type: z.literal("tool_use"),
});

const processStreamsSchema = openObject({
  stderr: z.string().optional(),
  stdout: z.string().optional(),
});

const toolUseResultPayloadSchema = z.union([processStreamsSchema, z.string()]);
export type ClaudeToolUseResult = z.infer<typeof toolUseResultPayloadSchema>;

export const toolResultBlockSchema = z.object({
  content: z.unknown().optional(),
  is_error: z.boolean().optional(),
  tool_name: z.string().optional(),
  tool_use_id: z.string(),
  tool_use_result: toolUseResultPayloadSchema.nullish(),
  type: z.literal("tool_result"),
});

export const thinkingBlockSchema = openObject({
  thinking: z.string(),
  type: z.literal("thinking"),
});

export const messageContentSchema = openObject({
  content: z.array(openObject({ type: z.string() })).optional(),
});
export type ClaudeMessageContentBlock = NonNullable<
  z.infer<typeof messageContentSchema>["content"]
>[number];

// ---------------------------------------------------------------------------
// Usage & streaming schemas
// ---------------------------------------------------------------------------

export const sdkUsageSchema = openObject({
  cache_creation_input_tokens: z.number().nonnegative().optional(),
  cache_read_input_tokens: z.number().nonnegative().optional(),
  input_tokens: z.number().optional(),
  output_tokens: z.number().optional(),
});
export type ClaudeSdkUsage = z.infer<typeof sdkUsageSchema>;

export const claudeModelUsageSchema = z.record(
  z.string(),
  openObject({ contextWindow: z.number() }),
);

const streamDeltaVariantSchema = z.union([
  openObject({ text: z.string(), type: z.literal("text_delta") }),
  openObject({ thinking: z.string(), type: z.literal("thinking_delta") }),
]);

const streamStartVariantSchema = z.union([
  openObject({ text: z.string(), type: z.literal("text") }),
  openObject({ thinking: z.string(), type: z.literal("thinking") }),
]);

export const streamEventSchema = z.union([
  openObject({
    delta: streamDeltaVariantSchema,
    index: z.number(),
    type: z.literal("content_block_delta"),
  }),
  openObject({
    content_block: streamStartVariantSchema,
    index: z.number(),
    type: z.literal("content_block_start"),
  }),
]);

// ---------------------------------------------------------------------------
// Top-level SDK message envelopes
// ---------------------------------------------------------------------------

const assistantErrorKindSchema = z.enum([
  "authentication_failed",
  "oauth_org_not_allowed",
  "billing_error",
  "rate_limit",
  "invalid_request",
  "model_not_found",
  "server_error",
  "unknown",
  "max_output_tokens",
]);
export type ClaudeAssistantMessageError = z.infer<
  typeof assistantErrorKindSchema
>;

export const claudeSdkMessageTypeSchema = openObject({
  type: z.enum([
    "assistant",
    "conversation_reset",
    "rate_limit_event",
    "result",
    "stream_event",
    "system",
    "user",
  ]),
});

export const claudeConversationResetMessageSchema = openObject({
  type: z.literal("conversation_reset"),
});

export const claudeSystemMessageSchema = openObject({
  type: z.literal("system"),
});

export const claudeApiRetryMessageSchema = systemEnvelope(
  z.literal("api_retry"),
  {
    attempt: z.number(),
    error: assistantErrorKindSchema,
    error_status: z.number().nullable(),
    max_retries: z.number(),
    retry_delay_ms: z.number(),
  },
);
export type ClaudeApiRetryMessage = z.infer<typeof claudeApiRetryMessageSchema>;

export const claudeStatusSystemMessageSchema = systemEnvelope(
  z.literal("status"),
  { status: z.string().nullable().optional() },
);

export const claudePermissionDeniedSystemMessageSchema = systemEnvelope(
  z.literal("permission_denied"),
  {
    decision_reason: z.string().optional(),
    decision_reason_type: z.string().optional(),
    message: z.string(),
    tool_name: z.string(),
    tool_use_id: z.string(),
  },
);

export const claudeCompactBoundarySystemMessageSchema = systemEnvelope(
  z.literal("compact_boundary"),
  {},
);

export const claudeModelFallbackSystemMessageSchema = systemEnvelope(
  z.enum(["model_fallback", "model_refusal_fallback"]),
  {
    content: z.string().optional(),
    fallback_model: z.string().min(1),
    original_model: z.string().min(1),
  },
);

export const claudeModelRefusalNoFallbackSystemMessageSchema = systemEnvelope(
  z.literal("model_refusal_no_fallback"),
  { content: z.string().optional() },
);

// ---------------------------------------------------------------------------
// Background task & workflow progress schemas
// ---------------------------------------------------------------------------

const taskUsageMetricsSchema = openObject({
  duration_ms: z.number(),
  tool_uses: z.number(),
  total_tokens: z.number(),
});
export type ClaudeTaskUsage = z.infer<typeof taskUsageMetricsSchema>;

export const claudeTaskStartedMessageSchema = systemEnvelope(
  z.literal("task_started"),
  {
    description: z.string(),
    is_backgrounded: z.boolean().optional(),
    prompt: z.string().optional(),
    skip_transcript: z.boolean().optional(),
    subagent_type: z.string().optional(),
    task_id: z.string(),
    task_type: z.string().optional(),
    tool_use_id: z.string().optional(),
    workflow_name: z.string().optional(),
  },
);

export const claudeTaskUpdatedMessageSchema = systemEnvelope(
  z.literal("task_updated"),
  {
    patch: openObject({
      description: z.string().optional(),
      end_time: z.number().optional(),
      error: z.string().optional(),
      is_backgrounded: z.boolean().optional(),
      status: z
        .enum(["pending", "running", "completed", "failed", "killed", "paused"])
        .optional(),
      total_paused_ms: z.number().optional(),
    }),
    task_id: z.string(),
  },
);

export const claudeTaskProgressMessageSchema = systemEnvelope(
  z.literal("task_progress"),
  {
    description: z.string(),
    last_tool_name: z.string().optional(),
    subagent_type: z.string().optional(),
    summary: z.string().optional(),
    task_id: z.string(),
    tool_use_id: z.string().optional(),
    usage: taskUsageMetricsSchema,
    workflow_progress: z.array(z.unknown()).optional(),
  },
);

export const claudeTaskNotificationMessageSchema = systemEnvelope(
  z.literal("task_notification"),
  {
    output_file: z.string(),
    skip_transcript: z.boolean().optional(),
    status: z.enum(["completed", "failed", "stopped"]),
    summary: z.string(),
    task_id: z.string(),
    tool_use_id: z.string().optional(),
    usage: taskUsageMetricsSchema.optional(),
  },
);

export const claudeWorkflowAgentRecordSchema = openObject({
  agentId: z.string().optional(),
  agentType: z.string().optional(),
  attempt: z.number().optional(),
  cached: z.boolean().optional(),
  durationMs: z.number().optional(),
  error: z.string().optional(),
  index: z.number(),
  isolation: z.string().optional(),
  label: z.string(),
  lastAttemptReason: z.string().optional(),
  lastProgressAt: z.number().optional(),
  lastToolName: z.string().optional(),
  lastToolSummary: z.string().optional(),
  model: z.string().optional(),
  phaseIndex: z.number().optional(),
  phaseTitle: z.string().optional(),
  promptPreview: z.string().optional(),
  queuedAt: z.number().optional(),
  resultPreview: z.string().optional(),
  skipped: z.boolean().optional(),
  startedAt: z.number().optional(),
  state: z.string(),
  tokens: z.number().optional(),
  toolCalls: z.number().optional(),
  type: z.literal("workflow_agent"),
});
export type ClaudeWorkflowAgentRecord = z.infer<
  typeof claudeWorkflowAgentRecordSchema
>;

export const claudeWorkflowPhaseRecordSchema = openObject({
  index: z.number(),
  kind: z.string().optional(),
  title: z.string(),
  type: z.literal("workflow_phase"),
});

// ---------------------------------------------------------------------------
// Assistant, stream, user, result, and rate-limit schemas
// ---------------------------------------------------------------------------

export const claudeAssistantMessageSchema = openObject({
  error: assistantErrorKindSchema.optional().catch(undefined),
  message: z.unknown(),
  type: z.literal("assistant"),
  uuid: z.string().min(1).optional(),
});
export type ClaudeAssistantMessage = z.infer<
  typeof claudeAssistantMessageSchema
>;

export const claudeAssistantUsageMessageSchema = openObject({
  usage: sdkUsageSchema.optional(),
});

export const claudeStreamEventMessageSchema = openObject({
  event: z.unknown(),
  type: z.literal("stream_event"),
});
export type ClaudeStreamEventMessage = z.infer<
  typeof claudeStreamEventMessageSchema
>;

export const claudeUserMessageSchema = openObject({
  message: z.unknown(),
  type: z.literal("user"),
});
export type ClaudeUserMessage = z.infer<typeof claudeUserMessageSchema>;

const resultSubtypeSchema = z.enum([
  "success",
  "error_during_execution",
  "error_max_turns",
  "error_max_budget_usd",
  "error_max_structured_output_retries",
]);
export type ClaudeResultSubtype = z.infer<typeof resultSubtypeSchema>;

export const claudeResultMessageSchema = openObject({
  api_error_status: z.number().nullable().optional(),
  errors: z.array(z.string()).optional(),
  is_error: z.boolean().optional(),
  modelUsage: z.unknown().optional(),
  origin: openObject({ kind: z.string().min(1) }).optional(),
  result: z.unknown().optional(),
  subtype: z.string(),
  terminal_reason: z.string().optional(),
  type: z.literal("result"),
  usage: z.unknown().optional(),
});
export type ClaudeResultMessage = z.infer<typeof claudeResultMessageSchema>;

const resetTimestampSchema = z.union([z.number(), z.string()]).nullish();

const unifiedRateLimitWindowSchema = openObject({
  resetsAt: resetTimestampSchema,
  resets_at: resetTimestampSchema,
  status: z.string().min(1).optional(),
  utilization: z.number().optional(),
});

const usageScopeWindowSchema = openObject({
  display_name: z.string().optional(),
  model: z.string().optional(),
  resetsAt: resetTimestampSchema,
  resets_at: resetTimestampSchema,
  status: z.string().min(1).optional(),
  usage_scope: z.string().optional(),
  utilization: z.number().optional(),
});

const usageScopesSchema = openObject({
  claimed: usageScopeWindowSchema.nullish(),
  others: z.record(z.string(), usageScopeWindowSchema).nullish(),
});

export const claudeRateLimitEventSchema = openObject({
  rate_limit_info: openObject({
    isUsingOverage: z.boolean().optional(),
    overageDisabledReason: z.string().min(1).optional(),
    overageStatus: z.string().min(1).optional(),
    rateLimitType: z.string().min(1).optional(),
    resetsAt: resetTimestampSchema,
    status: z.string().min(1),
    unifiedWindows: z
      .record(z.string(), unifiedRateLimitWindowSchema)
      .optional(),
    usageScopes: usageScopesSchema.optional(),
    usage_scopes: usageScopesSchema.optional(),
    utilization: z.number().optional(),
  }),
  type: z.literal("rate_limit_event"),
});
export type ClaudeRateLimitEvent = z.infer<typeof claudeRateLimitEventSchema>;
