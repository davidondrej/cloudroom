import {
  BRIDGE_JSON_RPC_ERRORS,
  isStandaloneBuiltinCompactCommand,
  removeCommandMentionsFromPromptInput,
  type BridgeExecutionOptions,
  type PreparedProviderCommandDispatch,
  type PromptInput,
  type threadStopParamsSchema,
  type turnStartParamsSchema,
  type turnSteerParamsSchema,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import type { CollaborationMode } from "../generated/codex-app-server/schema/CollaborationMode.js";
import { readCodexProjectDocs } from "../project-docs.js";
import {
  toCodexPermissionSettings,
  toCodexReasoningEffort,
  toCodexServiceTier,
  toCodexUserInput,
} from "../session-params.js";
import type { CodexAppServerConnection } from "./app-server-connection.js";
import {
  endBackgroundTerminals,
  endShownExecs,
} from "./background-commands.js";
import type { CodexBridgeCommand } from "./bridge-protocol.js";
import {
  buildCodexErrorData,
  CHILD_REQUEST_TIMEOUT_MS,
  classifyCodexLaunchError,
  CODE_MODE_RESTART_REASON,
  computeConstructionSignature,
  decodeCodexOptions,
  ignoredResultSchema,
  INTERRUPT_SETTLE_TIMEOUT_MS,
  NO_ACTIVE_TURN_RE,
  NON_STEERABLE_SETTLE_TIMEOUT_MS,
  NON_STEERABLE_TURN_RE,
} from "./error-classification.js";
import { maybeReloadFailedMcpServers } from "./mcp-reporting.js";
import {
  leavePooledThreads,
  MIN_VERSION_FOR_PLAN_MODE,
  rebuildThreadSession,
  releaseSession,
  withChildForThread,
} from "./session-bootstrap.js";
import {
  getLiveSession,
  resetStopSignal,
  sendThreadDeltas,
  waitForTurnSettlement,
  type CodexBridgeSession,
  type CodexBridgeState,
  type CodexCollaborationState,
} from "./session-state.js";

type TurnStartParams = z.infer<typeof turnStartParamsSchema>;
type TurnSteerParams = z.infer<typeof turnSteerParamsSchema>;
type ThreadStopParams = z.infer<typeof threadStopParamsSchema>;

const ZERO_WORK_SETTLE_GRACE_MS = 250;
const PLAN_COMMAND = { trigger: "/", name: "plan" } as const;
const PLAN_STEER_REJECT_MESSAGE =
  "Codex can't switch a running turn to Plan mode, so this /plan message was not sent. Send it again after the turn ends.";

const turnStartReplySchema = z.object({
  turn: z.object({ id: z.string() }).optional(),
});

const goalClearReplySchema = z.object({ cleared: z.boolean() }).passthrough();
const goalGetReplySchema = z
  .object({ goal: z.object({ status: z.string() }).passthrough().nullable() })
  .passthrough();

export function rejectWithCodexError(
  state: CodexBridgeState,
  id: string | number,
  error: unknown,
): void {
  const classified = classifyCodexLaunchError(error);
  const recovery = state.recordArchivedRefusal(classified.message);
  state.io.sendError(
    id,
    BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
    classified.message,
    buildCodexErrorData(classified, recovery),
  );
}

/** Resolve Plan/Default collaboration mode for a turn (#3077). */
function resolveCollaborationMode(
  collab: CodexCollaborationState,
  options: BridgeExecutionOptions,
): CollaborationMode | undefined {
  const wantsPlan = options.promptMode === "plan";
  if (!wantsPlan && collab.mode === "default") return undefined;

  const model = options.model ?? collab.model;
  if (wantsPlan && (!collab.planSupported || model === null)) {
    throw new Error(
      `This Codex can't run /plan in its Plan mode, so the message was not sent. Update Codex to ${MIN_VERSION_FOR_PLAN_MODE} or newer, or send it without /plan.`,
    );
  }
  if (model === null) return undefined;

  return {
    mode: wantsPlan ? "plan" : "default",
    settings: {
      model,
      reasoning_effort:
        options.reasoningLevel === undefined
          ? collab.effort
          : toCodexReasoningEffort(options.reasoningLevel),
      developer_instructions: null,
    },
  };
}

async function ensureLiveSessionForTurn(
  state: CodexBridgeState,
  params: TurnStartParams,
): Promise<{
  session: CodexBridgeSession;
  connection: CodexAppServerConnection;
}> {
  let session = state.sessions.get(params.threadId);
  if (!session || session.closing) {
    throw new Error(`No active codex session for thread "${params.threadId}"`);
  }

  const decoded = decodeCodexOptions(params.options);
  const nextSig = computeConstructionSignature(
    session.construction.cwd,
    decoded.sessionOptions,
  );

  if (session.connection === null || session.connection.exited) {
    session = await rebuildThreadSession(
      state,
      session,
      params.options,
      "codex app-server exited; the session was restored from its rollout.",
    );
  } else if (session.rebuildBeforeNextTurnReason !== null) {
    const reason = session.rebuildBeforeNextTurnReason;
    session = await rebuildThreadSession(
      state,
      session,
      params.options,
      reason,
    );
    session.codeModeHostRestarted = reason === CODE_MODE_RESTART_REASON;
  } else if (nextSig !== session.constructionSignature) {
    session = await rebuildThreadSession(
      state,
      session,
      params.options,
      "Execution settings changed; the codex session was rebuilt to apply them.",
    );
  }

  if (session.connection === null) {
    throw new Error(`No active codex session for thread "${params.threadId}"`);
  }
  return { session, connection: session.connection };
}

function scheduleZeroWorkTurnSettlement(
  state: CodexBridgeState,
  session: CodexBridgeSession,
  clientRequestId: TurnStartParams["clientRequestId"],
  prepared: PreparedProviderCommandDispatch | null,
): void {
  if (prepared === null) return;
  const serial = session.serial;
  const timer = setTimeout(() => {
    const live = getLiveSession(state, session.bbThreadId, serial);
    if (!live || live.openCodexTurnIds.size > 0 || !prepared.claim()) return;
    const providerTurnId = state.nextZeroWorkTurnId();
    sendThreadDeltas(state, live, [
      { kind: "turn.open", providerTurnId },
      { kind: "input.accepted", clientRequestId, providerTurnId },
      { kind: "turn.boundary", providerTurnId, status: "completed" },
    ]);
  }, ZERO_WORK_SETTLE_GRACE_MS);
  timer.unref?.();
}

export async function handleTurnStart(
  state: CodexBridgeState,
  id: string | number,
  params: TurnStartParams,
): Promise<void> {
  let live: {
    session: CodexBridgeSession;
    connection: CodexAppServerConnection;
  };
  try {
    live = await ensureLiveSessionForTurn(state, params);
  } catch (err) {
    rejectWithCodexError(state, id, err);
    return;
  }

  const { session, connection } = live;
  const codexThreadId = session.codexThreadId;
  if (codexThreadId === null) {
    state.io.sendError(
      id,
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      `No provider thread identity for thread "${params.threadId}"`,
    );
    return;
  }

  const input: PromptInput[] = params.input;
  const decoded = decodeCodexOptions(params.options);
  const prepared = session.translator.prepareTurnStart({
    clientRequestId: params.clientRequestId,
    providerThreadId: codexThreadId,
  });

  try {
    let startedTurnId: string | null = null;
    if (isStandaloneBuiltinCompactCommand(input)) {
      await connection.request({
        method: "thread/compact/start",
        params: { threadId: codexThreadId },
        resultSchema: ignoredResultSchema,
        timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
      });
      if (session.projectDocsSource !== null) {
        session.needsProjectDocs = true;
      }
    } else {
      const permissions = toCodexPermissionSettings({
        additionalWorkspaceWriteRoots: decoded.additionalWorkspaceWriteRoots,
        gitWritableRoots: session.gitWritableRoots,
        options: decoded.sessionOptions,
      });
      const collaborationMode = resolveCollaborationMode(
        session.collaboration,
        params.options,
      );
      await maybeReloadFailedMcpServers(session, connection);

      const hadPendingProjectDocs = session.needsProjectDocs;
      // Codex skips AGENTS.md in an untrusted folder (codexProjectTrustArgs). Send it as a user-input item on the
      // first turn and after compaction, never in developerInstructions, so untrusted repo text stays at user priority.
      const projectDocs =
        hadPendingProjectDocs && session.projectDocsSource !== null
          ? readCodexProjectDocs({
              cwd: session.construction.cwd,
              ...session.projectDocsSource,
            })
          : "";
      const userInput = toCodexUserInput(
        collaborationMode?.mode === "plan"
          ? removeCommandMentionsFromPromptInput(input, PLAN_COMMAND)
          : input,
      );

      // Clear tracked mode before turn/start since even a failed call may switch it.
      if (collaborationMode) session.collaboration.mode = null;
      const reply = await connection.request({
        method: "turn/start",
        params: {
          threadId: codexThreadId,
          input: projectDocs
            ? [{ type: "text", text: projectDocs, text_elements: [] }, ...userInput]
            : userInput,
          approvalPolicy: permissions.approvalPolicy,
          approvalsReviewer: permissions.approvalsReviewer,
          sandboxPolicy: permissions.sandboxPolicy,
          model: decoded.sessionOptions.model ?? undefined,
          serviceTier: toCodexServiceTier(decoded.sessionOptions.serviceTier),
          ...(collaborationMode ? { collaborationMode } : {}),
        },
        resultSchema: turnStartReplySchema,
        timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
      });
      if (hadPendingProjectDocs) session.needsProjectDocs = false;
      if (collaborationMode) {
        session.collaboration.mode = collaborationMode.mode;
      }
      startedTurnId = reply.turn?.id ?? null;
    }

    state.io.sendResult(id, { threadId: params.threadId });
    if (startedTurnId === null) {
      scheduleZeroWorkTurnSettlement(
        state,
        session,
        params.clientRequestId,
        prepared,
      );
    }
  } catch (err) {
    prepared?.rollback();
    state.io.sendError(
      id,
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function handleSteerRejection(
  state: CodexBridgeState,
  session: CodexBridgeSession,
  id: string | number,
  expectedTurnId: string,
  error: unknown,
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  const stopSignal = session.stopRequested.signal;

  if (NON_STEERABLE_TURN_RE.test(message)) {
    const settled = await waitForTurnSettlement(
      session,
      expectedTurnId,
      NON_STEERABLE_SETTLE_TIMEOUT_MS,
      stopSignal,
    );
    if (settled && !stopSignal.aborted && !session.closing) {
      state.io.sendError(id, BRIDGE_JSON_RPC_ERRORS.NO_ACTIVE_TURN, message, {
        recovery: { kind: "staleTurn", message, retryable: false },
      });
      return;
    }
    rejectWithCodexError(state, id, error);
    return;
  }

  if (!NO_ACTIVE_TURN_RE.test(message)) {
    rejectWithCodexError(state, id, error);
    return;
  }

  // Turn ended before Codex sent turn/completed (#986); Stop ends it interrupted (#104).
  const settled = await waitForTurnSettlement(
    session,
    expectedTurnId,
    INTERRUPT_SETTLE_TIMEOUT_MS,
    stopSignal,
  );
  if (!settled && !session.closing) {
    const ended = "Codex ended this turn without reporting its result";
    sendThreadDeltas(
      state,
      session,
      stopSignal.aborted
        ? [
            {
              kind: "turn.boundary",
              providerTurnId: expectedTurnId,
              status: "interrupted",
            },
          ]
        : [
            {
              kind: "provider.error",
              message: ended,
              detail:
                "Its work may be incomplete. New messages start a new turn.",
              willRetry: false,
              providerTurnId: expectedTurnId,
            },
            {
              kind: "turn.boundary",
              providerTurnId: expectedTurnId,
              status: "failed",
              error: { message: ended },
            },
          ],
    );
  }

  if (stopSignal.aborted) {
    rejectWithCodexError(state, id, error);
    return;
  }
  state.io.sendError(id, BRIDGE_JSON_RPC_ERRORS.NO_ACTIVE_TURN, message, {
    recovery: { kind: "staleTurn", message, retryable: false },
  });
}

export async function handleTurnSteer(
  state: CodexBridgeState,
  id: string | number,
  params: TurnSteerParams,
): Promise<void> {
  const session = state.sessions.get(params.threadId);
  if (
    !session ||
    session.closing ||
    session.connection === null ||
    session.connection.exited ||
    session.codexThreadId === null
  ) {
    state.io.sendError(
      id,
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      `No active codex session for thread "${params.threadId}"`,
    );
    return;
  }

  if (
    params.options.promptMode === "plan" &&
    session.collaboration.mode !== "plan"
  ) {
    state.io.sendError(
      id,
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      PLAN_STEER_REJECT_MESSAGE,
      { reason: "steer_mode_rejected" },
    );
    return;
  }

  try {
    await session.connection.request({
      method: "turn/steer",
      params: {
        threadId: session.codexThreadId,
        expectedTurnId: params.expectedTurnId,
        input: toCodexUserInput(params.input),
      },
      resultSchema: ignoredResultSchema,
      timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
    });
    sendThreadDeltas(state, session, [
      {
        kind: "input.accepted",
        clientRequestId: params.clientRequestId,
        providerTurnId: params.expectedTurnId,
      },
    ]);
    state.io.sendResult(id, { threadId: params.threadId });
  } catch (err) {
    await handleSteerRejection(state, session, id, params.expectedTurnId, err);
  }
}

async function pauseActiveGoalBeforeStop(
  connection: CodexAppServerConnection,
  codexThreadId: string,
): Promise<void> {
  try {
    const { goal } = await connection.request({
      method: "thread/goal/get",
      params: { threadId: codexThreadId },
      resultSchema: goalGetReplySchema,
      timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
    });
    if (goal?.status !== "active") return;
    await connection.request({
      method: "thread/goal/set",
      params: { threadId: codexThreadId, status: "paused", origin: "user" },
      resultSchema: ignoredResultSchema,
      timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
    });
  } catch (err) {
    process.stderr.write(
      `could not pause the Goal before Stop: ${String(err)}\n`,
    );
  }
}

export async function handleThreadStop(
  state: CodexBridgeState,
  id: string | number,
  params: ThreadStopParams,
): Promise<void> {
  const session = state.sessions.get(params.threadId);

  if (params.intent === "release") {
    if (session) await releaseSession(state, session);
    state.io.sendResult(id, { ok: true });
    return;
  }

  if (
    !session ||
    session.closing ||
    session.connection === null ||
    session.connection.exited ||
    session.codexThreadId === null ||
    params.activeTurnId === null
  ) {
    // Goal 2: clear any pending stopRequested abort when Stop finishes without releasing.
    resetStopSignal(session);
    state.io.sendResult(id, { ok: true });
    return;
  }

  try {
    await pauseActiveGoalBeforeStop(session.connection, session.codexThreadId);
    await session.connection.request({
      method: "turn/interrupt",
      params: { threadId: session.codexThreadId, turnId: params.activeTurnId },
      resultSchema: ignoredResultSchema,
      timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
    });
  } catch (err) {
    // Goal 2: session stays alive after a failed interrupt, so never leave stopRequested aborted.
    resetStopSignal(session);
    state.io.sendError(
      id,
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      err instanceof Error ? err.message : String(err),
    );
    return;
  }

  const settled = await waitForTurnSettlement(
    session,
    params.activeTurnId,
    INTERRUPT_SETTLE_TIMEOUT_MS,
  );
  if (!settled) {
    sendThreadDeltas(state, session, [
      {
        kind: "turn.boundary",
        providerTurnId: params.activeTurnId,
        status: "interrupted",
      },
    ]);
  }

  await leavePooledThreads(session, false);
  const closedSubAgents = session.translator.clearExitedChildThreadState({
    providerThreadId: session.codexThreadId,
  });
  sendThreadDeltas(state, session, closedSubAgents);

  if (
    params.keepSession === true &&
    settled &&
    closedSubAgents.length === 0 &&
    session.connection !== null &&
    !session.connection.exited
  ) {
    endShownExecs(state, session, "stopped", "Stop ended the command.");
    if (
      await endBackgroundTerminals(session.connection, session.codexThreadId)
    ) {
      resetStopSignal(session);
      state.io.sendResult(id, { ok: true, sessionKept: true });
      return;
    }
  }

  await releaseSession(state, session);
  state.io.sendResult(id, { ok: true });
}

export async function handleThreadGoal(
  state: CodexBridgeState,
  request: Extract<
    CodexBridgeCommand,
    { method: "thread/goal/clear" | "thread/goal/set" }
  > & { id: string | number },
): Promise<void> {
  const { threadId, providerThreadId } = request.params;
  try {
    const result = await withChildForThread(state, threadId, (connection) =>
      request.method === "thread/goal/clear"
        ? connection.request({
            method: "thread/goal/clear",
            params: { threadId: providerThreadId, origin: "user" },
            resultSchema: goalClearReplySchema,
            timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
          })
        : connection
            .request({
              method: "thread/goal/set",
              params: {
                threadId: providerThreadId,
                origin: "user",
                ...(request.params.status
                  ? { status: request.params.status }
                  : {}),
                ...(request.params.objective
                  ? { objective: request.params.objective }
                  : {}),
              },
              resultSchema: ignoredResultSchema,
              timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
            })
            .then(() => ({})),
    );
    state.io.sendResult(
      request.id,
      "cleared" in result ? { cleared: result.cleared } : {},
    );
  } catch (err) {
    rejectWithCodexError(state, request.id, err);
  }
}
