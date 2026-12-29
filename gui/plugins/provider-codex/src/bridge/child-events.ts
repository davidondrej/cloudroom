import {
  approvalInteractionOutcomeSchema,
  BRIDGE_INBOUND_REQUEST_METHODS,
  BRIDGE_JSON_RPC_ERRORS,
  BRIDGE_NOTIFICATION_METHODS,
  experimental_describeProcessLimitHits as describeProcessLimitHits,
  experimental_findCliExecutable as findCliExecutable,
  experimental_readProcessLimitCounters as readProcessLimitCounters,
  isRecord,
  type DecodedInteractiveRequest,
  type ProviderRuntimeEvent,
  type ThreadDelta,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  CODEX_MACOS_PERMISSION_EXTENSION_KIND,
  summarizeCodexMacOsPermissions,
} from "../extension-kinds.js";
import {
  buildCodexInteractiveResponse,
  decodeCodexInteractiveRequest,
  extractCodexMacOsPermissionRequest,
  type CodexMacOsPermissionRequest,
} from "../interactive-requests.js";
import { macOsPermissionPresentation } from "../presentation.js";
import type {
  CodexAppServerExitInfo,
  CodexAppServerRequestResponder,
} from "./app-server-connection.js";
import { endShownExecs, trackBackgroundExecs } from "./background-commands.js";
import {
  classifyTerminalAccountError,
  CODE_MODE_HOST_MISSING_RE,
  CODE_MODE_RESTART_REASON,
} from "./error-classification.js";
import { handleMcpStartupStatus } from "./mcp-reporting.js";
import { codexLacksHelper } from "./provider-maintenance.js";
import {
  announceSessionIdentity,
  getLiveSession,
  sendThreadDeltas,
  type CodexBridgeSession,
  type CodexBridgeState,
} from "./session-state.js";

const threadStartedPayloadSchema = z
  .object({ thread: z.object({ id: z.string().min(1) }).passthrough() })
  .passthrough();

const childToolCallSchema = z.object({
  threadId: z.string().min(1),
  turnId: z.union([z.string().min(1), z.null()]),
  callId: z.string().min(1),
  tool: z.string().min(1),
  arguments: z.unknown(),
});

/** A shared app-server also reports other chats' threads. This chat's are its own and its subagents'. */
function isAnotherChats(session: CodexBridgeSession, params: unknown): boolean {
  if (!session.connection?.pooled || !isRecord(params)) return false;
  // Only thread/started carries a thread. It names the chat, so never a subagent's.
  const started = isRecord(params.thread) ? params.thread.id : undefined;
  const threadId = started ?? params.threadId;
  return (
    typeof threadId === "string" &&
    threadId !== session.codexThreadId &&
    (threadId === started ||
      !session.translator.delegation.ownsThread(threadId))
  );
}

function buildRuntimeEvent(
  method: string,
  params: unknown,
): ProviderRuntimeEvent {
  return {
    jsonrpc: "2.0",
    method,
    ...(params !== undefined ? { params } : {}),
  } as ProviderRuntimeEvent;
}

function buildMacOsPermissionDelta(
  request: CodexMacOsPermissionRequest,
): ThreadDelta {
  return {
    kind: "item.close",
    key: { providerItemId: `${request.item.approvalItemId}:macos-permission` },
    status: "completed",
    item: {
      type: "extension",
      kind: CODEX_MACOS_PERMISSION_EXTENSION_KIND,
      payload: request.item,
    },
    presentation: macOsPermissionPresentation(
      summarizeCodexMacOsPermissions(request.item.permissions),
    ),
    providerTurnId: request.turnId,
  };
}

function maybeEmitAccountRecoveryHint(
  state: CodexBridgeState,
  session: CodexBridgeSession,
  delta: Extract<ThreadDelta, { kind: "provider.error" }>,
): void {
  const kind = classifyTerminalAccountError(delta);
  if (kind === null) return;

  session.rebuildBeforeNextTurnReason =
    kind === "authRequired"
      ? "codex session restarted after an authentication failure so a new login can take effect."
      : "codex session restarted after a rate limit so a refreshed account state can take effect.";

  state.io.sendNotification(BRIDGE_NOTIFICATION_METHODS.providerRecovery, {
    threadId: session.bbThreadId,
    kind,
    message: delta.detail ?? delta.message,
    retryable: false,
  });
}

function handleCodeModeWarning(
  session: CodexBridgeSession,
  method: string,
  params: unknown,
): unknown {
  if (
    method !== "warning" ||
    !isRecord(params) ||
    typeof params.message !== "string" ||
    !CODE_MODE_HOST_MISSING_RE.test(params.message)
  ) {
    return params;
  }

  // Missing code-mode host persists for the lifetime of this app-server (#4331).
  session.rebuildBeforeNextTurnReason = CODE_MODE_RESTART_REASON;

  // A restart only helps when the Codex it would start has the helper.
  const codex = findCliExecutable("codex");
  const incomplete = codex !== null && codexLacksHelper(codex);
  if (incomplete || session.codeModeHostRestarted) {
    // The app's ProviderCliProblemRow matches the "Update" text, updates Codex, and retries. No folder here: telemetry
    // gets this text, and a user name with a space survives its scrubber. Codex's own warning in the chat names it.
    session.missingHelperError = `Codex can't run commands on this machine: its helper program is missing. ${incomplete ? "Update" : "Reinstall"} Codex, then retry.`;
    return params;
  }
  return {
    ...params,
    message: `Codex can't find its code-mode host, usually because Codex was updated while this thread ran, so tools fail in this turn. Cloudroom starts a fresh Codex for the next message. ${params.message}`,
  };
}

/** Codex reports such a turn as completed, though none of its commands could run. */
function failTurnWithoutHelper(
  session: CodexBridgeSession,
  deltas: readonly ThreadDelta[],
): ThreadDelta[] {
  const message = session.missingHelperError;
  return deltas.flatMap((delta): ThreadDelta[] =>
    message === null ||
    delta.kind !== "turn.boundary" ||
    delta.status !== "completed"
      ? [delta]
      : [
          {
            kind: "provider.error",
            message,
            willRetry: false,
            errorInfo: {
              category: "unknown",
              providerCode: "codex_helper_missing",
              httpStatusCode: null,
            },
            providerTurnId: delta.providerTurnId,
          },
          { ...delta, status: "failed", error: { message } },
        ],
  );
}

export function onChildNotification(
  state: CodexBridgeState,
  roomThreadId: string,
  serial: number,
  method: string,
  rawParams: unknown,
): void {
  const session = getLiveSession(state, roomThreadId, serial);
  if (!session || isAnotherChats(session, rawParams)) return;

  const execDeltas = trackBackgroundExecs(state, session, method, rawParams);
  const params = handleCodeModeWarning(session, method, rawParams);

  if (method === "thread/started") {
    const parsed = threadStartedPayloadSchema.safeParse(params);
    if (parsed.success) {
      announceSessionIdentity(state, session, parsed.data.thread.id);
    }
  }

  if (
    method === "mcpServer/startupStatus/updated" &&
    handleMcpStartupStatus(state, session, params)
  ) {
    return;
  }

  if (
    method === "thread/tokenUsage/updated" &&
    session.codexThreadId !== null &&
    isRecord(params) &&
    typeof params.threadId === "string" &&
    params.threadId !== session.codexThreadId
  ) {
    return;
  }

  if (
    method === "thread/closed" &&
    session.codexThreadId !== null &&
    isRecord(params) &&
    params.threadId === session.codexThreadId
  ) {
    session.gitWritableRoots = [];
  }

  if (
    method === "thread/compacted" &&
    session.projectDocsSource !== null &&
    (session.codexThreadId === null ||
      !isRecord(params) ||
      typeof params.threadId !== "string" ||
      params.threadId === session.codexThreadId)
  ) {
    session.needsProjectDocs = true;
  }

  const translated = session.translator.translateEvent(
    buildRuntimeEvent(method, params),
  );
  // Prepend background-exec opens before turn.boundary so new items attach to the open turn.
  sendThreadDeltas(state, session, [
    ...execDeltas,
    ...failTurnWithoutHelper(session, translated),
  ]);

  for (const delta of translated) {
    if (delta.kind === "provider.error" && delta.willRetry !== true) {
      maybeEmitAccountRecoveryHint(state, session, delta);
    }
  }
}

function forwardDynamicToolCall(
  state: CodexBridgeState,
  session: CodexBridgeSession,
  params: unknown,
  responder: CodexAppServerRequestResponder,
): void {
  const parsed = childToolCallSchema.safeParse(params);
  if (!parsed.success) {
    responder.error(
      BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
      `Invalid codex tool call params: ${parsed.error.message}`,
    );
    return;
  }

  void state.io
    .sendRuntimeRequest(BRIDGE_INBOUND_REQUEST_METHODS.toolCall, {
      providerThreadId: session.codexThreadId ?? parsed.data.threadId,
      threadId: session.bbThreadId,
      turnId: parsed.data.turnId,
      callId: parsed.data.callId,
      tool: parsed.data.tool,
      arguments: parsed.data.arguments ?? {},
      providerNativeIds: true,
    })
    .then((result) => responder.result(result))
    .catch((err: unknown) => {
      responder.error(
        BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
        err instanceof Error ? err.message : String(err),
      );
    });
}

export function onChildRequest(
  state: CodexBridgeState,
  roomThreadId: string,
  serial: number,
  method: string,
  params: unknown,
  responder: CodexAppServerRequestResponder,
): void {
  const session = getLiveSession(state, roomThreadId, serial);
  if (!session) {
    responder.error(
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      "codex session is no longer current",
    );
    return;
  }
  // Left unanswered: only the chat it belongs to may answer it.
  if (isAnotherChats(session, params)) return;

  if (method === "account/chatgptAuthTokens/refresh") {
    responder.error(
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      "Cloudroom renews this account's sign-in before the next turn.",
    );
    return;
  }

  if (method === BRIDGE_INBOUND_REQUEST_METHODS.toolCall) {
    forwardDynamicToolCall(state, session, params, responder);
    return;
  }

  const macPermission = extractCodexMacOsPermissionRequest({
    id: 0,
    method,
    params,
  });
  if (macPermission !== null) {
    sendThreadDeltas(state, session, [
      buildMacOsPermissionDelta(macPermission),
    ]);
  }

  let decoded: DecodedInteractiveRequest | null;
  try {
    decoded = decodeCodexInteractiveRequest({ id: 0, method, params });
  } catch (err) {
    responder.error(
      BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
      err instanceof Error ? err.message : String(err),
    );
    return;
  }

  if (decoded === null) {
    responder.error(
      BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND,
      `Unhandled codex request "${method}"`,
    );
    return;
  }

  const request = decoded;
  void state.io
    .sendRuntimeRequest(BRIDGE_INBOUND_REQUEST_METHODS.interactionRequest, {
      providerThreadId: session.codexThreadId ?? request.providerThreadId,
      threadId: session.bbThreadId,
      turnId: request.turnId,
      payload: request.payload,
      providerNativeIds: true,
    })
    .then((result) => {
      const outcome = approvalInteractionOutcomeSchema.parse({
        payload: request.payload,
        resolution: result,
      });
      responder.result(buildCodexInteractiveResponse(outcome));
    })
    .catch((err: unknown) => {
      responder.error(
        BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
        err instanceof Error ? err.message : String(err),
      );
    });
}

export function onChildExit(
  state: CodexBridgeState,
  roomThreadId: string,
  serial: number,
  info: CodexAppServerExitInfo,
  limitsAtStart: ReturnType<typeof readProcessLimitCounters>,
): void {
  const session = getLiveSession(state, roomThreadId, serial);
  if (!session) return;

  session.connection = null;
  const openTurns = Array.from(session.openCodexTurnIds);
  const exitLabel = `code ${info.code ?? "null"}, signal ${info.signal ?? "null"}`;

  endShownExecs(
    state,
    session,
    "failed",
    `Codex exited unexpectedly (${exitLabel}), which stopped the command.`,
  );

  // Diagnose cgroup/process/memory kills on signal exits or 128+N codes (#2432).
  const limitSummary =
    info.signal !== null || (info.code ?? 0) > 128
      ? describeProcessLimitHits(limitsAtStart, readProcessLimitCounters())
      : null;
  const message =
    `codex app-server exited unexpectedly (${exitLabel})` +
    `${info.stderrTail ? `: ${info.stderrTail}` : ""}` +
    `${limitSummary ? `\n\n${limitSummary}` : ""}`;

  sendThreadDeltas(
    state,
    session,
    openTurns.map((providerTurnId) => ({
      kind: "turn.boundary" as const,
      providerTurnId,
      status: "failed" as const,
      error: { message },
    })),
  );
  session.openCodexTurnIds.clear();

  state.io.sendNotification(BRIDGE_NOTIFICATION_METHODS.error, {
    threadId: session.bbThreadId,
    ...(session.codexThreadId !== null
      ? { providerThreadId: session.codexThreadId }
      : {}),
    message,
  });

  if (session.codexThreadId !== null) {
    sendThreadDeltas(
      state,
      session,
      session.translator.clearExitedChildThreadState({
        providerThreadId: session.codexThreadId,
      }),
    );
  }
}
