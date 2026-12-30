import {
  claimQueuedThreadMessage,
  claimNextQueuedThreadMessage,
  createQueuedThreadMessageInTransaction,
  deleteClaimedQueuedThreadMessageInTransaction,
  getQueuedThreadMessage,
  keepQueuedThreadNoticeForUser,
  getEnvironment,
  isErrorQueueReleaseHeld,
  getHost,
  getThread,
  isOrdinaryTurnEndQueuedMessage,
  isThreadQueueAutoSendPaused,
  listActiveBackgroundTaskCountsByThreadIds,
  listQueuedThreadMessages,
  releaseQueuedMessageClaim,
  releaseStaleQueuedMessageClaims,
  setQueuedThreadMessageWaitingOn,
  threadHasProviderSession,
  events,
  listStoredTurnInputAcceptedRowsByClientRequestIds,
  listStoredTurnRejectedRowsByClientRequestIds,
  type ClaimedQueuedThreadMessageRow,
  type DbConnection,
  type DbQueryConnection,
  type QueuedThreadMessageClaimPolicy,
  type QueuedThreadMessageEligibility,
  type QueuedThreadMessageRow,
} from "@cloudroom/db";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import {
  queuedMessageSystemNoticeSchema,
  type QueuedMessageSystemNotice,
} from "@cloudroom/domain";
import type {
  ClientTurnRequestId,
  PromptInput,
  QueuedMessageWaitingOn,
  Thread,
  ThreadQueuedMessage,
} from "@cloudroom/domain";
import type {
  CreateQueuedMessageRequest,
  SendMessageRequest,
  SendQueuedMessageMode,
} from "@cloudroom/server-contract";
import type {
  AppDeps,
  LoggedPendingInteractionWorkSessionDeps,
} from "../../types.js";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import {
  isCommandTimeoutError,
  runtimeErrorLogFields,
} from "../lib/error-log-fields.js";
import {
  parseStoredQueuedThreadMessageWaitingOn,
  toThreadQueuedMessage,
} from "./thread-queued-messages.js";
import { buildExecutionOptions } from "./thread-commands.js";
import { requireOfferedMessageModel } from "./thread-execution-override.js";
import {
  getLastProviderThreadId,
  isManualCompactionActive,
  switchedProviderSince,
} from "./thread-events.js";
import { attemptDispatch } from "./dispatch-attempt.js";
import { maybeReturnNeverStopBridge } from "./never-stop.js";
import {
  deliverQueuedParentNotice,
  isChildInteractionSettled,
  isHeardChildTell,
  isStaleChildReport,
} from "./child-thread-notifications.js";
import { isUndoneQueuedOwnershipNotice } from "./thread-ownership.js";
import {
  createQueuedMessageClaimLostError,
  createQueuedMessageNotDeliveredError,
  isQueuedMessageAutoSendPausedError,
  isQueuedMessageNotDeliveredError,
  QUEUED_MESSAGE_CLAIM_LOST_CODE,
  settleQueueRowDispatched,
  waitsBehindHardQueue,
  waitsForScheduledStart,
} from "./queue-waits.js";
import {
  recordQueuedMessageDrainFailure,
  tellSendersOfArchivedThreadQueue,
} from "./queue-drain-failure.js";
import { failureHold } from "./turn-failed.js";
import { emitPluginMessageCancelled } from "../plugins/plugin-thread-events.js";
import {
  captureUserMessageSentTelemetry,
  ensureThreadQueueIsWritable,
  resolveMessageSenderThreadId,
} from "./thread-send.js";
import {
  goneThreadEnvironmentDetails,
  threadEnvironmentUnavailableDetails,
  throwThreadEnvironmentUnavailable,
} from "../lib/lifecycle-api-errors.js";
import { validatePromptAttachmentReferences } from "../projects/attachments.js";
import { requestQueuedMessageDispatch } from "./queued-message-dispatch.js";
import { isHardQueueHeld } from "./thread-parent.js";
import { hasLiveThreadStopInFlight } from "./thread-lifecycle.js";
import {
  ThreadCompactionInProgressError,
  ThreadContextClearInProgressError,
} from "./thread-context-mutation-guard.js";
import { assertWorktreeCheckout } from "../environments/environment-engine.js";

interface SendQueuedMessageArgs {
  claimPolicy: QueuedThreadMessageClaimPolicy;
  mode: SendQueuedMessageMode;
  queuedMessageId: string;
  threadId: string;
}

interface SendClaimedQueuedMessageArgs {
  mode: SendQueuedMessageMode;
  queuedMessage: ClaimedQueuedThreadMessageRow;
  /** True for an explicit "send now"; false for an ordinary drain. */
  sendNow: boolean;
  threadId: string;
}

interface SendClaimedQueuedMessageForThreadArgs {
  mode: SendQueuedMessageMode;
  queuedMessage: ClaimedQueuedThreadMessageRow;
  sendNow: boolean;
  thread: Thread;
}

export function createAutomaticQueuedMessageEligibility(
  deps: Pick<AppDeps, "db" | "hub">,
  args: { now: number; thread: Thread },
): QueuedThreadMessageEligibility {
  const stopInFlight = hasLiveThreadStopInFlight(args.thread.id);
  let retryQueued: boolean | undefined;
  let releaseSpent: boolean | undefined;
  let hold: ReturnType<typeof failureHold> | undefined;
  const isFailedAndReleasable = (row: QueuedThreadMessageRow) => {
    if (args.thread.status !== "error") return false;
    releaseSpent ??= isErrorQueueReleaseHeld(deps.db, {
      graceMs: 30_000,
      now: args.now,
      threadId: args.thread.id,
    });
    if (releaseSpent) return false;
    // A child notice waits out its parent's plan limit (#1723), and any
    // message from another thread waits out a failed login (#2019).
    if (row.systemNotice !== null || row.senderThreadId !== null) {
      if (hold === undefined)
        hold = failureHold(deps.db, args.thread, args.now);
      if (hold === "sign-in") return false;
      if (hold === "plan-limit" && row.systemNotice !== null) return false;
    }
    if (row.payloadKind === "retry") return true;
    // A held retry waits for the user, so it must not hold the rest (#2279).
    retryQueued ??= listQueuedThreadMessages(deps.db, args.thread.id).some(
      (queued) =>
        queued.payloadKind === "retry" && queued.failureReason === null,
    );
    return !retryQueued;
  };
  let hardQueueHeld: boolean | undefined;
  let workflowHeld: boolean | undefined;
  const checkHardQueueHeld = () =>
    (hardQueueHeld ??= isHardQueueHeld(deps.db, args.thread));
  return (row, queue) => {
    if (row.failureReason !== null) return false;
    // A claim by ID lists no queue: its dispatch checks this instead.
    if (
      queue !== undefined &&
      waitsForScheduledStart(args.thread, row.id, row.fromComposer, queue)
    ) {
      return false;
    }
    if (
      queue !== undefined &&
      waitsBehindHardQueue(row, queue, checkHardQueueHeld)
    ) {
      return false;
    }
    const failedAndReleasable = isFailedAndReleasable(row);
    if (row.hardQueue && checkHardQueueHeld()) {
      return false;
    }
    const waitingOn = parseStoredQueuedThreadMessageWaitingOn(row);
    // A host-offline notice still goes, so delivery's workflow hold turns it
    // into a thread-busy one the workflow's end releases (#4543).
    if (row.systemNotice !== null && waitingOn?.kind !== "host-offline") {
      workflowHeld ??= isNoticeHeldByWorkflow(deps.db, args.thread);
      if (workflowHeld) return false;
    }
    switch (waitingOn?.kind) {
      case undefined:
        return args.thread.status !== "error" || failedAndReleasable;
      case "plugin":
        return true;
      case "time":
        return row.sendAt !== null && row.sendAt <= args.now;
      case "thread-busy":
      case "stopping":
        return (
          !stopInFlight &&
          (args.thread.status === "idle" ||
            args.thread.status === "pending" ||
            failedAndReleasable)
        );
      case "host-offline": {
        const environment =
          args.thread.environmentId === null
            ? null
            : getEnvironment(deps.db, args.thread.environmentId);
        const host =
          environment === null ? null : getHost(deps.db, environment.hostId);
        return (
          host !== null &&
          host.destroyedAt === null &&
          host.phase === "active" &&
          deps.hub.hasDaemonForHost(host.id)
        );
      }
      case "provisioning":
      case "interaction":
        return false;
    }
  };
}

export interface CreateQueuedMessageForThreadArgs {
  automationRunId?: string;
  payload: CreateQueuedMessageRequest;
  thread: Thread;
}

function admitQueuedMessage(
  db: DbQueryConnection,
  thread: Thread,
): { providerThreadId: string | null } {
  ensureThreadQueueIsWritable(thread);
  const providerThreadId = getLastProviderThreadId({ db }, thread.id);
  if (thread.environmentId === null) {
    if (threadHasProviderSession(db, thread.id)) {
      throwThreadEnvironmentUnavailable(
        threadEnvironmentUnavailableDetails("destroyed", null),
      );
    }
    return { providerThreadId };
  }
  const environment = getEnvironment(db, thread.environmentId);
  const goneDetails = environment
    ? goneThreadEnvironmentDetails(environment)
    : null;
  if (goneDetails) {
    throwThreadEnvironmentUnavailable(goneDetails);
  }
  return { providerThreadId };
}

import { cloudExecution, cloudroom, isCloudThread } from "../cloudroom/commands.js";
import {
  clearRepeatedMessageStreaks,
  reserveRepeatedMessageSend,
  withRepeatedMessageGuard,
} from "./repeated-message-guard.js";

export async function createQueuedMessageForThread(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: CreateQueuedMessageForThreadArgs,
): Promise<ThreadQueuedMessage> {
  const { automationRunId, payload, thread } = args;
  if (isCloudThread(thread)) {
    const sentAt = Date.now();
    const repeatArgs = {
      automationRunId,
      fromComposer: payload.fromComposer,
      input: payload.input,
      senderThreadId: payload.senderThreadId,
      threadId: thread.id,
    };
    const queued = await cloudroom(deps).queueMessage(
      thread,
      { ...payload, mode: "queue-if-active" },
      payload.fromComposer
        ? undefined
        : { beforeEnqueue: () => reserveRepeatedMessageSend(deps.db, repeatArgs) },
    );
    if (payload.fromComposer) {
      clearRepeatedMessageStreaks(deps.db, thread.id);
    }
    if (!payload.senderThreadId && payload.input.length > 0) {
      captureUserMessageSentTelemetry(deps, {
        execution: cloudExecution(deps, thread.id),
        isChildThread: thread.parentThreadId !== null,
        messageSource: "queued_message",
        model: payload.model,
        permissionMode: payload.permissionMode,
        providerId: thread.providerId,
        reasoningLevel: payload.reasoningLevel,
        sentAt,
        serviceTier: payload.serviceTier,
        threadId: thread.id,
      });
    }
    return queued;
  }
  ensureThreadQueueIsWritable(thread);
  await validatePromptAttachmentReferences({
    dataDir: deps.config.dataDir,
    input: payload.input,
    projectId: thread.projectId,
  });
  const execution = await buildExecutionOptions(
    deps,
    await requireOfferedMessageModel(deps, thread, payload),
    { threadId: thread.id },
  );
  const senderThreadId = resolveMessageSenderThreadId(deps, {
    senderThreadId: payload.senderThreadId,
    targetThread: thread,
  });
  const { currentThread, providerThreadId, queuedMessage } =
    await withRepeatedMessageGuard(
      deps.db,
      {
        automationRunId,
        fromComposer: payload.fromComposer,
        input: payload.input,
        senderThreadId,
        threadId: thread.id,
      },
      async () =>
        deps.db.transaction(
          (tx) => {
            const currentThread = getThread(tx, thread.id);
            if (!currentThread) {
              throw new ApiError(404, "thread_not_found", "Thread not found");
            }
            const { providerThreadId } = admitQueuedMessage(tx, currentThread);
            const queuedMessage = createQueuedThreadMessageInTransaction(tx, {
              threadId: thread.id,
              content: payload.input,
              senderThreadId,
              model: execution.model,
              reasoningLevel: execution.reasoningLevel,
              permissionMode: execution.permissionMode,
              serviceTier: execution.serviceTier,
              // An explicit "queue this" is a message waiting for the running turn
              // to end, which is exactly `thread-busy`. Naming it rather than
              // leaving the wait null keeps every row on one vocabulary, and the
              // idle drain treats the two identically anyway.
              //
              // Queued while the thread is stopping, it is instead a message the
              // user composed AFTER asking for the stop, so it carries `stopping`
              // and runs when the stop lands rather than joining the rows the
              // manual-stop pause holds back.
              waitingOn:
                currentThread.status === "stopping"
                  ? { kind: "stopping" }
                  : { kind: "thread-busy" },
              sendAt: null,
              payload: payload.fromComposer
                ? { kind: "inline", fromComposer: true }
                : { kind: "inline" },
              systemNotice: null,
              hardQueue: payload.hardQueue === true,
            });
            return { currentThread, providerThreadId, queuedMessage };
          },
          { behavior: "immediate" },
        ),
    );
  deps.hub.notifyThread(thread.id, ["queue-changed"]);
  if (senderThreadId === null && payload.input.length > 0) {
    captureUserMessageSentTelemetry(deps, {
      isChildThread: thread.parentThreadId !== null,
      messageSource: "queued_message",
      model: execution.model,
      permissionMode: execution.permissionMode,
      providerId: thread.providerId,
      reasoningLevel: execution.reasoningLevel,
      serviceTier: execution.serviceTier,
      threadId: thread.id,
    });
  }
  if (currentThread.status === "idle" && providerThreadId !== null) {
    requestQueuedMessageDispatch(deps, {
      kind: "thread-ready",
      threadId: thread.id,
    });
  }
  return toThreadQueuedMessage(queuedMessage);
}

export function isQueuedMessageAutoSendCandidate(
  thread: Thread | null,
): thread is Thread {
  return (
    thread !== null &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.status !== "stopping"
  );
}

const STALE_QUEUED_MESSAGE_CLAIM_MS = 5 * 60 * 1000;
const activeQueuedMessageClaimTokens = new Set<string>();

function respectsManualStopPause(
  args: SendClaimedQueuedMessageForThreadArgs,
): boolean {
  return (
    args.mode === "auto" &&
    !args.sendNow &&
    isOrdinaryTurnEndQueuedMessage(args.queuedMessage)
  );
}

/** How long another thread's message waits in a Local queue before its turn says when it was sent, as in Core. */
const LATE_TELL_MS = 10 * 60_000;

/**
 * Core's note on when a text-only message from another thread was sent, once it waited 10+ min (#2633, #4421). Only
 * the agent gets it, after the dispatch policy approved the message as queued. A row changed since it was queued
 * (requeued, so maybe scheduled, edited, or released) gets none, nor do Pi, files, skills, slash commands, scheduled
 * sends, retries, input with agent-only context, and prompts over 64 KiB.
 */
function sentTimeNote(
  claimed: ClaimedQueuedThreadMessageRow,
  queuedMessage: ThreadQueuedMessage,
  providerId: string,
  now: number,
): PromptInput | undefined {
  const input = queuedMessage.content;
  const waited = now - queuedMessage.createdAt;
  const textOnly =
    input.length > 0 &&
    input.every(
      (part) =>
        part.type === "text" &&
        part.visibility === undefined &&
        part.mentions.length === 0,
    );
  const first = input[0];
  if (
    claimed.changedSinceQueued !== false ||
    queuedMessage.initiator !== "agent" ||
    queuedMessage.payload.kind !== "inline" ||
    queuedMessage.sendAt !== null ||
    providerId === "pi" ||
    waited < LATE_TELL_MS ||
    !textOnly ||
    (first?.type === "text" && first.text.trimStart().startsWith("/")) ||
    Buffer.byteLength(JSON.stringify(input)) > 64 * 1024
  ) {
    return undefined;
  }
  const minutes = Math.floor(waited / 60_000);
  const ago =
    minutes < 60
      ? `${minutes} min`
      : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  const clock = new Date(queuedMessage.createdAt).toISOString().slice(11, 16);
  const text = `[Cloudroom] This message was sent at ${clock} UTC, ${ago} ago, and waited until now. Newer messages may replace it.`;
  return { type: "text", text, mentions: [], visibility: "agent-only" };
}

function sendQueuedMessagePayload(
  queuedMessage: ThreadQueuedMessage,
  mode: SendMessageRequest["mode"],
  senderThreadId: string | null,
  switchedSince: boolean,
  sendNow: boolean,
): SendMessageRequest {
  return {
    input: queuedMessage.content,
    mode,
    // Queued before a switch to another agent, its model and effort are the old agent's: the thread's current ones
    // resolve instead, as for a new message (#4018).
    ...(switchedSince
      ? {}
      : {
          model: queuedMessage.model,
          reasoningLevel: queuedMessage.reasoningLevel,
          serviceTier: queuedMessage.serviceTier,
        }),
    permissionMode: queuedMessage.permissionMode,
    ...(senderThreadId !== null ? { senderThreadId } : {}),
    ...(sendNow ? { fromComposer: true as const } : {}),
  };
}

function releaseClaim(
  deps: Pick<AppDeps, "db" | "hub">,
  queuedMessage: ClaimedQueuedThreadMessageRow,
): void {
  releaseQueuedMessageClaim(deps.db, deps.hub, {
    id: queuedMessage.id,
    claimToken: queuedMessage.claimToken,
  });
}

async function withActiveQueuedMessageClaim<T>(
  queuedMessage: ClaimedQueuedThreadMessageRow,
  task: () => Promise<T>,
): Promise<T> {
  activeQueuedMessageClaimTokens.add(queuedMessage.claimToken);
  try {
    return await task();
  } finally {
    activeQueuedMessageClaimTokens.delete(queuedMessage.claimToken);
  }
}

function claimQueuedThreadMessageForSend(
  deps: Pick<AppDeps, "db" | "hub">,
  args: SendQueuedMessageArgs,
): ClaimedQueuedThreadMessageRow | null {
  const existingQueuedMessage = getQueuedThreadMessage(
    deps.db,
    args.queuedMessageId,
  );
  if (
    !existingQueuedMessage ||
    existingQueuedMessage.threadId !== args.threadId
  ) {
    throw new ApiError(404, "invalid_request", "Queued message not found");
  }

  const claimedQueuedMessage = claimQueuedThreadMessage(
    deps.db,
    deps.hub,
    args.queuedMessageId,
    args.claimPolicy,
  );
  if (claimedQueuedMessage) {
    return claimedQueuedMessage;
  }
  if (args.claimPolicy.kind === "automatic") return null;

  const latestQueuedMessage = getQueuedThreadMessage(
    deps.db,
    args.queuedMessageId,
  );
  if (!latestQueuedMessage || latestQueuedMessage.threadId !== args.threadId) {
    throw new ApiError(404, "invalid_request", "Queued message not found");
  }
  throw new ApiError(
    409,
    "invalid_request",
    "Queued message is already being sent",
  );
}

function isQueuedMessageClaimLostError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.body.code === QUEUED_MESSAGE_CLAIM_LOST_CODE
  );
}

async function sendClaimedQueuedMessage(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: SendClaimedQueuedMessageArgs,
): Promise<ThreadQueuedMessage> {
  const thread = getThread(deps.db, args.threadId);
  if (!thread) {
    throw new ApiError(404, "thread_not_found", "Thread not found");
  }
  return sendClaimedQueuedMessageForThread(deps, {
    mode: args.mode,
    queuedMessage: args.queuedMessage,
    sendNow: args.sendNow,
    thread,
  });
}

/**
 * Drops a claimed child needs-attention notice whose interaction settled
 * while it waited, an ownership notice whose change was undone (#2281), a
 * report whose tell the parent took in a turn that completed (#2671), or a
 * stale report (F#5952), so the automatic drain doesn't wake the parent for
 * nothing.
 * The caller moves on to the next row itself, which keeps the order (#2452).
 */
function dropSettledChildNotice(
  deps: LoggedPendingInteractionWorkSessionDeps,
  claimed: ClaimedQueuedThreadMessageRow,
): boolean {
  let notice: QueuedMessageSystemNotice;
  try {
    notice = queuedMessageSystemNoticeSchema.parse(
      JSON.parse(claimed.systemNotice ?? "null"),
    );
  } catch {
    return false; // Ordinary rows and unreadable notices go the usual way.
  }
  if (
    !isChildInteractionSettled(deps.db, notice.interactionId) &&
    !isUndoneQueuedOwnershipNotice(claimed, notice) &&
    !isHeardChildTell(deps.db, claimed.threadId, notice.toldRequest) &&
    !isStaleChildReport(deps.db, claimed, notice)
  )
    return false;
  const dropped = deps.db.transaction(
    (tx) => deleteClaimedQueuedThreadMessageInTransaction(tx, claimed),
    { behavior: "immediate" },
  );
  if (dropped) deps.hub.notifyThread(claimed.threadId, ["queue-changed"]);
  return dropped;
}

/**
 * Delivers a claimed row that is one of core's own system notices.
 *
 * Such a row is not a user dispatch and does not go through the checkpoint:
 * it is an `initiator: "system"` turn with its own taxonomy and its own
 * dispatch path, and the only reason it was on the queue at all is that the
 * queue is where a blocked dispatch waits. Null when the row is an ordinary
 * message, which is every row but these.
 */
async function sendClaimedSystemNotice(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: SendClaimedQueuedMessageForThreadArgs,
): Promise<ThreadQueuedMessage | null> {
  const claimed = args.queuedMessage;
  if (claimed.systemNotice === null) {
    return null;
  }
  const notice = queuedMessageSystemNoticeSchema.parse(
    JSON.parse(claimed.systemNotice),
  );
  if (args.sendNow && args.thread.status === "stopping") {
    throw new ApiError(
      409,
      "queued_message_still_waiting",
      `This message cannot be sent yet: ${describeCoreWait({ kind: "stopping" })}.`,
    );
  }
  const queuedMessage = toThreadQueuedMessage(claimed);
  const delivered = await deliverQueuedParentNotice(deps, {
    childReport: notice.childReport,
    input: queuedMessage.content,
    // An explicit send that requeues keeps the user's override (#2452).
    interactionId: args.sendNow ? undefined : notice.interactionId,
    parentThread: args.thread,
    sendNow: args.sendNow,
    systemMessageKind: notice.kind,
    systemMessageSubject: notice.subject,
  });
  if (!delivered) {
    // The thread changed under the drain. Leave the row claimed-and-released
    // by the caller's error path rather than consuming a notice nobody got.
    throw createQueuedMessageNotDeliveredError();
  }
  const consumed = deps.db.transaction(
    (tx) => deleteClaimedQueuedThreadMessageInTransaction(tx, claimed),
    { behavior: "immediate" },
  );
  if (!consumed) {
    throw createQueuedMessageClaimLostError();
  }
  settleQueueRowDispatched({ row: claimed });
  return queuedMessage;
}

/**
 * Re-attempts a claimed row through the dispatch checkpoint.
 *
 * The drain is nothing but a re-attempt: the same checkpoint runs, so a row
 * whose wait cleared but whose thread went busy in the meantime simply queues
 * again on the new reason rather than dispatching into a running turn. The
 * claim the caller already won is handed to the attempt, which either consumes
 * it inside the dispatch transaction (exactly once) or gives it back.
 */
async function sendClaimedQueuedMessageForThread(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: SendClaimedQueuedMessageForThreadArgs,
): Promise<ThreadQueuedMessage> {
  const notice = await sendClaimedSystemNotice(deps, args);
  if (notice) {
    return notice;
  }
  const queuedMessage = toThreadQueuedMessage(args.queuedMessage);
  const claimed = args.queuedMessage;
  let thread = args.thread;
  let switchedSince = switchedProviderSince(deps, claimed.threadId, {
    at: claimed.createdAt,
  });
  // A retry queued before the switch only re-runs the old agent's turn, so it drops, as the switch's own cancel does
  // (#4018). Send now keeps it, on the thread's current settings.
  if (
    switchedSince &&
    queuedMessage.payload.kind === "retry" &&
    !args.sendNow
  ) {
    const dropped = deps.db.transaction(
      (tx) => deleteClaimedQueuedThreadMessageInTransaction(tx, claimed),
      { behavior: "immediate" },
    );
    if (dropped) {
      deps.hub.notifyThread(claimed.threadId, ["queue-changed"]);
      emitPluginMessageCancelled(queuedMessage);
      requestQueuedMessageDispatch(deps, {
        kind: "thread-ready",
        threadId: claimed.threadId,
      });
    }
    return queuedMessage;
  }
  if (queuedMessage.payload.kind !== "retry") {
    const returned = await maybeReturnNeverStopBridge(deps, thread, {
      input: queuedMessage.content,
    });
    if (returned.returned) {
      thread = returned.thread;
      switchedSince = true;
    }
  }
  // A concurrent send must not turn an automatic new turn into a steer.
  // An explicit Send now on an active thread steers immediately.
  const mode =
    args.mode === "auto" && !args.sendNow && thread.status !== "active"
      ? "queue-if-active"
      : args.mode === "auto" && args.sendNow && thread.status === "active"
        ? "steer-if-active"
        : args.mode;
  const outcome = await attemptDispatch(deps, {
    thread,
    payload: sendQueuedMessagePayload(
      queuedMessage,
      mode,
      claimed.senderThreadId,
      switchedSince,
      args.sendNow,
    ),
    source: {
      kind: "drain",
      claimed: args.queuedMessage,
      respectManualStopPause: respectsManualStopPause(args),
      sendNow: args.sendNow,
      sentTimeNote: sentTimeNote(
        claimed,
        queuedMessage,
        thread.providerId,
        Date.now(),
      ),
    },
    queuePayload: queuedMessage.payload,
    pluginSubmission: null,
    ...(queuedMessage.payload.kind === "retry"
      ? {
          retryOf: {
            requestId: queuedMessage.payload.retryOfTurnRequestId,
            attempt: queuedMessage.payload.attempt,
          },
        }
      : {}),
    origin: null,
    originPluginId: null,
    startedOnBehalfOf: null,
    trigger: "auto-dispatch",
  });
  if (
    args.sendNow &&
    args.mode !== "steer" &&
    outcome.kind === "queued" &&
    outcome.entry.waitingOn?.kind !== "stopping"
  ) {
    // "Send now" overrides every plugin wait and the row's own schedule, but
    // not a core wait — those guard invariants rather than express a policy.
    // The row is back on the queue with its new reason; say so rather than
    // returning a success the caller would read as "it went".
    //
    // `stopping` is the core wait Send-now accepts, because pressing it
    // records that intent: leaving the manual-stop pause to run once the stop
    // lands.
    throw new ApiError(
      409,
      "queued_message_still_waiting",
      `This message cannot be sent yet: ${describeCoreWait(outcome.entry.waitingOn)}.`,
    );
  }
  return queuedMessage;
}

/** The user-facing half of a core wait, for a refused "Send now" or a Cloud agent's queued tell. */
export function describeCoreWait(waitingOn: QueuedMessageWaitingOn | null): string {
  switch (waitingOn?.kind) {
    case "provisioning":
      return "the thread's workspace is still being prepared";
    case "host-offline":
      return `the "${waitingOn.hostName}" host is not ready`;
    case "interaction":
      return "the thread is waiting for you to answer a pending interaction";
    case "stopping":
      return "the thread is still stopping";
    case "plugin":
      return `it is waiting on the "${waitingOn.pluginId}" plugin`;
    case "time":
    case "thread-busy":
    case undefined:
      return "the thread is already running a turn";
  }
}

export async function sendQueuedMessage(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: SendQueuedMessageArgs,
): Promise<ThreadQueuedMessage> {
  const sendNow = args.claimPolicy.kind === "explicit-send";
  // Send now hears it even while a compaction would hold the row (#2876).
  // An unknown message still gets its 404 from the claim below.
  const owner =
    sendNow &&
    getQueuedThreadMessage(deps.db, args.queuedMessageId)?.threadId ===
      args.threadId
      ? getThread(deps.db, args.threadId)
      : null;
  const environment = owner?.environmentId
    ? getEnvironment(deps.db, owner.environmentId)
    : null;
  if (environment) assertWorktreeCheckout(deps, environment);
  const queuedMessage = claimQueuedThreadMessageForSend(deps, args);
  if (queuedMessage === null) {
    const existing = getQueuedThreadMessage(deps.db, args.queuedMessageId);
    if (!existing)
      throw new ApiError(404, "invalid_request", "Queued message not found");
    return toThreadQueuedMessage(existing);
  }
  if (sendNow && queuedMessage.systemNotice !== null) {
    // Send now makes the notice the user's, even if it has to wait (#2452).
    keepQueuedThreadNoticeForUser(deps.db, queuedMessage.id);
  } else if (!sendNow && dropSettledChildNotice(deps, queuedMessage)) {
    return toThreadQueuedMessage(queuedMessage);
  }
  const thread = getThread(deps.db, args.threadId);
  if (
    thread &&
    (isManualCompactionActive(deps, thread) ||
      (args.mode === "auto" &&
        !sendNow &&
        isOrdinaryTurnEndQueuedMessage(queuedMessage) &&
        isThreadQueueAutoSendPaused(deps.db, thread.id)))
  ) {
    releaseClaim(deps, queuedMessage);
    return toThreadQueuedMessage(queuedMessage);
  }
  try {
    return await withActiveQueuedMessageClaim(queuedMessage, () =>
      sendClaimedQueuedMessage(deps, {
        mode: args.mode,
        queuedMessage,
        sendNow,
        threadId: args.threadId,
      }),
    );
  } catch (error) {
    releaseClaim(deps, queuedMessage);
    const wait = parseStoredQueuedThreadMessageWaitingOn(queuedMessage)?.kind;
    if (
      isQueuedMessageAutoSendPausedError(error) &&
      (wait === "host-offline" || wait === "time")
    ) {
      // The host is back or its time came, and Stop holds the report now:
      // it waits on the thread, not on what already happened (#917, #2253).
      setQueuedThreadMessageWaitingOn(deps.db, deps.hub, {
        id: queuedMessage.id,
        threadId: queuedMessage.threadId,
        waitingOn: { kind: "thread-busy" },
        sendAt: null,
      });
    }
    if (
      isQueuedMessageAutoSendPausedError(error) ||
      error instanceof ThreadContextClearInProgressError ||
      error instanceof ThreadCompactionInProgressError
    ) {
      return toThreadQueuedMessage(queuedMessage);
    }
    throw error;
  }
}

export async function sendQueuedMessageNow(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: {
    mode: SendQueuedMessageMode;
    queuedMessageId: string;
    threadId: string;
  },
): Promise<
  | { delivery: "sent" }
  | { delivery: "queued"; queuedMessage: ThreadQueuedMessage }
> {
  try {
    await sendQueuedMessage(deps, {
      claimPolicy: { kind: "explicit-send" },
      mode: args.mode,
      queuedMessageId: args.queuedMessageId,
      threadId: args.threadId,
    });
  } catch (error) {
    // The drain may have dispatched it first; the sender must not resend (#1954).
    const drained = drainedQueuedMessageStatus(deps.db, args);
    if (drained === "sent") return { delivery: "sent" };
    if (drained === "awaiting" && error instanceof ApiError && error.status === 404) {
      throw queuedMessageAwaitingAcknowledgementError();
    }
    throw error;
  }
  const remainingQueuedMessage = getQueuedThreadMessage(
    deps.db,
    args.queuedMessageId,
  );
  return remainingQueuedMessage
    ? {
        delivery: "queued",
        queuedMessage: toThreadQueuedMessage(remainingQueuedMessage),
      }
    : { delivery: "sent" };
}

/**
 * What became of a row the drain consumed on this thread: "sent" once the
 * provider accepted it, "awaiting" while its request is surely still pending
 * (#2816), else null as before. A start's failure is not tied to its request,
 * and a timeout settles none, so pending ends at any later thread error or
 * Stop, or after the command timeout. Forks copy only accepted requests, without a
 * provider thread, so a copy is neither.
 */
export function drainedQueuedMessageStatus(
  db: DbConnection,
  args: { queuedMessageId: string; threadId: string },
): "sent" | "awaiting" | null {
  if (getQueuedThreadMessage(db, args.queuedMessageId) !== null) return null;
  const requests = db
    .select({
      createdAt: events.createdAt,
      id: sql<ClientTurnRequestId>`json_extract(${events.data}, '$.requestId')`,
      sequence: events.sequence,
      target: sql<string | null>`json_extract(${events.data}, '$.target.kind')`,
    })
    .from(events)
    .where(
      and(
        eq(events.threadId, args.threadId),
        eq(events.type, "client/turn/requested"),
        sql`json_extract(${events.data}, '$.queuedMessageId') = ${args.queuedMessageId}`,
      ),
    )
    .all();
  const query = (clientRequestIds: ClientTurnRequestId[]) => ({
    threadId: args.threadId,
    clientRequestIds,
    afterSequence: 0,
  });
  const accepted = (ids: ClientTurnRequestId[]) =>
    listStoredTurnInputAcceptedRowsByClientRequestIds(db, query(ids));
  if (accepted(requests.map((row) => row.id)).some((row) => row.providerThreadId !== null)) {
    return "sent";
  }
  const cutoff = Date.now() - COMMAND_TIMEOUT_MS;
  const pending = requests.some(
    (row) =>
      row.target !== "thread-start" &&
      row.createdAt > cutoff &&
      accepted([row.id]).length === 0 &&
      listStoredTurnRejectedRowsByClientRequestIds(db, query([row.id])).length === 0 &&
      db
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.threadId, args.threadId),
            inArray(events.type, ["system/error", "system/thread/interrupted"]),
            gt(events.sequence, row.sequence),
          ),
        )
        .get() === undefined,
  );
  return pending ? "awaiting" : null;
}

export function queuedMessageAwaitingAcknowledgementError(): ApiError {
  return new ApiError(
    409,
    "queued_message_awaiting_acknowledgement",
    "Queued message was sent and is waiting for the agent to confirm it. Don't send it again.",
  );
}

export async function sendNextQueuedMessageIfPresent(
  deps: LoggedPendingInteractionWorkSessionDeps,
  /** `notices`: only the oldest notice, as a fresh one's wake (#2253). */
  args: { threadId: string; notices?: boolean },
): Promise<boolean> {
  const initialThread = getThread(deps.db, args.threadId);
  if (!isQueuedMessageAutoSendCandidate(initialThread)) {
    return false;
  }

  // A notice's wake doesn't wake a thread its workflow holds (#4543).
  if (args.notices && isNoticeHeldByWorkflow(deps.db, initialThread)) {
    return false;
  }
  const nextQueuedMessage = claimNextQueuedThreadMessage(
    deps.db,
    deps.hub,
    args.threadId,
    args.notices
      ? (row) =>
          row.systemNotice !== null &&
          row.failureReason === null &&
          isNoticeWakeWait(parseStoredQueuedThreadMessageWaitingOn(row)?.kind) &&
          isNoticeWakeStatus(initialThread.status) &&
          !hasLiveThreadStopInFlight(initialThread.id)
      : createAutomaticQueuedMessageEligibility(deps, {
          now: Date.now(),
          thread: initialThread,
        }),
  );
  if (!nextQueuedMessage) {
    return false;
  }

  const thread = getThread(deps.db, args.threadId);
  if (
    !isQueuedMessageAutoSendCandidate(thread) ||
    isManualCompactionActive(deps, thread)
  ) {
    releaseClaim(deps, nextQueuedMessage);
    return false;
  }
  if (dropSettledChildNotice(deps, nextQueuedMessage)) {
    return sendNextQueuedMessageIfPresent(deps, args);
  }

  try {
    await withActiveQueuedMessageClaim(nextQueuedMessage, () =>
      sendClaimedQueuedMessageForThread(deps, {
        mode: "auto",
        queuedMessage: nextQueuedMessage,
        sendNow: false,
        thread,
      }),
    );
  } catch (error) {
    releaseClaim(deps, nextQueuedMessage);
    const currentThread = getThread(deps.db, args.threadId);
    if (currentThread?.archivedAt) tellSendersOfArchivedThreadQueue(deps, currentThread);
    if (
      !isQueuedMessageAutoSendCandidate(currentThread) ||
      isQueuedMessageClaimLostError(error) ||
      isQueuedMessageNotDeliveredError(error) ||
      isQueuedMessageAutoSendPausedError(error) ||
      error instanceof ThreadContextClearInProgressError ||
      error instanceof ThreadCompactionInProgressError
    ) {
      deps.logger.debug(
        {
          queuedMessageId: nextQueuedMessage.id,
          threadId: args.threadId,
          threadStatus: currentThread?.status,
          ...runtimeErrorLogFields(deps.config, error),
        },
        "Queued message auto-send interrupted",
      );
      return false;
    }
    // Nobody is listening to this attempt, so the row itself has to carry what
    // happened — either as a `host-offline` wait it can recover from, or as a
    // failure reason the queued row renders. A host timeout is excluded: the
    // command is still in flight, so the attempt has not failed yet.
    if (!isCommandTimeoutError(error)) {
      recordQueuedMessageDrainFailure(deps, {
        error,
        row: nextQueuedMessage,
        thread,
      });
    }
    throw error;
  }
  if (nextQueuedMessage.systemNotice !== null && thread.status !== "active") {
    await joinNoticesToStartedTurn(deps, nextQueuedMessage);
  }
  return true;
}

/**
 * A parent a fresh notice's wake may start a turn on. A starting or pending
 * one refuses the turn, which would fail the older notice for good.
 */
export function isNoticeWakeStatus(status: Thread["status"]): boolean {
  return status === "idle" || status === "error";
}

/**
 * A notice that would start a turn waits while the thread's workflow runs,
 * since a new turn can end one that polls its child (#4543). Background
 * commands and agents, such as a dev server, hold nothing.
 */
export function isNoticeHeldByWorkflow(
  db: DbQueryConnection,
  thread: Pick<Thread, "id" | "status">,
): boolean {
  return (
    thread.status !== "active" &&
    listActiveBackgroundTaskCountsByThreadIds(db, {
      threadIds: [thread.id],
    }).some((row) => row.activeWorkflowCount > 0)
  );
}

/** Waits a fresh notice's wake may clear; others belong to their own drain. */
function isNoticeWakeWait(kind: string | undefined): boolean {
  return kind === undefined || kind === "thread-busy" || kind === "stopping";
}

/**
 * A notice that started a turn immediately takes consecutive notices queued
 * right behind it, up to the next other message, into that turn in order
 * (#851, #2253). The host-daemon's per-thread lane serializes them behind the
 * turn start.
 */
async function joinNoticesToStartedTurn(
  deps: LoggedPendingInteractionWorkSessionDeps,
  sent: QueuedThreadMessageRow,
): Promise<void> {
  if (getThread(deps.db, sent.threadId)?.status !== "active") return;
  const wait = (row: QueuedThreadMessageRow) =>
    parseStoredQueuedThreadMessageWaitingOn(row)?.kind;
  const rows = listQueuedThreadMessages(deps.db, sent.threadId).filter(
    (row) => row.sortKey > sent.sortKey,
  );
  const end = rows.findIndex((row) => row.systemNotice === null);
  const joining = rows
    .slice(0, end === -1 ? rows.length : end)
    .filter((row) => {
      const kind = wait(row);
      return row.failureReason === null && isNoticeWakeWait(kind);
    });
  for (const row of joining) {
    const currentThread = getThread(deps.db, sent.threadId);
    if (currentThread?.status !== "active") return;
    if (getQueuedThreadMessage(deps.db, row.id) === null) continue;
    try {
      await sendQueuedMessage(deps, {
        claimPolicy: {
          kind: "automatic",
          isEligible: (candidate) =>
            candidate.id === row.id &&
            candidate.systemNotice !== null &&
            candidate.failureReason === null &&
            isNoticeWakeWait(
              parseStoredQueuedThreadMessageWaitingOn(candidate)?.kind,
            ) &&
            !hasLiveThreadStopInFlight(sent.threadId),
        },
        mode: "auto",
        queuedMessageId: row.id,
        threadId: row.threadId,
      });
    } catch (error) {
      if (isQueuedMessageNotDeliveredError(error)) {
        return;
      }
      if (!isCommandTimeoutError(error)) {
        recordQueuedMessageDrainFailure(deps, {
          error,
          row,
          thread: currentThread,
        });
      }
      deps.logger.warn(
        {
          queuedMessageId: row.id,
          threadId: row.threadId,
          ...runtimeErrorLogFields(deps.config, error),
        },
        "Queued notice join dispatch failed",
      );
      return;
    }
    if (getQueuedThreadMessage(deps.db, row.id) !== null) {
      return;
    }
  }
}

export function releaseStaleQueuedMessageDispatchClaims(
  deps: Pick<AppDeps, "db" | "hub">,
  now: number,
): void {
  releaseStaleQueuedMessageClaims(deps.db, deps.hub, {
    claimedBefore: now - STALE_QUEUED_MESSAGE_CLAIM_MS,
    protectedClaimTokens: [...activeQueuedMessageClaimTokens],
  });
}
