import { z } from "zod";

export const ACP_PROTOCOL_VERSION = 1;

export const ACP_TOOL_KINDS = [
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
] as const;

export const acpToolKindSchema = z.enum(ACP_TOOL_KINDS);
export type AcpToolKind = z.infer<typeof acpToolKindSchema>;

export const ACP_TOOL_CALL_STATUSES = [
  "pending",
  "in_progress",
  "completed",
  "failed",
  "cancelled",
] as const;

const toolCallStatusSchema = z.enum(ACP_TOOL_CALL_STATUSES);
export type AcpToolCallStatus = z.infer<typeof toolCallStatusSchema>;

const KNOWN_TOOL_KINDS: ReadonlySet<string> = new Set(ACP_TOOL_KINDS);
const KNOWN_TOOL_STATUSES: ReadonlySet<string> = new Set(
  ACP_TOOL_CALL_STATUSES,
);

const nullableStringField = z
  .union([z.string(), z.null()])
  .transform((v) => (v === null ? undefined : v))
  .optional();

const textContentSchema = z
  .object({
    type: z.literal("text"),
    text: z.string(),
  })
  .passthrough();

const genericContentSchema = z
  .object({
    type: z.string(),
  })
  .passthrough();

const contentBlockSchema = z.union([textContentSchema, genericContentSchema]);
export type AcpContentBlock = z.infer<typeof contentBlockSchema>;

export function extractAcpContentText(
  block: AcpContentBlock | undefined,
): string | undefined {
  if (!block) {
    return undefined;
  }
  const checked = textContentSchema.safeParse(block);
  return checked.success ? checked.data.text : undefined;
}

const toolCallContentItemSchema = z.union([
  z
    .object({
      type: z.literal("content"),
      content: contentBlockSchema,
    })
    .passthrough(),
  z
    .object({
      type: z.literal("diff"),
      path: z.string(),
      oldText: z.string().nullable().optional(),
      newText: z.string(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("terminal"),
      terminalId: z.string(),
    })
    .passthrough(),
]);
export type AcpToolCallContent = z.infer<typeof toolCallContentItemSchema>;

const filteredToolCallContentSchema = z
  .array(z.unknown())
  .transform((items) => {
    const valid: AcpToolCallContent[] = [];
    for (const item of items) {
      const checked = toolCallContentItemSchema.safeParse(item);
      if (checked.success) {
        valid.push(checked.data);
      }
    }
    return valid;
  });

const toolCallLocationSchema = z
  .object({
    path: z.string(),
    line: z.number().nullable().optional(),
  })
  .passthrough();

const baseToolCallSchema = z.object({
  toolCallId: z.string(),
  title: z.string().optional(),
  name: nullableStringField,
  kind: acpToolKindSchema.optional(),
  rawKind: z.string().optional(),
  status: toolCallStatusSchema.optional(),
  content: filteredToolCallContentSchema.optional(),
  locations: z.array(toolCallLocationSchema).optional(),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
});

function coerceOpenToolCallFields(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return input;
  }
  const raw = input as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k !== "kind" && k !== "status") {
      out[k] = v;
    }
  }
  const kindVal = raw["kind"];
  if (typeof kindVal === "string") {
    if (KNOWN_TOOL_KINDS.has(kindVal)) {
      out["kind"] = kindVal;
    } else {
      out["kind"] = "other";
      out["rawKind"] = kindVal;
    }
  } else if (kindVal !== undefined && kindVal !== null) {
    out["kind"] = kindVal;
  }

  const statusVal = raw["status"];
  if (typeof statusVal === "string") {
    out["status"] = KNOWN_TOOL_STATUSES.has(statusVal) ? statusVal : "pending";
  } else if (statusVal !== undefined && statusVal !== null) {
    out["status"] = statusVal;
  }
  return out;
}

export const acpAgentMessageChunkUpdateSchema = z
  .object({
    sessionUpdate: z.literal("agent_message_chunk"),
    content: contentBlockSchema,
  })
  .passthrough();

export const acpAgentThoughtChunkUpdateSchema = z
  .object({
    sessionUpdate: z.literal("agent_thought_chunk"),
    content: contentBlockSchema,
  })
  .passthrough();

export const acpToolCallUpdateEventSchema = z.preprocess(
  coerceOpenToolCallFields,
  baseToolCallSchema
    .extend({
      sessionUpdate: z.enum(["tool_call", "tool_call_update"]),
    })
    .passthrough(),
);
export type AcpToolCallUpdateEvent = z.infer<
  typeof acpToolCallUpdateEventSchema
>;

export const acpPlanUpdateSchema = z
  .object({
    sessionUpdate: z.literal("plan"),
    entries: z.array(
      z
        .object({
          content: z.string(),
          status: z.enum(["pending", "in_progress", "completed"]).optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

export const acpUsageUpdateSchema = z
  .object({
    sessionUpdate: z.literal("usage_update"),
    used: z.number().int().nonnegative(),
    size: z.number().int().nonnegative(),
  })
  .passthrough();
export type AcpUsageUpdate = z.infer<typeof acpUsageUpdateSchema>;

const fallbackSessionUpdateSchema = z
  .object({
    sessionUpdate: z.string(),
  })
  .passthrough();

export const acpSessionUpdateSchema = z.union([
  acpAgentMessageChunkUpdateSchema,
  acpAgentThoughtChunkUpdateSchema,
  acpToolCallUpdateEventSchema,
  acpPlanUpdateSchema,
  acpUsageUpdateSchema,
  fallbackSessionUpdateSchema,
]);
export type AcpSessionUpdate = z.infer<typeof acpSessionUpdateSchema>;

export const acpSessionNotificationParamsSchema = z
  .object({
    sessionId: z.string(),
    update: acpSessionUpdateSchema,
  })
  .passthrough();

export const acpInitializeResultSchema = z
  .object({
    protocolVersion: z.number(),
    agentCapabilities: z
      .object({
        loadSession: z.boolean().optional(),
        sessionCapabilities: z
          .object({
            fork: z.object({}).passthrough().nullable().optional(),
          })
          .passthrough()
          .optional(),
        promptCapabilities: z
          .object({
            image: z.boolean().optional(),
            audio: z.boolean().optional(),
            embeddedContext: z.boolean().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
    authMethods: z.array(z.object({ id: z.string() }).passthrough()).optional(),
  })
  .passthrough();

const selectLeafSchema = z
  .object({
    value: z.string(),
    name: nullableStringField,
  })
  .passthrough();

const selectEntrySchema = z.union([
  selectLeafSchema.transform((item) => [item]),
  z
    .object({
      group: z.string(),
      name: nullableStringField,
      options: z.array(selectLeafSchema),
    })
    .passthrough()
    .transform((grp) => grp.options),
]);

const strictConfigOptionSchema = z
  .object({
    id: z.string(),
    name: nullableStringField,
    category: nullableStringField,
    type: z.string(),
    currentValue: nullableStringField,
    options: z
      .array(selectEntrySchema)
      .transform((groups) => groups.flat())
      .optional(),
  })
  .passthrough();
export type AcpConfigOption = z.infer<typeof strictConfigOptionSchema>;

const sessionModelEntrySchema = z
  .object({
    modelId: z.string(),
    name: nullableStringField,
    description: nullableStringField,
  })
  .passthrough();

const sessionModelsSchema = z
  .object({
    currentModelId: nullableStringField,
    availableModels: z.array(sessionModelEntrySchema).optional(),
  })
  .passthrough();
export type AcpSessionModels = z.infer<typeof sessionModelsSchema>;

const looseConfigOptionSchema = z
  .object({
    id: z.string().optional(),
    name: z.unknown().optional(),
    category: nullableStringField,
    type: z.unknown().optional(),
    currentValue: z.unknown().optional(),
    options: z.unknown().optional(),
  })
  .passthrough();

function decodeConfigOptionList(
  rawList: unknown[] | null | undefined,
  ctx: z.RefinementCtx,
): AcpConfigOption[] | undefined {
  if (rawList === null || rawList === undefined) {
    return undefined;
  }
  const results: AcpConfigOption[] = [];
  for (const rawItem of rawList) {
    const rough = looseConfigOptionSchema.safeParse(rawItem);
    if (!rough.success) {
      continue;
    }
    const data = rough.data;
    if (data.category === "model" || data.id === "model") {
      const strict = strictConfigOptionSchema.safeParse(rawItem);
      if (strict.success) {
        results.push(strict.data);
      } else {
        ctx.addIssue({
          code: "custom",
          message: `Invalid ACP model config option: ${strict.error.message}`,
        });
      }
      continue;
    }
    if (data.id === undefined) {
      continue;
    }
    const normalized: AcpConfigOption = {
      id: data.id,
      type: typeof data.type === "string" ? data.type : "",
    };
    if (typeof data.name === "string") {
      normalized.name = data.name;
    }
    if (data.category !== undefined) {
      normalized.category = data.category;
    }
    if (typeof data.currentValue === "string") {
      normalized.currentValue = data.currentValue;
    }
    if (Array.isArray(data.options)) {
      const flattened: NonNullable<AcpConfigOption["options"]> = [];
      for (const entry of data.options) {
        const parsed = selectEntrySchema.safeParse(entry);
        if (parsed.success) {
          flattened.push(...parsed.data);
        }
      }
      normalized.options = flattened;
    }
    results.push(normalized);
  }
  return results;
}

const configOptionsField = z
  .array(z.unknown())
  .nullable()
  .optional()
  .transform((list, ctx) => decodeConfigOptionList(list, ctx));

export const acpConfigStateResultSchema = z
  .object({
    models: sessionModelsSchema.optional(),
    configOptions: configOptionsField,
  })
  .passthrough();
export type AcpConfigStateResult = z.infer<typeof acpConfigStateResultSchema>;

export const acpSessionNewResultSchema = acpConfigStateResultSchema.extend({
  sessionId: z.string(),
});

export const acpSessionForkResultSchema = acpConfigStateResultSchema.extend({
  sessionId: z.string(),
});

export const acpStopReasonSchema = z.enum([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
]);
export type AcpStopReason = z.infer<typeof acpStopReasonSchema>;

export const acpPromptResultSchema = z
  .object({
    stopReason: acpStopReasonSchema,
  })
  .passthrough();

const permissionOptionKindSchema = z.enum([
  "allow_once",
  "allow_always",
  "reject_once",
  "reject_always",
]);
export type AcpPermissionOptionKind = z.infer<
  typeof permissionOptionKindSchema
>;

const permissionOptionSchema = z
  .object({
    optionId: z.string(),
    name: z.string(),
    kind: permissionOptionKindSchema,
  })
  .passthrough();
export type AcpPermissionOption = z.infer<typeof permissionOptionSchema>;

export const acpRequestPermissionParamsSchema = z
  .object({
    sessionId: z.string(),
    toolCall: z
      .preprocess(
        coerceOpenToolCallFields,
        baseToolCallSchema.partial().passthrough(),
      )
      .optional(),
    options: z.array(permissionOptionSchema).min(1),
  })
  .passthrough();

export const acpReadTextFileParamsSchema = z
  .object({
    sessionId: z.string(),
    path: z.string(),
    line: z.number().nullable().optional(),
    limit: z.number().nullable().optional(),
  })
  .passthrough();

export const acpWriteTextFileParamsSchema = z
  .object({
    sessionId: z.string(),
    path: z.string(),
    content: z.string(),
  })
  .passthrough();
