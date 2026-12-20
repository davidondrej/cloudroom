import type { ChildProcess } from "node:child_process";
import {
  isApprovalPendingInteractionPayload,
  type PendingInteractionCreate,
  type PendingInteractionPayload,
  type PendingInteractionResolution,
  type ToolCallRequest,
} from "@cloudroom/domain";
import {
  ProviderResponseEncodeError,
  sendJsonRpcError,
  sendJsonRpcResult,
  sendProviderResponseEncodeErrorIfKnown,
  shouldAutoDenyInteractiveRequest,
  type DecodedInteractiveRequest,
  type DecodedToolCallRequest,
  type JsonRpcMessage,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import type { BridgeProtocolAdapter } from "./bridge-protocol-adapter.js";
import type {
  AgentRuntimeExecutionOptions,
  AgentRuntimeOptions,
} from "./types.js";

interface TrackedCallRecord {
  controller: AbortController;
  threadId: string;
  turnId: string;
}

function trackedCallKey(scope: string, requestId: string | number): string {
  return `${scope}\0${typeof requestId}:${String(requestId)}`;
}

export class RuntimeToolCalls {
  private readonly inflight = new Map<string, TrackedCallRecord>();

  start(
    scope: string,
    request: Pick<ToolCallRequest, "requestId" | "threadId" | "turnId">,
  ): AbortController | null {
    const key = trackedCallKey(scope, request.requestId);
    if (this.inflight.has(key)) return null;
    const controller = new AbortController();
    this.inflight.set(key, {
      controller,
      threadId: request.threadId,
      turnId: request.turnId,
    });
    return controller;
  }

  finish(
    scope: string,
    requestId: string | number,
    controller: AbortController,
  ): void {
    const key = trackedCallKey(scope, requestId);
    if (this.inflight.get(key)?.controller === controller) {
      this.inflight.delete(key);
    }
  }

  cancel(scope: string, requestId: string | number): void {
    const key = trackedCallKey(scope, requestId);
    const record = this.inflight.get(key);
    if (!record) return;
    this.inflight.delete(key);
    record.controller.abort();
  }

  hasThread(threadId: string): boolean {
    for (const record of this.inflight.values()) {
      if (record.threadId === threadId) return true;
    }
    return false;
  }

  cancelThread(threadId: string, turnId?: string): void {
    const matchingKeys: string[] = [];
    for (const [key, record] of this.inflight) {
      const sameThread = record.threadId === threadId;
      const sameTurn = turnId === undefined || record.turnId === turnId;
      if (sameThread && sameTurn) {
        matchingKeys.push(key);
      }
    }
    for (const key of matchingKeys) {
      const record = this.inflight.get(key);
      if (!record) continue;
      this.inflight.delete(key);
      record.controller.abort();
    }
  }
}

export type RuntimeProviderRequestKind = "interactive request" | "tool call";

export interface ResolveRuntimeProviderRequestThreadIdArgs {
  parsedId: string | number;
  providerThreadId: string;
  requestKind: RuntimeProviderRequestKind;
  threadIdHint: string | undefined;
}

interface ProviderRequestTargetProcess {
  adapter: BridgeProtocolAdapter;
  child: ChildProcess;
  interactiveRequestScope: string;
}

interface HandleRuntimeProviderRequestArgs {
  getActiveTurnId: (threadId: string) => string | null;
  getThreadExecutionOptions: (
    threadId: string,
  ) => AgentRuntimeExecutionOptions | undefined;
  interactiveRequests: RuntimeToolCalls;
  onInteractiveRequest: AgentRuntimeOptions["onInteractiveRequest"];
  onToolCall: AgentRuntimeOptions["onToolCall"];
  parsedId: string | number;
  parsedMethod: string;
  providerProcess: ProviderRequestTargetProcess;
  rawRequest: JsonRpcMessage;
  resolveThreadId: (
    args: ResolveRuntimeProviderRequestThreadIdArgs,
  ) => string | null;
  toolCalls: RuntimeToolCalls;
}

type DecodedInboundRequest =
  | { decoded: DecodedToolCallRequest; kind: "tool call" }
  | { decoded: DecodedInteractiveRequest; kind: "interactive request" };

type InteractiveDispatchMode =
  | { kind: "autoDeny" }
  | { kind: "missingHandler" }
  | {
      handler: NonNullable<AgentRuntimeOptions["onInteractiveRequest"]>;
      kind: "delegate";
    };

function decodeInboundRequest(
  adapter: BridgeProtocolAdapter,
  rawRequest: JsonRpcMessage,
): DecodedInboundRequest | null {
  const toolCall = adapter.decodeToolCallRequest(rawRequest);
  if (toolCall) return { decoded: toolCall, kind: "tool call" };
  const interactive = adapter.decodeInteractiveRequest(rawRequest);
  return interactive
    ? { decoded: interactive, kind: "interactive request" }
    : null;
}

function sendRpcFailure(
  child: ChildProcess,
  id: string | number,
  error: unknown,
  allowEncodeError: boolean,
): void {
  if (
    allowEncodeError &&
    sendProviderResponseEncodeErrorIfKnown({ child, error, id })
  ) {
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  sendJsonRpcError({ child, id, message });
}

function bindRequestScope(
  args: HandleRuntimeProviderRequestArgs,
  inbound: DecodedInboundRequest,
): { threadId: string; turnId: string } | null {
  const { decoded, kind } = inbound;
  const threadId = args.resolveThreadId({
    parsedId: args.parsedId,
    providerThreadId: decoded.providerThreadId,
    requestKind: kind,
    threadIdHint: decoded.threadId,
  });
  if (!threadId) return null;

  const turnId = decoded.turnId ?? args.getActiveTurnId(threadId);
  if (turnId !== null) return { threadId, turnId };

  sendJsonRpcError({
    child: args.providerProcess.child,
    id: args.parsedId,
    message: `Cannot route provider ${kind} for thread "${threadId}" without a turn id because no active turn is known`,
  });
  return null;
}

function chooseInteractiveMode(
  args: HandleRuntimeProviderRequestArgs,
  payload: PendingInteractionPayload,
  threadId: string,
): InteractiveDispatchMode {
  const isApproval = isApprovalPendingInteractionPayload(payload);
  if (isApproval && !args.onInteractiveRequest) {
    return { kind: "autoDeny" };
  }
  const execOpts = args.getThreadExecutionOptions(threadId);
  const autoDenyByPolicy =
    isApproval &&
    args.providerProcess.adapter.approvalEnforcedBy === "runtime" &&
    execOpts !== undefined &&
    shouldAutoDenyInteractiveRequest(execOpts);
  if (autoDenyByPolicy) {
    return { kind: "autoDeny" };
  }
  return args.onInteractiveRequest
    ? { handler: args.onInteractiveRequest, kind: "delegate" }
    : { kind: "missingHandler" };
}

function buildAutoDenyResolution(
  payload: PendingInteractionPayload,
): PendingInteractionResolution {
  if (!isApprovalPendingInteractionPayload(payload)) {
    throw new ProviderResponseEncodeError(
      "Only approval interactive requests can be auto-denied",
    );
  }
  if (!payload.availableDecisions.includes("deny")) {
    throw new ProviderResponseEncodeError(
      "Interactive request cannot be auto-denied because deny is unavailable",
    );
  }
  return { decision: "deny" };
}

function executeWithAbortTracking<TResult>(params: {
  allowEncodeError: boolean;
  child: ChildProcess;
  execute: (signal: AbortSignal) => Promise<TResult> | TResult;
  parsedId: string | number;
  registry: RuntimeToolCalls;
  requestId: string | number;
  scope: string;
  threadId: string;
  turnId: string;
}): void {
  const { registry, requestId, scope, threadId, turnId } = params;
  const controller = registry.start(scope, { requestId, threadId, turnId });
  if (!controller) return;

  const runAsync = async (): Promise<void> => {
    try {
      controller.signal.throwIfAborted();
      const result = await params.execute(controller.signal);
      if (!controller.signal.aborted) {
        sendJsonRpcResult({ child: params.child, id: params.parsedId, result });
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        sendRpcFailure(
          params.child,
          params.parsedId,
          error,
          params.allowEncodeError,
        );
      }
    } finally {
      registry.finish(scope, requestId, controller);
    }
  };

  void Promise.resolve().then(runAsync);
}

function runInteractiveDispatch(
  args: HandleRuntimeProviderRequestArgs,
  decoded: DecodedInteractiveRequest,
  target: { threadId: string; turnId: string },
): void {
  const { adapter, child, interactiveRequestScope } = args.providerProcess;
  const scopedRequest = { ...decoded, turnId: target.turnId };
  const mode = chooseInteractiveMode(args, decoded.payload, target.threadId);

  if (mode.kind === "autoDeny") {
    try {
      const resolution = buildAutoDenyResolution(decoded.payload);
      const result = adapter.buildInteractiveResponse({
        request: scopedRequest,
        resolution,
      });
      sendJsonRpcResult({ child, id: args.parsedId, result });
    } catch (error) {
      sendRpcFailure(child, args.parsedId, error, true);
    }
    return;
  }

  if (mode.kind === "missingHandler") {
    sendJsonRpcError({
      child,
      id: args.parsedId,
      message:
        "No interactive request handler is configured for request interactions",
    });
    return;
  }

  const createPayload: PendingInteractionCreate = {
    payload: decoded.payload,
    providerId: adapter.id,
    providerRequestId: `${interactiveRequestScope}:${String(decoded.requestId)}`,
    providerThreadId: decoded.providerThreadId,
    threadId: target.threadId,
    turnId: target.turnId,
  };
  executeWithAbortTracking({
    allowEncodeError: true,
    child,
    execute: async (signal) =>
      adapter.buildInteractiveResponse({
        request: scopedRequest,
        resolution: await mode.handler(createPayload, signal),
      }),
    parsedId: args.parsedId,
    registry: args.interactiveRequests,
    requestId: decoded.requestId,
    scope: interactiveRequestScope,
    threadId: target.threadId,
    turnId: target.turnId,
  });
}

export function handleRuntimeProviderRequest(
  args: HandleRuntimeProviderRequestArgs,
): void {
  const inbound = decodeInboundRequest(
    args.providerProcess.adapter,
    args.rawRequest,
  );
  if (!inbound) {
    sendJsonRpcError({
      child: args.providerProcess.child,
      code: -32601,
      id: args.parsedId,
      message: `Unsupported provider request "${args.parsedMethod}"`,
    });
    return;
  }

  const target = bindRequestScope(args, inbound);
  if (!target) return;

  if (inbound.kind === "interactive request") {
    runInteractiveDispatch(args, inbound.decoded, target);
    return;
  }

  const { decoded } = inbound;
  const toolCall: ToolCallRequest = {
    callId: decoded.callId,
    providerThreadId: decoded.providerThreadId,
    requestId: decoded.requestId,
    threadId: target.threadId,
    tool: decoded.tool,
    turnId: target.turnId,
    ...(decoded.arguments === undefined
      ? {}
      : { arguments: decoded.arguments }),
  };
  executeWithAbortTracking({
    allowEncodeError: false,
    child: args.providerProcess.child,
    execute: (signal) => args.onToolCall(toolCall, signal),
    parsedId: args.parsedId,
    registry: args.toolCalls,
    requestId: toolCall.requestId,
    scope: args.providerProcess.interactiveRequestScope,
    threadId: target.threadId,
    turnId: target.turnId,
  });
}
