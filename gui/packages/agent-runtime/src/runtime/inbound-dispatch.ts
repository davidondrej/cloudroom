import {
  normalizeProviderThreadNameEvent,
  type ThreadEvent,
} from "@cloudroom/domain";
import {
  BRIDGE_NOTIFICATION_METHODS,
  THREAD_DELTA_NOTIFICATION_METHOD,
  sessionReplacedNotificationSchema,
} from "@cloudroom/provider-bridge-protocol";
import {
  PROVIDER_TOOL_CALL_CANCELLED_METHOD,
  getJsonRpcStringParam,
  parseJsonRpcLine,
  providerToolCallCancellationSchema,
  sendJsonRpcError,
  settleJsonRpcResponse,
  type JsonRpcObject,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import type { RuntimeProviderProcess } from "../runtime-provider-process.js";
import {
  handleRuntimeProviderRequest,
  type ResolveRuntimeProviderRequestThreadIdArgs,
  type RuntimeProviderRequestKind,
} from "../runtime-provider-requests.js";
import { stampThreadEventScope } from "../runtime-thread-identity.js";
import type { AgentRuntimeOptions } from "../types.js";
import type { BridgeRestartCoordinator } from "./bridge-restart.js";
import {
  getTurnStartFailureMessages,
  matchesCompactionProgressNotification,
} from "./provider-policy.js";
import type { RuntimeThreadStore } from "./thread-store.js";
import type { RuntimeWatchdogs } from "./watchdogs.js";

interface InboundDispatcherDeps {
  options: AgentRuntimeOptions;
  restarts: BridgeRestartCoordinator;
  store: RuntimeThreadStore;
  watchdogs: RuntimeWatchdogs;
}

function requestKindSubject(kind: RuntimeProviderRequestKind): string {
  return kind === "tool call" ? "Tool call" : "Interactive request";
}

export class RuntimeInboundDispatcher {
  constructor(private readonly deps: InboundDispatcherDeps) {}

  handleStdoutLine(line: string, proc: RuntimeProviderProcess): void {
    const parsedLine = parseJsonRpcLine(line);
    if (
      parsedLine.kind === "non_json" ||
      parsedLine.kind === "invalid_json_rpc"
    ) {
      this.deps.options.onStderr?.(line);
      return;
    }

    if (parsedLine.kind === "response") {
      settleJsonRpcResponse({
        id: parsedLine.parsedId,
        pending: proc.pending,
        response: parsedLine.parsed,
      });
      return;
    }

    if (parsedLine.kind === "request") {
      handleRuntimeProviderRequest({
        getActiveTurnId: (threadId) =>
          this.deps.store.turnState.getActiveTurnId(threadId),
        getThreadExecutionOptions: (threadId) =>
          this.deps.store.getConfig(threadId)?.options,
        interactiveRequests: this.deps.store.interactiveRequests,
        onInteractiveRequest: this.deps.options.onInteractiveRequest,
        onToolCall: this.deps.options.onToolCall,
        parsedId: parsedLine.parsedId,
        parsedMethod: parsedLine.parsedMethod,
        providerProcess: proc,
        rawRequest: parsedLine.rawRequest,
        resolveThreadId: (req) => this.resolveInboundRequestThreadId(proc, req),
        toolCalls: this.deps.store.toolCalls,
      });
      return;
    }

    this.handleNotification(parsedLine.parsed, proc);
  }

  private resolveInboundRequestThreadId(
    proc: RuntimeProviderProcess,
    req: ResolveRuntimeProviderRequestThreadIdArgs,
  ): string | null {
    const resolvedThreadId =
      this.deps.store.identity.resolveBbThreadIdForProviderThread({
        providerState: proc.identity,
        providerThreadId: req.providerThreadId,
      });
    if (!resolvedThreadId) {
      sendJsonRpcError({
        child: proc.child,
        id: req.parsedId,
        message: `Unable to resolve Cloudroom thread id for ${req.requestKind} on provider thread "${req.providerThreadId}"`,
      });
      return null;
    }
    if (req.threadIdHint && req.threadIdHint !== resolvedThreadId) {
      sendJsonRpcError({
        child: proc.child,
        id: req.parsedId,
        message: `${requestKindSubject(req.requestKind)} thread hint "${req.threadIdHint}" did not match resolved Cloudroom thread "${resolvedThreadId}" for provider thread "${req.providerThreadId}"`,
      });
      return null;
    }
    return resolvedThreadId;
  }

  private handleNotification(
    parsed: JsonRpcObject,
    proc: RuntimeProviderProcess,
  ): void {
    const method = parsed.method;
    if (method === PROVIDER_TOOL_CALL_CANCELLED_METHOD) {
      const cancellation = providerToolCallCancellationSchema.safeParse(
        parsed.params,
      );
      if (cancellation.success) {
        this.deps.store.cancelScopedProviderRequest(
          proc.interactiveRequestScope,
          cancellation.data.requestId,
        );
      }
      return;
    }

    const sourceThreadId = getJsonRpcStringParam(parsed, "threadId");
    if (
      sourceThreadId !== undefined &&
      this.deps.store.isThreadEventSuppressed(sourceThreadId)
    ) {
      return;
    }

    if (
      typeof method === "string" &&
      matchesCompactionProgressNotification(proc.providerId, method)
    ) {
      this.deps.watchdogs.handleCompactionProgress(proc, parsed.params);
      return;
    }

    if (
      method === THREAD_DELTA_NOTIFICATION_METHOD &&
      sourceThreadId !== undefined &&
      proc.identity.threadIds.has(sourceThreadId) &&
      this.deps.watchdogs.tryHandleHeartbeat(
        proc,
        sourceThreadId,
        parsed.params,
      )
    ) {
      return;
    }

    const recoveryHint = proc.adapter.decodeRecoveryHint(parsed);
    if (recoveryHint !== null) {
      if (
        recoveryHint.threadId !== undefined &&
        !proc.identity.threadIds.has(recoveryHint.threadId)
      ) {
        this.deps.options.onStderr?.(
          `Dropping provider/recovery ${recoveryHint.kind} from "${proc.providerId}": it names thread "${recoveryHint.threadId}", which that process does not host.`,
        );
        return;
      }
      this.deps.restarts.handleRecoveryHint({
        hint: { providerId: proc.providerId, ...recoveryHint },
        proc,
        source: "unsolicited",
      });
      return;
    }

    // A rebuild ends the agent's running work and a quiet one shows the thread nothing, so log why (#4475).
    if (method === BRIDGE_NOTIFICATION_METHODS.sessionReplaced) {
      const replaced = sessionReplacedNotificationSchema.safeParse(
        parsed.params,
      );
      if (
        replaced.success &&
        proc.identity.threadIds.has(replaced.data.threadId)
      ) {
        this.deps.options.onWarning?.(
          `Provider "${proc.providerId}" replaced the session of thread "${replaced.data.threadId}": ${replaced.data.reason}`,
        );
      }
    }

    this.emitTranslatedEvents(
      proc.adapter.translateEvent(parsed),
      proc,
      sourceThreadId,
    );

    // Bridges send `error` when the provider session dies (e.g. the CLI
    // exits), so a turn still waiting to start never will (#1364).
    if (
      method === BRIDGE_NOTIFICATION_METHODS.error &&
      sourceThreadId !== undefined &&
      proc.identity.threadIds.has(sourceThreadId) &&
      this.deps.store.deletePendingStart(sourceThreadId)
    ) {
      this.deps.store.markIdleIfHosted(sourceThreadId);
      const detail = getJsonRpcStringParam(parsed, "message");
      const copy = getTurnStartFailureMessages(proc.providerId);
      this.deps.options.onEvent({
        code: "provider_turn_start_failed",
        message: copy.bridgeErrorDuringStart,
        scope: { kind: "thread" },
        threadId: sourceThreadId,
        type: "system/error",
        ...(detail !== undefined ? { detail } : {}),
      });
    }
  }

  private emitTranslatedEvents(
    events: ThreadEvent[],
    proc: RuntimeProviderProcess,
    sourceThreadId: string | undefined,
  ): void {
    const { store } = this.deps;
    for (const event of events) {
      const lookup = {
        eventThreadId: event.threadId,
        providerState: proc.identity,
        sourceThreadId,
      };
      const targetThreadId =
        event.type === "thread/identity"
          ? store.identity.resolveProviderIdentityThreadId(lookup)
          : store.identity.resolveProviderEventThreadId(lookup);

      if (!targetThreadId) {
        this.deps.options.onStderr?.(
          `Dropping unscoped provider event ${event.type}; no Cloudroom thread could be resolved`,
        );
        continue;
      }
      if (store.isThreadEventSuppressed(targetThreadId)) {
        continue;
      }

      if (event.type === "thread/identity" && event.providerThreadId) {
        store.identity.recordProviderThreadIdentity({
          providerState: proc.identity,
          providerThreadId: event.providerThreadId,
          threadId: targetThreadId,
        });
      }

      const stamped = stampThreadEventScope({
        event,
        providerThreadId: store.identity.getProviderThreadId(targetThreadId),
        threadId: targetThreadId,
      });

      const verdict = store.grammar.observe(stamped);
      if (verdict.kind === "violation") {
        this.deps.options.onStderr?.(
          `Dropping ${stamped.type} from provider "${proc.providerId}" in thread "${targetThreadId}" (${verdict.rule}): ${verdict.reason}.`,
        );
        continue;
      }

      const normalized = normalizeProviderThreadNameEvent(stamped);
      store.observeNormalizedEvent(normalized);
      this.deps.watchdogs.observeEvent(normalized);
      this.deps.options.onEvent(normalized);
      store.goalState.observe(normalized);
    }
  }
}
