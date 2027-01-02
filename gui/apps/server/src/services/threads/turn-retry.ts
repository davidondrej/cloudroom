import { and, desc, eq, gt, sql } from "drizzle-orm";
import {
  createEventId,
  deleteQueuedThreadMessage,
  deleteQueuedThreadRetries,
  events,
  getLatestCompletedThreadContextClearSequence,
  getLatestThreadOutputEventRow,
  getLatestThreadSequence,
  getThread,
  hasQueuedRetryOfTurnRequest,
  listStoredTurnInputAcceptedRowsByClientRequestIds,
} from "@cloudroom/db";
import {
  permissionModeSchema,
  providerErrorCategorySchema,
  THREAD_ACCOUNT_SWITCH_OPERATION,
  threadScope,
} from "@cloudroom/domain";
import type {
  ClientTurnRequestId,
  PermissionMode,
  PromptInput,
  SystemThreadInterruptedEventData,
  Thread,
} from "@cloudroom/domain";
import type {
  RetryTurnRequest,
  RetryTurnResponse,
  SendMessageRequest,
} from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import { emitPluginMessageCancelled } from "../plugins/plugin-thread-events.js";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import { queueChildThreadContinuedNotificationBestEffort } from "./child-thread-notifications.js";
import {
  hasHistorySeed,
  stripLeadingHistorySeeds,
} from "./deferred-first-turn-context.js";
import { attemptDispatch } from "./dispatch-attempt.js";
import { isNeverStopInFlight } from "./never-stop.js";
import { threadOutputText } from "./thread-data.js";
import { appendThreadEvent, switchedProviderSince } from "./thread-events.js";
import { toThreadQueuedMessage } from "./thread-queued-messages.js";
import { latestSessionResetSequence } from "./thread-transcript.js";
import {
  loadFailedTurn,
  loadFailedTurnInterruption,
  loadProviderError,
  piDeliveryUncertain,
  RETRY_NUDGE_PREFIX,
  retryChain,
  wasFailedTurnInputAccepted,
  type FailedTurnRecord,
} from "./turn-failed.js";

type TurnRetryDeps = LoggedPendingInteractionWorkSessionDeps;

/**
 * True when this original request already has a retry row, waiting or claimed.
 *
 * One failure earns at most one live retry: a second row would re-submit the
 * same turn twice, which the user would see as two identical retry cards and
 * the provider as two identical turns.
 */
function hasQueuedRetryFor(
  deps: Pick<TurnRetryDeps, "db">,
  args: { threadId: string; originalRequestId: string },
): boolean {
  return hasQueuedRetryOfTurnRequest(deps.db, {
    threadId: args.threadId,
    retryOfTurnRequestId: args.originalRequestId,
  });
}

/**
 * The failed turn a retry re-submits.
 *
 * A thread has exactly one retryable turn: its most recent one, whose failure
 * is what put it in `error`. Anything earlier has already been answered by the
 * turns after it, so re-submitting it would ask the provider to redo work the
 * conversation has moved past. `turnRequestId` therefore ASSERTS which turn the
 * caller means rather than selecting among several — it is how a retry policy
 * that decided on one failure refuses to act on a different one it never saw.
 */
function requireFailedTurn(
  deps: Pick<TurnRetryDeps, "db">,
  args: { thread: Thread; turnRequestId: ClientTurnRequestId | null },
) {
  const { thread } = args;
  if (thread.status !== "error") {
    throw new ApiError(
      409,
      "no_failed_turn",
      `Thread ${thread.id} has no failed turn to retry: it is ${thread.status}.`,
    );
  }
  const failed = loadFailedTurn(deps.db, thread.id);
  if (failed === null) {
    throw new ApiError(
      409,
      "no_failed_turn",
      `Thread ${thread.id} failed before it dispatched a turn, so there is nothing to retry.`,
    );
  }
  if (
    args.turnRequestId !== null &&
    args.turnRequestId !== failed.request.requestId
  ) {
    throw new ApiError(
      409,
      "no_failed_turn",
      `Turn ${args.turnRequestId} is not the failed turn on thread ${thread.id}; its most recent turn is ${failed.request.requestId}.`,
    );
  }
  return failed;
}

export interface RetryFailedTurnArgs {
  thread: Thread;
  request: RetryTurnRequest;
  /** Runs once the retry is checked and reserved, before it dispatches; throwing cancels it (a fresh session, #335). */
  prepare?: (failed: FailedTurnRecord) => Promise<void | { replay: FailedTurnRecord }>;
}

// The last reply the user saw: the agent may hold replies that never reached them (#2636). Only one since the last
// context clear: the agent no longer has the ones before it, and a harness switch carries none of them.
function lastSeenReplyText(
  deps: Pick<TurnRetryDeps, "db">,
  threadId: string,
): string {
  const row = getLatestThreadOutputEventRow(deps.db, { threadId });
  const clearedAt =
    getLatestCompletedThreadContextClearSequence(deps.db, { threadId }) ?? 0;
  const seen =
    row !== null && row.sequence > clearedAt
      ? threadOutputText(row)?.replace(/\s+/g, " ").trim()
      : undefined;
  return seen
    ? `The last reply the user saw from you starts: "${seen.length > 120 ? `${seen.slice(0, 120)}…` : seen}" They may not have seen anything you wrote after it.`
    : "The user has seen no reply from you yet.";
}

/**
 * A host restart or lost connection ends the turn without telling the agent.
 * A restart also ends Claude's bridge, and Claude then records the tool call
 * nobody answered with its own refusal text (#2732). A lost connection keeps
 * the bridge and Claude running, so it writes none.
 */
function continueAfterHostLossText(
  stop: SystemThreadInterruptedEventData,
  providerId: string,
  saw: string,
): string {
  const lost = stop.cause === "host-connection-lost";
  const refusals =
    !lost && providerId === "claude-code"
      ? ` A tool result in that turn reading "The user doesn't want to take this action right now" or "[Request interrupted by user for tool use]" came from the restart. Other refusals, like "Permission request denied" or "The user rejected this plan", were the user's and still stand. If unsure, ask the user instead of rerunning.`
      : "";
  return `${RETRY_NUDGE_PREFIX} ${lost ? "Cloudroom lost its connection to the computer you run on" : "Cloudroom restarted"} during your last turn. This is not a message from the user. ${saw}${refusals} Commands you had running, background ones too, may have stopped: check their output before you rerun them. Continue the task that was in progress.`;
}

// Why the failed turn stopped, so the agent isn't told to resume blind (#3031). A provider error counts only when it
// came from the turn that took this request: another turn's error, even a later one, says nothing about this one.
function failureReason(
  deps: Pick<TurnRetryDeps, "db">,
  args: { threadId: string; failed: FailedTurnRecord },
): string {
  const turnId = listStoredTurnInputAcceptedRowsByClientRequestIds(deps.db, {
    threadId: args.threadId,
    clientRequestIds: [args.failed.request.requestId],
    afterSequence: args.failed.requestSequence,
  })[0]?.turnId;
  // That turn's last error it didn't recover from on its own.
  const row =
    turnId == null
      ? undefined
      : deps.db
          .select({
            category: sql<unknown>`json_extract(${events.data}, '$.errorInfo.category')`,
          })
          .from(events)
          .where(
            and(
              eq(events.threadId, args.threadId),
              eq(events.type, "provider/error"),
              eq(events.turnId, turnId),
              gt(events.sequence, args.failed.requestSequence),
              sql`coalesce(json_extract(${events.data}, '$.willRetry'), 0) != 1`,
            ),
          )
          .orderBy(desc(events.sequence))
          .limit(1)
          .get();
  const category = providerErrorCategorySchema.safeParse(row?.category).data;
  return category === undefined || category === "unknown"
    ? ""
    : ` (${category})`;
}

/**
 * What the re-attempt sends, decided by the provider's own acceptance record.
 *
 * An input the provider never accepted must be re-sent verbatim: the request
 * died at the door, the provider has no record of it, and the retry asks the
 * original question for the first time the provider will hear it. An input
 * the provider DID accept is already in its conversation — the failed attempt
 * left the message (and possibly partial output) in the provider session,
 * which no provider rolls back — so re-sending it would ask the same question
 * twice in a row; a continuation nudge is the honest re-attempt there.
 *
 * Either way the blocks are `agent-only`: the user's message stays where it
 * was, on the attempt that failed, using the same projection rule that has
 * always hidden system continuations.
 */
function retryInput(
  deps: Pick<TurnRetryDeps, "db">,
  args: { threadId: string; failed: FailedTurnRecord; providerId: string; accepted: boolean },
): { input: PromptInput[]; inputGroups?: PromptInput[][] } {
  if (args.accepted) {
    const stop = loadFailedTurnInterruption(deps.db, args);
    const saw = lastSeenReplyText(deps, args.threadId);
    return {
      input: [
        {
          type: "text",
          // Tagged like the other Cloudroom notices, so the provider transcript doesn't read it as the user typing (#2219).
          text:
            stop?.reason === "host-daemon-restarted"
              ? continueAfterHostLossText(stop, args.providerId, saw)
              : `${RETRY_NUDGE_PREFIX} your last turn stopped with an error${failureReason(deps, args)} before it finished. This is not a message from the user. ${saw} Actions in that turn may have succeeded: check which ones did before you repeat any, and if the task is done, say so. Continue the task that was in progress.`,
          mentions: [],
          visibility: "agent-only",
        },
      ],
    };
  }
  const agentOnly = (block: PromptInput): PromptInput => ({
    ...block,
    visibility: "agent-only",
  });
  const groups = args.failed.request.inputGroups;
  // Never resurrect a history seed from before a context clear, newer harness switch, or message edit.
  const hasSeed =
    hasHistorySeed(args.failed.request.input) ||
    (groups?.[0] !== undefined && hasHistorySeed(groups[0]));
  const superseded =
    hasSeed &&
    latestSessionResetSequence(deps.db, args.threadId) >
      args.failed.requestSequence;
  const sanitize = (blocks: PromptInput[]) =>
    (superseded ? stripLeadingHistorySeeds(blocks) : blocks).map(agentOnly);
  const sanitizedGroups = groups
    ?.map((group, index) =>
      index === 0 ? sanitize(group) : group.map(agentOnly),
    )
    .filter((group) => group.length > 0);
  return {
    input: sanitize(args.failed.request.input),
    ...(sanitizedGroups !== undefined && sanitizedGroups.length > 0
      ? { inputGroups: sanitizedGroups }
      : {}),
  };
}

/** How agents say they don't know a model: Claude Code, then Codex. Others send no code for it. */
const MODEL_NOT_FOUND_CODES = new Set(["model_not_found", "modelNotFound"]);

/**
 * Refuses to replay a model the provider rejected as unknown (#3048).
 *
 * A retry replays the failed attempt's model, so on the same provider it only
 * earns the same 404, and a script that retries every failure resubmits it
 * forever. Naming the provider and model tells the caller what to change: a
 * new message with another model runs, and after a switch to another provider
 * a retry resolves the thread's current settings.
 */
function refuseRejectedModelReplay(
  deps: Pick<TurnRetryDeps, "db" | "providerRegistry">,
  args: { thread: Thread; failed: FailedTurnRecord },
): void {
  const failed = { threadId: args.thread.id, failed: args.failed };
  const errorInfo = loadProviderError(deps.db, failed)?.errorInfo;
  if (
    !MODEL_NOT_FOUND_CODES.has(errorInfo?.providerCode ?? "") ||
    switchedProviderSince(deps, args.thread.id, {
      sequence: args.failed.requestSequence,
    })
  ) {
    return;
  }
  const { providerId } = args.thread;
  const { model } = args.failed.request.execution;
  const name =
    deps.providerRegistry.get(providerId)?.info.displayName ?? providerId;
  const status =
    errorInfo?.httpStatusCode == null
      ? ""
      : ` (HTTP ${errorInfo.httpStatusCode})`;
  throw new ApiError(
    409,
    "model_rejected",
    `${name} rejected the model "${model}" as unknown${status}, so a retry would fail the same way. Send the message again with a model ${name} has.`,
    { details: { providerId, model } },
  );
}

/**
 * The failed attempt's own execution tuple, replayed explicitly.
 *
 * A retry re-runs a turn the user already sent, so it runs the way that turn
 * ran — not the way the thread would resolve a NEW message today. Without
 * this, a thread-level model override changed between the failure and the
 * retry would silently swap the model under a turn nobody re-composed. A
 * legacy-recorded permission mode that the request schema no longer accepts
 * is the one field left to re-resolution.
 *
 * After a switch to another provider the old tuple names the old provider's
 * model, which the new one rejects (#1571), so the retry resolves the thread's
 * current settings, as a new message would. The same when the user confirmed
 * another model for this retry ("Continue with Auto"): it runs on that one.
 */
function retryExecution(
  deps: Pick<TurnRetryDeps, "db">,
  args: { threadId: string; failed: FailedTurnRecord; confirmedModel?: string | undefined },
): {
  model?: string;
  reasoningLevel?: SendMessageRequest["reasoningLevel"];
  serviceTier?: SendMessageRequest["serviceTier"];
  permissionMode?: PermissionMode;
} {
  if (
    switchedProviderSince(deps, args.threadId, {
      sequence: args.failed.requestSequence,
    })
  )
    return {};
  const { execution } = args.failed.request;
  if (args.confirmedModel && args.confirmedModel !== execution.model)
    return { model: args.confirmedModel };
  const permissionMode = permissionModeSchema.safeParse(
    execution.permissionMode,
  ).data;
  return {
    model: execution.model,
    reasoningLevel: execution.reasoningLevel,
    serviceTier: execution.serviceTier,
    ...(permissionMode === undefined ? {} : { permissionMode }),
  };
}

/**
 * Originals with a retry currently being decided in this process.
 *
 * The queued-row check below cannot see a concurrent call that has passed it
 * but not yet written anything — two clients clicking Retry together would
 * both dispatch. One failure earns one retry, so the second caller gets the
 * same 409 a queued duplicate gets.
 */
const retriesInFlight = new Set<string>();

const explicitStops = new Map<string, { sequence: number; chosen: boolean }>();

/** `chosen: false` for a stop nobody asked for as a Stop, like a harness switch's. */
export function cancelRetriesForExplicitStop(
  deps: Pick<TurnRetryDeps, "db" | "hub">,
  threadId: string,
  options: { chosen?: false } = {},
): number {
  explicitStops.delete(threadId);
  explicitStops.set(threadId, {
    sequence: getLatestThreadSequence(deps.db, { threadId }),
    chosen: options.chosen !== false,
  });
  if (explicitStops.size > 1_000) {
    explicitStops.delete(explicitStops.keys().next().value ?? threadId);
  }
  const cancelled = deleteQueuedThreadRetries(deps.db, deps.hub, threadId);
  for (const row of cancelled) {
    emitPluginMessageCancelled(toThreadQueuedMessage(row));
  }
  return cancelled.length;
}

/** The thread's latest sequence at its last Stop someone chose, if this server saw it (#2137). */
export function chosenStopSequence(threadId: string): number | null {
  const stop = explicitStops.get(threadId);
  return stop?.chosen ? stop.sequence : null;
}

function stoppedWhileScheduling(threadId: string): ApiError {
  return new ApiError(
    409,
    "no_failed_turn",
    `Thread ${threadId} was stopped while its retry was being scheduled.`,
  );
}

function supersededWhileScheduling(threadId: string): ApiError {
  return new ApiError(
    409,
    "no_failed_turn",
    `Thread ${threadId} got a newer message while its retry was being scheduled.`,
  );
}

function revivedWhileScheduling(threadId: string): ApiError {
  return new ApiError(
    409,
    "no_failed_turn",
    `Thread ${threadId} is no longer failed: its turn came back while its retry was being scheduled.`,
  );
}

/**
 * Re-submits a failed turn.
 *
 * The retry is an ordinary dispatch attempt carrying a `retry` payload, which
 * is what makes it behave like everything else: a `sendAt` in the future queues
 * it on the clock, a busy thread queues it behind the running turn, and the
 * `message.dispatch` hook still gets to hold it — so a retry coming back after
 * a rate-limit window respects a limiter that is at capacity instead of jumping
 * the queue. What the attempt carries is `retryInput` and `retryExecution` decide.
 */
export async function retryFailedTurn(
  deps: TurnRetryDeps,
  args: RetryFailedTurnArgs,
): Promise<RetryTurnResponse> {
  const { request, thread } = args;
  if (isNeverStopInFlight(thread.id)) {
    throw new ApiError(
      409,
      "never_stop_bridging",
      `Never Stop is bridging thread ${thread.id} onto Cloudroom Agent.`,
    );
  }
  const failed = requireFailedTurn(deps, {
    thread,
    turnRequestId: request.turnRequestId,
  });
  const stop = explicitStops.get(thread.id);
  if (
    request.turnRequestId !== null &&
    stop !== undefined &&
    stop.sequence >= failed.requestSequence
  ) {
    throw new ApiError(
      409,
      "no_failed_turn",
      `Thread ${thread.id} was stopped after turn ${failed.request.requestId} failed.`,
    );
  }
  // Automatic retries must still stop on an unknown model (#3048).
  if (!request.confirmedModel) {
    refuseRejectedModelReplay(deps, { thread, failed });
  }
  const chain = retryChain(failed.request);
  const originalRequestId = chain.originalRequestId;
  const inFlightKey = `${thread.id}:${originalRequestId}`;
  if (
    retriesInFlight.has(inFlightKey) ||
    hasQueuedRetryFor(deps, { threadId: thread.id, originalRequestId })
  ) {
    throw new ApiError(
      409,
      "retry_already_queued",
      `Turn ${originalRequestId} already has a retry waiting on thread ${thread.id}.`,
    );
  }
  retriesInFlight.add(inFlightKey);
  try {
    // A request the provider took but never ran is sent again itself (a lost Claude session, #5307).
    const replay = (await args.prepare?.(failed))?.replay;
    const acceptance = { threadId: thread.id, failed };
    const accepted = !replay && wasFailedTurnInputAccepted(deps.db, acceptance);
    const replayPiInput = !accepted && thread.providerId === "pi" && thread.executionTarget !== "cloud";
    const checkPiDelivery = () => {
      if (!replayPiInput || !piDeliveryUncertain(deps.db, acceptance)) return;
      throw new ApiError(
        409,
        "delivery_uncertain",
        "Pi may have started this request before the connection was lost. Check the thread and any work it did before sending the message again.",
      );
    };
    checkPiDelivery();
    const attempt = chain.attemptNumber + 1;
    // `status` when the dispatch's transaction already read it.
    const cancelledWhileScheduling = (status?: Thread["status"]) =>
      explicitStops.get(thread.id) !== stop
        ? stoppedWhileScheduling(thread.id)
        : loadFailedTurn(deps.db, thread.id)?.requestSequence !==
            failed.requestSequence
          ? supersededWhileScheduling(thread.id)
          : // A reconnect or a late success revived it: its turn never stopped (#2636).
            (status ?? getThread(deps.db, thread.id)?.status) !== "error"
            ? revivedWhileScheduling(thread.id)
            : null;
    const outcome = await attemptDispatch(deps, {
      thread,
      payload: {
        // A retry never steers: it re-runs a turn, so a thread that is busy
        // again is something to wait behind rather than to interrupt.
        mode: "queue-if-active",
        ...retryInput(deps, { threadId: thread.id, failed: replay ?? failed, accepted, providerId: thread.providerId }),
        ...retryExecution(deps, { threadId: thread.id, failed, confirmedModel: request.confirmedModel }),
        ...(request.sendAt === null ? {} : { sendAt: request.sendAt }),
      },
      source: { kind: "inline" },
      queuePayload: {
        kind: "retry",
        retryOfTurnRequestId: originalRequestId,
        attempt,
        reason: request.reason,
      },
      pluginSubmission: null,
      retryOf: { requestId: originalRequestId, attempt },
      guest: (replay ?? failed).request.guest,
      beforeDispatch: (_requestId, status) => {
        const cancelled = cancelledWhileScheduling(status);
        if (cancelled !== null) throw cancelled;
        if (replayPiInput && wasFailedTurnInputAccepted(deps.db, acceptance)) {
          throw revivedWhileScheduling(thread.id);
        }
        checkPiDelivery();
      },
      origin: null,
      originPluginId: null,
      startedOnBehalfOf: null,
      trigger: "user",
    });
    const cancelled =
      outcome.kind === "queued" ? cancelledWhileScheduling() : null;
    if (outcome.kind === "queued" && cancelled !== null) {
      if (deleteQueuedThreadMessage(deps.db, deps.hub, outcome.entry.id)) {
        emitPluginMessageCancelled(outcome.entry);
      }
      throw cancelled;
    }
    if (request.accountSwitch) {
      const switched = appendThreadEvent(deps, {
        threadId: thread.id,
        environmentId: thread.environmentId,
        type: "system/operation",
        scope: threadScope(),
        data: {
          operation: THREAD_ACCOUNT_SWITCH_OPERATION,
          operationId: createEventId(),
          status: "completed",
          message: `Continued on ${request.accountSwitch.to}.`,
          metadata: request.accountSwitch,
        },
      });
      // Only a retry that runs continues it; a queued one may never (#2255).
      if (outcome.kind === "dispatched")
        queueChildThreadContinuedNotificationBestEffort(deps, thread, switched);
    }
    if (outcome.kind === "dispatched") {
      return {
        ok: true,
        delivery: "sent",
        turnRequestId: originalRequestId,
        attempt,
      };
    }
    return {
      ok: true,
      delivery: "queued",
      turnRequestId: originalRequestId,
      attempt,
      queuedMessageId: outcome.entry.id,
      // A queued row's `waitingOn` is null only when a drain cleared its wait
      // and is about to re-attempt it — a state this row, just written by the
      // attempt above, cannot be in. The fallback narrows the type honestly.
      waitingOn: outcome.entry.waitingOn ?? { kind: "thread-busy" },
      sendAt: outcome.entry.sendAt,
    };
  } finally {
    retriesInFlight.delete(inFlightKey);
  }
}
