import { z } from "zod";
import { toolCallRequestParamsSchema } from "../bridge-requests.js";
import type { DecodedToolCallRequest } from "./contracts.js";

export const PROVIDER_TOOL_CALL_CANCELLED_METHOD = "notifications/cancelled";

export const providerToolCallCancellationSchema = z.object({
  requestId: z.union([z.string(), z.number().int()]),
});

export function decodeNormalizedProviderToolCallRequest(
  requestId: string | number,
  method: string,
  params: unknown,
): DecodedToolCallRequest | null {
  if (method !== "item/tool/call") return null;

  const parsed = toolCallRequestParamsSchema.safeParse(params);
  if (!parsed.success) return null;

  const { providerThreadId, turnId, callId, tool, threadId } = parsed.data;
  const decoded: DecodedToolCallRequest = {
    requestId,
    providerThreadId,
    turnId,
    callId,
    tool,
  };
  if (parsed.data.arguments !== undefined) {
    decoded.arguments = parsed.data.arguments;
  }
  if (threadId) {
    decoded.threadId = threadId;
  }
  return decoded;
}
