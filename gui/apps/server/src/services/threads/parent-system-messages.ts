import {
  getEnvironment,
  getThread,
  hasQueuedThreadNoticeWaitingForTurnEnd,
  isThreadQueueAutoSendPaused,
  requireThreadLifecycleEventApplied,
  type DbQueryConnection,
  type DbTransaction,
} from "@cloudroom/db";
import type {
  PromptInput,
  PromptMentionResource,
  PromptTextMention,
  QueuedMessageSystemNotice,
  ResolvedThreadExecutionOptions,
  SystemMessageKind,
  SystemMessageSubject,
  Thread,
} from "@cloudroom/domain";
import type { HostDaemonCommand } from "@cloudroom/host-daemon-contract";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import { restoreParkedWorktree } from "../environments/environment-engine.js";
import { requireThreadEnvironment } from "../lib/entity-lookup.js";
import { createQueuedThreadMessage } from "@cloudroom/db";
import {
  addRequestIdToTurnSubmitCommandPayload,
  buildExecutionOptions,
  prepareTurnSubmitCommandPayload,
  type PreparedTurnSubmitCommandPayload,
} from "./thread-commands.js";
import { planStamp } from "../providers/provider-plan-command.js";
import {
  ensureThreadCanStartRequest,
  prepareReadyThreadTurnCommand,
} from "./thread-lifecycle.js";
import { applyLoggedThreadLifecycleEventInTransaction } from "./lifecycle-outcome.js";
import { buildThreadStatusChangeMetadata } from "./thread-runtime-display.js";
import {
  appendClientTurnEventInTransaction,
  appendPreparedClientTurnRequestedEventWithNotificationInTransaction,
  createClientTurnRequestId,
  getActiveTurnId,
  isManualCompactionActive,
} from "./thread-events.js";
import {
  dispatchTurnDuringReprovision,
  requireReadyThreadEnvironment,
  type ReadyThreadEnvironment,
} from "./thread-turn-dispatch.js";
import { ensureHostSessionReadyForWork } from "../hosts/host-lifecycle.js";
import {
  LIVE_DAEMON_COMMAND_TIMEOUT_MS,
  startLiveHostCommand,
} from "../hosts/live-command.js";
import { queueInputForStartingTurn } from "./thread-turn-starting.js";
import {
  ThreadCompactionInProgressError,
  ThreadContextClearInProgressError,
  withThreadSendGuard,
} from "./thread-context-mutation-guard.js";
import {
  releaseMovedOnChildNotices,
  requestQueuedMessageDispatch,
} from "./queued-message-dispatch.js";
import { isNoticeWakeStatus } from "./queued-messages.js";
import { dispatchEnvironmentAndHost } from "./dispatch-hooks.js";
import { captureQueueDeliveryProblem } from "./queue-drain-failure.js";
import { failureHold } from "./turn-failed.js";
import {
  createQueuedMessageAutoSendPausedError,
  isQueuedMessageAutoSendPausedError,
} from "./queue-waits.js";

const PARENT_SYSTEM_MESSAGE_SOURCE = "tell";

export interface ParentSystemMessageTaxonomy {
  systemMessageKind: SystemMessageKind;
  systemMessageSubject: SystemMessageSubject | null;
  /** Kept with the notice wherever it queues, for its late-delivery line (#1208). */
  childReport?: QueuedMessageSystemNotice["childReport"];
  /** Kept the same way, so a queued notice can be dropped once it settles. */
  interactionId?: string;
  /**
   * A child report that repeats its tell, still being taken by a running
   * parent turn: it queues instead of joining that turn (#2671).
   */
  toldRequest?: QueuedMessageSystemNotice["toldRequest"];
  /**
   * Set only for a notice a full disk refused: checked right before each
   * write, and the notice is never queued, so its retry stays in memory (#1542).
   */
  stillCurrent?: () => boolean;
  /**
   * Checked right before each write like `stillCurrent`, but the notice may
   * still queue: a queued child report is checked again at delivery (#2255).
   */
  stillAccurate?: () => boolean;
}

/** Nothing was sent or queued: the notice went stale, or a retry would queue. */
export class UnsentParentSystemMessageError extends Error {}

function throwIfStale(
  args: Pick<ParentSystemMessageTaxonomy, "stillAccurate" | "stillCurrent">,
  queues = false,
) {
  if (
    (args.stillCurrent && (queues || !args.stillCurrent())) ||
    (!queues && args.stillAccurate && !args.stillAccurate())
  )
    throw new UnsentParentSystemMessageError();
}

/** A fresh notice found an older one queued after all (#2253). */
class NoticeBehindQueuedError extends Error {}

/**
 * Checked again where a fresh notice is written: a turn may have started, or
 * a drain claimed an older notice, while it prepared (#2253).
 */
function throwIfBehindQueuedNotice(
  tx: DbQueryConnection,
  args: { fresh?: boolean },
  threadId: string,
  orTurnStart = true,
): void {
  if (
    args.fresh &&
    hasQueuedThreadNoticeWaitingForTurnEnd(tx, threadId, orTurnStart)
  )
    throw new NoticeBehindQueuedError();
}

interface QueueParentSystemMessageArgs extends ParentSystemMessageTaxonomy {
  input: PromptInput[];
  parentThreadId: string;
}

export interface ParentSystemRenderedMention {
  resource: PromptMentionResource;
  serializedText: string;
}

export interface ParentSystemThreadMentionSource {
  id: string;
  projectId: string;
  title: string | null;
}

interface ParentSystemTextSegment {
  kind: "text";
  text: string;
}

interface ParentSystemMentionSegment {
  kind: "mention";
  mention: ParentSystemRenderedMention;
}

export type ParentSystemInputSegment =
  | ParentSystemTextSegment
  | ParentSystemMentionSegment;

interface BuildParentSystemInputFromSegmentsArgs {
  segments: readonly ParentSystemInputSegment[];
}

interface BuildParentSystemInputFromTemplateSlotArgs {
  renderedText: string;
  segments: readonly ParentSystemInputSegment[];
  slot: string;
}

interface BuildParentSystemThreadMentionArgs {
  thread: ParentSystemThreadMentionSource;
}

interface RenderedParentSystemSlotParts {
  prefix: string;
  suffix: string;
}

interface QueueReadyParentSystemMessageArgs extends ParentSystemMessageTaxonomy {
  environment: ReadyThreadEnvironment;
  execution: ResolvedThreadExecutionOptions;
  fresh?: boolean;
  input: PromptInput[];
  sendNow?: boolean;
  thread: Thread;
}

/**
 * A Stop that landed while the notice was being prepared holds it: throwing
 * rolls the dispatch back, and the caller queues it paused (#917).
 */
function throwIfStopHoldsNotice(
  tx: DbTransaction,
  args: QueueReadyParentSystemMessageArgs,
  current: Thread | null,
): void {
  throwIfStale(args);
  if (args.sendNow || current === null) return;
  if (
    current.status === "stopping" ||
    (current.updatedAt !== args.thread.updatedAt &&
      isThreadQueueAutoSendPaused(tx, current.id))
  ) {
    throw createQueuedMessageAutoSendPausedError();
  }
  throwIfBehindQueuedNotice(tx, args, current.id);
}

interface QueueActiveParentSystemMessageInTransactionArgs extends QueueReadyParentSystemMessageArgs {
  preparedCommand: PreparedTurnSubmitCommandPayload;
}

function parentSystemTurnRequestFields(
  args: QueueReadyParentSystemMessageArgs,
) {
  return {
    threadId: args.thread.id,
    environmentId: args.environment.id,
    type: "client/turn/requested",
    input: args.input,
    execution: args.execution,
    initiator: "system",
    senderThreadId: null,
    systemMessageKind: args.systemMessageKind,
    systemMessageSubject: args.systemMessageSubject,
    requestMethod: "turn/start",
    source: PARENT_SYSTEM_MESSAGE_SOURCE,
  } as const;
}

function splitRenderedParentSystemSlot(
  args: BuildParentSystemInputFromTemplateSlotArgs,
): RenderedParentSystemSlotParts {
  const start = args.renderedText.indexOf(args.slot);
  if (start === -1) {
    throw new Error("Parent system template slot was not found in message");
  }
  const next = args.renderedText.indexOf(args.slot, start + args.slot.length);
  if (next !== -1) {
    throw new Error("Parent system template slot must be unique in message");
  }

  return {
    prefix: args.renderedText.slice(0, start),
    suffix: args.renderedText.slice(start + args.slot.length),
  };
}

export function buildParentSystemInputFromSegments(
  args: BuildParentSystemInputFromSegmentsArgs,
): PromptInput[] {
  let text = "";
  const mentions: PromptTextMention[] = [];

  for (const segment of args.segments) {
    if (segment.kind === "text") {
      text += segment.text;
      continue;
    }

    if (segment.mention.serializedText.length === 0) {
      throw new Error("Parent system mention text must not be empty");
    }
    const start = text.length;
    text += segment.mention.serializedText;
    mentions.push({
      start,
      end: text.length,
      resource: segment.mention.resource,
    });
  }

  return [{ type: "text", text, mentions }];
}

export function buildParentSystemInputFromTemplateSlot(
  args: BuildParentSystemInputFromTemplateSlotArgs,
): PromptInput[] {
  const parts = splitRenderedParentSystemSlot(args);
  return buildParentSystemInputFromSegments({
    segments: [
      { kind: "text", text: parts.prefix },
      ...args.segments,
      { kind: "text", text: parts.suffix },
    ],
  });
}

export function parentSystemThreadLabel(thread: {
  id: string;
  title: string | null;
}): string {
  return thread.title?.trim() || thread.id;
}

export function buildParentSystemThreadMention(
  args: BuildParentSystemThreadMentionArgs,
): ParentSystemRenderedMention {
  return {
    serializedText: `@thread:${args.thread.id}`,
    resource: {
      kind: "thread",
      label: parentSystemThreadLabel(args.thread),
      projectId: args.thread.projectId,
      threadId: args.thread.id,
    },
  };
}

function queueActiveParentSystemMessageInTransaction(
  tx: DbTransaction,
  args: QueueActiveParentSystemMessageInTransactionArgs,
): Extract<HostDaemonCommand, { type: "turn.submit" }> | null {
  const currentThread = getThread(tx, args.thread.id);
  throwIfStopHoldsNotice(tx, args, currentThread);
  if (
    !currentThread ||
    currentThread.environmentId !== args.environment.id ||
    currentThread.status !== "active" ||
    currentThread.archivedAt !== null ||
    currentThread.deletedAt !== null
  ) {
    return null;
  }
  if (isManualCompactionActive({ db: tx }, currentThread)) {
    throw new ThreadCompactionInProgressError();
  }

  const expectedSteerTurnId = getActiveTurnId({ db: tx }, args.thread.id);
  const request = appendClientTurnEventInTransaction(tx, {
    ...parentSystemTurnRequestFields(args),
    ...planStamp(
      args.thread.providerId,
      args.preparedCommand.options.promptMode,
    ),
    target: {
      kind: "auto",
      expectedTurnId: expectedSteerTurnId,
    },
  });
  return addRequestIdToTurnSubmitCommandPayload({
    requestId: request.requestId,
    preparedCommand: {
      ...args.preparedCommand,
      target: {
        mode: "auto",
        expectedTurnId: expectedSteerTurnId,
      },
    },
  });
}

async function queueActiveParentSystemMessage(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: QueueReadyParentSystemMessageArgs,
): Promise<boolean> {
  const expectedSteerTurnId = getActiveTurnId(deps, args.thread.id);
  if (expectedSteerTurnId === null) {
    throwIfStale(args, true);
    // Synchronous, like the write below, so nothing queues in between. One
    // waiting for this same start may go first: this one waits behind it.
    throwIfBehindQueuedNotice(deps.db, args, args.thread.id, false);
    const outcome = queueInputForStartingTurn(deps, {
      claimed: null,
      input: {
        input: args.input,
        execution: args.execution,
        payload: { kind: "inline" },
        senderThreadId: null,
        systemNotice: {
          kind: args.systemMessageKind,
          subject: args.systemMessageSubject,
          childReport: args.childReport,
          interactionId: args.interactionId,
        },
      },
      threadId: args.thread.id,
    });
    if (outcome.kind === "queued") return true;
    if (outcome.kind === "dispatched") return false;
    if (outcome.kind === "retry") {
      return queueParentSystemMessageForChangedThread(
        deps,
        args,
        outcome.thread,
      );
    }
  }
  await ensureHostSessionReadyForWork(deps, {
    hostId: args.environment.hostId,
  });
  const preparedCommand = await prepareTurnSubmitCommandPayload(deps, {
    thread: args.thread,
    input: args.input,
    execution: args.execution,
    permissionEscalation: "ask",
    target: {
      mode: "auto",
      expectedTurnId: expectedSteerTurnId,
    },
    environment: {
      id: args.environment.id,
      hostId: args.environment.hostId,
      path: args.environment.path,
      status: args.environment.status,
    },
  });

  const command = deps.db.transaction(
    (tx) =>
      queueActiveParentSystemMessageInTransaction(tx, {
        ...args,
        preparedCommand,
      }),
    { behavior: "immediate" },
  );
  if (command === null) {
    return queueParentSystemMessageForChangedThread(
      deps,
      args,
      getThread(deps.db, args.thread.id),
    );
  }

  deps.hub.notifyThread(args.thread.id, ["events-appended"], {
    eventTypes: ["client/turn/requested"],
  });
  startLiveHostCommand(deps, {
    command,
    hostId: args.environment.hostId,
    timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
    onError: ({ error }) => {
      deps.logger.warn(
        { err: error, threadId: args.thread.id },
        "Live active parent system message command failed",
      );
    },
  });
  return true;
}

/**
 * The thread changed status while the notice was being prepared, so the notice
 * is decided again against the thread as it is now: a turn another sender
 * started gets it as a steer, and a turn that ended gets it as a new turn.
 * False only when the thread is gone or moved to another environment.
 */
async function queueParentSystemMessageForChangedThread(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: QueueReadyParentSystemMessageArgs,
  currentThread: Thread | null,
): Promise<boolean> {
  if (
    currentThread === null ||
    currentThread.archivedAt !== null ||
    currentThread.deletedAt !== null ||
    currentThread.environmentId !== args.environment.id
  ) {
    return false;
  }
  // A Stop that landed meanwhile holds the notice (#917).
  if (
    currentThread.status === "stopping" ||
    (!args.sendNow && isThreadQueueAutoSendPaused(deps.db, currentThread.id))
  ) {
    throw createQueuedMessageAutoSendPausedError();
  }
  deps.logger.info(
    {
      threadId: currentThread.id,
      from: args.thread.status,
      to: currentThread.status,
      systemMessageKind: args.systemMessageKind,
    },
    "Parent system message decided again after its thread changed",
  );
  return queueReadyParentSystemMessage(deps, {
    ...args,
    thread: currentThread,
  });
}

async function queueReadyParentSystemMessage(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: QueueReadyParentSystemMessageArgs,
): Promise<boolean> {
  if (args.thread.status === "active") {
    return queueActiveParentSystemMessage(deps, args);
  }

  const requestId = createClientTurnRequestId();

  const command = await prepareReadyThreadTurnCommand(deps, {
    thread: args.thread,
    fork: null,
    input: args.input,
    requestId,
    execution: args.execution,
    permissionEscalation: "ask",
    environment: {
      id: args.environment.id,
      hostId: args.environment.hostId,
      path: args.environment.path,
      status: args.environment.status,
    },
    projectId: args.thread.projectId,
    providerId: args.thread.providerId,
    syncGeneratedTitle: false,
  });
  // Preparing the command reads from the host, which is slow on a busy
  // machine. Another sender can start a turn meanwhile, and `run.started` has
  // no transition from `active` (#1341).
  const outcome = deps.db.transaction(
    (tx): { changedTo: Thread | null } | { activeThread: Thread | null } => {
      const current = getThread(tx, args.thread.id);
      throwIfStopHoldsNotice(tx, args, current);
      if (current === null || current.status !== args.thread.status) {
        return { changedTo: current };
      }
      ensureThreadCanStartRequest(args.thread);
      appendPreparedClientTurnRequestedEventWithNotificationInTransaction(tx, {
        ...parentSystemTurnRequestFields(args),
        ...planStamp(
          args.thread.providerId,
          command.command.options.promptMode,
        ),
        target: { kind: "new-turn" },
        requestId,
      });
      // Like a user's send, a fresh session's start marks the thread active,
      // so a second notice joins the starting turn instead of sending a
      // competing `thread.start` the host refuses (#1584).
      if (
        command.mode !== "turn.submit" &&
        current.status !== "idle" &&
        current.status !== "error"
      ) {
        return { activeThread: null };
      }
      return {
        activeThread: requireThreadLifecycleEventApplied(
          applyLoggedThreadLifecycleEventInTransaction(
            { db: tx, logger: deps.logger },
            { event: { type: "run.started" }, threadId: args.thread.id },
          ),
        ),
      };
    },
    { behavior: "immediate" },
  );
  if ("changedTo" in outcome) {
    return queueParentSystemMessageForChangedThread(
      deps,
      args,
      outcome.changedTo,
    );
  }
  const { activeThread } = outcome;
  deps.hub.notifyThread(args.thread.id, ["events-appended"], {
    eventTypes: ["client/turn/requested"],
  });
  startLiveHostCommand(deps, {
    command: command.command,
    hostId: args.environment.hostId,
    timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
    onError: ({ error }) => {
      deps.logger.warn(
        { err: error, threadId: args.thread.id },
        "Live parent system message command failed",
      );
    },
  });
  if (activeThread) {
    deps.hub.notifyThread(
      args.thread.id,
      ["status-changed"],
      buildThreadStatusChangeMetadata(deps, activeThread),
    );
  }
  return true;
}

export async function queueParentSystemMessage(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: QueueParentSystemMessageArgs,
): Promise<boolean> {
  const parentThread = getThread(deps.db, args.parentThreadId);
  if (
    !parentThread ||
    parentThread.archivedAt !== null ||
    parentThread.deletedAt !== null
  ) {
    return false;
  }
  if (parentThread.executionTarget === "cloud") {
    deps.logger.warn(
      {
        parentThreadId: parentThread.id,
        systemMessageKind: args.systemMessageKind,
      },
      "Parent system message dropped: Cloud parents can't receive it",
    );
    return false;
  }
  const hasPendingInteraction =
    deps.pendingInteractions.hasPendingThreadInteraction(parentThread.id);
  // A Stop, a plan limit, or a failed login holds the notice (#917, #1723, #2019).
  // So does an older notice still queued for a turn end, such as one a Stop
  // held: this one waits behind it, not in the running turn and not on an
  // interaction that would release it first (#2253). One waiting for a turn
  // to start counts too, unless that turn is still starting: this one then
  // waits for the same start, behind it.
  let behind = hasQueuedThreadNoticeWaitingForTurnEnd(
    deps.db,
    parentThread.id,
    parentThread.status !== "active" ||
      getActiveTurnId(deps, parentThread.id) !== null,
  );
  let compacting = isManualCompactionActive(deps, parentThread);
  let held = behind || compacting;
  // Delivery throws only before it sends anything, so a notice that hit an
  // offline host or a transient fault stays queued instead of being lost: a
  // reconnect, the idle sweep, or the next turn end retries it (#917).
  let failed = false;
  if (!hasPendingInteraction && args.toldRequest === undefined && !held) {
    try {
      const delivered = await deliverParentSystemMessage(deps, {
        childReport: args.childReport,
        fresh: true,
        input: args.input,
        interactionId: args.interactionId,
        parentThread,
        stillAccurate: args.stillAccurate,
        stillCurrent: args.stillCurrent,
        systemMessageKind: args.systemMessageKind,
        systemMessageSubject: args.systemMessageSubject,
      });
      const current = delivered ? null : getThread(deps.db, parentThread.id);
      // Dropping is right for a thread that is gone. For one still here, it
      // means a report was lost, and we want to hear about it.
      if (current && current.archivedAt === null && current.deletedAt === null) {
        deps.logger.warn(
          {
            parentThreadId: parentThread.id,
            systemMessageKind: args.systemMessageKind,
          },
          "Parent system message dropped for a thread that still exists",
        );
        captureQueueDeliveryProblem(deps, {
          outcome: "dropped",
          error: null,
          notice: args.systemMessageKind,
          threadId: parentThread.id,
        });
      }
      return delivered;
    } catch (error) {
      if (error instanceof UnsentParentSystemMessageError) throw error;
      behind = error instanceof NoticeBehindQueuedError;
      compacting = error instanceof ThreadCompactionInProgressError;
      held = behind || compacting || isQueuedMessageAutoSendPausedError(error);
      failed = !held && !(error instanceof ThreadContextClearInProgressError);
      if (failed) {
        deps.logger.warn(
          { err: error, parentThreadId: parentThread.id },
          "Parent system message kept queued after a failed delivery",
        );
      }
    }
  }
  const { host } = failed
    ? dispatchEnvironmentAndHost(deps, parentThread.environmentId)
    : { host: null };

  const execution = await buildExecutionOptions(
    deps,
    {},
    {
      threadId: parentThread.id,
    },
  );
  throwIfStale(args, true);
  createQueuedThreadMessage(deps.db, deps.hub, {
    threadId: parentThread.id,
    content: args.input,
    senderThreadId: null,
    model: execution.model,
    reasoningLevel: execution.reasoningLevel,
    permissionMode: execution.permissionMode,
    serviceTier: execution.serviceTier,
    // A held repeat of a tell waits for its turn, not the approval (#2671).
    waitingOn:
      hasPendingInteraction && args.toldRequest === undefined && !behind
        ? { kind: "interaction" }
        : host?.status === "disconnected"
          ? { kind: "host-offline", hostName: host.name }
          : { kind: "thread-busy" },
    sendAt: null,
    payload: { kind: "inline" },
    systemNotice: {
      kind: args.systemMessageKind,
      subject: args.systemMessageSubject,
      childReport: args.childReport,
      interactionId: args.interactionId,
      toldRequest: args.toldRequest,
    },
  });
  const current =
    behind || compacting ? getThread(deps.db, parentThread.id) : null;
  if (
    current !== null &&
    !hasPendingInteraction &&
    isNoticeWakeStatus(current.status) &&
    !isThreadQueueAutoSendPaused(deps.db, current.id) &&
    failureHold(deps.db, current) === null
  ) {
    // This notice would have woken the parent, so the oldest one whose hold
    // cleared does, and the rest join its turn (#2253). A Stop, plan limit,
    // or failed login still holds them all, as delivery would (#917, #1723).
    requestQueuedMessageDispatch(deps, {
      kind: "notice-wake",
      threadId: parentThread.id,
    });
  } else if (!hasPendingInteraction && !held && !failed) {
    requestQueuedMessageDispatch(deps, {
      kind: "thread-ready",
      threadId: parentThread.id,
    });
  }
  return true;
}

interface DeliverParentSystemMessageArgs extends ParentSystemMessageTaxonomy {
  /** A notice that never queued, so it must not pass one that did (#2253). */
  fresh?: boolean;
  input: PromptInput[];
  parentThread: Thread;
  /** An explicit `queue send`, which releases the manual-stop hold. */
  sendNow?: boolean;
}

/**
 * Dispatches a parent-system notice, with no interaction check of its own.
 *
 * Split out so the queue drain can deliver a notice that QUEUED on an
 * interaction without re-entering the check that queued it — which, on a
 * thread whose interaction settled a moment ago, would otherwise be a race
 * that could queue a second copy of the same notice.
 *
 * Every notice path ends here, so this is where a manual Stop holds them: the
 * parent stays stopped until the user sends a message or `queue send` (#821).
 * A plan limit or a failed login holds them the same way, so each one doesn't
 * wake the parent into the same refusal (#1723, #2019).
 */
export async function deliverParentSystemMessage(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: DeliverParentSystemMessageArgs,
): Promise<boolean> {
  const delivered = await withThreadSendGuard(args.parentThread.id, () =>
    deliverParentSystemMessageWithContextGuard(deps, args),
  );
  // A child given new input moved on: its parent hears a held report now (#2671).
  if (delivered)
    void releaseMovedOnChildNotices(
      deps,
      args.parentThread.parentThreadId,
    ).catch(() => undefined);
  return delivered;
}

async function deliverParentSystemMessageWithContextGuard(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: DeliverParentSystemMessageArgs,
): Promise<boolean> {
  const { parentThread } = args;
  // A stopping parent can't start a turn, even on `queue send`: the notice
  // waits for the stop to land instead of failing (#917).
  if (
    parentThread.status === "stopping" ||
    (!args.sendNow &&
      (isThreadQueueAutoSendPaused(deps.db, parentThread.id) ||
        failureHold(deps.db, parentThread) !== null))
  ) {
    throw createQueuedMessageAutoSendPausedError();
  }
  if (isManualCompactionActive(deps, parentThread)) {
    throw new ThreadCompactionInProgressError();
  }
  const { environment } = requireThreadEnvironment(deps.db, parentThread.id);
  await restoreParkedWorktree(deps, parentThread.id, environment.id);
  const execution = await buildExecutionOptions(
    deps,
    {},
    {
      threadId: parentThread.id,
    },
  );
  if (
    await dispatchTurnDuringReprovision({
      beforeRequestAppendInTransaction: ({ tx }) => {
        throwIfStale(args);
        throwIfBehindQueuedNotice(tx, args, parentThread.id);
      },
      deps,
      environment,
      execution,
      initiator: "system",
      input: args.input,
      senderThreadId: null,
      systemMessageKind: args.systemMessageKind,
      systemMessageSubject: args.systemMessageSubject,
      thread: parentThread,
    })
  ) {
    return true;
  }

  const readyEnvironment = requireReadyThreadEnvironment(
    deps,
    getEnvironment(deps.db, environment.id) ?? environment,
  );
  return await queueReadyParentSystemMessage(deps, {
    childReport: args.childReport,
    fresh: args.fresh,
    interactionId: args.interactionId,
    thread: parentThread,
    input: args.input,
    execution,
    environment: readyEnvironment,
    sendNow: args.sendNow,
    stillAccurate: args.stillAccurate,
    stillCurrent: args.stillCurrent,
    systemMessageKind: args.systemMessageKind,
    systemMessageSubject: args.systemMessageSubject,
  });
}
