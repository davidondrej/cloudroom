import {
  bridgeRequestEnvelopeSchema,
  createBridgeIo,
  decodeBridgeJsonRpcResponse,
  initializeParamsSchema,
  modelListParamsSchema,
  providerInstallationRunParamsSchema,
  providerInstallationStatusParamsSchema,
  providerMaintenanceParamsSchema,
  skillsConfigureParamsSchema,
  threadArchiveParamsSchema,
  threadDiscardParamsSchema,
  threadForkParamsSchema,
  threadGoalClearParamsSchema,
  threadGoalSetParamsSchema,
  threadNameSetParamsSchema,
  threadResumeParamsSchema,
  threadStartParamsSchema,
  threadStopParamsSchema,
  threadUnarchiveParamsSchema,
  turnStartParamsSchema,
  turnSteerParamsSchema,
  type BridgeJsonRpcResponse,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";

export const codexBridgeCommandSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("initialize"), params: initializeParamsSchema }),
  z.object({ method: z.literal("model/list"), params: modelListParamsSchema }),
  z.object({
    method: z.literal("provider/health"),
    params: providerMaintenanceParamsSchema,
  }),
  z.object({
    method: z.literal("provider/usage"),
    params: providerMaintenanceParamsSchema,
  }),
  z.object({
    method: z.literal("provider/installation/status"),
    params: providerInstallationStatusParamsSchema,
  }),
  z.object({
    method: z.literal("provider/installation/run"),
    params: providerInstallationRunParamsSchema,
  }),
  z.object({
    method: z.literal("thread/start"),
    params: threadStartParamsSchema,
  }),
  z.object({
    method: z.literal("thread/resume"),
    params: threadResumeParamsSchema,
  }),
  z.object({
    method: z.literal("thread/fork"),
    params: threadForkParamsSchema,
  }),
  z.object({ method: z.literal("turn/start"), params: turnStartParamsSchema }),
  z.object({ method: z.literal("turn/steer"), params: turnSteerParamsSchema }),
  z.object({
    method: z.literal("thread/stop"),
    params: threadStopParamsSchema,
  }),
  z.object({
    method: z.literal("thread/discard"),
    params: threadDiscardParamsSchema,
  }),
  z.object({
    method: z.literal("thread/name/set"),
    params: threadNameSetParamsSchema,
  }),
  z.object({
    method: z.literal("thread/archive"),
    params: threadArchiveParamsSchema,
  }),
  z.object({
    method: z.literal("thread/unarchive"),
    params: threadUnarchiveParamsSchema,
  }),
  z.object({
    method: z.literal("thread/goal/clear"),
    params: threadGoalClearParamsSchema,
  }),
  z.object({
    method: z.literal("thread/goal/set"),
    params: threadGoalSetParamsSchema,
  }),
  z.object({
    method: z.literal("skills/configure"),
    params: skillsConfigureParamsSchema,
  }),
]);

export type CodexBridgeCommand = z.infer<typeof codexBridgeCommandSchema>;
export type CodexBridgeRequest = CodexBridgeCommand & { id: string | number };

const KNOWN_COMMAND_METHODS = new Set<string>(
  codexBridgeCommandSchema.options.map((schema) => schema.shape.method.value),
);

// Runtime notification matching THREAD_STOP_REQUESTED_METHOD in @cloudroom/agent-runtime.
export const threadStopRequestedNotificationSchema = z.object({
  method: z.literal("thread/stopRequested"),
  params: z.object({ threadId: z.string().min(1) }),
});

export type DecodedBridgeMessage =
  | { readonly kind: "stop-requested"; readonly threadId: string }
  | {
      readonly kind: "runtime-response";
      readonly response: BridgeJsonRpcResponse;
    }
  | { readonly kind: "request"; readonly request: CodexBridgeRequest }
  | {
      readonly kind: "unknown-method";
      readonly id: string | number;
      readonly method: string;
    }
  | {
      readonly kind: "invalid-params";
      readonly id: string | number;
      readonly method: string;
      readonly issues: string;
    }
  | { readonly kind: "ignored" };

export function decodeBridgeMessage(raw: unknown): DecodedBridgeMessage {
  const stopNote = threadStopRequestedNotificationSchema.safeParse(raw);
  if (stopNote.success) {
    return { kind: "stop-requested", threadId: stopNote.data.params.threadId };
  }

  const rpcResponse = decodeBridgeJsonRpcResponse(raw);
  if (rpcResponse && typeof rpcResponse.id === "number") {
    return { kind: "runtime-response", response: rpcResponse };
  }

  const envelope = bridgeRequestEnvelopeSchema.safeParse(raw);
  if (!envelope.success) return { kind: "ignored" };

  const parsedCommand = codexBridgeCommandSchema.safeParse({
    method: envelope.data.method,
    params: envelope.data.params ?? {},
  });
  if (parsedCommand.success) {
    return {
      kind: "request",
      request: { ...parsedCommand.data, id: envelope.data.id },
    };
  }

  if (!KNOWN_COMMAND_METHODS.has(envelope.data.method)) {
    return {
      kind: "unknown-method",
      id: envelope.data.id,
      method: envelope.data.method,
    };
  }

  const issues = parsedCommand.error.issues
    .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
    .join("; ");
  return {
    kind: "invalid-params",
    id: envelope.data.id,
    method: envelope.data.method,
    issues,
  };
}

interface OutboundNotification {
  jsonrpc: "2.0";
  method: string;
  params: Record<string, unknown>;
}

interface OutboundRuntimeRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params: Record<string, unknown>;
}

export class BridgeIoChannel {
  private readonly rawIo = createBridgeIo<
    OutboundNotification | OutboundRuntimeRequest
  >();
  private readonly awaitingResponses = new Map<
    number,
    (response: BridgeJsonRpcResponse) => void
  >();
  private nextOutboundId = 0;

  sendResult(id: string | number, result: unknown): void {
    this.rawIo.sendResult(id, result);
  }

  sendError(
    id: string | number,
    code: number,
    message: string,
    data?: Record<string, unknown>,
  ): void {
    this.rawIo.sendError(id, code, message, data);
  }

  sendNotification(method: string, params: Record<string, unknown>): void {
    this.rawIo.send({ jsonrpc: "2.0", method, params });
  }

  sendRuntimeRequest(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    this.nextOutboundId += 1;
    const reqId = this.nextOutboundId;
    return new Promise<unknown>((resolve, reject) => {
      this.awaitingResponses.set(reqId, (response) => {
        if ("error" in response) {
          reject(new Error(response.error.message ?? "Runtime request failed"));
          return;
        }
        resolve(response.result);
      });
      this.rawIo.send({ jsonrpc: "2.0", id: reqId, method, params });
    });
  }

  deliverRuntimeResponse(response: BridgeJsonRpcResponse): boolean {
    if (typeof response.id !== "number") return false;
    const handler = this.awaitingResponses.get(response.id);
    if (!handler) return false;
    this.awaitingResponses.delete(response.id);
    handler(response);
    return true;
  }
}
