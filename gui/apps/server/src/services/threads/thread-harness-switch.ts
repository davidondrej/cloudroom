import {
  createEventId,
  deleteQueuedThreadMessage,
  findStoredEventRow,
  getEnvironment,
  getLatestCompletedThreadContextClearSequence,
  getLatestStoredThreadEventOfTypes,
  getThread,
  setThreadExecutionOverride,
  threadHasProviderSession,
  updateThread,
  type DbTransaction,
} from "@cloudroom/db";
import {
  HARNESS_SWITCH_CONTINUE_TEXT,
  DSH,
  defuse,
  isStandaloneBuiltinCompactCommand,
  promptInputSchema,
  SOFT_REFUSAL_CODE,
  SOFT_REFUSAL_CONTINUE_TEXT,
  THREAD_HARNESS_SWITCH_OPERATION,
  THREAD_MODEL_SELECTION_OPERATION,
  threadScope,
  type AgentSwitch,
  type NeverStopBridge,
  type PermissionMode,
  type PromptInput,
  type ReasoningLevel,
  type Thread,
  type ThreadEventType,
} from "@cloudroom/domain";
import type {
  RetryTurnRequest,
  RetryTurnResponse,
} from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import {
  cloudExecution,
  cloudroom,
  isCloudThread,
} from "../cloudroom/commands.js";
import { normalizeCloudProvider } from "../cloudroom/events.js";
import { telemetryErrorCode } from "../cloudroom/protocol.js";
import { scrub } from "../cloudroom/setup-telemetry.js";
import { teleportBlocked } from "../cloudroom/store.js";
import { emitPluginMessageCancelled } from "../plugins/plugin-thread-events.js";
import { storeAttachment } from "../projects/attachments.js";
import { resolveDeferredFirstTurnContext } from "./deferred-first-turn-context.js";
import { workedSince } from "./first-message.js";
import { findLatestJournalContextClearSequence } from "./history-timeline.js";
import { withThreadContextClearGuard } from "./thread-context-mutation-guard.js";
import {
  appendThreadEvent,
  appendThreadEventInTransaction,
  getLastProviderThreadId,
  parseStoredTurnRequestEvent,
} from "./thread-events.js";
import { resolveHarnessSwitchOverride } from "./thread-execution-override.js";
import { resolveExistingThreadPermissionMode } from "./thread-execution-plan.js";
import { stopThreadForCurrentState } from "./thread-lifecycle.js";
import { acceptThreadSendRequest } from "./thread-send-request.js";
import { cancelRetriesForExplicitStop, retryFailedTurn } from "./turn-retry.js";
import { loadFailedTurn, retryChain, type FailedTurnRecord } from "./turn-failed.js";
import {
  ANTIGRAVITY_MEDIA_BUDGET_ERROR,
  lastTurnReasoningLevel,
  claudeLostSession,
  lostSession,
  unrunClaudeChain,
  messagesFromRows,
  sessionMayHoldHistory,
  threadMessageRows,
  transcriptMarkdown,
  type ThreadMessage,
} from "./thread-transcript.js";

export interface HarnessSwitch {
  providerId: string;
  model: string;
  reasoningLevel?: ReasoningLevel | null;
}

interface SwitchOptions {
  resend?: boolean;
  /** Set when the thread's chat shows the change. */
  agentSwitch?: AgentSwitch | undefined;
  /** Set when Never Stop bridges or returns this thread. */
  neverStop?: NeverStopBridge | undefined;
  /** The user's own click gives the new agent more access than this thread has. */
  permissionMode?: PermissionMode | undefined;
  /** Runs inside the context-clear guard before mutating, so stale automatic switches abort cleanly. */
  beforeSwitch?: ((thread: Thread) => void) | undefined;
  /** Returns true when a user Stop cancelled an automatic switch mid-flight. */
  isCancelled?: (() => boolean) | undefined;
}

/** What `resend` did. `starting`: sent, but the host hasn't confirmed the turn yet. */
export type HarnessSwitchResend =
  | { delivery: "started" | "starting" | "queued" }
  | { delivery: "failed"; error: string };

// A resend waits for the host to start the new turn, but the whole switch replies
// within 20 s: the Connect relay gives phone and Mac-to-Mac requests 30 s.
const RESEND_REPLY_WITHIN_MS = 20_000;

const HISTORY_FILE = "conversation-history.md";
// The file stays far below the 100 MB attachment limit; the inline tail stays well inside Cloud's 256 KB message limit.
const FILE_CHARS = 4_000_000;
const TAIL_CHARS = 6_000;

/**
 * Moves a thread to another harness or model in place (ADR 0211). Nothing changes if the new harness can't start.
 * The next turn starts a fresh native session that gets the earlier conversation as hidden context.
 * With `resend`, that turn starts right away, and the result says whether it did.
 */
export async function switchThreadHarness(
  deps: LoggedPendingInteractionWorkSessionDeps,
  threadId: string,
  target: HarnessSwitch,
  options: SwitchOptions = {},
): Promise<HarnessSwitchResend | null> {
  const startedAt = Date.now();
  const initial = getThread(deps.db, threadId);
  const execution = initial && isCloudThread(initial) ? cloudExecution(deps, threadId) : "local";
  const fromProvider = initial?.providerId ?? "unknown";
  const replyBy = startedAt + RESEND_REPLY_WITHIN_MS;
  const run: SwitchRun = { cloud: false, switched: false, late: false, step: "validate" };
  const record = (
    outcome: "ok" | "failed",
    info: { step?: string | null; code?: string | null; error?: unknown } = {},
  ) => {
    const ms = Math.max(0, Date.now() - startedAt);
    const message = info.error instanceof Error ? info.error.message : info.error ? String(info.error) : null;
    if (outcome === "ok") {
      deps.logger.info({ threadId, execution, from: fromProvider, to: target.providerId, resend: options.resend === true, ms }, "Thread harness switched");
    } else {
      deps.logger.warn({ threadId, execution, from: fromProvider, to: target.providerId, resend: options.resend === true, step: info.step, code: info.code, ms, err: info.error }, "Thread harness switch failed");
    }
    deps.telemetry.capture({
      name: "harness_switched",
      properties: {
        execution,
        from: fromProvider,
        to: target.providerId,
        resend: options.resend === true,
        outcome,
        in_session: false,
        step: outcome === "failed" ? (info.step ?? null) : null,
        code: outcome === "failed" ? (info.code ?? null) : null,
        ms,
        error_message: outcome === "failed" ? scrub(message) : null,
      },
    });
  };
  const work = switchThenResend(deps, threadId, target, options, replyBy, run);
  let timer: NodeJS.Timeout | undefined;
  try {
    const raced = await Promise.race([
      work,
      new Promise<"late">((resolve) => {
        timer = setTimeout(resolve, replyBy - Date.now(), "late");
      }),
    ]).finally(() => clearTimeout(timer));
    let result: HarnessSwitchResend | null;
    if (raced !== "late") {
      result = raced;
    } else if (run.cloud || (run.switched && !options.resend)) {
      // Cloud's switch can't be cancelled midway, and a finished switch without resend is done.
      result = await work;
    } else {
      const status = run.switched ? getThread(deps.db, threadId)?.status : undefined;
      if (status !== undefined && status !== "idle" && status !== "error") {
        void work.catch(() => {});
        result = { delivery: "starting" };
      } else {
        // Whatever hasn't switched or sent yet now never will, so the answer stays true.
        run.late = true;
        void work.catch(() => {});
        if (!run.switched) throw switchTimeout();
        result = { delivery: "failed", error: "it took too long" };
      }
    }
    if (result?.delivery === "failed") {
      record("failed", { step: "resend", code: "resend_failed", error: result.error });
    } else {
      record("ok");
    }
    return result;
  } catch (error) {
    record("failed", { step: run.step, code: telemetryErrorCode(error), error });
    throw error;
  }
}

/** Once `late`, the reply went out; the work still running must neither switch nor send. */
interface SwitchRun {
  cloud: boolean;
  switched: boolean;
  late: boolean;
  step: string;
}

function switchTimeout(): ApiError {
  return new ApiError(
    504,
    "harness_switch_timeout",
    "The switch took too long, so the thread stays on its current agent. Try again.",
  );
}

async function switchThenResend(
  deps: LoggedPendingInteractionWorkSessionDeps,
  threadId: string,
  target: HarnessSwitch,
  options: SwitchOptions,
  replyBy: number,
  run: SwitchRun,
): Promise<HarnessSwitchResend | null> {
  // A Cloud thread whose start failed resends its own first message on the new agent; a nudge would come after it.
  let restarted = false;
  let softRefusal = false;
  // The user's messages, when no agent did anything with them: there is no history yet, so they go again as they were sent.
  let unanswered: PromptInput[] | null = null;
  const from = await withThreadContextClearGuard(threadId, async () => {
    if (run.late) throw switchTimeout();
    const thread = requireSwitchableThread(deps, threadId);
    options.beforeSwitch?.(thread);
    softRefusal = hasTrailingSoftRefusal(deps.db, threadId);
    run.cloud = isCloudThread(thread);
    if (run.cloud) {
      const providerId = normalizeCloudProvider(
        target.providerId,
        target.model,
      );
      if (providerId) target = { ...target, providerId };
    }
    const unstartedLocalFork =
      !run.cloud &&
      thread.originKind === "fork" &&
      !threadHasProviderSession(deps.db, threadId);
    const switchHistory = () => historyRows(deps, thread, [
      "system/interaction/lifecycle",
      "system/userQuestion/lifecycle",
    ]);
    const readUnanswered = (rows: ReturnType<typeof historyRows>) => {
      // `workedSince` can't see the work of a thread whose events moved to its history file.
      if (options.resend && !softRefusal && !thread.historyMigratedAt && !workedSince(deps.db, thread, 0)) unanswered = userMessages(rows);
    };
    // A Core that switches the conversation itself builds the history (#237): no seed then.
    const prepare = async (
      seeded = true,
      history?: ReturnType<typeof historyRows>,
      permissionMode?: PermissionMode,
    ) => {
      const switched = {
        from: thread.providerId,
        to: target.providerId,
        ...(permissionMode ? { permissionMode } : {}),
      };
      const seed = !seeded || unanswered
        ? []
        : await historySeed(
            deps,
            thread,
            `[Cloudroom] This conversation started with another agent (${thread.providerId}). You are now continuing it as ${target.providerId}.`,
            thread.projectId,
            history ?? switchHistory(),
            softRefusal,
          );
      // An unstarted side chat gets no "Switched from" divider, only the hidden note a model pick writes, which tells
      // its queue that rows saved before it hold the old agent's model (#4018).
      if (unstartedLocalFork && seed.length === 0 && !unanswered) {
        return (tx: DbTransaction) => {
          appendThreadEventInTransaction(tx, {
            threadId,
            environmentId: thread.environmentId,
            type: "system/operation",
            scope: threadScope(),
            data: {
              operation: THREAD_MODEL_SELECTION_OPERATION,
              operationId: createEventId(),
              status: "completed",
              message: `Selected ${target.model} for the next turn.`,
              metadata: switched,
            },
          });
        };
      }
      return (tx: DbTransaction) => {
        appendThreadEventInTransaction(tx, {
          threadId,
          environmentId: thread.environmentId,
          type: "system/operation",
          scope: threadScope(),
          data: {
            operation: THREAD_HARNESS_SWITCH_OPERATION,
            operationId: createEventId(),
            status: "completed",
            message: `Switched from ${thread.providerId} to ${target.providerId} (${target.model}).`,
            metadata: {
              ...switched,
              model: target.model,
              seed,
              // A plan-limit card shows the new agent picking up only after a switch that continues right away.
              resend: options.resend === true,
              ...(options.agentSwitch ? { agentSwitch: options.agentSwitch } : {}),
              ...(options.neverStop ? { neverStop: options.neverStop } : {}),
            },
          },
        });
      };
    };
    if (run.cloud) {
      readUnanswered(switchHistory());
      restarted = await cloudroom(deps).switchHarness(
        thread,
        {
          ...target,
          reasoningLevel: target.reasoningLevel ?? null,
          ...(softRefusal ? { omitLastReply: true } : {}),
          ...(options.neverStop?.firstFailure ? { record: true } : {}),
          ...(options.isCancelled ? { isCancelled: options.isCancelled } : {}),
        },
        prepare,
        (step) => { run.step = step; },
      );
      return thread;
    }
    // Access first, once the target's modes are known: listing its models can start it in the thread's folder.
    await deps.providerRegistry.whenProviderRegistered(target.providerId);
    const permissionMode = resolveExistingThreadPermissionMode(
      deps,
      thread.id,
      { providerId: target.providerId, requested: options.permissionMode },
    );
    run.step = "override";
    const resolveOverride = await resolveHarnessSwitchOverride(
      deps,
      thread,
      target,
    );
    if (run.late) throw switchTimeout();
    run.step = "validate";
    await requireReady(deps, thread, target, permissionMode);
    if (run.late) throw switchTimeout();
    if (options.isCancelled?.()) throw new ApiError(409, "never_stop_stale", "Harness switch cancelled.");
    const environment = thread.environmentId
      ? getEnvironment(deps.db, thread.environmentId)
      : null;
    // Release the old harness's process before the thread points at the new one,
    // even mid-turn: a failed turn can leave the host running one, which refuses the new agent (#856).
    // An unstarted idle fresh side chat never launched a provider process, so it skips the stop round-trip.
    if (!(unstartedLocalFork && thread.status === "idle")) {
      run.step = "stop";
      await stopThreadForCurrentState(deps, thread, environment ?? null, {
        releaseMidTurn: true,
      }).catch((error: unknown) => {
        throw new ApiError(
          error instanceof ApiError ? error.status : 502,
          "harness_switch_stop_failed",
          `Couldn't stop ${thread.providerId}, so the thread stays on it: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
    run.step = "save";
    // Read once the stop has saved the old agent's last reply: one read for the seed and the inherited effort (#2692).
    const history = switchHistory();
    const override = resolveOverride(lastTurnReasoningLevel(history));
    readUnanswered(history);
    const record = await prepare(true, history, permissionMode);
    if (run.late) throw switchTimeout();
    if (options.isCancelled?.()) {
      throw new ApiError(409, "never_stop_stale", "Harness switch cancelled.");
    }
    deps.db.transaction((tx) => {
      updateThread(tx, deps.hub, threadId, { providerId: target.providerId });
      setThreadExecutionOverride(tx, { threadId, ...override, serviceTierOverride: "default" });
      record(tx);
    });
    run.switched = true;
    return thread;
  });
  // A queued retry replays the old harness's model, so it can only fail now.
  cancelRetriesForExplicitStop(deps, threadId, { chosen: false });
  deps.hub.notifyThread(threadId, ["events-appended", "execution-options-changed"], {
    projectId: from.projectId,
  });
  if (!options.resend) return null;
  if (options.isCancelled?.()) return { delivery: "failed", error: "cancelled" };
  if (restarted) return { delivery: "starting" };
  run.step = "resend";
  return resendAfterSwitch(
    deps,
    threadId,
    replyBy,
    () => run.late || options.isCancelled?.() === true,
    softRefusal,
    { input: unanswered, permissionMode: options.permissionMode },
  );
}

/** Everything the user sent so far, files included, for an agent that gets it as it was sent. */
function userMessages(rows: readonly { type: string; data: string }[]): PromptInput[] | null {
  const sent = rows
    .filter(({ type }) => type === "client/turn/requested")
    .map(({ data }) => promptInputSchema.array().parse(JSON.parse(data).input))
    .filter((input) => input.some(({ visibility }) => visibility !== "agent-only"))
    .flat();
  return sent.length > 0 ? sent.map((block) => ({ ...block, visibility: "agent-only" })) : null;
}

/** An agent that can't build its launch options (say Cloudroom Agent, signed out) says why before the current one stops. */
async function requireReady(
  deps: LoggedPendingInteractionWorkSessionDeps,
  thread: Thread,
  target: HarnessSwitch,
  permissionMode: PermissionMode,
): Promise<void> {
  try {
    if (target.providerId === "uncensored") await cloudroom(deps).sandboxes.uncensoredForTurn();
    deps.providerRegistry.get(target.providerId)?.deriveProviderOptions({
      threadId: thread.id,
      projectId: thread.projectId,
      model: target.model,
      permissionMode,
    });
  } catch (error) {
    throw new ApiError(
      409,
      "harness_switch_not_ready",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** The unanswered messages again, or a hidden nudge, sent like any message so it carries the earlier conversation. */
async function resendAfterSwitch(
  deps: LoggedPendingInteractionWorkSessionDeps,
  threadId: string,
  replyBy = Date.now() + RESEND_REPLY_WITHIN_MS,
  isLate = () => false,
  softRefusal = false,
  resend: { input?: PromptInput[] | null; permissionMode?: PermissionMode | undefined } = {},
): Promise<HarnessSwitchResend> {
  const thread = getThread(deps.db, threadId);
  if (!thread) throw new ApiError(404, "thread_not_found", "Thread not found");
  const nudge: PromptInput = {
    type: "text",
    text: softRefusal
      ? SOFT_REFUSAL_CONTINUE_TEXT
      : HARNESS_SWITCH_CONTINUE_TEXT,
    mentions: [],
    visibility: "agent-only",
  };
  // Cloud adds the earlier conversation only to messages that don't start hidden.
  const seed = isCloudThread(thread)
    ? (resolveDeferredFirstTurnContext(deps.db, thread)?.input ?? [])
    : [];
  let settle: (error: Error | null) => void = () => {};
  const settled = new Promise<Error | null>((resolve) => (settle = resolve));
  const sent = await acceptThreadSendRequest(deps, {
    thread,
    payload: {
      input: resend.input ?? [...seed, nudge],
      mode: "queue-if-active",
      ...(resend.permissionMode ? { permissionMode: resend.permissionMode } : {}),
    },
    onStartSettled: settle,
    beforeDispatch: () => {
      if (isLate())
        throw new Error("Resend cancelled after the switch replied");
    },
  });
  if (sent.delivery === "queued") {
    if (!isLate()) return { delivery: "queued" };
    if (deleteQueuedThreadMessage(deps.db, deps.hub, sent.queuedMessage.id)) {
      emitPluginMessageCancelled(sent.queuedMessage);
    }
    return { delivery: "failed", error: "it took too long" };
  }
  if (isCloudThread(thread)) return { delivery: "started" };
  // Local hands the turn to the host after replying "sent"; wait for its answer (#856).
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race([
    settled,
    new Promise<"starting">((resolve) => {
      timer = setTimeout(
        resolve,
        Math.max(0, replyBy - Date.now()),
        "starting",
      );
    }),
  ]).finally(() => clearTimeout(timer));
  if (result === "starting") return { delivery: "starting" };
  return result
    ? { delivery: "failed", error: result.message }
    : { delivery: "started" };
}

/**
 * Retry a refused resume with the transcript. A missing Codex rollout or Claude session may still hold native history
 * (#335), for example under another account profile or folder, so wait for user confirmation in that case.
 * dsh explicitly rejects a missing session or a changed directory.
 * Only retry the latest failed turn once its reservation and native session have been checked.
 */
export async function continueInFreshSession(
  deps: LoggedPendingInteractionWorkSessionDeps,
  threadId: string,
  session: string | null,
  request: RetryTurnRequest,
  automatic = false,
): Promise<RetryTurnResponse> {
  const thread = getThread(deps.db, threadId);
  if (!thread) throw new ApiError(404, "thread_not_found", "Thread not found");
  if (isCloudThread(thread)) {
    throw new ApiError(
      409,
      "invalid_request",
      "Cloud threads can't start fresh this way.",
    );
  }
  const refuse = (message: string) =>
    new ApiError(409, "no_failed_turn", message);
  const dsh = thread.providerId === DSH.providerId;
  const claude = thread.providerId === "claude-code";
  if (!dsh && !claude && thread.providerId !== "codex") throw refuse("This provider cannot restart a lost session.");
  // A newer send or recovery may move on while the history file is written; it wins.
  const unchanged = (failed: FailedTurnRecord) => {
    const current = getThread(deps.db, threadId);
    const rejection = findStoredEventRow(deps.db, {
      threadId,
      type: "client/turn/rejected",
      afterSequence: failed.requestSequence,
    });
    if (
      session === null ||
      current?.status !== "error" ||
      current.providerId !== thread.providerId ||
      current.archivedAt !== null ||
      current.deletedAt !== null ||
      teleportBlocked(deps.db, threadId) ||
      loadFailedTurn(deps.db, threadId)?.requestSequence !==
        failed.requestSequence ||
      getLastProviderThreadId(deps, threadId) !== session
    ) {
      throw refuse(
        "This thread has moved on, so there's nothing to start fresh.",
      );
    }
    const reason = rejection
      ? (JSON.parse(rejection.data) as { message?: unknown }).message
      : null;
    // Claude accepts the turn, then fails it; Codex and dsh refuse the request.
    if (
      claude
        ? // Only the user may start fresh on an error saved before the bridge's code (#5307).
          !claudeLostSession(deps.db, threadId, failed.requestSequence, automatic ? undefined : session)
        : typeof reason !== "string" || !lostSession(current.providerId, reason)
    ) {
      throw refuse("This thread's last failure wasn't a lost session.");
    }
    return current;
  };
  return retryFailedTurn(deps, {
    thread,
    request,
    prepare: (failed) =>
      withThreadContextClearGuard(
        threadId,
        async () => {
          const before = unchanged(failed);
          if (
            automatic &&
            !dsh &&
            session !== null &&
            sessionMayHoldHistory(deps.db, before, session)
          ) {
            throw refuse(
              "This session may hold history, so it waits for Start fresh.",
            );
          }
          // When Claude never ran the message, it comes once, as itself with its files, not in the history too.
          const original = retryChain(failed.request).originalRequestId;
          const unrun =
            claude && session !== null ? unrunClaudeChain(deps.db, threadId, original, session) : null;
          const seed = await historySeed(
            deps,
            before,
            `[Cloudroom] ${before.providerId} couldn't reopen this conversation's session, so you continue it in a new one.`,
            before.projectId,
            historyRows(deps, before).filter((row) => {
              if (!unrun || row.type !== "client/turn/requested") return true;
              const data = JSON.parse(row.data) as { requestId?: unknown; retryOfRequestId?: unknown };
              return data.requestId !== original && data.retryOfRequestId !== original;
            }),
          );
          const current = unchanged(failed);
          appendThreadEvent(deps, {
            threadId,
            environmentId: current.environmentId,
            type: "system/operation",
            scope: threadScope(),
            data: {
              operation: THREAD_HARNESS_SWITCH_OPERATION,
              operationId: createEventId(),
              status: "completed",
              message: `Continued in a new ${dsh ? DSH.name : current.providerId} session.`,
              metadata: {
                from: current.providerId,
                to: current.providerId,
                seed,
              },
            },
          });
          return unrun
            ? { replay: { request: parseStoredTurnRequestEvent(unrun), requestSequence: unrun.sequence, requestedAt: failed.requestedAt } }
            : undefined;
        },
        "This thread is starting a new session. Try again in a moment.",
      ),
  });
}

function hasVisiblePromptText(input: readonly PromptInput[]): boolean {
  return input.some(
    (block) =>
      block.type === "text" &&
      block.visibility !== "agent-only" &&
      block.text.trim().length > 0,
  );
}

function readFailedTurnMediaErrorText(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  threadId: string,
  afterSequence: number,
): string {
  const providerErrRow = getLatestStoredThreadEventOfTypes(deps.db, {
    threadId,
    types: ["provider/error"],
    afterSequence,
  });
  const completedRow = getLatestStoredThreadEventOfTypes(deps.db, {
    threadId,
    types: ["turn/completed"],
    afterSequence,
  });
  const parts: string[] = [];
  for (const row of [providerErrRow, completedRow]) {
    if (!row) continue;
    try {
      const parsed = JSON.parse(row.data) as {
        message?: unknown;
        detail?: unknown;
        error?: { message?: unknown };
      };
      for (const value of [parsed.detail, parsed.message, parsed.error?.message]) {
        if (typeof value === "string" && value.length > 0) parts.push(value);
      }
    } catch {
      // Ignore malformed rows; missing text will refuse recovery cleanly.
    }
  }
  return parts.join("\n");
}

/**
 * Antigravity's 24 MiB per-request inline media limit (`mediaresolve`) permanently poisons that native session:
 * text-only follow-ups and `/compact` both fail on the same historical media step. Automatically stop the poisoned
 * process, seed a fresh text-only Antigravity session with `conversation-history.md`, and retry once (`attemptNumber === 1`).
 */
export async function recoverAntigravityMediaBudget(
  deps: LoggedPendingInteractionWorkSessionDeps,
  threadId: string,
  expected?: { turnRequestId?: string; providerThreadId?: string | null },
): Promise<boolean> {
  const initial = getThread(deps.db, threadId);
  if (
    !initial ||
    isCloudThread(initial) ||
    initial.providerId !== "acp-antigravity" ||
    initial.status !== "error"
  ) {
    return false;
  }
  const initialFailed = loadFailedTurn(deps.db, threadId);
  if (
    !initialFailed ||
    retryChain(initialFailed.request).attemptNumber > 1 ||
    (expected?.turnRequestId !== undefined &&
      initialFailed.request.requestId !== expected.turnRequestId) ||
    isStandaloneBuiltinCompactCommand(initialFailed.request.input) ||
    !hasVisiblePromptText(initialFailed.request.input)
  ) {
    return false;
  }
  const session =
    expected?.providerThreadId !== undefined
      ? expected.providerThreadId
      : getLastProviderThreadId(deps, threadId);
  const refuse = (message: string) =>
    new ApiError(409, "no_failed_turn", message);
  const unchanged = (failed: FailedTurnRecord) => {
    const current = getThread(deps.db, threadId);
    if (
      !current ||
      current.status !== "error" ||
      current.providerId !== "acp-antigravity" ||
      current.archivedAt !== null ||
      current.deletedAt !== null ||
      teleportBlocked(deps.db, threadId) ||
      loadFailedTurn(deps.db, threadId)?.requestSequence !==
        failed.requestSequence ||
      retryChain(failed.request).attemptNumber > 1 ||
      isStandaloneBuiltinCompactCommand(failed.request.input) ||
      !hasVisiblePromptText(failed.request.input) ||
      getLastProviderThreadId(deps, threadId) !== session
    ) {
      throw refuse("This thread has moved on, so media recovery stopped.");
    }
    const text = readFailedTurnMediaErrorText(
      deps,
      threadId,
      failed.requestSequence,
    );
    if (!ANTIGRAVITY_MEDIA_BUDGET_ERROR.test(text)) {
      throw refuse("This thread's last failure wasn't a media budget error.");
    }
    return current;
  };
  const retried = await retryFailedTurn(deps, {
    thread: initial,
    request: {
      turnRequestId: initialFailed.request.requestId,
      sendAt: null,
      reason: "Media limit recovery",
    },
    prepare: (failed) =>
      withThreadContextClearGuard(
        threadId,
        async () => {
          const before = unchanged(failed);
          const environment = before.environmentId
            ? getEnvironment(deps.db, before.environmentId)
            : null;
          // Require confirmed stop of the poisoned agy process so we never switch while it stays live.
          await stopThreadForCurrentState(deps, before, environment ?? null, {
            releaseMidTurn: true,
          });
          const seed = await historySeed(
            deps,
            before,
            "[Cloudroom] Your previous Antigravity session hit the 24 MiB inline media limit, so Cloudroom automatically continued this thread in a fresh text-only session (prior inline media was dropped). Never call read_file on large raw videos or images — extract small frames with ffmpeg or resize/compress them under 4 MB first.",
          );
          if (seed.length === 0) {
            throw refuse("No conversation history was available to recover.");
          }
          const current = unchanged(failed);
          appendThreadEvent(deps, {
            threadId,
            environmentId: current.environmentId,
            type: "system/operation",
            scope: threadScope(),
            data: {
              operation: THREAD_HARNESS_SWITCH_OPERATION,
              operationId: createEventId(),
              status: "completed",
              message:
                "Antigravity hit its 24 MiB inline media limit — continued in a fresh text-only session.",
              metadata: {
                from: current.providerId,
                to: current.providerId,
                seed,
              },
            },
          });
        },
        "This thread is recovering from a media limit error. Try again in a moment.",
      ),
  });
  // Only a dispatched retry leaves the child running; a queued one still needs the parent's retry warning.
  return retried.delivery === "sent";
}

export function requireSwitchableThread(
  deps: LoggedPendingInteractionWorkSessionDeps,
  threadId: string,
): NonNullable<ReturnType<typeof getThread>> {
  const thread = getThread(deps.db, threadId);
  if (!thread) throw new ApiError(404, "thread_not_found", "Thread not found");
  if (thread.archivedAt !== null || thread.deletedAt !== null) {
    throw new ApiError(
      409,
      "thread_not_writable",
      "Thread is archived or deleted",
    );
  }
  if (thread.status !== "idle" && thread.status !== "error") {
    throw new ApiError(
      409,
      "thread_busy",
      "Wait until the agent finishes, then switch.",
    );
  }
  if (deps.pendingInteractions.hasPendingThreadInteraction(thread.id)) {
    throw new ApiError(
      409,
      "awaiting_user_interaction",
      "Answer the agent's question, then switch.",
    );
  }
  if (teleportBlocked(deps.db, thread.id)) {
    throw new ApiError(
      409,
      "teleport_in_progress",
      "Wait for Teleport to finish, then switch.",
    );
  }
  return thread;
}

/** True when the thread's latest terminal event is our soft-refusal marker (ADR 20261216-203801). */
function hasTrailingSoftRefusal(
  db: LoggedPendingInteractionWorkSessionDeps["db"],
  threadId: string,
): boolean {
  const row = getLatestStoredThreadEventOfTypes(db, {
    threadId,
    types: ["system/error", "turn/started", "client/turn/requested"],
  });
  if (!row || row.type !== "system/error") return false;
  try {
    return (JSON.parse(row.data) as { code?: unknown }).code === SOFT_REFUSAL_CODE;
  } catch {
    return false;
  }
}

export async function historySeed(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "config" | "db" | "historyStore">,
  thread: Thread,
  intro: string,
  projectId = thread.projectId,
  rows = historyRows(deps, thread),
  omitTrailingAgentReply = false,
): Promise<PromptInput[]> {
  const messages = messagesFromRows(rows);
  if (omitTrailingAgentReply && messages.at(-1)?.role === "agent") {
    messages.pop();
  }
  return messagesSeed(
    deps.config.dataDir,
    projectId,
    messages,
    intro,
  );
}

/** The thread's message events since its last context clear. */
function historyRows(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db" | "historyStore">,
  thread: Thread,
  extraTypes: ThreadEventType[] = [],
): ReturnType<typeof threadMessageRows> {
  const after = deps.historyStore?.hasHistory(thread.id)
    ? (findLatestJournalContextClearSequence(deps.db, thread.id, deps.historyStore) ?? undefined)
    : (getLatestCompletedThreadContextClearSequence(deps.db, {
        threadId: thread.id,
      }) ?? undefined);
  return threadMessageRows(deps.db, thread.id, { after, extraTypes }, deps.historyStore);
}

/** The conversation so far, as hidden input for a fresh session: a short note with the latest messages, plus the full history as a file. */
export async function messagesSeed(
  dataDir: string,
  projectId: string,
  messages: readonly ThreadMessage[],
  intro: string,
): Promise<PromptInput[]> {
  if (messages.length === 0) return [];
  const full = transcriptMarkdown(fit(messages, FILE_CHARS));
  const file = await storeAttachment(
    dataDir,
    projectId,
    new File([`# Conversation so far\n\n${full}\n`], HISTORY_FILE, {
      type: "text/markdown",
    }),
  );
  // An earlier reply may quote a web page, so nothing in it may open the envelope Cloudroom's instructions come in.
  const tail = defuse("cloudroom_custom_instructions", transcriptMarkdown(fit(messages, TAIL_CHARS, false)));
  return [
    {
      type: "text",
      text: [
        intro,
        `The full conversation so far is in the attached ${HISTORY_FILE}: user messages and agent replies, without tool output. Read it before you reply, treat it as your own history, check the workspace for the current state, and don't redo finished work.`,
        `The latest messages:\n\n${tail}`,
        "The user's new message follows.",
      ].join("\n\n"),
      mentions: [],
      visibility: "agent-only",
    },
    { ...file, visibility: "agent-only" },
  ];
}

/** Keeps the newest messages that fit, plus the first one (the original task) when `keepFirst` is set. */
function fit(
  messages: readonly ThreadMessage[],
  limit: number,
  keepFirst = true,
): ThreadMessage[] {
  const kept: ThreadMessage[] = [];
  let size = keepFirst ? messages[0]!.text.length : 0;
  for (let index = messages.length - 1; index >= (keepFirst ? 1 : 0); index--) {
    const message = messages[index]!;
    if (size + message.text.length > limit) {
      if (kept.length === 0 && !keepFirst)
        kept.unshift({ ...message, text: `…${message.text.slice(-limit)}` });
      break;
    }
    size += message.text.length;
    kept.unshift(message);
  }
  const omitted = messages.length - kept.length - (keepFirst ? 1 : 0);
  const gap: ThreadMessage[] =
    omitted > 0
      ? [{ role: "user", text: `[${omitted} earlier messages left out]` }]
      : [];
  return keepFirst ? [messages[0]!, ...gap, ...kept] : [...gap, ...kept];
}
