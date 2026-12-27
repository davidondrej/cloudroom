import { and, asc, eq, lt, sql } from "drizzle-orm";
import type { DbConnection } from "../connection.js";
import type { DbNotifier } from "../notifier.js";
import {
  cloudroomCommands,
  cloudroomThreads,
  environments,
  events,
  threads,
} from "../schema.js";
import { bumpThreadEventRewriteGeneration } from "./event-rewrite-generation.js";
import { getCachedStatement } from "./statement-cache.js";

export const DESTROYED_ENVIRONMENT_TTL_MS = 7 * 24 * 60 * 60_000;
export const CLOSED_SESSION_ROW_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const ARCHIVED_CLOUDROOM_COMMAND_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const DEFAULT_ARCHIVED_CLOUDROOM_COMMAND_PRUNE_BATCH_SIZE = 500;
export const ARCHIVED_CLOUD_EVENT_EVICT_DELAY_MS = 24 * 60 * 60_000;
export const DEFAULT_ARCHIVED_CLOUD_EVENT_EVICT_ROW_BATCH_SIZE = 250;
export const DEFAULT_ARCHIVED_CLOUD_EVENT_EVICT_THREAD_LIMIT = 4;
export const DEFAULT_CLOSED_SESSION_PRUNE_BATCH_SIZE = 1_000;
export const DEFAULT_DESTROYED_ENVIRONMENT_EVENT_DETACH_BATCH_SIZE = 50;
export const DEFAULT_DESTROYED_ENVIRONMENT_PRUNE_BATCH_SIZE = 10;

const DETACH_DATA_BUDGET_BYTES = 256 * 1024;

const DELETE_CLOSED_SESSIONS_SQL = `
  DELETE FROM host_daemon_sessions
  WHERE id IN (
    SELECT id
    FROM host_daemon_sessions INDEXED BY host_daemon_sessions_closed_prune_idx
    WHERE status = ?
      AND closed_at IS NOT NULL
      AND closed_at < ?
    ORDER BY closed_at
    LIMIT ?
  )
`;

export interface PruneClosedSessionsArgs {
  closedBefore: number;
  limit: number;
}

export interface PruneClosedSessionsResult {
  deleted: number;
}

export interface PruneDestroyedEnvironmentsArgs {
  updatedBefore: number;
  eventBatchSize: number;
  limit: number;
}

export interface PruneDestroyedEnvironmentsResult {
  deleted: number;
  detachedEvents: number;
}

export interface PruneArchivedCloudroomCommandsArgs {
  archivedBefore: number;
  limit: number;
}

export interface EvictArchivedCloudThreadEventsArgs {
  archivedBefore: number;
  now?: number;
  rowBatchSize: number;
  threadLimit: number;
}

export interface EvictArchivedCloudThreadEventsResult {
  deletedEvents: number;
  evictedThreads: string[];
}

export function pruneClosedSessions(
  db: DbConnection,
  args: PruneClosedSessionsArgs,
): PruneClosedSessionsResult {
  const res = getCachedStatement<["closed", number, number]>(
    db,
    DELETE_CLOSED_SESSIONS_SQL,
  ).run("closed", args.closedBefore, args.limit);
  return { deleted: res.changes };
}

export function pruneDestroyedEnvironments(
  db: DbConnection,
  notifier: DbNotifier,
  args: PruneDestroyedEnvironmentsArgs,
): PruneDestroyedEnvironmentsResult {
  if (args.limit <= 0 || args.eventBatchSize <= 0) {
    return { deleted: 0, detachedEvents: 0 };
  }

  const candidateIds = db
    .select({ id: environments.id })
    .from(environments)
    .where(
      and(
        eq(environments.status, "destroyed"),
        sql`(${environments.environmentProviderId} is null or ${environments.teardownStatus} = 'removed')`,
        lt(environments.updatedAt, args.updatedBefore),
        sql`not exists (select 1 from ${threads} where ${threads.environmentId} = ${environments.id} and ${threads.deletedAt} is null)`,
      ),
    )
    .orderBy(asc(environments.updatedAt), asc(environments.id))
    .limit(args.limit)
    .all()
    .map((row) => row.id);

  let totalDeleted = 0;
  let totalDetached = 0;

  for (const environmentId of candidateIds) {
    const step = db.transaction(
      (tx) => {
        const eventRefs = tx.all<{ rowid: number; dataBytes: number }>(sql`
          SELECT rowid, octet_length(data) AS dataBytes
          FROM events INDEXED BY events_environment_idx
          WHERE environment_id = ${environmentId}
          ORDER BY rowid
          LIMIT ${args.eventBatchSize}
        `);

        const batchRowIds: number[] = [];
        let batchBytes = 0;
        for (const ref of eventRefs) {
          if (
            batchRowIds.length > 0 &&
            batchBytes + ref.dataBytes > DETACH_DATA_BUDGET_BYTES
          ) {
            break;
          }
          batchRowIds.push(ref.rowid);
          batchBytes += ref.dataBytes;
        }

        if (batchRowIds.length > 0) {
          const detached = tx.run(sql`
            UPDATE events
            SET environment_id = NULL
            WHERE rowid IN (${sql.join(
              batchRowIds.map((rowid) => sql`${rowid}`),
              sql`, `,
            )})
          `).changes;
          if (detached > 0) {
            return { deleted: 0, detachedEvents: detached };
          }
        }

        const removed = tx
          .delete(environments)
          .where(eq(environments.id, environmentId))
          .run().changes;
        return { deleted: removed, detachedEvents: 0 };
      },
      { behavior: "immediate" },
    );

    totalDetached += step.detachedEvents;
    if (step.deleted > 0) {
      totalDeleted += step.deleted;
      notifier.notifyEnvironment(environmentId, ["environment-deleted"]);
    }
  }

  return { deleted: totalDeleted, detachedEvents: totalDetached };
}

export function pruneArchivedCloudroomCommands(
  db: DbConnection,
  args: PruneArchivedCloudroomCommandsArgs,
): { deleted: number } {
  if (args.limit <= 0) {
    return { deleted: 0 };
  }
  const res = db.run(sql`
    DELETE FROM ${cloudroomCommands}
    WHERE ${cloudroomCommands.id} IN (
      SELECT c.id
      FROM ${cloudroomCommands} AS c
      INNER JOIN ${threads} AS t ON t.id = c.thread_id
      WHERE t.archived_at IS NOT NULL
        AND t.archived_at < ${args.archivedBefore}
        AND c.state IN ('completed', 'cancelled', 'failed', 'interrupted', 'unknown', 'unknown_after_restart')
        AND c.id != ('first_' || c.thread_id)
        AND c.command != 'teleport'
      LIMIT ${args.limit}
    )
  `);
  return { deleted: res.changes };
}

export function evictArchivedCloudThreadEvents(
  db: DbConnection,
  args: EvictArchivedCloudThreadEventsArgs,
): EvictArchivedCloudThreadEventsResult {
  if (args.rowBatchSize <= 0 || args.threadLimit <= 0) {
    return { deletedEvents: 0, evictedThreads: [] };
  }
  const timestamp = args.now ?? Date.now();
  const eligibleThreads = db.all<{ threadId: string }>(sql`
    SELECT ct.thread_id AS threadId
    FROM ${cloudroomThreads} AS ct
    INNER JOIN ${threads} AS t ON t.id = ct.thread_id
    WHERE t.execution_target = 'cloud'
      AND t.archived_at IS NOT NULL
      AND t.archived_at < ${args.archivedBefore}
      AND t.deleted_at IS NULL
      AND ct.session_id IS NOT NULL
      AND ct.core_url = ('sandbox:' || ct.thread_id)
      AND (t.origin_kind IS NULL OR t.origin_kind NOT IN ('fork', 'import'))
      AND ct.start_request_id NOT LIKE 'teleport_%'
      AND NOT EXISTS (
        SELECT 1 FROM ${cloudroomCommands} AS cc
        WHERE cc.thread_id = ct.thread_id
          AND cc.command = 'teleport'
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${events} AS e3
        WHERE e3.thread_id = ct.thread_id
          AND e3.environment_id IS NOT NULL
      )
      AND EXISTS (
        SELECT 1 FROM ${events} AS e WHERE e.thread_id = ct.thread_id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM ${events} AS e2
        INNER JOIN retained_event_outputs AS r ON r.event_id = e2.id
        WHERE e2.thread_id = ct.thread_id
          AND r.expires_at > ${timestamp}
      )
    LIMIT ${args.threadLimit}
  `);

  let deletedEvents = 0;
  const evictedThreads: string[] = [];

  for (const { threadId } of eligibleThreads) {
    const removedCount = db.transaction(
      (tx) => {
        const changes = tx.run(sql`
          DELETE FROM ${events}
          WHERE thread_id = ${threadId}
        `).changes;
        if (changes > 0) {
          tx.update(cloudroomThreads)
            .set({ cursor: 0 })
            .where(eq(cloudroomThreads.threadId, threadId))
            .run();
        }
        return changes;
      },
      { behavior: "immediate" },
    );

    if (removedCount > 0) {
      deletedEvents += removedCount;
      bumpThreadEventRewriteGeneration(threadId);
      evictedThreads.push(threadId);
    }
  }

  return { deletedEvents, evictedThreads };
}
