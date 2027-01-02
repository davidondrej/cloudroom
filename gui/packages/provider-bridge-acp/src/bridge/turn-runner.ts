import type { PromptInput } from "@cloudroom/domain";
import { mimeTypeFromExtension } from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { z } from "zod";
import { ANTIGRAVITY_VERIFY_NOTICE } from "../antigravity.js";
import {
  ACP_COMPACTION_COMPLETED_METHOD,
  ACP_COMPACTION_STARTED_METHOD,
  ACP_TURN_COMPLETED_METHOD,
  ACP_TURN_STARTED_METHOD,
  ACP_UPDATE_METHOD,
} from "../bridge-protocol.js";
import {
  acpPromptResultSchemaFor,
  compactionOutcomeForEndTurn,
  type AcpDialect,
} from "../dialect.js";
import {
  acpAgentMessageChunkUpdateSchema,
  acpSessionNotificationParamsSchema,
  acpStopReasonSchema,
  acpUsageUpdateSchema,
  extractAcpContentText,
  type AcpContentBlock,
} from "../wire.js";
import {
  AcpAgentExitedError,
  AcpAgentResponseError,
  agentErrorHttpStatus,
} from "./agent-connection.js";
import {
  emitContextEstimate,
  emitForSession,
  emitLimitReset,
  emitPromptUsage,
  emitSessionError,
  isCompleteLimitNotice,
  matchLimitNoticePrefix,
  releaseHeldUpdates,
  startsWithCommand,
  type AcpBridgeRequestId,
  type AcpPendingTurnInput,
  type AcpThreadSession,
  type BridgeIoPort,
} from "./bridge-types.js";
import { cancelPendingPermissions } from "./client-requests.js";
import type { SessionRegistry } from "./session-registry.js";

export const SESSION_BUSY_ATTEMPTS = 4;
export const SESSION_BUSY_RETRY_MS = 500;

/** Agent wording for a session dropped on a live process (#889). */
const LOST_SESSION_PATTERN =
  /^(?:Internal error: )?Session (?:\S+ )?not found/i;
/** OpenCode v1/v2 compaction-overflow errors where resending always fails (#2780). */
const OPENCODE_COMPACTION_LIMIT_PATTERN =
  /^(?:Internal error: )?(?:The compaction request cannot be reduced further without losing the latest exchange or checkpoint|Conversation history too large to compact - exceeds model context limit|Session too large to compact - context exceeds model limit even after stripping media)(?::|$)/;
/** Google 401 mid-turn token rejection where the next prompt usually succeeds (#2383). */
const ANTIGRAVITY_TOKEN_REJECTED_HINT =
  'Antigravity rejected its sign-in token during this turn. Send "continue" once; if it fails again, sign in to Antigravity again.';
const COMPACTION_LIMIT_HINT =
  "This chat is too long for the agent to compact, so resending fails the same way. The chat is kept: start a new thread to continue (a child's parent can start a replacement child). ";
/** Overflow before the first reply means starting prompt + message exceed context (#3107). */
const FIRST_REPLY_CONTEXT_HINT =
  "The agent's starting prompt and your message don't fit in the model's context window. Start a new thread with a shorter message, raise the model's context size (e.g. your local server's context length, and OpenCode's limit.context to match), or choose a model with a larger window. ";

const TURN_OUTPUT_UPDATES: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
]);

export interface TurnRunnerDeps {
  readonly io: BridgeIoPort;
  readonly registry: SessionRegistry;
}

function isAntigravityTokenRejected(message: string): boolean {
  return (
    message.split("(code ").length === 2 &&
    message
      .split("UNAUTHENTICATED (code 401):")[1]
      ?.includes("Expected OAuth 2 access token") === true
  );
}

/** Pure prompt builder: never mutates `session.pendingInstructions`. */
export function buildPromptContentBlocks(
  input: readonly PromptInput[],
  options: {
    supportsImageInput: boolean;
    instructions: string | undefined;
  },
): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = [];
  const instructionBlock: AcpContentBlock | null = options.instructions
    ? {
        type: "text",
        text: `<system_instructions>\n${options.instructions}\n</system_instructions>`,
      }
    : null;

  // Slash commands must lead the prompt so agents recognize them; place instructions after.
  const isCommand = startsWithCommand(input);
  if (instructionBlock && !isCommand) {
    blocks.push(instructionBlock);
  }

  for (const item of input) {
    switch (item.type) {
      case "text":
        blocks.push({ type: "text", text: item.text });
        break;
      case "image":
        blocks.push({ type: "text", text: `[image attachment: ${item.url}]` });
        break;
      case "localImage": {
        if (!options.supportsImageInput) {
          blocks.push({
            type: "text",
            text: `[image attachment on disk: ${item.path}]`,
          });
          break;
        }
        try {
          const bytes = readFileSync(item.path);
          const header = bytes.toString("latin1", 0, 12);
          let mimeType = mimeTypeFromExtension(item.path);
          if (header.startsWith("\x89PNG\r\n\x1a\n")) mimeType = "image/png";
          else if (header.startsWith("\xff\xd8\xff")) mimeType = "image/jpeg";
          else if (header.startsWith("GIF87a") || header.startsWith("GIF89a"))
            mimeType = "image/gif";
          else if (header.startsWith("RIFF") && header.slice(8) === "WEBP")
            mimeType = "image/webp";
          blocks.push({
            type: "image",
            data: bytes.toString("base64"),
            mimeType,
          });
        } catch (error) {
          blocks.push({
            type: "text",
            text: `[unreadable image attachment: ${item.path} (${
              error instanceof Error ? error.message : String(error)
            })]`,
          });
        }
        break;
      }
      case "localFile":
        blocks.push({
          type: "resource_link",
          uri: `file://${item.path}`,
          name: item.name ?? basename(item.path),
        });
        break;
    }
  }

  if (instructionBlock && isCommand) {
    blocks.push(instructionBlock);
  }
  return blocks;
}

function claimInputRequestId(
  pending: AcpPendingTurnInput,
): AcpBridgeRequestId | null {
  const id = pending.requestId;
  pending.requestId = null;
  return id;
}

export function acceptTurnInput(
  io: BridgeIoPort,
  session: AcpThreadSession,
  pending: AcpPendingTurnInput,
): void {
  io.sendThreadDeltas(session.threadId, [
    { kind: "input.accepted", clientRequestId: pending.clientRequestId },
  ]);
  const requestId = claimInputRequestId(pending);
  if (requestId !== null) {
    io.sendResult(requestId, { threadId: session.threadId });
  }
}

export function dropTurnInput(
  io: BridgeIoPort,
  pending: AcpPendingTurnInput,
  reason: string,
): void {
  const requestId = claimInputRequestId(pending);
  if (requestId !== null) {
    io.sendError(requestId, -32000, reason);
  }
}

export function dropQueuedTurnInputs(
  io: BridgeIoPort,
  session: AcpThreadSession,
  reason: string,
): void {
  for (const pending of session.queuedInputs.splice(0)) {
    dropTurnInput(io, pending, reason);
  }
}

export function endWake(session: AcpThreadSession): void {
  if (!session.wake.active) return;
  session.wake.end();
  cancelPendingPermissions(session);
}

export function finishTurn(
  deps: TurnRunnerDeps,
  session: AcpThreadSession,
  stopReason: z.infer<typeof acpStopReasonSchema>,
): void {
  if (session.activePromptKind !== "turn") return;
  endWake(session);
  for (const controller of session.pendingToolCalls) controller.abort();
  session.activePromptKind = null;
  deps.registry.setPromptPhase(session.threadId, session.generation, "idle");
  dropQueuedTurnInputs(
    deps.io,
    session,
    "ACP turn ended before the steer was sent",
  );
  session.promptRequestPending = false;
  session.cancelRequested = false;
  emitContextEstimate(deps.io, session);
  emitForSession(deps.io, session, ACP_TURN_COMPLETED_METHOD, {
    threadId: session.threadId,
    stopReason,
  });
}

export function finishCompaction(
  deps: TurnRunnerDeps,
  session: AcpThreadSession,
  outcome: Record<string, unknown>,
): void {
  if (session.activePromptKind !== "compaction") return;
  if (outcome["status"] === "completed") {
    session.contextEstimate?.reset();
    emitContextEstimate(deps.io, session);
  }
  emitForSession(deps.io, session, ACP_COMPACTION_COMPLETED_METHOD, {
    threadId: session.threadId,
    ...outcome,
  });
  session.activePromptKind = null;
  session.turnSettled = undefined;
  deps.registry.setPromptPhase(session.threadId, session.generation, "idle");
}

export function settleInterruptedPrompt(
  deps: TurnRunnerDeps,
  session: AcpThreadSession,
): void {
  if (session.activePromptKind === "turn") {
    finishTurn(deps, session, "cancelled");
  } else if (session.activePromptKind === "compaction") {
    finishCompaction(deps, session, { status: "interrupted" });
  }
}

/** Close background commands when the agent stops so rows do not stay running forever (#4194). */
export function sendEndedBackgroundCommands(
  io: BridgeIoPort,
  session: AcpThreadSession,
): void {
  io.sendThreadDeltas(
    session.threadId,
    session.translator.closeBackgroundCommands(session.threadId, "stopped"),
  );
}

export function requestSteerCancel(session: AcpThreadSession): void {
  if (
    session.dialect.steerWaits === true ||
    session.stopping ||
    session.cancelRequested ||
    !session.promptRequestPending ||
    session.connection.exited
  ) {
    return;
  }
  // Wait for first output before cancelling so agents like Kimi do not wedge (#3843).
  if (
    session.dialect.steerCancelWaitsForOutput === true &&
    !session.turnOutput
  ) {
    session.steerCancelWaiting = true;
    return;
  }
  session.cancelRequested = true;
  cancelPendingPermissions(session);
  session.connection.notify("session/cancel", {
    sessionId: session.providerThreadId,
  });
}

/**
 * Why no prompt may reach the agent now: outside Full access, it would first run the folder's own code with no
 * approval card. Checked before every `session/prompt`, since the agent reads those files at each prompt.
 */
function promptRefusal(session: AcpThreadSession): string | undefined {
  return session.policy.permissionMode === "full"
    ? undefined
    : session.manualRestoreError ?? session.dialect.manualPromptError?.(session.cwd);
}

export function joinSteer(
  io: BridgeIoPort,
  session: AcpThreadSession,
  steerMeta: string,
  pending: AcpPendingTurnInput,
): void {
  if (promptRefusal(session) !== undefined) {
    // The prompt loop refuses it after the running prompt, where the user sees why.
    session.queuedInputs.push(pending);
    return;
  }
  // Joined steers arrive mid-turn and must never re-send session instructions.
  const prompt = buildPromptContentBlocks(pending.input, {
    supportsImageInput: session.supportsImageInput,
    instructions: undefined,
  });
  session.contextEstimate?.addPrompt(prompt);
  session.joinedSteers.push(
    session.connection
      .request({
        method: "session/prompt",
        params: {
          sessionId: session.providerThreadId,
          prompt,
          _meta: { [steerMeta]: { steer: true } },
        },
        resultSchema: acpPromptResultSchemaFor(session.dialect),
      })
      .then(
        (result) => {
          emitPromptUsage(io, session, result);
          return result.stopReason;
        },
        (error: unknown) => {
          console.error("ACP steer failed:", error);
          return undefined;
        },
      ),
  );
  acceptTurnInput(io, session, pending);
}

function shouldRetryBusyPrompt(
  session: AcpThreadSession,
  error: unknown,
  attempt: number,
  hasHeldNotice: boolean,
): boolean {
  return (
    session.dialect.retryBusyPrompt === true &&
    !session.stopping &&
    !session.connection.exited &&
    !session.cancelRequested &&
    !session.turnOutput &&
    !hasHeldNotice &&
    attempt < SESSION_BUSY_ATTEMPTS - 1 &&
    error instanceof AcpAgentResponseError &&
    session.dialect.isBusySession?.(error.message) === true
  );
}

function classifySessionLoss(
  session: AcpThreadSession,
  error: unknown,
): { message: string; data: unknown } {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof AcpAgentResponseError ? error.code : undefined;
  const data = error instanceof AcpAgentResponseError ? error.data : undefined;

  // Cursor keeps failing on WritableIterable until restarted (#890).
  session.providerStreamClosed =
    session.supportsLoadSession &&
    code === -32603 &&
    message === "Internal error: WritableIterable is closed";

  const id = session.providerThreadId;
  const dataNamesSession =
    typeof data === "object" &&
    data !== null &&
    (("sessionId" in data && data.sessionId === id) ||
      ("uri" in data && data.uri === id));

  // Live agent lost this session (#889); require session id match so -32002 missing-file errors do not trip it.
  session.sessionLost =
    error instanceof AcpAgentResponseError &&
    (LOST_SESSION_PATTERN.test(message) ||
      /not found: (.*)$/i.exec(message)?.[1] === id ||
      (/not found/i.test(message) && dataNamesSession));

  return { message, data };
}

function formatPromptFailureMessage(
  session: AcpThreadSession,
  message: string,
  dialectFailure: string | undefined,
): string {
  if (session.providerStreamClosed) {
    return `${message}. The agent lost its connection; your next message restarts it and reloads this conversation.`;
  }
  if (session.sessionLost) {
    return `${message}. The agent lost this session; your next message restarts it.`;
  }
  if (
    session.dialect.id === "opencode" &&
    OPENCODE_COMPACTION_LIMIT_PATTERN.test(message)
  ) {
    const prefix = session.replied
      ? COMPACTION_LIMIT_HINT
      : FIRST_REPLY_CONTEXT_HINT;
    return `${prefix}${message}`;
  }
  if (
    session.dialect.id === "antigravity" &&
    isAntigravityTokenRejected(message)
  ) {
    return `${message} ${ANTIGRAVITY_TOKEN_REJECTED_HINT}`;
  }
  return (
    dialectFailure ??
    session.dialect.formatTurnError?.(message, session.lastAgentMessageText) ??
    message
  );
}

function takeNextQueuedBatch(
  queued: AcpPendingTurnInput[],
): AcpPendingTurnInput[] {
  const commandIndex = queued.findIndex((item) =>
    startsWithCommand(item.input),
  );
  const count =
    commandIndex === 0 ? 1 : commandIndex < 0 ? queued.length : commandIndex;
  return queued.splice(0, count);
}

export function runPrompts(
  deps: TurnRunnerDeps,
  session: AcpThreadSession,
  firstInput: AcpPendingTurnInput,
): void {
  const { io, registry } = deps;
  session.turnSettled = (async () => {
    let pending = [firstInput];
    let retriedVerifyBatch: AcpPendingTurnInput[] | null = null;
    let busyAttempts = 0;

    for (;;) {
      if (session.stopping) {
        for (const item of pending) {
          dropTurnInput(io, item, "ACP session is stopping");
        }
        finishTurn(deps, session, "cancelled");
        return;
      }

      session.cancelRequested = false;
      session.steerCancelWaiting = false;
      session.promptErrorEmitted = false;
      // Reset per-prompt output so follow-up steers never borrow an earlier reply's output (#1721).
      session.turnOutput = false;
      // Typed wide so control-flow analysis preserves async mutation by session/update chunks.
      session.heldReply = null as AcpThreadSession["heldReply"];
      session.lastAgentMessageText = "";

      let stopReason: z.infer<typeof acpStopReasonSchema>;
      const instructionsForPrompt = session.pendingInstructions;
      const isInitialSend =
        busyAttempts === 0 && retriedVerifyBatch !== pending;

      const refusal = promptRefusal(session);
      try {
        if (refusal !== undefined) throw new Error(refusal);
        session.promptRequestPending = true;
        const prompt = buildPromptContentBlocks(
          pending.flatMap((item) => item.input),
          {
            supportsImageInput: session.supportsImageInput,
            instructions: instructionsForPrompt,
          },
        );
        if (isInitialSend) {
          session.contextEstimate?.addPrompt(prompt);
        }

        const promptPromise = session.connection.request({
          method: "session/prompt",
          params: { sessionId: session.providerThreadId, prompt },
          resultSchema: acpPromptResultSchemaFor(session.dialect),
        });
        if (session.connection.exited) {
          await promptPromise;
        }
        if (isInitialSend) {
          for (const item of pending) acceptTurnInput(io, session, item);
        }

        const result = await promptPromise;
        emitPromptUsage(io, session, result);
        session.wake.promptEnded();
        if (session.dialect.lateTextMs !== undefined) {
          await new Promise((resolve) =>
            setTimeout(resolve, session.dialect.lateTextMs),
          );
        }
        stopReason = result.stopReason;
        for (
          let joined = session.joinedSteers.shift();
          joined !== undefined;
          joined = session.joinedSteers.shift()
        ) {
          stopReason = (await joined) ?? stopReason;
        }
      } catch (error) {
        const held = session.heldReply;
        // Typed wide so control-flow analysis preserves async mutation by session/update chunks.
        session.heldReply = null as AcpThreadSession["heldReply"];
        const heldNotice = held && held !== "decided" ? held : null;

        if (
          shouldRetryBusyPrompt(
            session,
            error,
            busyAttempts,
            heldNotice !== null,
          )
        ) {
          // Keep `pendingInstructions` intact so the busy retry includes `<system_instructions>`.
          session.promptRequestPending = false;
          busyAttempts += 1;
          await new Promise((resolve) =>
            setTimeout(resolve, SESSION_BUSY_RETRY_MS),
          );
          if (session.connection.exited && !session.stopping) {
            dropQueuedTurnInputs(
              io,
              session,
              "ACP agent exited before the steer was sent",
            );
            return;
          }
          continue;
        }

        // Only consume instructions on failure if the agent already began answering this prompt.
        if (session.turnOutput && instructionsForPrompt !== undefined) {
          session.pendingInstructions = undefined;
        }

        const dialectFailure =
          !session.stopping &&
          !session.cancelRequested &&
          error instanceof AcpAgentResponseError
            ? session.dialect.failureNotice?.(heldNotice?.text ?? "", {
                code: error.code,
                message: error.message,
                httpStatus: agentErrorHttpStatus(error.data),
              })
            : undefined;
        if (!dialectFailure && heldNotice) {
          releaseHeldUpdates(io, session, heldNotice.updates);
        }

        if (session.stopping || session.connection.exited) {
          session.wake.disarm();
        } else {
          session.wake.promptEnded();
        }
        session.promptRequestPending = false;
        for (const item of pending) {
          dropTurnInput(io, item, refusal ?? "ACP turn failed before the prompt was sent");
        }
        dropQueuedTurnInputs(
          io,
          session,
          refusal ?? "ACP turn failed before the steer was sent",
        );
        session.cancelRequested = false;

        if (session.stopping) {
          finishTurn(deps, session, "cancelled");
          return;
        }
        if (error instanceof AcpAgentExitedError && session.exitReportPending) {
          return;
        }
        if (!(error instanceof AcpAgentExitedError)) {
          const { message, data } = classifySessionLoss(session, error);
          const formatted = formatPromptFailureMessage(
            session,
            message,
            dialectFailure,
          );
          emitSessionError(io, session, formatted, agentErrorHttpStatus(data));
          session.promptErrorEmitted = true;
        }
        session.activePromptKind = null;
        registry.setPromptPhase(session.threadId, session.generation, "idle");
        return;
      }

      session.promptRequestPending = false;

      const held = session.heldReply;
      // Typed wide so control-flow analysis preserves async mutation by session/update chunks.
      session.heldReply = null as AcpThreadSession["heldReply"];
      if (held !== null && held !== "decided") {
        const notice = matchLimitNoticePrefix(session.dialect, held.text);
        if (
          stopReason === "end_turn" &&
          !session.stopping &&
          notice !== null &&
          isCompleteLimitNotice(session.dialect, notice)
        ) {
          if (
            notice.trim() === ANTIGRAVITY_VERIFY_NOTICE &&
            retriedVerifyBatch !== pending &&
            !session.cancelRequested
          ) {
            // Keep `pendingInstructions` intact for the single Antigravity verify retry (#4829).
            retriedVerifyBatch = pending;
            continue;
          }
          if (instructionsForPrompt !== undefined) {
            session.pendingInstructions = undefined;
          }
          dropQueuedTurnInputs(
            io,
            session,
            "ACP turn ended at the plan's limit",
          );
          const customError = session.dialect.noticeError?.(notice, {
            pid: session.connection.pid,
            home: session.env.HOME,
          });
          if (customError === undefined) {
            emitLimitReset(io, session, notice);
          }
          emitSessionError(
            io,
            session,
            customError ?? notice.trim(),
            customError === undefined ? 429 : undefined,
          );
          session.activePromptKind = null;
          registry.setPromptPhase(session.threadId, session.generation, "idle");
          return;
        }
        releaseHeldUpdates(io, session, held.updates);
      }

      // Prompt was accepted by the agent; consume session instructions now.
      if (instructionsForPrompt !== undefined) {
        session.pendingInstructions = undefined;
      }

      const endTurnError =
        stopReason === "end_turn" && !session.stopping
          ? session.dialect.endTurnError?.(session.lastAgentMessageText)
          : undefined;
      if (endTurnError !== undefined) {
        dropQueuedTurnInputs(
          io,
          session,
          "ACP turn ended with an executor error",
        );
        emitSessionError(io, session, endTurnError);
        session.activePromptKind = null;
        registry.setPromptPhase(session.threadId, session.generation, "idle");
        return;
      }

      if (!session.stopping && session.queuedInputs.length > 0) {
        pending = takeNextQueuedBatch(session.queuedInputs);
        busyAttempts = 0;
        continue;
      }

      if (session.stopping && stopReason === "end_turn") stopReason = "cancelled";
      const emptyTurnError = session.dialect.emptyTurnError;
      if (
        stopReason === "end_turn" &&
        !session.turnOutput &&
        emptyTurnError !== undefined
      ) {
        dropQueuedTurnInputs(
          io,
          session,
          "ACP turn ended before the steer was sent",
        );
        emitSessionError(io, session, emptyTurnError);
        session.activePromptKind = null;
        registry.setPromptPhase(session.threadId, session.generation, "idle");
        return;
      }

      finishTurn(deps, session, stopReason);
      return;
    }
  })();
}

export function runTurn(
  deps: TurnRunnerDeps,
  session: AcpThreadSession,
  firstInput: AcpPendingTurnInput,
): void {
  session.activePromptKind = "turn";
  deps.registry.setPromptPhase(session.threadId, session.generation, "turn");
  emitForSession(deps.io, session, ACP_TURN_STARTED_METHOD, {
    threadId: session.threadId,
  });
  runPrompts(deps, session, firstInput);
}

export function startCompaction(
  deps: TurnRunnerDeps,
  session: AcpThreadSession,
  pending: AcpPendingTurnInput,
): void {
  const { io, registry } = deps;
  session.activePromptKind = "compaction";
  registry.setPromptPhase(session.threadId, session.generation, "compaction");
  session.promptErrorEmitted = false;
  session.compactionAgentMessage = "";
  emitForSession(io, session, ACP_COMPACTION_STARTED_METHOD, {
    threadId: session.threadId,
  });

  const refusal = promptRefusal(session);
  const promptPromise =
    refusal !== undefined
      ? Promise.reject(new Error(refusal))
      : session.connection.request({
          method: "session/prompt",
          params: {
            sessionId: session.providerThreadId,
            prompt: [{ type: "text", text: "/compact" }],
          },
          resultSchema: acpPromptResultSchemaFor(session.dialect),
        });
  acceptTurnInput(io, session, pending);

  session.turnSettled = promptPromise
    .then((result) => {
      emitPromptUsage(io, session, result);
      const outcome =
        result.stopReason === "end_turn"
          ? compactionOutcomeForEndTurn(
              session.dialect,
              session.compactionAgentMessage,
            )
          : result.stopReason === "cancelled"
            ? { status: "interrupted" }
            : {
                status: "failed",
                error: `Agent stopped compaction: ${result.stopReason}`,
              };
      finishCompaction(deps, session, outcome);
    })
    .catch((error: unknown) => {
      finishCompaction(
        deps,
        session,
        session.stopping
          ? { status: "interrupted" }
          : {
              status: "failed",
              error: error instanceof Error ? error.message : String(error),
            },
      );
    });
}

export async function retryWhileSessionBusy<T>(
  dialect: AcpDialect,
  operation: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (
        attempt >= SESSION_BUSY_ATTEMPTS ||
        !(error instanceof AcpAgentResponseError) ||
        dialect.isBusySession?.(error.message) !== true
      ) {
        throw error;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, SESSION_BUSY_RETRY_MS),
      );
    }
  }
}

export function handleAgentNotification(
  deps: TurnRunnerDeps,
  session: AcpThreadSession,
  method: string,
  params: unknown,
): void {
  if (method !== "session/update" || session.stopping) return;
  const parsed = acpSessionNotificationParamsSchema.safeParse(params);
  if (!parsed.success) return;

  const { sessionId, update } = parsed.data;
  if (session.loading) {
    if (sessionId === session.loadingSessionId) {
      session.contextEstimate?.addUpdate(update);
      if (TURN_OUTPUT_UPDATES.has(update.sessionUpdate)) {
        session.replied = true;
      }
      if (update.sessionUpdate === "usage_update") {
        const usage = acpUsageUpdateSchema.safeParse(update);
        if (usage.success) {
          session.pendingLoadUsageUpdate = usage.data;
        }
      }
    }
    return;
  }

  const payload = { threadId: session.threadId, update };
  if (session.providerThreadId === "") {
    session.deferStartEmit?.(ACP_UPDATE_METHOD, payload, sessionId);
    return;
  }
  if (sessionId !== session.providerThreadId) return;

  session.contextEstimate?.addUpdate(update);
  if (update.sessionUpdate === "usage_update") {
    const usage = acpUsageUpdateSchema.safeParse(update);
    if (usage.success) {
      session.lastExactContextWindow = usage.data.size;
    }
  }

  session.wake.note(update);

  if (TURN_OUTPUT_UPDATES.has(update.sessionUpdate)) {
    session.turnOutput = true;
    session.replied = true;
    if (session.steerCancelWaiting) {
      session.steerCancelWaiting = false;
      requestSteerCancel(session);
    }
  }

  if (session.activePromptKind === "turn" && session.promptRequestPending) {
    if (update.sessionUpdate === "agent_message_chunk") {
      const chunk = acpAgentMessageChunkUpdateSchema.safeParse(update);
      if (chunk.success) {
        session.lastAgentMessageText +=
          extractAcpContentText(chunk.data.content) ?? "";
      }
    } else if (TURN_OUTPUT_UPDATES.has(update.sessionUpdate)) {
      session.lastAgentMessageText = "";
    }
  }

  // Hold potential notice chunks until the prompt settles so failure notices render once.
  if (
    session.activePromptKind === "turn" &&
    session.promptRequestPending &&
    (session.dialect.limitNotices || session.dialect.failureNotice) &&
    session.heldReply !== "decided" &&
    TURN_OUTPUT_UPDATES.has(update.sessionUpdate)
  ) {
    const chunk = acpAgentMessageChunkUpdateSchema.safeParse(update);
    const text = chunk.success
      ? extractAcpContentText(chunk.data.content)
      : undefined;
    const currentHeld = session.heldReply ?? { text: "", updates: [] };
    const candidate = currentHeld.text + (text ?? "");
    const mayBeNotice =
      text !== undefined &&
      (matchLimitNoticePrefix(session.dialect, candidate) !== null ||
        (candidate.length <= 4096 &&
          session.dialect.failureNotice?.(candidate) !== undefined));
    if (mayBeNotice) {
      session.heldReply = {
        text: candidate,
        updates: [...currentHeld.updates, update],
      };
      return;
    }
    session.heldReply = "decided";
    releaseHeldUpdates(deps.io, session, currentHeld.updates);
  }

  if (session.activePromptKind === "compaction") {
    const chunk = acpAgentMessageChunkUpdateSchema.safeParse(update);
    if (chunk.success) {
      session.compactionAgentMessage +=
        extractAcpContentText(chunk.data.content) ?? "";
    }
  }

  emitForSession(deps.io, session, ACP_UPDATE_METHOD, payload);
}
