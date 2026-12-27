import {
  decodeToolCallResponsePayload,
  type BridgeJsonRpcResponse,
  type BridgeToolCallContent,
  type BridgeToolCallImage,
  type BridgeToolCallRequest,
} from "./bridge-tool-calls.js";

export interface BridgeToolCallResult {
  content: string;
  contentBlocks?: BridgeToolCallContent[];
  images?: BridgeToolCallImage[];
  isError?: boolean;
}

export interface ForwardBridgeToolCallArgs {
  arguments: Record<string, unknown>;
  providerThreadId: string;
  scope: object;
  threadId: string;
  toolName: string;
}

export interface PendingToolCallTracker {
  forwardToolCall: (
    args: ForwardBridgeToolCallArgs,
  ) => Promise<BridgeToolCallResult>;
  handleToolCallResponse: (response: BridgeJsonRpcResponse) => boolean;
  resolvePendingToolCalls: (scope: object, message: string) => void;
}

interface TrackedToolCall {
  readonly scope: object;
  readonly settle: (result: BridgeToolCallResult) => void;
}

class ToolCallLedger {
  readonly #pending = new Map<string | number, TrackedToolCall>();
  #seq = 0;

  constructor(
    private readonly dispatch: (request: BridgeToolCallRequest) => void,
  ) {}

  forward(args: ForwardBridgeToolCallArgs): Promise<BridgeToolCallResult> {
    const requestId = ++this.#seq;
    const frame: BridgeToolCallRequest = {
      jsonrpc: "2.0",
      id: requestId,
      method: "item/tool/call",
      params: {
        threadId: args.threadId,
        providerThreadId: args.providerThreadId,
        turnId: null,
        callId: `call-${requestId}`,
        tool: args.toolName,
        arguments: args.arguments,
      },
    };

    return new Promise<BridgeToolCallResult>((settle) => {
      this.#pending.set(requestId, { scope: args.scope, settle });
      try {
        this.dispatch(frame);
      } catch (caught) {
        this.#pending.delete(requestId);
        const content =
          caught instanceof Error ? caught.message : String(caught);
        settle({ content, isError: true });
      }
    });
  }

  acceptResponse(response: BridgeJsonRpcResponse): boolean {
    const tracked = this.#pending.get(response.id);
    if (tracked === undefined) return false;
    this.#pending.delete(response.id);

    const outcome: BridgeToolCallResult =
      "error" in response
        ? {
            content: response.error.message ?? "Tool call failed",
            isError: true,
          }
        : decodeToolCallResponsePayload(response.result);
    tracked.settle(outcome);
    return true;
  }

  abortScope(scope: object, reason: string): void {
    const matchedIds: (string | number)[] = [];
    for (const [id, tracked] of this.#pending) {
      if (tracked.scope === scope) matchedIds.push(id);
    }
    for (const id of matchedIds) {
      const tracked = this.#pending.get(id);
      this.#pending.delete(id);
      tracked?.settle({ content: reason, isError: true });
    }
  }
}

export function createPendingToolCallTracker(options: {
  sendToolCall: (request: BridgeToolCallRequest) => void;
}): PendingToolCallTracker {
  const ledger = new ToolCallLedger(options.sendToolCall);
  return {
    forwardToolCall: (args) => ledger.forward(args),
    handleToolCallResponse: (response) => ledger.acceptResponse(response),
    resolvePendingToolCalls: (scope, message) =>
      ledger.abortScope(scope, message),
  };
}
