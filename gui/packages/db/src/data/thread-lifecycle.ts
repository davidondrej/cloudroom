import { eq, isNotNull, isNull, lt, or } from "drizzle-orm";
import type {
  ThreadLifecycleEvent,
  ThreadLifecycleNoopReason,
  ThreadStatus,
} from "@cloudroom/domain";
import { evaluateThreadLifecycleEvent } from "@cloudroom/domain";
import type {
  DbConnection,
  DbQueryConnection,
  DbTransaction,
} from "../connection.js";
import type { DbNotifier } from "../notifier.js";
import { pendingInteractions, threads } from "../schema.js";
import { setMcpScope } from "./app-settings.js";
import { setProjectHidden } from "./projects.js";
import {
  allOf,
  deleteWhere,
  findOneRow,
  findProjectedOne,
  updateOneRow,
} from "./table-ops.js";
import {
  liveThreads,
  type ThreadDb,
  type ThreadRow,
} from "./thread-queries.js";
import { notifyThreadSearchObservers } from "./thread-search.js";

export interface MarkThreadDeletedArgs {
  deletedAt?: number;
  threadId: string;
}

export type ApplyThreadLifecycleEventNoopReason =
  | ThreadLifecycleNoopReason
  | "not-found"
  | "cas-conflict";

export type ApplyThreadLifecycleEventOutcome =
  | { applied: true; thread: ThreadRow }
  | {
      applied: false;
      detail: string;
      reason: ApplyThreadLifecycleEventNoopReason;
    };

export interface ApplyThreadLifecycleEventArgs {
  event: ThreadLifecycleEvent;
  threadId: string;
}

export class ThreadLifecycleEventNotAppliedError extends Error {
  readonly detail: string;
  readonly reason: ApplyThreadLifecycleEventNoopReason;

  constructor(args: {
    detail: string;
    reason: ApplyThreadLifecycleEventNoopReason;
  }) {
    super(
      `Thread lifecycle event not applied (${args.reason}): ${args.detail}`,
    );
    this.name = "ThreadLifecycleEventNotAppliedError";
    this.detail = args.detail;
    this.reason = args.reason;
  }
}

export function statusTransitionNeedsAttention(args: {
  currentStatus: ThreadStatus;
  newStatus: ThreadStatus;
}): boolean {
  if (args.newStatus === "idle") {
    return args.currentStatus === "active";
  }
  if (args.newStatus === "error") {
    return args.currentStatus === "active" || args.currentStatus === "starting";
  }
  return false;
}

export function hasActiveThreadAttention(db: DbConnection): boolean {
  const needsRead = or(
    isNull(threads.lastReadAt),
    lt(threads.lastReadAt, threads.latestAttentionAt),
  );
  const found = db
    .select({ id: threads.id })
    .from(threads)
    .leftJoin(
      pendingInteractions,
      allOf(
        eq(pendingInteractions.threadId, threads.id),
        eq(pendingInteractions.status, "pending"),
      ),
    )
    .where(
      liveThreads(
        eq(threads.visibility, "visible"),
        or(needsRead, isNotNull(pendingInteractions.id)),
      ),
    )
    .limit(1)
    .get();
  return found !== undefined;
}

export function unhideProjectForVisibleThread(
  db: DbQueryConnection,
  notifier: DbNotifier,
  thread: Pick<ThreadRow, "projectId" | "visibility">,
): void {
  if (thread.visibility === "visible") {
    setProjectHidden(db, notifier, thread.projectId, false);
  }
}

export function deleteThread(
  db: ThreadDb,
  notifier: DbNotifier,
  id: string,
): boolean {
  const row = findProjectedOne<{ projectId: string }>(
    db,
    threads,
    { projectId: threads.projectId },
    eq(threads.id, id),
  );
  if (!row) {
    return false;
  }

  deleteWhere(db, threads, eq(threads.id, id));
  setMcpScope(db, id, null);
  notifyThreadSearchObservers(db, (observer) => observer.onDeleteThread(id));
  notifier.notifyThread(id, ["thread-deleted"], { projectId: row.projectId });
  notifier.notifyProject(row.projectId, ["threads-changed"]);
  return true;
}

export function markThreadDeleted(
  db: ThreadDb,
  notifier: DbNotifier,
  args: MarkThreadDeletedArgs,
): ThreadRow | null {
  const now = Date.now();
  const updated = updateOneRow(db, threads, eq(threads.id, args.threadId), {
    deletedAt: args.deletedAt ?? now,
    updatedAt: now,
  });
  if (updated) {
    notifier.notifyThread(args.threadId, ["thread-deleted"], {
      projectId: updated.projectId,
    });
    notifier.notifyProject(updated.projectId, ["threads-changed"]);
  }
  return updated;
}

export function markThreadStorageDeleted(
  db: ThreadDb,
  args: { threadId: string; deletedAt?: number },
): ThreadRow | null {
  return updateOneRow(db, threads, eq(threads.id, args.threadId), {
    storageDeletedAt: args.deletedAt ?? Date.now(),
  });
}

function setThreadArchivedFlag(
  db: ThreadDb,
  notifier: DbNotifier,
  id: string,
  archived: boolean,
): ThreadRow | null {
  const now = Date.now();
  const updated = updateOneRow(db, threads, eq(threads.id, id), {
    archivedAt: archived ? now : null,
    updatedAt: now,
  });
  if (updated) {
    notifier.notifyThread(id, ["archived-changed"], {
      archived,
      projectId: updated.projectId,
    });
    if (!archived) {
      unhideProjectForVisibleThread(db, notifier, updated);
    }
  }
  return updated;
}

export function archiveThread(
  db: ThreadDb,
  notifier: DbNotifier,
  id: string,
): ThreadRow | null {
  return setThreadArchivedFlag(db, notifier, id, true);
}

export function unarchiveThread(
  db: ThreadDb,
  notifier: DbNotifier,
  id: string,
): ThreadRow | null {
  return setThreadArchivedFlag(db, notifier, id, false);
}

export function requireThreadLifecycleEventApplied(
  outcome: ApplyThreadLifecycleEventOutcome,
): ThreadRow {
  if (!outcome.applied) {
    throw new ThreadLifecycleEventNotAppliedError(outcome);
  }
  return outcome.thread;
}

export function applyThreadLifecycleEventInTransaction(
  db: DbTransaction,
  args: ApplyThreadLifecycleEventArgs,
): ApplyThreadLifecycleEventOutcome {
  const thread = findOneRow(db, threads, eq(threads.id, args.threadId));
  if (!thread) {
    return {
      applied: false,
      detail: `thread not found: ${args.threadId}`,
      reason: "not-found",
    };
  }

  const decision = evaluateThreadLifecycleEvent({
    event: args.event,
    thread,
  });
  if ("noop" in decision) {
    return {
      applied: false,
      detail: decision.detail,
      reason: decision.noop,
    };
  }

  const now = Date.now();
  const clearsStartup =
    decision.to === "active" ||
    (decision.to === "idle" && thread.environmentId !== null);
  const patch: Partial<typeof threads.$inferInsert> = {
    status: decision.to,
    updatedAt: now,
    ...(clearsStartup ? { startupContext: null } : {}),
    ...(statusTransitionNeedsAttention({
      currentStatus: thread.status,
      newStatus: decision.to,
    })
      ? { latestAttentionAt: now }
      : {}),
  };

  const updated = updateOneRow(
    db,
    threads,
    allOf(eq(threads.id, args.threadId), eq(threads.status, thread.status)),
    patch,
  );
  if (!updated) {
    return {
      applied: false,
      detail: `status changed from ${thread.status} while applying ${args.event.type}`,
      reason: "cas-conflict",
    };
  }

  return { applied: true, thread: updated };
}

export function applyThreadLifecycleEvent(
  db: DbConnection,
  args: ApplyThreadLifecycleEventArgs,
): ApplyThreadLifecycleEventOutcome {
  return db.transaction(
    (tx) => applyThreadLifecycleEventInTransaction(tx, args),
    { behavior: "immediate" },
  );
}
