import {
  and,
  eq,
  getTableColumns,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type {
  DbConnection,
  DbQueryConnection,
  DbTransaction,
} from "../connection.js";
import type { DbNotifier } from "../notifier.js";
import { createQueuedThreadMessageClaimToken } from "../ids.js";
import { queuedThreadMessages, threads } from "../schema.js";
import {
  deriveWaitHolder,
  isAutomaticClaimAllowed,
  isIdleDrainableQueuedMessage,
  isQueuedThreadMessageClaimed,
  isThreadQueueAutoSendPaused,
  unclaimedRowPredicate,
  type ClaimedQueuedThreadMessageMutationArgs,
  type ClaimedQueuedThreadMessageRow,
  type QueuedThreadMessageClaimPolicy,
  type QueuedThreadMessageEligibility,
  type QueuedThreadMessageRow,
  type ReleaseQueuedMessageClaimArgs,
  type ReleaseStaleQueuedMessageClaimsArgs,
  type RequeueClaimedQueuedThreadMessageArgs,
} from "./queued-message-policy.js";
import {
  getQueuedThreadMessage,
  listQueuedThreadMessages,
} from "./queued-message-crud.js";

function hydrateClaimedRow(
  raw: (QueuedThreadMessageRow & { subjectThread: string | null }) | undefined,
  priorRow: QueuedThreadMessageRow,
): ClaimedQueuedThreadMessageRow | null {
  if (!raw || raw.claimedAt === null || raw.claimToken === null) {
    return null;
  }
  const subjectThread: { parentThreadId: string | null; projectId: string } | null =
    raw.subjectThread === null ? null : JSON.parse(raw.subjectThread);

  return {
    ...raw,
    claimedAt: raw.claimedAt,
    claimToken: raw.claimToken,
    subjectThread,
    changedSinceQueued: priorRow.updatedAt !== priorRow.createdAt,
  };
}

function acquireRowClaimInTx(
  tx: DbTransaction,
  target: QueuedThreadMessageRow,
): ClaimedQueuedThreadMessageRow | null {
  const timestamp = Date.now();
  const updated = tx
    .update(queuedThreadMessages)
    .set({
      claimedAt: timestamp,
      claimToken: createQueuedThreadMessageClaimToken(),
      updatedAt: timestamp,
    })
    .where(and(eq(queuedThreadMessages.id, target.id), unclaimedRowPredicate()))
    .returning({
      ...getTableColumns(queuedThreadMessages),
      subjectThread: sql<string | null>`(
        select json_object('parentThreadId', ${threads.parentThreadId}, 'projectId', ${threads.projectId})
        from ${threads}
        where ${threads.id} = case when json_valid(${queuedThreadMessages.systemNotice})
          then json_extract(${queuedThreadMessages.systemNotice}, '$.subject.threadId') end
      )`,
    })
    .get();

  return hydrateClaimedRow(updated, target);
}

export function claimQueuedThreadMessage(
  db: DbConnection,
  notifier: DbNotifier,
  id: string,
  policy: QueuedThreadMessageClaimPolicy = { kind: "explicit-send" },
): ClaimedQueuedThreadMessageRow | null {
  const claimed = db.transaction(
    (tx) => {
      const existing = getQueuedThreadMessage(tx, id);
      if (!existing || isQueuedThreadMessageClaimed(existing)) {
        return null;
      }
      if (policy.kind === "automatic") {
        const paused = isThreadQueueAutoSendPaused(tx, existing.threadId);
        if (
          !isAutomaticClaimAllowed(existing, paused) ||
          !policy.isEligible(existing)
        ) {
          return null;
        }
      }
      return acquireRowClaimInTx(tx, existing);
    },
    { behavior: "immediate" },
  );

  if (claimed) {
    notifier.notifyThread(claimed.threadId, ["queue-changed"]);
  }
  return claimed;
}

export function claimNextQueuedThreadMessage(
  db: DbConnection,
  notifier: DbNotifier,
  threadId: string,
  isEligible?: QueuedThreadMessageEligibility,
): ClaimedQueuedThreadMessageRow | null {
  const claimed = db.transaction(
    (tx) => {
      const paused = isThreadQueueAutoSendPaused(tx, threadId);
      const pendingRows = listQueuedThreadMessages(tx, threadId);
      const candidate = pendingRows.find(
        (row) =>
          isIdleDrainableQueuedMessage(row) &&
          (isEligible?.(row, pendingRows) ?? true) &&
          isAutomaticClaimAllowed(row, paused),
      );
      return candidate ? acquireRowClaimInTx(tx, candidate) : null;
    },
    { behavior: "immediate" },
  );

  if (claimed) {
    notifier.notifyThread(threadId, ["queue-changed"]);
  }
  return claimed;
}

export function requeueClaimedQueuedThreadMessage(
  db: DbQueryConnection,
  notifier: DbNotifier,
  args: RequeueClaimedQueuedThreadMessageArgs,
): QueuedThreadMessageRow | null {
  const requeued = db.transaction(
    (tx) => {
      const timestamp = Date.now();
      tx.update(queuedThreadMessages)
        .set({ claimedAt: null, claimToken: null, updatedAt: timestamp })
        .where(
          and(
            eq(queuedThreadMessages.id, args.claim.id),
            eq(queuedThreadMessages.claimToken, args.claim.claimToken),
          ),
        )
        .run();

      return (
        tx
          .update(queuedThreadMessages)
          .set({
            waitingOn: JSON.stringify(args.waitingOn),
            waitHolder: deriveWaitHolder(args.waitingOn),
            sendAt: args.sendAt,
            failureReason: null,
            updatedAt: timestamp,
          })
          .where(
            and(
              eq(queuedThreadMessages.id, args.claim.id),
              eq(queuedThreadMessages.threadId, args.threadId),
              unclaimedRowPredicate(),
            ),
          )
          .returning()
          .get() ?? null
      );
    },
    { behavior: "immediate" },
  );

  if (requeued) {
    notifier.notifyThread(args.threadId, ["queue-changed"]);
  }
  return requeued;
}

export function releaseQueuedMessageClaim(
  db: DbConnection,
  notifier: DbNotifier,
  args: ReleaseQueuedMessageClaimArgs,
): boolean {
  const existing = getQueuedThreadMessage(db, args.id);
  if (
    !existing ||
    existing.claimedAt === null ||
    existing.claimToken !== args.claimToken
  ) {
    return false;
  }

  const res = db
    .update(queuedThreadMessages)
    .set({ claimedAt: null, claimToken: null, updatedAt: Date.now() })
    .where(
      and(
        eq(queuedThreadMessages.id, args.id),
        isNotNull(queuedThreadMessages.claimedAt),
        eq(queuedThreadMessages.claimToken, args.claimToken),
      ),
    )
    .run();

  if (res.changes === 0) {
    return false;
  }
  notifier.notifyThread(existing.threadId, ["queue-changed"]);
  return true;
}

export function releaseStaleQueuedMessageClaims(
  db: DbConnection,
  notifier: DbNotifier,
  args: ReleaseStaleQueuedMessageClaimsArgs,
): number {
  const protectedTokens = [...args.protectedClaimTokens];
  const staleFilter = and(
    isNotNull(queuedThreadMessages.claimedAt),
    lt(queuedThreadMessages.claimedAt, args.claimedBefore),
    protectedTokens.length > 0
      ? or(
          isNull(queuedThreadMessages.claimToken),
          notInArray(queuedThreadMessages.claimToken, protectedTokens),
        )
      : undefined,
  );

  const staleTargets = db
    .select({
      id: queuedThreadMessages.id,
      threadId: queuedThreadMessages.threadId,
    })
    .from(queuedThreadMessages)
    .where(staleFilter)
    .all();

  if (staleTargets.length === 0) {
    return 0;
  }

  const res = db
    .update(queuedThreadMessages)
    .set({ claimedAt: null, claimToken: null, updatedAt: Date.now() })
    .where(staleFilter)
    .run();

  const notifiedThreads = new Set(staleTargets.map((row) => row.threadId));
  for (const threadId of notifiedThreads) {
    notifier.notifyThread(threadId, ["queue-changed"]);
  }

  return res.changes;
}

export function deleteClaimedQueuedThreadMessageInTransaction(
  db: DbTransaction,
  claim: ClaimedQueuedThreadMessageMutationArgs,
): boolean {
  const removed = db
    .delete(queuedThreadMessages)
    .where(
      and(
        eq(queuedThreadMessages.id, claim.id),
        eq(queuedThreadMessages.claimToken, claim.claimToken),
      ),
    )
    .returning({ id: queuedThreadMessages.id })
    .get();
  return removed !== undefined;
}
