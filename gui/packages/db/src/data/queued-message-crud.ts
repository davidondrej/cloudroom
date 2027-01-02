import {
  asc,
  count,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lte,
  min,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import type { QueuedMessageWaitHolder } from "@cloudroom/domain";
import type {
  DbConnection,
  DbQueryConnection,
  DbTransaction,
} from "../connection.js";
import type { DbNotifier } from "../notifier.js";
import { createQueuedThreadMessageId } from "../ids.js";
import { environments, queuedThreadMessages, threads } from "../schema.js";
import { executeNeighborReorder } from "./neighbor-reorder.js";
import { createOrderKeyAfter, createOrderKeyBetween } from "./order-keys.js";
import {
  autoDrainableRowPredicate,
  buildManualStopPauseSubquery,
  deriveWaitHolder,
  idleDrainableRowPredicate,
  isQueuedThreadMessageClaimed,
  nonOrdinaryWaitPredicate,
  scrubNoticeForUserSql,
  unclaimedRowPredicate,
  type ClearQueuedThreadMessageWaitingOnArgs,
  type CreateQueuedThreadMessageInput,
  type ListQueuedThreadMessagesForApiArgs,
  type ListQueuedThreadMessagesWaitingOnKindArgs,
  type QueuedMessageThreadRow,
  type QueuedThreadMessageCounts,
  type QueuedThreadMessagePluginWaitRef,
  type QueuedThreadMessageRow,
  type ReorderQueuedThreadMessageArgs,
  type ReorderQueuedThreadMessageResult,
  type SetQueuedThreadMessageFailureReasonArgs,
  type SetQueuedThreadMessageWaitingOnArgs,
  type UpdateQueuedThreadMessageInput,
  type UpdateQueuedThreadMessageResult,
} from "./queued-message-policy.js";
import { queryInSqliteVariableBatches } from "./sqlite-batches.js";
import {
  allOf,
  countRows,
  deleteWhere,
  deleteWhereReturning,
  findManyRows,
  findOneRow,
  findProjectedMany,
  insertOneRow,
  rowExists,
  updateManyRows,
  updateOneRow,
} from "./table-ops.js";

const QUEUE_SORT_ORDER = [
  asc(queuedThreadMessages.sortKey),
  asc(queuedThreadMessages.id),
] as const;

const WAIT_QUEUE_ORDER = [
  asc(queuedThreadMessages.createdAt),
  asc(queuedThreadMessages.sortKey),
  asc(queuedThreadMessages.id),
] as const;

function resolveSortKeyForQueuedAt(
  tx: DbTransaction,
  threadId: string,
  queuedAt: number | undefined,
): string | null {
  if (queuedAt === undefined) {
    return null;
  }
  const rows = listQueuedThreadMessages(tx, threadId);
  const idx = rows.findIndex((row) => row.createdAt >= queuedAt);
  if (idx === -1) {
    return null;
  }
  const previousKey = rows[idx - 1]?.sortKey ?? null;
  const nextKey = rows[idx]?.sortKey;
  if (nextKey === undefined || (previousKey !== null && previousKey >= nextKey)) {
    return null;
  }
  return createOrderKeyBetween({ previousKey, nextKey });
}

function updateUnclaimedAndNotify(
  db: DbConnection,
  notifier: DbNotifier,
  threadId: string,
  id: string,
  patch: Partial<typeof queuedThreadMessages.$inferInsert>,
): QueuedThreadMessageRow | null {
  const row = updateOneRow(
    db,
    queuedThreadMessages,
    allOf(
      eq(queuedThreadMessages.id, id),
      eq(queuedThreadMessages.threadId, threadId),
      unclaimedRowPredicate(),
    ),
    { ...patch, updatedAt: Date.now() },
  );
  if (row) {
    notifier.notifyThread(threadId, ["queue-changed"]);
  }
  return row;
}

export function getQueuedThreadMessage(
  db: DbQueryConnection,
  id: string,
): QueuedThreadMessageRow | null {
  return findOneRow(db, queuedThreadMessages, eq(queuedThreadMessages.id, id));
}

export function listQueuedThreadMessages(
  db: DbQueryConnection,
  threadId: string,
  options: { includeClaimed?: true } = {},
): QueuedThreadMessageRow[] {
  return findManyRows(db, queuedThreadMessages, {
    where: allOf(
      eq(queuedThreadMessages.threadId, threadId),
      options.includeClaimed ? undefined : unclaimedRowPredicate(),
    ),
    orderBy: QUEUE_SORT_ORDER,
  });
}

/** A notice or an agent's message. A retry, a scheduled and a Hard Queue one keep their place. */
const isFromAgent = (row: QueuedThreadMessageRow): boolean =>
  row.payloadKind === "inline" &&
  !row.hardQueue &&
  (row.systemNotice !== null ||
    (row.senderThreadId !== null && row.sendAt === null));

/**
 * A person's message goes ahead of what agents left at the end of the queue
 * (docs/scopes/queue.md). A Hard Queue one waits for the agents, so it stays
 * last, and so does any on a thread that still has to start with its own task.
 */
function resolveSortKeyAheadOfAgents(
  tx: DbTransaction,
  input: CreateQueuedThreadMessageInput,
): string | null {
  if (
    input.systemNotice !== null ||
    input.senderThreadId ||
    input.hardQueue ||
    input.payload.kind !== "inline" ||
    findOneRow(tx, threads, eq(threads.id, input.threadId))?.status === "pending"
  ) {
    return null;
  }
  const rows = listQueuedThreadMessages(tx, input.threadId, {
    includeClaimed: true,
  });
  const last = rows.map(isFromAgent).lastIndexOf(false);
  const next = rows[last + 1];
  return next === undefined
    ? null
    : createOrderKeyBetween({
        previousKey: rows[last]?.sortKey ?? null,
        nextKey: next.sortKey,
      });
}

export function createQueuedThreadMessageInTransaction(
  tx: DbTransaction,
  input: CreateQueuedThreadMessageInput,
): QueuedThreadMessageRow {
  const now = Date.now();
  const last = findOneRow(
    tx,
    queuedThreadMessages,
    eq(queuedThreadMessages.threadId, input.threadId),
    [desc(queuedThreadMessages.sortKey), desc(queuedThreadMessages.id)],
  );
  const sortKey =
    input.sortKey ??
    resolveSortKeyForQueuedAt(tx, input.threadId, input.queuedAt) ??
    resolveSortKeyAheadOfAgents(tx, input) ??
    (last
      ? createOrderKeyAfter({ previousKey: last.sortKey })
      : createOrderKeyBetween({ previousKey: null, nextKey: null }));

  const retry = input.payload.kind === "retry" ? input.payload : null;
  return insertOneRow(tx, queuedThreadMessages, {
    id: createQueuedThreadMessageId(input.guest),
    threadId: input.threadId,
    content: JSON.stringify(input.content),
    senderThreadId: input.senderThreadId ?? null,
    model: input.model,
    reasoningLevel: input.reasoningLevel,
    permissionMode: input.permissionMode,
    serviceTier: input.serviceTier,
    waitingOn: input.waitingOn === null ? null : JSON.stringify(input.waitingOn),
    waitHolder:
      input.waitingOn === null ? null : deriveWaitHolder(input.waitingOn),
    sendAt: input.sendAt,
    systemNotice:
      input.systemNotice === null ? null : JSON.stringify(input.systemNotice),
    payloadKind: input.payload.kind,
    fromComposer:
      input.payload.kind === "inline" && input.payload.fromComposer === true,
    retryOfTurnRequestId: retry?.retryOfTurnRequestId ?? null,
    retryAttempt: retry?.attempt ?? null,
    retryReason: retry?.reason ?? null,
    hardQueue: input.hardQueue ?? false,
    failureReason: input.failureReason ?? null,
    claimedAt: null,
    claimToken: null,
    sortKey,
    createdAt: now,
    updatedAt: now,
  });
}

export function createQueuedThreadMessage(
  db: DbConnection,
  notifier: DbNotifier,
  input: CreateQueuedThreadMessageInput,
): QueuedThreadMessageRow {
  const row = db.transaction(
    (tx) => createQueuedThreadMessageInTransaction(tx, input),
    { behavior: "immediate" },
  );
  notifier.notifyThread(input.threadId, ["queue-changed"]);
  return row;
}

export function keepQueuedThreadNoticeForUser(
  db: DbConnection,
  id: string,
): void {
  updateManyRows(db, queuedThreadMessages, eq(queuedThreadMessages.id, id), {
    systemNotice: scrubNoticeForUserSql(),
  });
}

export function updateQueuedThreadMessage(
  db: DbConnection,
  notifier: DbNotifier,
  input: UpdateQueuedThreadMessageInput,
): UpdateQueuedThreadMessageResult {
  const result = db.transaction(
    (tx): UpdateQueuedThreadMessageResult => {
      const current = getQueuedThreadMessage(tx, input.id);
      if (!current || current.threadId !== input.threadId) {
        return { kind: "not_found" };
      }
      if (isQueuedThreadMessageClaimed(current)) {
        return { kind: "claimed" };
      }
      if (current.updatedAt !== input.expectedUpdatedAt) {
        return { kind: "stale" };
      }

      const next = updateOneRow(
        tx,
        queuedThreadMessages,
        eq(queuedThreadMessages.id, input.id),
        {
          content: JSON.stringify(input.content),
          systemNotice: scrubNoticeForUserSql(),
          updatedAt: Math.max(Date.now(), current.updatedAt + 1),
        },
      );
      return next
        ? { kind: "updated", queuedMessage: next }
        : { kind: "not_found" };
    },
    { behavior: "immediate" },
  );

  if (result.kind === "updated") {
    notifier.notifyThread(input.threadId, ["queue-changed"]);
  }
  return result;
}

export function hasQueuedThreadMessages(
  db: DbQueryConnection,
  threadId: string,
): boolean {
  return rowExists(
    db,
    queuedThreadMessages,
    eq(queuedThreadMessages.threadId, threadId),
  );
}

export function hasQueuedThreadNoticeWaitingForTurnEnd(
  db: DbQueryConnection,
  threadId: string,
): boolean {
  return rowExists(
    db,
    queuedThreadMessages,
    allOf(
      eq(queuedThreadMessages.threadId, threadId),
      isNotNull(queuedThreadMessages.systemNotice),
      sql`json_extract(${queuedThreadMessages.systemNotice}, '$.toldRequest') IS NULL`,
      isNull(queuedThreadMessages.failureReason),
      or(
        isNull(queuedThreadMessages.waitingOn),
        inArray(
          sql<string>`json_extract(${queuedThreadMessages.waitingOn}, '$.kind')`,
          ["thread-busy", "stopping"],
        ),
      ),
    ),
  );
}

export function listIdleThreadsWithQueuedMessages(
  db: DbConnection,
): QueuedMessageThreadRow[] {
  return db
    .select({
      threadId: threads.id,
      oldestQueuedMessageCreatedAt: min(queuedThreadMessages.createdAt),
    })
    .from(queuedThreadMessages)
    .innerJoin(threads, eq(threads.id, queuedThreadMessages.threadId))
    .leftJoin(environments, eq(environments.id, threads.environmentId))
    .where(
      allOf(
        inArray(threads.status, ["idle", "pending", "error"]),
        isNull(threads.archivedAt),
        isNull(threads.deletedAt),
        or(
          notExists(buildManualStopPauseSubquery(db, threads.id)),
          nonOrdinaryWaitPredicate(),
        ),
        or(
          isNull(threads.environmentId),
          ne(environments.status, "destroyed"),
        ),
        idleDrainableRowPredicate(),
      ),
    )
    .groupBy(threads.id)
    .orderBy(asc(min(queuedThreadMessages.createdAt)), asc(threads.id))
    .all();
}

export function reorderQueuedThreadMessage({
  db,
  nextQueuedMessageId,
  notifier,
  previousQueuedMessageId,
  queuedMessageId,
  threadId,
}: ReorderQueuedThreadMessageArgs): ReorderQueuedThreadMessageResult {
  const outcome = db.transaction(
    (tx): ReorderQueuedThreadMessageResult => {
      const subject = getQueuedThreadMessage(tx, queuedMessageId);
      if (!subject || subject.threadId !== threadId) {
        return { kind: "not_found" };
      }
      if (isQueuedThreadMessageClaimed(subject)) {
        return { kind: "claimed" };
      }

      const result = executeNeighborReorder({
        movedId: queuedMessageId,
        previousId: previousQueuedMessageId,
        nextId: nextQueuedMessageId,
        resolveNeighbor: (id) => {
          const row = getQueuedThreadMessage(tx, id);
          return row &&
            row.threadId === threadId &&
            !isQueuedThreadMessageClaimed(row)
            ? row
            : null;
        },
        getSortKey: (row) => row.sortKey,
        listItems: () => listQueuedThreadMessages(tx, threadId),
        applySortKey: (sortKey) =>
          updateManyRows(
            tx,
            queuedThreadMessages,
            allOf(
              eq(queuedThreadMessages.id, queuedMessageId),
              unclaimedRowPredicate(),
            ),
            { sortKey, updatedAt: Date.now() },
          ) > 0,
      });

      if (result.kind === "reordered" || result.kind === "unchanged") {
        return { kind: result.kind, queuedMessages: result.items };
      }
      return result;
    },
    { behavior: "immediate" },
  );

  if (outcome.kind === "reordered") {
    notifier.notifyThread(threadId, ["queue-changed"]);
  }
  return outcome;
}

export function listQueuedThreadMessagesForApi(
  db: DbQueryConnection,
  args: ListQueuedThreadMessagesForApiArgs,
): QueuedThreadMessageRow[] {
  return findManyRows(db, queuedThreadMessages, {
    where: allOf(
      unclaimedRowPredicate(),
      args.threadId !== undefined
        ? eq(queuedThreadMessages.threadId, args.threadId)
        : undefined,
      args.waitHolder !== undefined
        ? eq(queuedThreadMessages.waitHolder, args.waitHolder)
        : undefined,
    ),
    orderBy: [asc(queuedThreadMessages.createdAt), asc(queuedThreadMessages.id)],
  });
}

export function countClaimedQueuedThreadMessages(
  db: DbQueryConnection,
  threadId: string,
): number {
  return countRows(
    db,
    queuedThreadMessages,
    allOf(
      eq(queuedThreadMessages.threadId, threadId),
      isNotNull(queuedThreadMessages.claimedAt),
    ),
  );
}

export function listQueuedThreadMessageCountsByThreadIds(
  db: DbQueryConnection,
  args: { threadIds: readonly string[] },
): QueuedThreadMessageCounts[] {
  return queryInSqliteVariableBatches({
    values: args.threadIds,
    dedupeKey: (id) => id,
    fixedVariableCount: 0,
    variableCountPerValue: 1,
    queryBatch: (batch) =>
      db
        .select({
          threadId: queuedThreadMessages.threadId,
          queuedMessageCount: count(queuedThreadMessages.id),
          failedQueuedMessageCount: count(queuedThreadMessages.failureReason),
        })
        .from(queuedThreadMessages)
        .where(
          allOf(
            inArray(queuedThreadMessages.threadId, [...batch]),
            unclaimedRowPredicate(),
          ),
        )
        .groupBy(queuedThreadMessages.threadId)
        .all(),
  });
}

export function setQueuedThreadMessageWaitingOn(
  db: DbConnection,
  notifier: DbNotifier,
  args: SetQueuedThreadMessageWaitingOnArgs,
): QueuedThreadMessageRow | null {
  return updateUnclaimedAndNotify(db, notifier, args.threadId, args.id, {
    waitingOn: JSON.stringify(args.waitingOn),
    waitHolder: deriveWaitHolder(args.waitingOn),
    sendAt: args.sendAt,
    failureReason: null,
  });
}

export function setQueuedThreadMessageFailureReason(
  db: DbConnection,
  notifier: DbNotifier,
  args: SetQueuedThreadMessageFailureReasonArgs,
): QueuedThreadMessageRow | null {
  return updateUnclaimedAndNotify(db, notifier, args.threadId, args.id, {
    failureReason: args.failureReason,
  });
}

export function clearQueuedThreadMessageWaitingOn(
  db: DbConnection,
  notifier: DbNotifier,
  args: ClearQueuedThreadMessageWaitingOnArgs,
): QueuedThreadMessageRow | null {
  return updateUnclaimedAndNotify(db, notifier, args.threadId, args.id, {
    waitingOn: null,
    waitHolder: null,
    sendAt: null,
  });
}

export function listDueScheduledQueuedThreadMessages(
  db: DbQueryConnection,
  now: number,
): QueuedThreadMessageRow[] {
  const liveOwnerThread = db
    .select({ hit: sql`1` })
    .from(threads)
    .where(
      allOf(
        eq(threads.id, queuedThreadMessages.threadId),
        isNull(threads.archivedAt),
        isNull(threads.deletedAt),
      ),
    );

  return findManyRows(db, queuedThreadMessages, {
    where: allOf(
      isNotNull(queuedThreadMessages.sendAt),
      lte(queuedThreadMessages.sendAt, now),
      autoDrainableRowPredicate(),
      exists(liveOwnerThread),
    ),
    // Reports that waited for each other share one time.
    orderBy: [asc(queuedThreadMessages.sendAt), ...QUEUE_SORT_ORDER],
  });
}

export function listQueuedThreadMessagesByWaitHolder(
  db: DbQueryConnection,
  waitHolder: QueuedMessageWaitHolder,
): QueuedThreadMessageRow[] {
  return findManyRows(db, queuedThreadMessages, {
    where: allOf(
      eq(queuedThreadMessages.waitHolder, waitHolder),
      autoDrainableRowPredicate(),
    ),
    orderBy: WAIT_QUEUE_ORDER,
  });
}

export function listQueuedThreadMessagePluginWaitRefs(
  db: DbQueryConnection,
): QueuedThreadMessagePluginWaitRef[] {
  const rows = findProjectedMany<{
    id: string;
    threadId: string;
    waitHolder: QueuedMessageWaitHolder | null;
  }>(
    db,
    queuedThreadMessages,
    {
      id: queuedThreadMessages.id,
      threadId: queuedThreadMessages.threadId,
      waitHolder: queuedThreadMessages.waitHolder,
    },
    {
      where: allOf(
        isNotNull(queuedThreadMessages.waitHolder),
        autoDrainableRowPredicate(),
      ),
      orderBy: WAIT_QUEUE_ORDER,
    },
  );
  return rows.filter(
    (row): row is QueuedThreadMessagePluginWaitRef => row.waitHolder !== null,
  );
}

export function listQueuedThreadMessagesWaitingOnKind(
  db: DbQueryConnection,
  args: ListQueuedThreadMessagesWaitingOnKindArgs,
): QueuedThreadMessageRow[] {
  return findManyRows(db, queuedThreadMessages, {
    where: allOf(
      eq(queuedThreadMessages.threadId, args.threadId),
      sql`json_extract(${queuedThreadMessages.waitingOn}, '$.kind') = ${args.kind}`,
      autoDrainableRowPredicate(),
    ),
    orderBy: QUEUE_SORT_ORDER,
  });
}

export function hasQueuedRetryOfTurnRequest(
  db: DbQueryConnection,
  args: { threadId: string; retryOfTurnRequestId: string },
): boolean {
  return rowExists(
    db,
    queuedThreadMessages,
    allOf(
      eq(queuedThreadMessages.threadId, args.threadId),
      eq(
        queuedThreadMessages.retryOfTurnRequestId,
        args.retryOfTurnRequestId,
      ),
    ),
  );
}

export function listThreadIdsWithHostOfflineQueueWaits(
  db: DbQueryConnection,
  hostId: string,
): string[] {
  return db
    .selectDistinct({ threadId: queuedThreadMessages.threadId })
    .from(queuedThreadMessages)
    .innerJoin(threads, eq(threads.id, queuedThreadMessages.threadId))
    .innerJoin(environments, eq(environments.id, threads.environmentId))
    .where(
      allOf(
        eq(environments.hostId, hostId),
        isNull(threads.archivedAt),
        isNull(threads.deletedAt),
        sql`json_extract(${queuedThreadMessages.waitingOn}, '$.kind') = 'host-offline'`,
        autoDrainableRowPredicate(),
      ),
    )
    .all()
    .map((row) => row.threadId);
}

export function deleteQueuedThreadRetries(
  db: DbQueryConnection,
  notifier: DbNotifier,
  threadId: string,
): QueuedThreadMessageRow[] {
  const removed = deleteWhereReturning(
    db,
    queuedThreadMessages,
    allOf(
      eq(queuedThreadMessages.threadId, threadId),
      eq(queuedThreadMessages.payloadKind, "retry"),
    ),
  );
  if (removed.length > 0) {
    notifier.notifyThread(threadId, ["queue-changed"]);
  }
  return removed;
}

export function deleteQueuedThreadMessage(
  db: DbConnection,
  notifier: DbNotifier,
  id: string,
): boolean {
  const deleted = db.transaction(
    (tx) => {
      const existing = getQueuedThreadMessage(tx, id);
      if (!existing) {
        return null;
      }
      deleteWhere(tx, queuedThreadMessages, eq(queuedThreadMessages.id, id));
      return existing;
    },
    { behavior: "immediate" },
  );

  if (!deleted) {
    return false;
  }
  notifier.notifyThread(deleted.threadId, ["queue-changed"]);
  return true;
}
