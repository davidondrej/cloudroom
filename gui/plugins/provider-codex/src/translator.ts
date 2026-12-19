import {
  isRecord,
  type ClientTurnRequestId,
  type PreparedProviderCommandDispatch,
  type ProviderPostInitializeRequest,
  type ProviderRuntimeEvent,
  type ThreadDelta,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  applyCodexRateLimitUpdate,
  clearCodexEventTranslationThreadState,
  codexRateLimitsDelta,
  createCodexEventTranslationState,
  setCodexInjectedTools,
  translateCodexEventToDeltas,
  type CodexInjectedTool,
} from "./delta-translation.js";
import { WorkspaceGitRootStaging } from "./git-root-staging.js";
import {
  codexBridgeEnvelopeSchema,
  codexRateLimitReadResponseSchema,
  codexRawResponseItemCompletedParamsSchema,
  codexSubAgentActivityItemSchema,
  codexThreadClosedParamsSchema,
} from "./schemas.js";
import type { CodexSessionOptions } from "./session-params.js";
import { CodexCommandOutputTracker } from "./translator-command-output.js";
import {
  CodexDelegationTracker,
  type SubAgentActivityEvent,
} from "./translator-delegation.js";

interface CreateCodexEventTranslatorOptions {
  additionalWorkspaceWriteRoots: readonly string[];
  onDeferredCommandClose?: (
    providerTurnId: string,
    providerItemId: string,
  ) => void;
}

function readEnvelope(
  event: ProviderRuntimeEvent,
  methodFilter?: string,
): { method: string; params: Record<string, unknown> | undefined } | null {
  if (methodFilter !== undefined && event.method !== methodFilter) return null;
  const parsed = codexBridgeEnvelopeSchema.safeParse(event);
  if (!parsed.success) return null;
  return { method: parsed.data.method, params: parsed.data.params };
}

function readProviderThreadId(event: ProviderRuntimeEvent): string | undefined {
  const env = readEnvelope(event);
  if (!env?.params) return undefined;
  const direct = env.params.threadId;
  if (typeof direct === "string" && direct.length > 0) return direct;
  const thread = env.params.thread;
  if (
    isRecord(thread) &&
    typeof thread.id === "string" &&
    thread.id.length > 0
  ) {
    return thread.id;
  }
  return undefined;
}

function parseSubAgentActivity(
  event: ProviderRuntimeEvent,
): SubAgentActivityEvent | null {
  const env = readEnvelope(event, "item/completed");
  if (!env?.params) return null;
  const { threadId, turnId, item } = env.params;
  if (typeof threadId !== "string" || typeof turnId !== "string") return null;
  const parsedItem = codexSubAgentActivityItemSchema.safeParse(item);
  if (!parsedItem.success) return null;
  return { item: parsedItem.data, providerThreadId: threadId, turnId };
}

class CodexEventTranslatorEngine {
  private readonly deltaState = createCodexEventTranslationState();
  private readonly commandOutput: CodexCommandOutputTracker;
  private readonly gitRootStaging: WorkspaceGitRootStaging;
  private readonly queuedTurnStarts = new Map<string, ClientTurnRequestId[]>();
  private readonly delegation: CodexDelegationTracker;
  private rateLimitSeedPending = false;

  constructor(options: CreateCodexEventTranslatorOptions) {
    this.commandOutput = new CodexCommandOutputTracker(
      options.onDeferredCommandClose,
    );
    this.gitRootStaging = new WorkspaceGitRootStaging(
      options.additionalWorkspaceWriteRoots,
    );
    this.delegation = new CodexDelegationTracker(
      (providerThreadId) =>
        (this.queuedTurnStarts.get(providerThreadId)?.length ?? 0) > 0,
    );
  }

  private removeQueuedTurnStart(
    providerThreadId: string,
    clientRequestId: ClientTurnRequestId,
  ): boolean {
    const queue = this.queuedTurnStarts.get(providerThreadId);
    if (!queue) return false;
    const idx = queue.indexOf(clientRequestId);
    if (idx === -1) return false;
    const next = [...queue];
    next.splice(idx, 1);
    if (next.length === 0) {
      this.queuedTurnStarts.delete(providerThreadId);
    } else {
      this.queuedTurnStarts.set(providerThreadId, next);
    }
    return true;
  }

  private shiftQueuedTurnStart(
    providerThreadId: string,
  ): ClientTurnRequestId | undefined {
    const queue = this.queuedTurnStarts.get(providerThreadId);
    if (!queue || queue.length === 0) return undefined;
    const [head, ...rest] = queue;
    if (rest.length === 0) {
      this.queuedTurnStarts.delete(providerThreadId);
    } else {
      this.queuedTurnStarts.set(providerThreadId, rest);
    }
    return head;
  }

  private correlateInputAccepted(
    deltas: readonly ThreadDelta[],
    providerThreadId: string | undefined,
  ): ThreadDelta[] {
    const out: ThreadDelta[] = [];
    for (const delta of deltas) {
      if (delta.kind === "turn.boundary") {
        if (providerThreadId !== undefined) {
          this.queuedTurnStarts.delete(providerThreadId);
        }
        out.push(delta);
        continue;
      }
      out.push(delta);
      if (
        delta.kind === "turn.open" &&
        delta.providerTurnId !== undefined &&
        providerThreadId !== undefined
      ) {
        const clientRequestId = this.shiftQueuedTurnStart(providerThreadId);
        if (clientRequestId !== undefined) {
          out.push({
            kind: "input.accepted",
            clientRequestId,
            providerTurnId: delta.providerTurnId,
          });
        }
      }
    }
    return out;
  }

  private handleThreadClosed(event: ProviderRuntimeEvent): ThreadDelta[] {
    const env = readEnvelope(event, "thread/closed");
    if (!env) return [];
    const parsed = codexThreadClosedParamsSchema.safeParse(env.params);
    if (!parsed.success) return [];
    const closedId = parsed.data.threadId;
    const closes = this.clearExitedChildThreadState({
      providerThreadId: closedId,
    });
    clearCodexEventTranslationThreadState(this.deltaState, closedId);
    this.gitRootStaging.clearByProviderThreadId(closedId);
    return closes;
  }

  private handleRawResponseItem(
    event: ProviderRuntimeEvent,
  ): ThreadDelta[] | null {
    const env = readEnvelope(event, "rawResponseItem/completed");
    if (!env) return null;
    const parsed = codexRawResponseItemCompletedParamsSchema.safeParse(
      env.params,
    );
    if (!parsed.success) return [];

    const { threadId, item } = parsed.data;
    if (item.type === "function_call") {
      if (item.name === "followup_task" || item.name === "send_message") {
        return this.delegation.handleInteractionFunctionCall(
          threadId,
          item.name,
          item.call_id,
        );
      }
      this.commandOutput.recordShellFunctionCall(
        threadId,
        item.name,
        item.call_id,
      );
      return [];
    }
    if (item.type === "function_call_output") {
      return this.commandOutput.consumeShellFunctionOutput(
        threadId,
        item.call_id,
        item.output,
      );
    }
    return [];
  }

  prepareTurnStart(args: {
    clientRequestId: ClientTurnRequestId | undefined;
    providerThreadId: string | undefined;
  }): PreparedProviderCommandDispatch | null {
    const { clientRequestId, providerThreadId } = args;
    if (clientRequestId === undefined || providerThreadId === undefined)
      return null;
    const existing = this.queuedTurnStarts.get(providerThreadId) ?? [];
    this.queuedTurnStarts.set(providerThreadId, [...existing, clientRequestId]);
    return {
      rollback: () => {
        this.removeQueuedTurnStart(providerThreadId, clientRequestId);
      },
      claim: () =>
        this.removeQueuedTurnStart(providerThreadId, clientRequestId),
    };
  }

  clearExitedChildThreadState(args: {
    providerThreadId: string;
  }): ThreadDelta[] {
    this.commandOutput.clearThread(args.providerThreadId);
    return this.delegation.clearThread(args.providerThreadId);
  }

  buildPostInitializeRequests(): readonly ProviderPostInitializeRequest[] {
    return [
      {
        plan: { kind: "request" as const, method: "account/rateLimits/read" },
        required: false,
        onResult: (result: unknown) => {
          // Ignore startup rate-limit read if live notifications already arrived (#1816).
          if (this.deltaState.codexSentRateLimits) return;
          this.rateLimitSeedPending = true;
          const parsed = codexRateLimitReadResponseSchema.parse(result);
          const byId = parsed.rateLimitsByLimitId;
          if (!byId || Object.keys(byId).length === 0) {
            applyCodexRateLimitUpdate(this.deltaState, parsed.rateLimits);
            return;
          }
          for (const [limitId, snapshot] of Object.entries(byId)) {
            applyCodexRateLimitUpdate(this.deltaState, {
              ...snapshot,
              limitId: snapshot.limitId ?? limitId,
            });
          }
        },
      },
    ];
  }

  translateEvent(event: ProviderRuntimeEvent): ThreadDelta[] {
    const closedDeltas = this.handleThreadClosed(event);
    if (closedDeltas.length > 0) return closedDeltas;

    const rawDeltas = this.handleRawResponseItem(event);
    if (rawDeltas !== null) return rawDeltas;

    const providerThreadId = readProviderThreadId(event);
    const subActivity = parseSubAgentActivity(event);
    if (subActivity !== null) {
      const subDeltas = this.delegation.handleSubAgentActivity(subActivity);
      return this.commandOutput.applyAndReconcile(subDeltas, providerThreadId);
    }

    const baseDeltas = translateCodexEventToDeltas(event, this.deltaState);
    const linked = this.delegation.linkAndMaterialize(
      baseDeltas,
      providerThreadId,
    );
    const correlated = this.correlateInputAccepted(linked, providerThreadId);
    const withSubAgentCloses =
      this.delegation.completeSubAgentsForTurnBoundaries(correlated);
    return this.commandOutput.applyAndReconcile(
      withSubAgentCloses,
      providerThreadId,
    );
  }

  takeLateSeedDeltas(): ThreadDelta[] {
    if (!this.rateLimitSeedPending) return [];
    this.rateLimitSeedPending = false;
    return codexRateLimitsDelta(this.deltaState);
  }

  configureInjectedTools(tools: readonly CodexInjectedTool[]): void {
    setCodexInjectedTools(this.deltaState, tools);
  }

  prepareWorkspaceWriteGitRoots(args: {
    command: { threadId: string; cwd?: string; options: CodexSessionOptions };
  }) {
    return this.gitRootStaging.prepare(args.command);
  }

  activateThreadGitWritableRoots(args: {
    providerThreadId: string;
    threadId: string;
  }): void {
    this.gitRootStaging.activate(args);
  }

  getThreadGitWritableRoots(threadId: string): string[] {
    return this.gitRootStaging.get(threadId);
  }
}

export type CodexEventTranslator = CodexEventTranslatorEngine;

export function createCodexEventTranslator(
  options: CreateCodexEventTranslatorOptions,
): CodexEventTranslator {
  return new CodexEventTranslatorEngine(options);
}
