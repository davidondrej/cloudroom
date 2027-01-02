import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { QUEUED_MESSAGE_PLUGIN_WAIT_HOLDER_PREFIX } from "@cloudroom/domain";
import type {
  PermissionMode,
  PromptInput,
  QueuedMessagePayload,
  QueuedMessageSystemNotice,
  QueuedMessageWaitHolder,
  QueuedMessageWaitingOn,
  QueuedMessageWaitingOnKind,
} from "@cloudroom/domain";
import type { DbConnection, DbQueryConnection } from "../connection.js";
import type { DbNotifier } from "../notifier.js";
import { events, queuedThreadMessages, threads } from "../schema.js";

export type QueuedThreadMessageRow = typeof queuedThreadMessages.$inferSelect;

export interface CreateQueuedThreadMessageInput {
  threadId: string;
  content: PromptInput[];
  senderThreadId?: string | null;
  model: string;
  reasoningLevel: string;
  permissionMode: PermissionMode;
  serviceTier: string;
  waitingOn: QueuedMessageWaitingOn | null;
  sendAt: number | null;
  payload: QueuedMessagePayload;
  systemNotice: QueuedMessageSystemNotice | null;
  hardQueue?: boolean;
  sortKey?: string;
  queuedAt?: number;
  failureReason?: string;
  guest?: boolean;
}

export interface UpdateQueuedThreadMessageInput {
  content: PromptInput[];
  expectedUpdatedAt: number;
  id: string;
  threadId: string;
}

export interface ClaimedQueuedThreadMessageRow extends QueuedThreadMessageRow {
  claimedAt: number;
  claimToken: string;
  subjectThread: { parentThreadId: string | null; projectId: string } | null;
  changedSinceQueued?: boolean;
}

export interface QueuedMessageThreadRow {
  oldestQueuedMessageCreatedAt: number | null;
  threadId: string;
}

export interface ReorderQueuedThreadMessageArgs {
  db: DbConnection;
  nextQueuedMessageId: string | null;
  notifier: DbNotifier;
  previousQueuedMessageId: string | null;
  queuedMessageId: string;
  threadId: string;
}

export interface ClaimedQueuedThreadMessageMutationArgs {
  claimToken: string;
  id: string;
}

export type ReleaseQueuedMessageClaimArgs =
  ClaimedQueuedThreadMessageMutationArgs;

export interface ReleaseStaleQueuedMessageClaimsArgs {
  claimedBefore: number;
  protectedClaimTokens: readonly string[];
}

export interface ReorderQueuedThreadMessageSuccess {
  kind: "reordered";
  queuedMessages: QueuedThreadMessageRow[];
}

export interface ReorderQueuedThreadMessageUnchanged {
  kind: "unchanged";
  queuedMessages: QueuedThreadMessageRow[];
}

export interface ReorderQueuedThreadMessageNotFound {
  kind: "not_found";
}

export interface ReorderQueuedThreadMessageClaimed {
  kind: "claimed";
}

export interface ReorderQueuedThreadMessageStaleNeighbor {
  kind: "stale_neighbor";
}

export interface ReorderQueuedThreadMessageInvalidNeighborOrder {
  kind: "invalid_neighbor_order";
}

export type ReorderQueuedThreadMessageResult =
  | ReorderQueuedThreadMessageSuccess
  | ReorderQueuedThreadMessageUnchanged
  | ReorderQueuedThreadMessageNotFound
  | ReorderQueuedThreadMessageClaimed
  | ReorderQueuedThreadMessageStaleNeighbor
  | ReorderQueuedThreadMessageInvalidNeighborOrder;

export type UpdateQueuedThreadMessageResult =
  | { kind: "updated"; queuedMessage: QueuedThreadMessageRow }
  | { kind: "not_found" }
  | { kind: "claimed" }
  | { kind: "stale" };

export type QueuedThreadMessageEligibility = (
  row: QueuedThreadMessageRow,
  queue?: readonly QueuedThreadMessageRow[],
) => boolean;

export type QueuedThreadMessageClaimPolicy =
  | {
      kind: "automatic";
      isEligible: QueuedThreadMessageEligibility;
    }
  | { kind: "explicit-send" };

export interface RequeueClaimedQueuedThreadMessageArgs {
  claim: ClaimedQueuedThreadMessageMutationArgs;
  threadId: string;
  waitingOn: QueuedMessageWaitingOn;
  sendAt: number | null;
}

export interface ListQueuedThreadMessagesForApiArgs {
  threadId?: string;
  waitHolder?: QueuedMessageWaitHolder;
}

export interface QueuedThreadMessageCounts {
  threadId: string;
  queuedMessageCount: number;
  failedQueuedMessageCount: number;
}

export interface SetQueuedThreadMessageWaitingOnArgs {
  id: string;
  threadId: string;
  waitingOn: QueuedMessageWaitingOn;
  sendAt: number | null;
}

export interface ClearQueuedThreadMessageWaitingOnArgs {
  id: string;
  threadId: string;
}

export interface ListQueuedThreadMessagesWaitingOnKindArgs {
  kind: QueuedMessageWaitingOnKind;
  threadId: string;
}

export interface SetQueuedThreadMessageFailureReasonArgs {
  id: string;
  threadId: string;
  failureReason: string;
}

export interface QueuedThreadMessagePluginWaitRef {
  id: string;
  threadId: string;
  waitHolder: QueuedMessageWaitHolder;
}

export const ORDINARY_TURN_END_WAITS = ["thread-busy"] as const;
export const IDLE_DRAINABLE_WAITS = ["thread-busy", "stopping"] as const;

function parseWaitingOnKind(raw: string | null): string | null | undefined {
  if (raw === null) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as { kind?: unknown };
    return typeof parsed.kind === "string" ? parsed.kind : undefined;
  } catch {
    return undefined;
  }
}

export function isOrdinaryTurnEndQueuedMessage(
  row: QueuedThreadMessageRow,
): boolean {
  const kind = parseWaitingOnKind(row.waitingOn);
  if (kind === null) {
    return true;
  }
  return kind !== undefined && (ORDINARY_TURN_END_WAITS as readonly string[]).includes(kind);
}

export function isIdleDrainableQueuedMessage(
  row: QueuedThreadMessageRow,
): boolean {
  if (row.failureReason !== null) {
    return false;
  }
  const kind = parseWaitingOnKind(row.waitingOn);
  if (kind === null) {
    return true;
  }
  return kind !== undefined && (IDLE_DRAINABLE_WAITS as readonly string[]).includes(kind);
}

export function isQueuedThreadMessageClaimed(
  row: QueuedThreadMessageRow,
): boolean {
  return row.claimedAt !== null || row.claimToken !== null;
}

export function isAutomaticClaimAllowed(
  row: QueuedThreadMessageRow,
  isQueuePaused: boolean,
): boolean {
  if (row.failureReason !== null) {
    return false;
  }
  return !isQueuePaused || !isOrdinaryTurnEndQueuedMessage(row);
}

export function deriveWaitHolder(
  waitingOn: QueuedMessageWaitingOn,
): QueuedMessageWaitHolder | null {
  if (waitingOn.kind === "plugin") {
    return `${QUEUED_MESSAGE_PLUGIN_WAIT_HOLDER_PREFIX}${waitingOn.pluginId}`;
  }
  return null;
}

export function isHermesLostTurnErrorText(
  text: string | null | undefined,
): boolean {
  if (!text) {
    return false;
  }
  const normalized = text.toLowerCase();
  return (
    normalized.includes("unknown_execution") ||
    normalized.includes("gateway disconnected")
  );
}

export function unclaimedRowPredicate() {
  return and(
    isNull(queuedThreadMessages.claimedAt),
    isNull(queuedThreadMessages.claimToken),
  );
}

export function autoDrainableRowPredicate() {
  return and(
    unclaimedRowPredicate(),
    isNull(queuedThreadMessages.failureReason),
  );
}

export function idleDrainableRowPredicate() {
  return and(
    autoDrainableRowPredicate(),
    or(
      isNull(queuedThreadMessages.waitingOn),
      inArray(
        sql<string>`json_extract(${queuedThreadMessages.waitingOn}, '$.kind')`,
        [...IDLE_DRAINABLE_WAITS],
      ),
    ),
  );
}

export function nonOrdinaryWaitPredicate() {
  return and(
    isNotNull(queuedThreadMessages.waitingOn),
    notInArray(
      sql<string>`json_extract(${queuedThreadMessages.waitingOn}, '$.kind')`,
      [...ORDINARY_TURN_END_WAITS],
    ),
  );
}

export function scrubNoticeForUserSql() {
  const noticeCol = queuedThreadMessages.systemNotice;
  return sql`CASE WHEN json_valid(${noticeCol}) THEN json_remove(${noticeCol}, '$.interactionId', '$.toldRequest', '$.childReport') ELSE ${noticeCol} END`;
}

export function buildManualStopPauseSubquery(
  db: DbQueryConnection,
  threadIdExpr: string | typeof threads.id,
) {
  const stopEvent = alias(events, "queue_pause_interruption");
  const newerStopEvent = alias(events, "queue_pause_later_interruption");
  const newerTurnStart = alias(events, "queue_pause_later_turn_start");
  const newerTurnRequest = alias(events, "queue_pause_later_turn_request");
  const acceptedInput = alias(events, "queue_pause_accepted_turn_input");
  const interveningRequest = alias(events, "queue_pause_prev_turn_request");
  const stopThread = alias(threads, "queue_pause_thread");
  const reqThread = alias(threads, "queue_pause_request_thread");

  const manualStopPredicate = and(
    eq(stopEvent.type, "system/thread/interrupted"),
    sql`json_extract(${stopEvent.data}, '$.reason') IN ('manual-stop', 'memory-limit')`,
    notExists(
      db
        .select({ sequence: newerStopEvent.sequence })
        .from(newerStopEvent)
        .where(
          and(
            eq(newerStopEvent.threadId, stopEvent.threadId),
            eq(newerStopEvent.type, "system/thread/interrupted"),
            sql`${newerStopEvent.sequence} > ${stopEvent.sequence}`,
          ),
        ),
    ),
  );

  const hermesLostTurnPredicate = and(
    eq(stopEvent.type, "provider/error"),
    exists(
      db
        .select({ id: stopThread.id })
        .from(stopThread)
        .where(
          and(
            eq(stopThread.id, stopEvent.threadId),
            eq(stopThread.providerId, "acp-hermes-agent"),
          ),
        ),
    ),
    sql`(
      lower(coalesce(json_extract(${stopEvent.data}, '$.detail'), '') || ' ' || coalesce(json_extract(${stopEvent.data}, '$.message'), '')) LIKE '%unknown_execution%'
      OR lower(coalesce(json_extract(${stopEvent.data}, '$.detail'), '') || ' ' || coalesce(json_extract(${stopEvent.data}, '$.message'), '')) LIKE '%gateway disconnected%'
    )`,
  );

  const notHermesDiscardSql = sql`NOT (
    EXISTS (
      SELECT 1 FROM ${threads} AS ${reqThread}
      WHERE ${reqThread.id} = ${newerTurnRequest.threadId}
        AND ${reqThread.providerId} = 'acp-hermes-agent'
    )
    AND json_array_length(json_extract(${newerTurnRequest.data}, '$.input')) = 1
    AND json_extract(${newerTurnRequest.data}, '$.input[0].type') = 'text'
    AND (
      lower(trim(json_extract(${newerTurnRequest.data}, '$.input[0].text'), ' ' || char(9) || char(10) || char(13))) = '/discard'
      OR lower(ltrim(json_extract(${newerTurnRequest.data}, '$.input[0].text'), ' ' || char(9) || char(10) || char(13))) LIKE '/discard %'
    )
  )`;

  const requestMatchesStartedTurn = or(
    exists(
      db
        .select({ sequence: acceptedInput.sequence })
        .from(acceptedInput)
        .where(
          and(
            eq(acceptedInput.threadId, newerTurnStart.threadId),
            eq(acceptedInput.type, "turn/input/accepted"),
            eq(acceptedInput.turnId, newerTurnStart.turnId),
            sql`json_extract(${acceptedInput.data}, '$.clientRequestId') = json_extract(${newerTurnRequest.data}, '$.requestId')`,
          ),
        ),
    ),
    and(
      notExists(
        db
          .select({ sequence: acceptedInput.sequence })
          .from(acceptedInput)
          .where(
            and(
              eq(acceptedInput.threadId, newerTurnStart.threadId),
              eq(acceptedInput.type, "turn/input/accepted"),
              eq(acceptedInput.turnId, newerTurnStart.turnId),
              sql`json_extract(${acceptedInput.data}, '$.clientRequestId') IS NOT NULL`,
            ),
          ),
      ),
      notExists(
        db
          .select({ sequence: interveningRequest.sequence })
          .from(interveningRequest)
          .where(
            and(
              eq(interveningRequest.threadId, newerTurnStart.threadId),
              eq(interveningRequest.type, "client/turn/requested"),
              sql`${interveningRequest.sequence} > ${newerTurnRequest.sequence}`,
              sql`${interveningRequest.sequence} < ${newerTurnStart.sequence}`,
            ),
          ),
      ),
    ),
  );

  return db
    .select({ sequence: stopEvent.sequence })
    .from(stopEvent)
    .where(
      and(
        sql`${stopEvent.threadId} = ${threadIdExpr}`,
        inArray(stopEvent.type, [
          "system/thread/interrupted",
          "provider/error",
        ]),
        or(manualStopPredicate, hermesLostTurnPredicate),
        notExists(
          db
            .select({ sequence: newerTurnStart.sequence })
            .from(newerTurnStart)
            .where(
              and(
                eq(newerTurnStart.threadId, stopEvent.threadId),
                eq(newerTurnStart.type, "turn/started"),
                isNull(newerTurnStart.parentToolCallId),
                sql`${newerTurnStart.sequence} > ${stopEvent.sequence}`,
                exists(
                  db
                    .select({ sequence: newerTurnRequest.sequence })
                    .from(newerTurnRequest)
                    .where(
                      and(
                        eq(newerTurnRequest.threadId, stopEvent.threadId),
                        eq(newerTurnRequest.type, "client/turn/requested"),
                        sql`${newerTurnRequest.sequence} > ${stopEvent.sequence}`,
                        sql`${newerTurnRequest.sequence} < ${newerTurnStart.sequence}`,
                        requestMatchesStartedTurn,
                        notHermesDiscardSql,
                      ),
                    ),
                ),
              ),
            ),
        ),
      ),
    )
    .limit(1);
}

export function isThreadQueueAutoSendPaused(
  db: DbQueryConnection,
  threadId: string,
): boolean {
  return buildManualStopPauseSubquery(db, threadId).get() !== undefined;
}
