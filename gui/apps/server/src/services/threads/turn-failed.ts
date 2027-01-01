import { and, desc, eq, exists, gt, inArray, notExists, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  events,
  getLastStoredTurnRequestEvent,
  getLatestStoredRateLimitsEventForProvider,
  getLatestStoredThreadEventOfTypes,
  getThread,
  getThreadExecutionOverride,
  listStoredTurnInputAcceptedRowsByClientRequestIds,
  listStoredTurnRejectedRowsByClientRequestIds,
  type DbConnection,
  type DbQueryConnection,
  type StoredThreadEventDataRow,
} from "@cloudroom/db";
import {
  providerErrorInfoSchema,
  providerRateLimitStateSchema,
  systemErrorEventDataSchema,
  systemThreadInterruptedEventDataSchema,
  type ClientTurnRequestId,
  type ProviderErrorInfo,
  type PromptInput,
  type ProviderRateLimitState,
  type SystemThreadInterruptedEventData,
  type Thread,
  type TurnRequestEventData,
} from "@cloudroom/domain";
import os from "node:os";
import type { PluginTurnFailedEvent } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import { CORE_PLAN_LIMIT } from "../system/plan-limit-telemetry.js";
import { parseStoredTurnRequestEvent } from "./thread-events.js";

/** The message shapes the fallback query can return, by event type. */
const providerErrorDataSchema = z.object({
  message: z.string(),
  detail: z.string().optional(),
  cause: z.string().optional(),
  errorInfo: providerErrorInfoSchema.optional(),
});

const rateLimitsDataSchema = z.object({
  rateLimits: providerRateLimitStateSchema,
});

const rejectedReasonDataSchema = z.object({
  reason: z.string(),
});

function parseRowData(row: StoredThreadEventDataRow): unknown {
  try {
    return JSON.parse(row.data);
  } catch {
    return null;
  }
}

export interface FailedTurnRecord {
  request: TurnRequestEventData;
  requestSequence: number;
  requestedAt: number;
}

/**
 * The turn whose failure just landed: the most recent request on the thread.
 *
 * A failure applies at the moment the thread leaves `active`/`starting`, and
 * nothing else can have appended a request in between — the send path only
 * appends one while dispatching, and a queue drain waits for the thread to be
 * quiescent, which this failure is what makes it. Returns null for a thread
 * that has never dispatched a turn (a start that failed before any request),
 * where there is nothing to announce and nothing for a retry to re-submit.
 */
export function loadFailedTurn(
  db: DbQueryConnection,
  threadId: string,
): FailedTurnRecord | null {
  const row = getLastStoredTurnRequestEvent(db, threadId);
  if (row === null) return null;
  try {
    return {
      request: parseStoredTurnRequestEvent(row),
      requestSequence: row.sequence,
      requestedAt: row.createdAt,
    };
  } catch {
    return null;
  }
}

/**
 * Which attempt failed, and which request the chain started from.
 *
 * Both come off the failed request itself rather than a tally: the marker
 * written when a retry dispatched IS the counter, so restarts, re-queues and a
 * server that never saw the earlier attempts all arrive at the same number.
 */
export function retryChain(request: TurnRequestEventData): {
  attemptNumber: number;
  originalRequestId: ClientTurnRequestId;
} {
  return {
    attemptNumber: request.retryAttempt ?? 1,
    originalRequestId: request.retryOfRequestId ?? request.requestId,
  };
}

// What a block says, whoever may see it: a retry row holds its request's input marked agent-only.
function blockContent(block: PromptInput): string {
  const content =
    block.type === "text"
      ? block.text
      : block.type === "image"
        ? block.url
        : block.path;
  return `${block.type}:${content}`;
}

/**
 * What a queued retry of this original request does when it reaches dispatch (#2636). It runs as a retry while the
 * thread is in `error` on that request's turn, and always unless the host lost that turn. Once a lost turn recovered
 * or moved on, Cloudroom's own nudge drops, and so do the request's unedited words the agent took after all (accepted
 * late, after the retry queued). Other words, like a user's edit, go as an ordinary message, unless a newer request
 * ran since.
 */
export function queuedRetryAction(
  db: DbQueryConnection,
  args: {
    thread: Thread;
    originalRequestId: ClientTurnRequestId;
    input: readonly PromptInput[];
  },
): "retry" | "drop" | "send" {
  const nudge = isRetryNudge(args.input);
  const loaded =
    args.thread.status === "error" || !nudge
      ? loadFailedTurn(db, args.thread.id)
      : null;
  const failed =
    loaded !== null &&
    retryChain(loaded.request).originalRequestId === args.originalRequestId
      ? loaded
      : null;
  const sameInput = () => args.input.map(blockContent).join("\n") === failed?.request.input.map(blockContent).join("\n");
  if (args.thread.status === "error" && failed !== null) {
    if (nudge || args.thread.providerId !== "pi" || args.thread.executionTarget === "cloud") return "retry";
    const turn = { threadId: args.thread.id, failed };
    return sameInput() && (wasFailedTurnInputAccepted(db, turn) || piDeliveryUncertain(db, turn))
      ? "drop"
      : "retry";
  }
  // Other retries, like a refused start's requeue (#1584) or a rate-limit retry, run as they always did.
  if (
    !wasRetriedTurnLostByHost(db, {
      threadId: args.thread.id,
      originalRequestId: args.originalRequestId,
    })
  ) {
    return "retry";
  }
  // A newer request ran since, so this one's words may already have gone: drop, as a retry asked for now is refused.
  if (nudge || failed === null) return "drop";
  return sameInput() && wasFailedTurnInputAccepted(db, { threadId: args.thread.id, failed })
    ? "drop"
    : "send";
}

/**
 * Whether a host loss ended the turn a queued retry re-runs: the agent took the chain's last attempt (its acceptance
 * may land after the loss), and a loss came after that attempt, before any newer request. An attempt the agent never
 * took, like a refused start's requeue (#1584), had no turn to lose: a loss then ended another turn.
 */
function wasRetriedTurnLostByHost(
  db: DbQueryConnection,
  args: { threadId: string; originalRequestId: ClientTurnRequestId },
): boolean {
  const attempt = alias(events, "retried_attempt");
  const lastAttempt = (value: SQL | typeof attempt.sequence) =>
    db
      .select({ value })
      .from(attempt)
      .where(
        and(
          eq(attempt.threadId, args.threadId),
          eq(attempt.type, "client/turn/requested"),
          sql`coalesce(json_extract(${attempt.data}, '$.retryOfRequestId'), json_extract(${attempt.data}, '$.requestId')) = ${args.originalRequestId}`,
        ),
      )
      .orderBy(desc(attempt.sequence))
      .limit(1);
  const attemptSequence = lastAttempt(attempt.sequence);
  const accepted = alias(events, "retried_attempt_accepted");
  const newer = alias(events, "newer_request");
  return (
    db
      .select({ sequence: events.sequence })
      .from(events)
      .where(
        and(
          eq(events.threadId, args.threadId),
          eq(events.type, "system/thread/interrupted"),
          sql`json_extract(${events.data}, '$.reason') = 'host-daemon-restarted'`,
          sql`${events.sequence} > (${attemptSequence})`,
          exists(
            db
              .select({ sequence: accepted.sequence })
              .from(accepted)
              .where(
                and(
                  eq(accepted.threadId, args.threadId),
                  eq(accepted.type, "turn/input/accepted"),
                  sql`${accepted.sequence} > (${attemptSequence})`,
                  sql`json_extract(${accepted.data}, '$.clientRequestId') = (${lastAttempt(sql<string>`json_extract(${attempt.data}, '$.requestId')`)})`,
                ),
              ),
          ),
          notExists(
            db
              .select({ sequence: newer.sequence })
              .from(newer)
              .where(
                and(
                  eq(newer.threadId, args.threadId),
                  eq(newer.type, "client/turn/requested"),
                  sql`${newer.sequence} > (${attemptSequence})`,
                  sql`${newer.sequence} < ${events.sequence}`,
                ),
              ),
          ),
        ),
      )
      .limit(1)
      .get() !== undefined
  );
}

// How Cloudroom's own nudge to continue an accepted turn starts (`retryInput`).
export const RETRY_NUDGE_PREFIX = "[Cloudroom] Automatic retry:";

/** Cloudroom's own continuation nudge, which carries no words of the user's (#2636). */
export function isRetryNudge(input: readonly PromptInput[]): boolean {
  const [block] = input;
  return (
    input.length === 1 &&
    block?.type === "text" &&
    block.visibility === "agent-only" &&
    block.text.startsWith(RETRY_NUDGE_PREFIX)
  );
}

/**
 * Whether the provider accepted the failed turn's input before the failure.
 *
 * Acceptance is the provider's own statement that the input entered its
 * conversation, recorded as the mandatory `turn/input/accepted` event keyed by
 * the request id. It is the fact that splits a failure into its two shapes:
 * accepted-then-failed means the provider holds the message (and possibly
 * partial output) that no provider rolls back, while never-accepted means the
 * request died at the door and the provider has no record of it.
 */
export function wasFailedTurnInputAccepted(
  db: DbQueryConnection,
  args: { threadId: string; failed: FailedTurnRecord },
): boolean {
  return (
    listStoredTurnInputAcceptedRowsByClientRequestIds(db, {
      threadId: args.threadId,
      clientRequestIds: [args.failed.request.requestId],
      afterSequence: args.failed.requestSequence,
    }).length > 0
  );
}

/** Losing Pi before its acknowledgement does not prove that the input was rejected. */
export function piDeliveryUncertain(
  db: DbQueryConnection,
  args: { threadId: string; failed: FailedTurnRecord },
): boolean {
  if (loadFailedTurnInterruption(db, args)?.reason === "host-daemon-restarted") return true;
  const uncertain = [
    "rpc_timeout", "command_timeout", "host_unavailable",
    "provider_turn_start_failed", "provider_process_exited",
  ];
  if (uncertain.includes(rejectionCode(db, args) ?? "")) return true;
  // A later generic command failure must not hide an earlier loss of the provider.
  return db.select({ id: events.id }).from(events).where(and(
    eq(events.threadId, args.threadId),
    eq(events.type, "system/error"),
    gt(events.sequence, args.failed.requestSequence),
    or(
      inArray(sql`json_extract(${events.data}, '$.code')`, uncertain),
      inArray(sql`json_extract(${events.data}, '$.cause')`, uncertain),
    ),
  )).limit(1).get() !== undefined;
}

/**
 * The structured classification of a request the provider refused at the door.
 *
 * A rejected dispatch never produces a `provider/error` event — no provider
 * turn existed to carry one — so the typed code the runtime attached to the
 * `client/turn/rejected` row is the failure's only classification. Mapping it
 * here is what lets a retry policy see a door-rejected rate limit as the same
 * category a mid-stream one reports; unmapped reasons stay null, exactly as
 * before.
 */
function doorRejectionErrorInfo(
  db: DbConnection,
  args: { threadId: string; failed: FailedTurnRecord },
): ProviderErrorInfo | null {
  const row = listStoredTurnRejectedRowsByClientRequestIds(db, {
    threadId: args.threadId,
    clientRequestIds: [args.failed.request.requestId],
    afterSequence: args.failed.requestSequence,
  })[0];
  if (row === undefined) return null;
  const reason = rejectedReasonDataSchema.safeParse(parseRowData(row)).data
    ?.reason;
  switch (reason) {
    case "rate_limited":
      return {
        category: "rate-limit",
        providerCode: null,
        httpStatusCode: null,
      };
    case "auth_required":
      return {
        category: "unauthorized",
        providerCode: null,
        httpStatusCode: null,
      };
    default:
      return null;
  }
}

function cloudPlanLimitErrorInfo(
  db: DbConnection,
  args: { threadId: string; afterSequence: number },
): ProviderErrorInfo | null {
  const row = getLatestStoredThreadEventOfTypes(db, {
    threadId: args.threadId,
    types: ["system/error"],
    afterSequence: args.afterSequence,
  });
  if (row === null) return null;
  const parsed = systemErrorEventDataSchema.safeParse(parseRowData(row));
  if (!parsed.success || !parsed.data.message.includes(CORE_PLAN_LIMIT)) {
    return null;
  }
  return {
    category: "rate-limit",
    providerCode: "cloud_plan_limit",
    httpStatusCode: null,
  };
}

/**
 * The `turn.failed` payload: ids and failure facts, assembled from the failed
 * turn's own records so a listener never replays the event log itself.
 *
 * Deliberately carries no thread DTO and no copy of the message. A retry is
 * asked for BY REFERENCE (`sdk.threads.retry`), so the request id is the whole
 * of what a policy needs, and a listener that wants more reads it when it uses
 * it rather than being handed a snapshot that is already aging.
 *
 * Returns null when the thread is gone or never dispatched a turn — there is
 * no failed turn to announce.
 */
export function buildTurnFailedEvent(
  db: DbConnection,
  threadId: string,
): PluginTurnFailedEvent | null {
  const thread = getThread(db, threadId);
  if (!thread || thread.deletedAt !== null || thread.archivedAt !== null) {
    return null;
  }
  const failed = loadFailedTurn(db, threadId);
  const cloudError =
    thread.executionTarget === "cloud"
      ? cloudPlanLimitErrorInfo(db, {
          threadId,
          afterSequence: failed?.requestSequence ?? 0,
        })
      : null;
  if (failed === null && cloudError === null) return null;
  const providerError = failed ? loadProviderError(db, { threadId, failed }) : null;
  return {
    threadId,
    requestId: failed?.request.requestId ?? "cloud-plan-limit",
    turnId: providerError?.turnId ?? null,
    errorInfo:
      providerError?.errorInfo ??
      (failed ? doorRejectionErrorInfo(db, { threadId, failed }) : null) ??
      cloudError,
    inputAccepted: failed ? wasFailedTurnInputAccepted(db, { threadId, failed }) : false,
    rateLimits: latestRateLimits(
      db,
      thread,
      failed?.requestSequence ?? 0,
      providerError?.turnId ?? null,
    ),
    attemptNumber: failed ? retryChain(failed.request).attemptNumber : 1,
    interruptionReason: failed ? interruptionReason(db, { threadId, failed }) : null,
    turnStartedBeforeBoot: turnStartedBeforeBoot(thread, failed),
  };
}

/** A Local turn requested before this computer last booted (ADR 20261103-233411). */
export function turnStartedBeforeBoot(
  thread: Pick<Thread, "executionTarget">,
  failed: FailedTurnRecord | null,
): boolean {
  return (
    failed !== null &&
    thread.executionTarget !== "cloud" &&
    failed.requestedAt < Date.now() - os.uptime() * 1_000
  );
}

/**
 * The provider's own account of the failure, when the failure happened inside
 * a provider turn at all: its turn id and its classification.
 */
export function loadProviderError(
  db: DbConnection,
  args: { threadId: string; failed: FailedTurnRecord },
): { turnId: string | null; errorInfo: ProviderErrorInfo | null } | null {
  const row = getLatestStoredThreadEventOfTypes(db, {
    threadId: args.threadId,
    types: ["provider/error"],
    afterSequence: args.failed.requestSequence,
  });
  if (row === null) return null;
  return {
    turnId: row.turnId,
    errorInfo:
      providerErrorDataSchema.safeParse(parseRowData(row)).data?.errorInfo ??
      null,
  };
}

/** Who started a turn: a person in the app, a script through the API or CLI, an agent, or Cloudroom itself. */
export type TurnStarter = "person" | "script" | "agent" | "system";

/**
 * Facts for the `turn_failed` telemetry event that `turn.failed` doesn't carry.
 *
 * `code`: our own fixed code for the failure, read from where it happened,
 * never guessed from its text: an interruption's reason, then the host's or
 * runtime's code on the turn's error, then the code the request was rejected
 * with. Null when the turn left none of them.
 *
 * `startedBy`: null when the request didn't record its surface (Cloud
 * prompts, and apps before this field).
 */
export function turnFailureFacts(
  db: DbConnection,
  threadId: string,
  failed = loadFailedTurn(db, threadId),
): { code: string | null; startedBy: TurnStarter | null } {
  if (failed === null) return { code: null, startedBy: null };
  const args = { threadId, failed };
  const code =
    interruptionCode(db, args) ??
    systemErrorCode(db, args) ??
    rejectionCode(db, args);
  return {
    code: code === null ? null : code.replaceAll("_", "-"),
    startedBy: turnStarter(failed.request),
  };
}

/** Who started the thread's last turn, if it was requested at or after `afterSequence`: Local sends are recorded just
 *  after their own request is saved. */
export function turnStarterAfter(db: DbConnection, threadId: string, afterSequence: number): TurnStarter | null {
  const turn = loadFailedTurn(db, threadId);
  return turn !== null && turn.requestSequence >= afterSequence ? turnStarter(turn.request) : null;
}

function turnStarter(request: TurnRequestEventData): TurnStarter | null {
  if (request.initiator !== "user") return request.initiator;
  if (request.appSurface === undefined) return null;
  return request.appSurface === "api" ? "script" : "person";
}

/** The stop Cloudroom recorded for the failed turn, if it recorded one. */
export function loadFailedTurnInterruption(
  db: DbQueryConnection,
  args: { threadId: string; failed: FailedTurnRecord },
): SystemThreadInterruptedEventData | null {
  const row = getLatestStoredThreadEventOfTypes(db, {
    threadId: args.threadId,
    types: ["system/thread/interrupted"],
    afterSequence: args.failed.requestSequence,
  });
  if (row === null) return null;
  return (
    systemThreadInterruptedEventDataSchema.safeParse(parseRowData(row)).data ??
    null
  );
}

function interruptionCode(
  db: DbConnection,
  args: { threadId: string; failed: FailedTurnRecord },
): string | null {
  const data = loadFailedTurnInterruption(db, args);
  if (data === null) return null;
  switch (data.reason) {
    case "host-daemon-restarted":
      return data.cause ?? "host-disconnected";
    case "provider-turn-idle":
      return "stalled";
    case "manual-stop":
      return "stopped";
    default:
      return data.reason;
  }
}

function systemErrorCode(
  db: DbConnection,
  args: { threadId: string; failed: FailedTurnRecord },
): string | null {
  const row = getLatestStoredThreadEventOfTypes(db, {
    threadId: args.threadId,
    types: ["system/error"],
    afterSequence: args.failed.requestSequence,
  });
  const data = row
    ? systemErrorEventDataSchema.safeParse(parseRowData(row)).data
    : undefined;
  return data?.cause ?? data?.code ?? null;
}

function rejectionCode(
  db: DbQueryConnection,
  args: { threadId: string; failed: FailedTurnRecord },
): string | null {
  const row = listStoredTurnRejectedRowsByClientRequestIds(db, {
    threadId: args.threadId,
    clientRequestIds: [args.failed.request.requestId],
    afterSequence: args.failed.requestSequence,
  })[0];
  return row === undefined
    ? null
    : (rejectedReasonDataSchema.safeParse(parseRowData(row)).data?.reason ??
        null);
}

/**
 * Why the thread's last turn failed, for `thread.failed`: the provider's
 * words ("You've hit your weekly limit") and the failure classification.
 * A model rejected at thread start leaves only a system error (#5091).
 */
export function describeFailedTurn(
  db: DbConnection,
  threadId: string,
): { message: string | null; errorInfo: ProviderErrorInfo | null } {
  const failed = loadFailedTurn(db, threadId);
  if (failed === null) return { message: null, errorInfo: null };
  const providerError = loadProviderError(db, { threadId, failed });
  // The turn's last error of either kind; both carry `message`.
  const last = getLatestStoredThreadEventOfTypes(db, {
    threadId,
    types: ["provider/error", "system/error"],
    afterSequence: failed.requestSequence,
  });
  const data =
    last === null
      ? undefined
      : providerErrorDataSchema.safeParse(parseRowData(last)).data;
  // A provider error's message is generic ("Provider error"), so its detail says why. A system error's message is the
  // cause and its detail only adds to it (stderr, a diagnostic ID), as in getTurnErrorText (#949).
  const message =
    last?.type === "system/error"
      ? [data?.message, data?.detail].filter(Boolean).join(": ")
      : data?.detail || data?.message;
  return {
    message: message || null,
    errorInfo:
      providerError?.errorInfo ??
      doorRejectionErrorInfo(db, { threadId, failed }) ??
      (last?.type === "system/error" && data?.cause === "model_rejected"
        ? { category: "bad-request", providerCode: data.cause, httpStatusCode: null }
        : null),
  };
}

/**
 * What holds messages to a thread in `error`, read from its failed turn once.
 *
 * `plan-limit`: the provider still reports a blocked window with a reset ahead,
 * so child reports wait (#1723). `sign-in`: the agent's login failed, so every
 * message from another thread waits instead of failing the same way and
 * notifying its parent again (#2019). Either ends when a turn runs again (an
 * account switch, a retry, the user's message) or when the thread's next turn
 * would use another agent or model.
 */
export function failureHold(
  db: DbConnection,
  thread: Thread,
  now = Date.now(),
): "plan-limit" | "sign-in" | null {
  if (thread.status !== "error") return null;
  const failed = loadFailedTurn(db, thread.id);
  if (failed === null) return null;
  const args = { threadId: thread.id, failed };
  const category = (
    loadProviderError(db, args)?.errorInfo ?? doorRejectionErrorInfo(db, args)
  )?.category;
  if (category !== "rate-limit" && category !== "unauthorized") return null;
  // A switch of agent always sets the model, so it ends the hold like a model switch.
  const model = failed.request.execution.model;
  const override = getThreadExecutionOverride(db, thread.id)?.modelOverride;
  if ((override ?? model) !== model) return null;
  if (category === "unauthorized") return "sign-in";
  const limits = latestRateLimits(db, thread, failed.requestSequence);
  return limits?.status === "blocked" &&
    limits.windows.some(
      (window) =>
        window.status === "blocked" &&
        window.resetsAtMs !== null &&
        window.resetsAtMs > now,
    )
    ? "plan-limit"
    : null;
}

function interruptionReason(
  db: DbConnection,
  args: { threadId: string; failed: FailedTurnRecord },
): PluginTurnFailedEvent["interruptionReason"] {
  return loadFailedTurnInterruption(db, args)?.reason ?? null;
}

function latestRateLimits(
  db: DbConnection,
  thread: Thread,
  requestSequence: number,
  turnId?: string | null,
): ProviderRateLimitState | null {
  const row = getLatestStoredRateLimitsEventForProvider(db, {
    threadId: thread.id,
    providerId: thread.providerId,
  });
  if (!row || row.sequence <= requestSequence || (turnId && row.turnId && row.turnId !== turnId))
    return null;
  return (
    rateLimitsDataSchema.safeParse(parseRowData(row)).data?.rateLimits ?? null
  );
}
