import { and, desc, eq, sql } from "drizzle-orm";
import type { ThreadEventType } from "@cloudroom/domain";
import type { DbQueryConnection } from "../connection.js";
import { events, threads } from "../schema.js";
import { queryInSqliteVariableBatches } from "./sqlite-batches.js";
import { getCachedStatement } from "./statement-cache.js";

const LATEST_ACTIVITY_LOOKBACK_SEQUENCES = 200;

const UPDATE_THREAD_ACTIVITY_AND_TURN_SQL = `
  UPDATE threads
  SET last_activity_at = CASE
        WHEN last_activity_at IS NULL OR last_activity_at < ? THEN ?
        ELSE last_activity_at
      END,
      last_turn_model = ?,
      last_turn_reasoning_level = ?,
      last_sender_thread_id = ?
  WHERE id = ?
`;

const UPDATE_THREAD_ACTIVITY_ONLY_SQL = `
  UPDATE threads
  SET last_activity_at = ?
  WHERE id = ?
    AND (last_activity_at IS NULL OR last_activity_at < ?)
`;

export interface ThreadEventCacheUpdate {
  maxCreatedAt: number;
  latestTurnRequest?: {
    sequence: number;
    model: string | null;
    reasoningLevel: string | null;
    senderThreadId: string | null;
  };
  needsTurnRequestRecompute?: boolean;
}

function parseTurnRequestCacheFields(data: unknown): {
  model: string | null;
  reasoningLevel: string | null;
  senderThreadId: string | null;
} {
  let obj: unknown = data;
  if (typeof data === "string") {
    try {
      obj = JSON.parse(data);
    } catch {
      return { model: null, reasoningLevel: null, senderThreadId: null };
    }
  }
  if (!obj || typeof obj !== "object") {
    return { model: null, reasoningLevel: null, senderThreadId: null };
  }
  const record = obj as Record<string, unknown>;
  const execution =
    record.execution && typeof record.execution === "object"
      ? (record.execution as Record<string, unknown>)
      : null;
  const sender = record.senderThreadId;

  return {
    model: typeof execution?.model === "string" ? execution.model : null,
    reasoningLevel:
      typeof execution?.reasoningLevel === "string"
        ? execution.reasoningLevel
        : null,
    senderThreadId:
      typeof sender === "string" && sender.length > 0 ? sender : null,
  };
}

export function recordThreadEventCacheUpdate(
  updates: Map<string, ThreadEventCacheUpdate>,
  args: {
    threadId: string;
    createdAt: number;
    sequence: number;
    type: ThreadEventType;
    data: unknown;
    outOfOrder?: boolean;
  },
): void {
  let entry = updates.get(args.threadId);
  if (!entry) {
    entry = { maxCreatedAt: args.createdAt };
    updates.set(args.threadId, entry);
  } else if (args.createdAt > entry.maxCreatedAt) {
    entry.maxCreatedAt = args.createdAt;
  }

  if (args.type !== "client/turn/requested") {
    return;
  }
  if (args.outOfOrder) {
    entry.needsTurnRequestRecompute = true;
    return;
  }
  if (
    !entry.latestTurnRequest ||
    args.sequence >= entry.latestTurnRequest.sequence
  ) {
    entry.latestTurnRequest = {
      sequence: args.sequence,
      ...parseTurnRequestCacheFields(args.data),
    };
  }
}

export function flushThreadEventCacheUpdates(
  db: DbQueryConnection,
  updates: ReadonlyMap<string, ThreadEventCacheUpdate>,
): void {
  if (updates.size === 0) {
    return;
  }

  for (const [threadId, update] of updates) {
    if (update.needsTurnRequestRecompute) {
      refreshThreadEventCacheInTransaction(db, threadId);
      continue;
    }

    if (update.latestTurnRequest) {
      getCachedStatement<
        [number, number, string | null, string | null, string | null, string]
      >(db, UPDATE_THREAD_ACTIVITY_AND_TURN_SQL).run(
        update.maxCreatedAt,
        update.maxCreatedAt,
        update.latestTurnRequest.model,
        update.latestTurnRequest.reasoningLevel,
        update.latestTurnRequest.senderThreadId,
        threadId,
      );
    } else {
      getCachedStatement<[number, string, number]>(
        db,
        UPDATE_THREAD_ACTIVITY_ONLY_SQL,
      ).run(update.maxCreatedAt, threadId, update.maxCreatedAt);
    }
  }
}

export function refreshThreadEventCacheInTransaction(
  db: DbQueryConnection,
  threadId: string,
): void {
  const latestTime =
    listLatestEventTimesByThreadIds(db, [threadId]).get(threadId) ?? null;

  const latestTurnRequest = db
    .select({ data: events.data })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        eq(events.type, "client/turn/requested"),
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(1)
    .get();

  const turnFields = latestTurnRequest
    ? parseTurnRequestCacheFields(latestTurnRequest.data)
    : { model: null, reasoningLevel: null, senderThreadId: null };

  db.update(threads)
    .set({
      lastActivityAt: latestTime,
      lastTurnModel: turnFields.model,
      lastTurnReasoningLevel: turnFields.reasoningLevel,
      lastSenderThreadId: turnFields.senderThreadId,
    })
    .where(eq(threads.id, threadId))
    .run();
}

export function listLatestTurnSenderThreadIds(
  db: DbQueryConnection,
  threadIds: readonly string[],
): Map<string, string> {
  const rows = queryInSqliteVariableBatches({
    values: threadIds,
    dedupeKey: (id) => id,
    fixedVariableCount: 0,
    variableCountPerValue: 1,
    queryBatch: (ids) =>
      db.all<{ threadId: string; senderThreadId: unknown }>(sql`
        WITH requested(thread_id) AS (
          VALUES ${sql.join(
            ids.map((id) => sql`(${id})`),
            sql`, `,
          )}
        )
        SELECT thread_id AS threadId, (
          SELECT json_extract(data, '$.senderThreadId') FROM events
          WHERE events.thread_id = requested.thread_id
            AND events.type = 'client/turn/requested'
          ORDER BY sequence DESC
          LIMIT 1
        ) AS senderThreadId
        FROM requested
      `),
  });

  const senders = new Map<string, string>();
  for (const row of rows) {
    if (typeof row.senderThreadId === "string" && row.senderThreadId.length > 0) {
      senders.set(row.threadId, row.senderThreadId);
    }
  }
  return senders;
}

export function listLatestEventTimesByThreadIds(
  db: DbQueryConnection,
  threadIds: readonly string[],
): Map<string, number> {
  const rows = queryInSqliteVariableBatches({
    values: threadIds,
    dedupeKey: (id) => id,
    fixedVariableCount: 0,
    variableCountPerValue: 1,
    queryBatch: (ids) =>
      db.all<{ threadId: string; createdAt: number | null }>(sql`
        WITH requested(thread_id) AS (
          VALUES ${sql.join(
            ids.map((id) => sql`(${id})`),
            sql`, `,
          )}
        )
        SELECT thread_id AS threadId, (
          SELECT MAX(created_at) FROM events
          WHERE events.thread_id = requested.thread_id
            AND events.sequence > (
              SELECT MAX(sequence) FROM events
              WHERE events.thread_id = requested.thread_id
            ) - ${sql.raw(String(LATEST_ACTIVITY_LOOKBACK_SEQUENCES))}
        ) AS createdAt
        FROM requested
      `),
  });

  const latestByThread = new Map<string, number>();
  for (const row of rows) {
    if (row.createdAt != null) {
      latestByThread.set(row.threadId, row.createdAt);
    }
  }
  return latestByThread;
}
