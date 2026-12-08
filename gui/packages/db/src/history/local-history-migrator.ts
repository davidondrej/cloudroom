import { asc, eq, sql } from "drizzle-orm";
import type { DbConnection } from "../connection.js";
import { bumpThreadEventRewriteGeneration } from "../data/event-rewrite-generation.js";
import type { StoredEventRow } from "../data/events.js";
import { events, retainedEventOutputs, threads } from "../schema.js";
import { isLiveStreamEventType } from "./live-stream-buffer.js";
import type { ThreadHistoryStore } from "./thread-history-store.js";

export const LOCAL_HISTORY_MIGRATION_IDLE_DELAY_MS = 24 * 60 * 60_000;
export const DEFAULT_LOCAL_HISTORY_DRAIN_ROW_BATCH_SIZE = 250;

export interface MigrateNextLocalThreadHistoryArgs {
  idleBefore: number;
  now?: number;
  rowDeleteBatchSize?: number;
}

export interface MigrateNextLocalThreadHistoryResult {
  action: "drained" | "idle" | "migrated";
  deletedEvents: number;
  exportedRows: number;
  threadId: string | null;
}

function readAllSqliteThreadEvents(
  db: DbConnection,
  threadId: string,
): StoredEventRow[] {
  return db
    .select({
      createdAt: events.createdAt,
      data: events.data,
      id: events.id,
      itemId: events.itemId,
      itemKind: events.itemKind,
      parentToolCallId: events.parentToolCallId,
      providerThreadId: events.providerThreadId,
      scopeKind: events.scopeKind,
      sequence: events.sequence,
      threadId: events.threadId,
      turnId: events.turnId,
      type: events.type,
    })
    .from(events)
    .where(eq(events.threadId, threadId))
    .orderBy(asc(events.sequence))
    .all();
}

/**
 * Resumable background migrator for Local threads (ADR 20261208-123313):
 * 1. Exports 1 idle/archived Local thread from SQLite `events` to a verified `.jsonl.gz` journal
 *    and sets `threads.history_migrated_at`.
 * 2. Before deleting ANY legacy SQLite row, verifies segment integrity directly on disk, rescues
 *    any SQLite sequence missing from the journal, preserves at most 2 tiny anchor rows (highest
 *    sequence + latest non-null `providerThreadId`), and preserves rows referenced by unexpired
 *    7-day `retained_event_outputs` records.
 */
export function migrateNextLocalThreadHistory(
  db: DbConnection,
  historyStore: ThreadHistoryStore,
  args: MigrateNextLocalThreadHistoryArgs,
): MigrateNextLocalThreadHistoryResult {
  const now = args.now ?? Date.now();
  const rowDeleteBatchSize =
    args.rowDeleteBatchSize ?? DEFAULT_LOCAL_HISTORY_DRAIN_ROW_BATCH_SIZE;

  // Step 1: Drain SQLite `events` for an already-migrated thread (skipping anchor rows and
  // rows still holding unexpired 7-day full tool outputs).
  const drainCandidate = db.get<{ threadId: string }>(sql`
    SELECT t.id AS threadId
    FROM ${threads} AS t
    WHERE t.execution_target = 'local'
      AND t.deleted_at IS NULL
      AND t.history_migrated_at IS NOT NULL
      AND t.status IN ('idle', 'error')
      AND (
        SELECT COUNT(*)
        FROM ${events} AS e
        WHERE e.thread_id = t.id
          AND NOT EXISTS (
            SELECT 1 FROM ${retainedEventOutputs} AS r
            WHERE r.event_id = e.id AND r.expires_at > ${now}
          )
      ) > 2
    LIMIT 1
  `);

  if (drainCandidate) {
    const threadId = drainCandidate.threadId;
    let verified = historyStore.verifyIntegritySync(threadId);
    if (!verified.ok) {
      // Journal is missing or damaged on disk — rebuild it from SQLite rather than deleting backup rows.
      const sqliteRows = readAllSqliteThreadEvents(db, threadId);
      if (sqliteRows.length > 0) {
        const rebuilt = historyStore.writeSnapshotSync(threadId, sqliteRows, {
          migratedAt: now,
        });
        return {
          action: "migrated",
          deletedEvents: 0,
          exportedRows: rebuilt.count,
          threadId,
        };
      }
      return {
        action: "idle",
        deletedEvents: 0,
        exportedRows: 0,
        threadId: null,
      };
    }

    // Rescue any durable SQLite row whose sequence is missing from the journal (not just > maxSeq).
    const sqliteRows = readAllSqliteThreadEvents(db, threadId);
    const completedItems = new Set<string>();
    for (const row of verified.rows) {
      if (
        (row.type === "item/completed" || row.type === "item/backgroundTask/completed") &&
        row.itemId !== null
      ) {
        completedItems.add(row.itemId);
      }
    }
    for (const row of sqliteRows) {
      if (
        (row.type === "item/completed" || row.type === "item/backgroundTask/completed") &&
        row.itemId !== null
      ) {
        completedItems.add(row.itemId);
      }
    }
    const missingDurable = sqliteRows.filter((row) => {
      if (verified.sequences.has(row.sequence)) return false;
      if (isLiveStreamEventType(row.type)) return false;
      if (
        row.type === "item/started" &&
        row.itemId !== null &&
        completedItems.has(row.itemId)
      ) {
        return false;
      }
      return true;
    });
    if (missingDurable.length > 0) {
      historyStore.appendSync(threadId, missingDurable);
      historyStore.compactSync(threadId);
      verified = historyStore.verifyIntegritySync(threadId);
      if (!verified.ok) {
        return {
          action: "idle",
          deletedEvents: 0,
          exportedRows: 0,
          threadId: null,
        };
      }
    }

    // Only delete rows confirmed in the journal (or intentionally dropped stream/superseded noise).
    const deletableIds: string[] = [];
    const latestSeqId = sqliteRows.at(-1)?.id ?? null;
    let latestProviderId: string | null = null;
    for (let i = sqliteRows.length - 1; i >= 0; i -= 1) {
      if (sqliteRows[i]!.providerThreadId !== null) {
        latestProviderId = sqliteRows[i]!.id;
        break;
      }
    }
    for (const row of sqliteRows) {
      if (row.id === latestSeqId || row.id === latestProviderId) continue;
      const inJournal = verified.sequences.has(row.sequence);
      const isDroppableNoise =
        isLiveStreamEventType(row.type) ||
        (row.type === "item/started" &&
          row.itemId !== null &&
          completedItems.has(row.itemId));
      if (!inJournal && !isDroppableNoise) continue;
      deletableIds.push(row.id);
      if (deletableIds.length >= rowDeleteBatchSize) break;
    }

    if (deletableIds.length > 0) {
      const idClause = sql.join(
        deletableIds.map((id) => sql`${id}`),
        sql`, `,
      );
      const deleted = db.transaction(
        (tx) =>
          tx.run(sql`
            DELETE FROM ${events}
            WHERE thread_id = ${threadId}
              AND id IN (${idClause})
              AND NOT EXISTS (
                SELECT 1 FROM ${retainedEventOutputs} AS r
                WHERE r.event_id = ${events.id}
                  AND r.expires_at > ${now}
              )
          `).changes,
        { behavior: "immediate" },
      );

      if (deleted > 0) {
        bumpThreadEventRewriteGeneration(threadId);
        return {
          action: "drained",
          deletedEvents: deleted,
          exportedRows: 0,
          threadId,
        };
      }
    }
  }

  // Step 2: Export 1 idle or archived unmigrated Local thread into a verified `.jsonl.gz` journal.
  const exportCandidate = db.get<{ threadId: string }>(sql`
    SELECT t.id AS threadId
    FROM ${threads} AS t
    WHERE t.execution_target = 'local'
      AND t.deleted_at IS NULL
      AND t.history_migrated_at IS NULL
      AND t.status IN ('idle', 'error')
      AND (
        t.archived_at IS NOT NULL
        OR t.updated_at < ${args.idleBefore}
      )
      AND EXISTS (
        SELECT 1 FROM ${events} AS e WHERE e.thread_id = t.id
      )
    ORDER BY (t.archived_at IS NULL) ASC, t.updated_at ASC
    LIMIT 1
  `);

  if (!exportCandidate) {
    return {
      action: "idle",
      deletedEvents: 0,
      exportedRows: 0,
      threadId: null,
    };
  }

  const threadId = exportCandidate.threadId;
  const rows = readAllSqliteThreadEvents(db, threadId);

  const snapshot = historyStore.writeSnapshotSync(threadId, rows, {
    migratedAt: now,
  });

  db.update(threads)
    .set({ historyMigratedAt: now })
    .where(eq(threads.id, threadId))
    .run();

  return {
    action: "migrated",
    deletedEvents: 0,
    exportedRows: snapshot.count,
    threadId,
  };
}
