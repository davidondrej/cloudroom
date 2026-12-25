import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import {
  BRIDGE_INBOUND_REQUEST_METHODS,
  type PendingInteractionPayload,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  buildClaudeApprovalInteractionPayload,
  buildClaudeInteractiveResponse,
  buildClaudeUserQuestionPayload,
  claudeInteractionOutcomeSchema,
} from "../interactions.js";
import {
  CLAUDE_EXIT_PLAN_MODE_TOOL_NAME,
  CLAUDE_SANDBOX_NETWORK_TOOL_NAME,
  toPendingInteractionPermissionProfile,
  type ClaudeInteractiveResponse,
  type ClaudeSuggestedPermissionUpdate,
  type ClaudeUserQuestionInput,
} from "../interactive-contract.js";
import { buildCloudroomCancelMessage } from "./tool-policy.js";
import type { BridgeOutboundMessage } from "./types.js";

interface QueuedBase {
  itemId: string;
  payload: PendingInteractionPayload;
  resolve: (value: PermissionResult) => void;
  /** Dispatches to host; null once sent so FIFO ordering stays intact (#4192). */
  dispatch: (() => void) | null;
}

type QueuedInteraction =
  | (QueuedBase & {
      kind: "permission_request";
      originalInput: Record<string, unknown>;
      toolName: string;
    })
  | (QueuedBase & { kind: "user_question" });

export interface EnqueuePermissionArgs {
  decisionReason: string | undefined;
  input: Record<string, unknown>;
  promptText: string | undefined;
  providerThreadId: string;
  signal: AbortSignal;
  suggestions: ClaudeSuggestedPermissionUpdate[] | undefined;
  threadId: string;
  toolName: string;
  toolUseId: string;
}

export interface EnqueueUserQuestionArgs {
  input: ClaudeUserQuestionInput;
  providerThreadId: string;
  signal: AbortSignal;
  threadId: string;
  toolUseId: string;
}

export type HostInteractionResponse =
  | { id: string | number; result: unknown }
  | { error: { message?: string }; id: string | number };

function shouldRememberHostGrant(response: ClaudeInteractiveResponse): boolean {
  return (
    response.kind === "permission_request" &&
    response.behavior === "allow" &&
    (response.decisionClassification === "user_permanent" ||
      response.updatedPermissions !== undefined)
  );
}

function decodeOutcome(
  pending: QueuedInteraction,
  rawResult: unknown,
): ClaudeInteractiveResponse | null {
  const parsed = claudeInteractionOutcomeSchema.safeParse({
    payload: pending.payload,
    resolution: rawResult,
  });
  if (!parsed.success) return null;
  try {
    return buildClaudeInteractiveResponse(parsed.data);
  } catch {
    return null;
  }
}

function toSdkPermissionResult(
  pending: QueuedInteraction,
  response: ClaudeInteractiveResponse,
): PermissionResult {
  if (pending.kind === "user_question") {
    return response.kind === "user_question"
      ? {
          behavior: "allow",
          toolUseID: pending.itemId,
          updatedInput: response.updatedInput,
        }
      : {
          behavior: "deny",
          message: "Interactive response kind mismatch",
          toolUseID: pending.itemId,
        };
  }

  if (response.kind !== "permission_request") {
    return {
      behavior: "deny",
      message: "Interactive response kind mismatch",
      toolUseID: pending.itemId,
    };
  }
  if (response.behavior === "deny") {
    return {
      behavior: "deny",
      message: response.message,
      toolUseID: pending.itemId,
      ...(response.interrupt !== undefined
        ? { interrupt: response.interrupt }
        : {}),
      ...(response.decisionClassification !== undefined
        ? { decisionClassification: response.decisionClassification }
        : {}),
    };
  }
  return {
    behavior: "allow",
    toolUseID: pending.itemId,
    updatedInput: pending.originalInput,
    ...(response.updatedPermissions !== undefined
      ? { updatedPermissions: response.updatedPermissions }
      : {}),
    ...(response.decisionClassification !== undefined
      ? { decisionClassification: response.decisionClassification }
      : {}),
  };
}

/**
 * Single FIFO queue for both permission approvals and user questions on one
 * Claude session. The host displays one interaction per thread at a time (#4192).
 */
export class SessionInteractionQueue {
  private readonly pending = new Map<string | number, QueuedInteraction>();

  constructor(
    private readonly send: (message: BridgeOutboundMessage) => void,
    private readonly allocateRequestId: () => string,
  ) {}

  has(requestId: string | number): boolean {
    return this.pending.has(requestId);
  }

  enqueuePermissionRequest(
    args: EnqueuePermissionArgs,
  ): Promise<PermissionResult> {
    let payload: PendingInteractionPayload;
    try {
      payload = buildClaudeApprovalInteractionPayload({
        input: args.input,
        itemId: args.toolUseId,
        permissions: toPendingInteractionPermissionProfile({
          suggestions: args.suggestions,
          toolName: args.toolName,
        }),
        providerThreadId: args.providerThreadId,
        reason: args.decisionReason ?? args.promptText ?? null,
        threadId: args.threadId,
        toolName: args.toolName,
        turnId: null,
      });
    } catch (err) {
      return Promise.resolve({
        behavior: "deny",
        message: err instanceof Error ? err.message : String(err),
        toolUseID: args.toolUseId,
      });
    }

    return this.enqueue({
      cancelMessage: "Interactive request cancelled",
      entry: {
        itemId: args.toolUseId,
        kind: "permission_request",
        originalInput: args.input,
        payload,
        toolName: args.toolName,
      },
      providerThreadId: args.providerThreadId,
      signal: args.signal,
      threadId: args.threadId,
    });
  }

  enqueueUserQuestion(
    args: EnqueueUserQuestionArgs,
  ): Promise<PermissionResult> {
    const payload = buildClaudeUserQuestionPayload({
      itemId: args.toolUseId,
      providerThreadId: args.providerThreadId,
      questions: args.input.questions,
      threadId: args.threadId,
      turnId: null,
    });
    return this.enqueue({
      cancelMessage: "User question request cancelled",
      entry: { itemId: args.toolUseId, kind: "user_question", payload },
      providerThreadId: args.providerThreadId,
      signal: args.signal,
      threadId: args.threadId,
    });
  }

  handleResponse(
    response: HostInteractionResponse,
    callbacks: {
      onPlanApproved: () => void;
      onSandboxHostApproved: (host: string) => void;
    },
  ): boolean {
    const item = this.pending.get(response.id);
    if (!item) return false;
    this.pending.delete(response.id);
    this.dispatchNext();

    if ("error" in response) {
      item.resolve({
        behavior: "deny",
        message: response.error.message ?? "Interactive request failed",
        toolUseID: item.itemId,
      });
      return true;
    }

    const decoded = decodeOutcome(item, response.result);
    if (decoded === null) {
      item.resolve({
        behavior: "deny",
        message: "Invalid interactive response payload",
        toolUseID: item.itemId,
      });
      return true;
    }

    if (
      item.kind === "permission_request" &&
      item.toolName === CLAUDE_SANDBOX_NETWORK_TOOL_NAME &&
      typeof item.originalInput.host === "string" &&
      shouldRememberHostGrant(decoded)
    ) {
      callbacks.onSandboxHostApproved(item.originalInput.host);
    }
    if (
      item.kind === "permission_request" &&
      item.toolName === CLAUDE_EXIT_PLAN_MODE_TOOL_NAME &&
      decoded.behavior === "allow"
    ) {
      callbacks.onPlanApproved();
    }

    item.resolve(toSdkPermissionResult(item, decoded));
    return true;
  }

  cancelAll(
    message: string,
    sessionClosing: boolean,
    notifyHost: boolean,
  ): void {
    // Only kept sessions send `interrupt: true`; closing ones stop anyway (#878).
    const interrupt = !sessionClosing;
    for (const [requestId, item] of this.pending) {
      this.pending.delete(requestId);
      if (notifyHost && item.dispatch === null) {
        this.sendCancelled(requestId);
      }
      item.resolve({
        behavior: "deny",
        message: buildCloudroomCancelMessage(message),
        toolUseID: item.itemId,
        ...(interrupt ? { interrupt: true } : {}),
      });
    }
  }

  private enqueue(spec: {
    cancelMessage: string;
    entry:
      | {
          itemId: string;
          kind: "permission_request";
          originalInput: Record<string, unknown>;
          payload: PendingInteractionPayload;
          toolName: string;
        }
      | {
          itemId: string;
          kind: "user_question";
          payload: PendingInteractionPayload;
        };
    providerThreadId: string;
    signal: AbortSignal;
    threadId: string;
  }): Promise<PermissionResult> {
    if (spec.signal.aborted) {
      return Promise.resolve({
        behavior: "deny",
        message: spec.cancelMessage,
        toolUseID: spec.entry.itemId,
      });
    }

    return new Promise<PermissionResult>((resolve) => {
      const requestId = this.allocateRequestId();
      const finish = (result: PermissionResult): void => {
        spec.signal.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = (): void => {
        if (!this.dropAborted(requestId)) return;
        finish({
          behavior: "deny",
          message: spec.cancelMessage,
          toolUseID: spec.entry.itemId,
        });
      };

      spec.signal.addEventListener("abort", onAbort, { once: true });
      const dispatch = () =>
        this.send({
          id: requestId,
          jsonrpc: "2.0",
          method: BRIDGE_INBOUND_REQUEST_METHODS.interactionRequest,
          params: {
            payload: spec.entry.payload,
            providerNativeIds: true,
            providerThreadId: spec.providerThreadId,
            threadId: spec.threadId,
            turnId: null,
          },
        });

      this.pending.set(requestId, {
        ...spec.entry,
        dispatch,
        resolve: finish,
      });
      this.dispatchNext();
    });
  }

  private dispatchNext(): void {
    const [head] = this.pending.values();
    if (!head || !head.dispatch) return;
    const fn = head.dispatch;
    head.dispatch = null;
    fn();
  }

  private dropAborted(requestId: string | number): boolean {
    const item = this.pending.get(requestId);
    if (!item) return false;
    this.pending.delete(requestId);
    if (item.dispatch === null) this.sendCancelled(requestId);
    this.dispatchNext();
    return true;
  }

  private sendCancelled(requestId: string | number): void {
    this.send({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId },
    });
  }
}
