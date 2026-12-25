import { pendingInteractionPayloadSchema } from "@cloudroom/domain";
import { z } from "zod";

export const BRIDGE_INBOUND_REQUEST_METHODS = {
  toolCall: "item/tool/call",
  interactionRequest: "interaction/request",
} as const;

const nonEmptyId = () => z.string().min(1);

const inboundThreadHeaderFields = {
  providerThreadId: nonEmptyId(),
  threadId: nonEmptyId().optional(),
  turnId: z.union([nonEmptyId(), z.null()]),
};

export const toolCallRequestParamsSchema = z
  .object({
    ...inboundThreadHeaderFields,
    callId: nonEmptyId(),
    tool: nonEmptyId(),
    arguments: z.unknown(),
    providerNativeIds: z.boolean().optional(),
  })
  .passthrough();

const toolCallContentItemSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("inputText"),
    text: z.string(),
  }),
  z.object({
    type: z.literal("inputImage"),
    imageUrl: nonEmptyId(),
  }),
]);

export const toolCallResultSchema = z
  .object({
    success: z.boolean(),
    contentItems: z.array(toolCallContentItemSchema),
  })
  .passthrough();

export const interactionRequestParamsSchema = z
  .object({
    ...inboundThreadHeaderFields,
    payload: pendingInteractionPayloadSchema,
    providerNativeIds: z.boolean().optional(),
  })
  .passthrough();

export type InteractionRequestParams = z.infer<
  typeof interactionRequestParamsSchema
>;
