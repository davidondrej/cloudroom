import {
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  lt,
  lte,
  max,
  notExists,
  notInArray,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias, unionAll } from "drizzle-orm/sqlite-core";
import {
  LOCAL_AGENT_TASK_TYPE,
  LOCAL_BASH_TASK_TYPE,
  LOCAL_SUBAGENT_TASK_TYPE,
  LOCAL_WORKFLOW_TASK_TYPE,
} from "@cloudroom/domain";
import type { DbConnection, DbQueryConnection } from "../connection.js";
import { environments, events, threads } from "../schema.js";
import {
  bumpThreadEventRewriteGeneration,
  getDatabaseDataVersion,
  getThreadEventRewriteGeneration,
} from "./event-rewrite-generation.js";
import { getLatestCompletedThreadContextClearSequence } from "./event-turn-queries.js";
import {
  isContextCompaction,
  isNotNestedTurnUsageEvent,
  storedEventRowFields,
  type ActiveBackgroundTaskCountRow,
  type ListActiveBackgroundTaskCountsByThreadIdsArgs,
  type ListContextWindowUsageRowsArgs,
  type ListLatestBackgroundTaskStateRowsByItemIdsArgs,
  type ListLatestOpenBackgroundTaskStateRowsForThreadArgs,
  type ListOpenBackgroundTaskItemRowsForHostArgs,
  type ListOpenBackgroundTaskItemRowsForThreadArgs,
  type ListTodoSnapshotEventRowsForThreadArgs,
  type OpenBackgroundTaskItemRow,
  type PruneBackgroundTaskProgressEventsArgs,
  type PruneContextWindowUsageEventsBeforeSequenceArgs,
  type PruneResolvedItemDeltasArgs,
  type PruneThreadEventsBeforeSequenceArgs,
  type PruneTokenUsageEventsBeforeSequenceArgs,
  type StoredEventRow,
} from "./event-types.js";
import { queryInSqliteVariableBatches } from "./sqlite-batches.js";
import { getCachedStatement, resolveSqliteClient } from "./statement-cache.js";
import {
  allOf,
  deleteWhere,
  findProjectedMany,
  findProjectedOne,
  rowExists,
} from "./table-ops.js";

const DEFAULT_DELTA_PRUNE_LIMIT = 500;
const BG_OPEN_TYPES = ["item/started", "item/backgroundTask/progress"] as const;

function notifyRewriteIfChanged(
  threadId: string,
  changes: number,
): number {
  if (changes > 0) {
    bumpThreadEventRewriteGeneration(threadId);
  }
  return changes;
}

function queryOpenBackgroundTasks(
  db: DbQueryConnection,
  scope: { kind: "host"; hostId: string } | { kind: "thread"; threadId: string },
): OpenBackgroundTaskItemRow[] {
  const done = alias(events, "done_bg_task");
  const base = db
    .select({
      data: events.data,
      environmentId: threads.environmentId,
      itemId: events.itemId,
      providerThreadId: events.providerThreadId,
      threadId: events.threadId,
    })
    .from(events)
    .innerJoin(threads, eq(events.threadId, threads.id))
    .$dynamic();

  const joined =
    scope.kind === "host"
      ? base.innerJoin(environments, eq(threads.environmentId, environments.id))
      : base;

  const rows = joined
    .where(
      allOf(
        scope.kind === "host"
          ? eq(environments.hostId, scope.hostId)
          : eq(events.threadId, scope.threadId),
        eq(events.itemKind, "backgroundTask"),
        inArray(events.type, [...BG_OPEN_TYPES]),
        isNotNull(events.itemId),
        notExists(
          db
            .select({ hit: sql`1` })
            .from(done)
            .where(
              allOf(
                eq(done.threadId, events.threadId),
                eq(done.itemId, events.itemId),
                eq(done.type, "item/backgroundTask/completed"),
                // The kind lets both lookups use the partial background-task index (#2742).
                eq(done.itemKind, "backgroundTask"),
              ),
            ),
        ),
        sql`${events.sequence} = (
          SELECT MAX(cur.sequence)
          FROM events cur
          WHERE cur.thread_id = ${events.threadId}
            AND cur.item_kind = 'backgroundTask'
            AND cur.item_id = ${events.itemId}
            AND cur.type IN ('item/started', 'item/backgroundTask/progress')
        )`,
      ),
    )
    .orderBy(
      ...(scope.kind === "host"
        ? [events.threadId, events.itemId]
        : [events.itemId]),
    )
    .all();

  return rows.filter(
    (row): row is OpenBackgroundTaskItemRow => row.itemId !== null,
  );
}

export function listTodoSnapshotEventRowsForThread(
  db: DbConnection,
  args: ListTodoSnapshotEventRowsForThreadArgs,
): StoredEventRow[] {
  const newest = findProjectedOne<StoredEventRow>(
    db,
    events,
    storedEventRowFields,
    allOf(
      eq(events.threadId, args.threadId),
      sql`((${events.itemKind} = 'planSteps' AND ${events.type} = 'item/completed') OR ${events.type} = 'turn/plan/updated')`,
    ),
    [desc(events.sequence)],
  );
  return newest ? [newest] : [];
}

export function listLatestBackgroundTaskStateRowsByItemIds(
  db: DbConnection,
  args: ListLatestBackgroundTaskStateRowsByItemIdsArgs,
): StoredEventRow[] {
  if (args.itemIds.length === 0) {
    return [];
  }

  const state = alias(events, "bg_item_latest");
  const maxSeqPerItem = db
    .select({ sequence: max(state.sequence) })
    .from(state)
    .where(
      allOf(
        eq(state.threadId, args.threadId),
        eq(state.itemKind, "backgroundTask"),
        args.beforeSequence !== undefined
          ? lt(state.sequence, args.beforeSequence)
          : undefined,
        inArray(state.itemId, [...args.itemIds]),
        inArray(state.type, [
          "item/backgroundTask/progress",
          "item/backgroundTask/completed",
        ]),
      ),
    )
    .groupBy(state.itemId);

  return findProjectedMany<StoredEventRow>(db, events, storedEventRowFields, {
    where: allOf(
      eq(events.threadId, args.threadId),
      inArray(events.sequence, maxSeqPerItem),
    ),
    orderBy: [events.sequence],
  });
}

export function listLatestOpenBackgroundTaskStateRowsForThread(
  db: DbConnection,
  args: ListLatestOpenBackgroundTaskStateRowsForThreadArgs,
): StoredEventRow[] {
  const completed = alias(events, "completed_background_task_state");
  const latest = alias(events, "open_bg_task_max");

  const maxOpenSeqs = db
    .select({ sequence: max(latest.sequence) })
    .from(latest)
    .where(
      allOf(
        eq(latest.threadId, args.threadId),
        eq(latest.itemKind, "backgroundTask"),
        inArray(latest.type, [...BG_OPEN_TYPES]),
        isNotNull(latest.itemId),
      ),
    )
    .groupBy(latest.itemId);

  const completedItemIds = db
    .select({ itemId: completed.itemId })
    .from(completed)
    .where(
      allOf(
        eq(completed.threadId, args.threadId),
        eq(completed.itemKind, "backgroundTask"),
        eq(completed.type, "item/backgroundTask/completed"),
        isNotNull(completed.itemId),
      ),
    );

  return findProjectedMany<StoredEventRow>(db, events, storedEventRowFields, {
    where: allOf(
      eq(events.threadId, args.threadId),
      inArray(events.sequence, maxOpenSeqs),
      sql`json_extract(${events.data}, '$.item.status') = 'pending'`,
      notInArray(events.itemId, completedItemIds),
    ),
  }).sort((a, b) => a.sequence - b.sequence);
}

interface CachedBackgroundCount {
  generation: number;
  row: ActiveBackgroundTaskCountRow | undefined;
}

const backgroundCounts = new WeakMap<object, {
  dataVersion: number;
  entries: Map<string, CachedBackgroundCount>;
}>();

export function forgetBackgroundCount(db: DbQueryConnection, threadId: string): void {
  const client = resolveSqliteClient(db);
  if (client) backgroundCounts.get(client)?.entries.delete(threadId);
}

function backgroundCountCache(db: DbQueryConnection) {
  // A transaction may roll back. Never read or publish cached counts inside it.
  if (!("$client" in db) || db.$client.inTransaction) return null;
  const dataVersion = getDatabaseDataVersion(db);
  let cache = backgroundCounts.get(db.$client);
  if (cache?.dataVersion !== dataVersion) {
    cache = { dataVersion, entries: new Map() };
    backgroundCounts.set(db.$client, cache);
  }
  return cache.entries;
}

export function listActiveBackgroundTaskCountsByThreadIds(
  db: DbQueryConnection,
  args: ListActiveBackgroundTaskCountsByThreadIdsArgs,
): ActiveBackgroundTaskCountRow[] {
  if (args.threadIds.length === 0) return [];
  const cache = backgroundCountCache(db);
  const hits: ActiveBackgroundTaskCountRow[] = [];
  const missing: string[] = [];
  for (const id of new Set(args.threadIds)) {
    const entry = cache?.get(id);
    if (!entry || entry.generation !== getThreadEventRewriteGeneration(id)) {
      missing.push(id);
    } else if (entry.row) {
      // A hard thread or project delete cascades to events without rewriting the thread.
      const exists = getCachedStatement<[string]>(db, `
        SELECT 1 FROM events INDEXED BY events_background_task_thread_type_item_sequence_idx
        WHERE thread_id = ? AND item_kind = 'backgroundTask' LIMIT 1
      `).get(id);
      if (exists) hits.push({ ...entry.row });
      else cache?.delete(id);
    }
  }

  const rows = queryInSqliteVariableBatches({
    values: missing,
    dedupeKey: (id) => id,
    fixedVariableCount: 14,
    variableCountPerValue: 1,
    queryBatch: (batch) =>
      db.all<ActiveBackgroundTaskCountRow>(sql`
        WITH latest_background_task_state AS (
          SELECT
            ${events.threadId} AS thread_id,
            ${events.itemId} AS item_id,
            MAX(CASE WHEN ${inArray(events.type, [...BG_OPEN_TYPES])} THEN ${events.sequence} END) AS seq,
            MAX(CASE WHEN ${eq(events.type, "item/backgroundTask/completed")} THEN 1 ELSE 0 END) AS done
          FROM ${events} INDEXED BY events_background_task_thread_type_item_sequence_idx
          WHERE ${inArray(events.threadId, [...batch])}
            AND ${events.itemKind} = 'backgroundTask'
            AND ${inArray(events.type, [...BG_OPEN_TYPES, "item/backgroundTask/completed"])}
            AND ${isNotNull(events.itemId)}
          GROUP BY ${events.threadId}, ${events.itemId}
        )
        SELECT
          ev.thread_id AS threadId,
          SUM(json_extract(ev.data, '$.item.taskType') = ${LOCAL_WORKFLOW_TASK_TYPE}) AS activeWorkflowCount,
          SUM(json_extract(ev.data, '$.item.taskType') IN (${LOCAL_AGENT_TASK_TYPE}, ${LOCAL_SUBAGENT_TASK_TYPE})) AS activeBackgroundAgentCount,
          SUM(json_extract(ev.data, '$.item.taskType') = ${LOCAL_BASH_TASK_TYPE}) AS activeBackgroundCommandCount
        FROM latest_background_task_state st
        JOIN events ev ON ev.thread_id = st.thread_id AND ev.sequence = st.seq
        WHERE st.done = 0
          AND st.seq IS NOT NULL
          AND json_extract(ev.data, '$.item.status') = 'pending'
          AND json_extract(ev.data, '$.item.taskType') IN (
            ${LOCAL_WORKFLOW_TASK_TYPE},
            ${LOCAL_AGENT_TASK_TYPE},
            ${LOCAL_SUBAGENT_TASK_TYPE},
            ${LOCAL_BASH_TASK_TYPE}
          )
          AND COALESCE(json_extract(ev.data, '$.item.skipTranscript'), 0) = 0
        GROUP BY ev.thread_id
        ORDER BY ev.thread_id
      `),
  });

  if (cache && missing.length) {
    const byId = new Map(rows.map((row) => [row.threadId, { ...row }]));
    for (const id of missing) {
      cache.set(id, { generation: getThreadEventRewriteGeneration(id), row: byId.get(id) });
      if (cache.size > 4096) cache.delete(cache.keys().next().value!);
    }
  }
  for (const hit of hits) rows.push(hit);
  return rows.sort((a, b) =>
    a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0,
  );
}

export function listOpenBackgroundTaskItemRowsForHost(
  db: DbQueryConnection,
  args: ListOpenBackgroundTaskItemRowsForHostArgs,
): OpenBackgroundTaskItemRow[] {
  return queryOpenBackgroundTasks(db, { kind: "host", hostId: args.hostId });
}

export function listOpenBackgroundTaskItemRowsForThread(
  db: DbQueryConnection,
  args: ListOpenBackgroundTaskItemRowsForThreadArgs,
): OpenBackgroundTaskItemRow[] {
  return queryOpenBackgroundTasks(db, {
    kind: "thread",
    threadId: args.threadId,
  });
}

/** A background task's newest event. Every row of a task has kind backgroundTask, and these are all the types such a
 *  row can have, so the task index finds it: without the pin SQLite walks the whole thread by sequence (#6111). */
export function getLatestBackgroundTaskEventRow(
  db: DbQueryConnection,
  args: { threadId: string; itemId: string },
): { type: string; data: string; createdAt: number } | undefined {
  return db
    .select({ type: sql<string>`${events.type}`, data: sql<string>`${events.data}`, createdAt: sql<number>`${events.createdAt}` })
    .from(sql`${events} INDEXED BY events_background_task_thread_type_item_sequence_idx`)
    .where(allOf(
      eq(events.threadId, args.threadId),
      sql`${events.itemKind} = 'backgroundTask'`,
      inArray(events.type, ["item/started", "item/completed", "item/backgroundTask/progress", "item/backgroundTask/completed"]),
      eq(events.itemId, args.itemId),
    ))
    .orderBy(desc(events.sequence))
    .limit(1)
    .get();
}

export function listContextWindowUsageRows(
  db: DbConnection,
  args: ListContextWindowUsageRowsArgs,
): StoredEventRow[] {
  const baseFilter = allOf(
    eq(events.threadId, args.threadId),
    gte(events.sequence, args.sequenceStart),
    eq(events.type, "thread/contextWindowUsage/updated"),
    isNotNestedTurnUsageEvent,
  );
  const newest = findProjectedOne<StoredEventRow>(
    db,
    events,
    storedEventRowFields,
    baseFilter,
    [desc(events.sequence)],
  );
  if (!newest) {
    return [];
  }

  const withWindow = findProjectedOne<StoredEventRow>(
    db,
    events,
    storedEventRowFields,
    allOf(
      baseFilter,
      sql`json_extract(${events.data}, '$.contextWindowUsage.modelContextWindow') IS NOT NULL`,
    ),
    [desc(events.sequence)],
  );
  return withWindow && withWindow.id !== newest.id
    ? [withWindow, newest]
    : [newest];
}

export function listContextWindowUsageHistory(
  db: DbConnection,
  args: ListContextWindowUsageRowsArgs,
  maxTurns = 40,
): number[] {
  const usedExpr = sql<number>`json_extract(${events.data}, '$.contextWindowUsage.usedTokens')`;
  const rows = findProjectedMany<{ turnId: string | null; usedTokens: number }>(
    db,
    events,
    { turnId: events.turnId, usedTokens: usedExpr },
    {
      where: allOf(
        eq(events.threadId, args.threadId),
        gte(events.sequence, args.sequenceStart),
        eq(events.type, "thread/contextWindowUsage/updated"),
        isNotNestedTurnUsageEvent,
        sql`${usedExpr} IS NOT NULL`,
        isNotNull(events.turnId),
      ),
      orderBy: [desc(events.sequence)],
      limit: maxTurns * 10,
    },
  );

  const byTurn = new Map<string, number>();
  for (const row of rows) {
    if (byTurn.size >= maxTurns) {
      break;
    }
    if (row.turnId && !byTurn.has(row.turnId)) {
      byTurn.set(row.turnId, row.usedTokens);
    }
  }
  return [...byTurn.values()].reverse();
}

export function hasTurnContextCompaction(
  db: DbQueryConnection,
  args: { threadId: string; turnId: string },
): boolean {
  return rowExists(
    db,
    events,
    allOf(
      eq(events.threadId, args.threadId),
      eq(events.turnId, args.turnId),
      isContextCompaction,
    ),
  );
}

export function hasOpenTurnContextCompaction(
  db: DbQueryConnection,
  args: { threadId: string; turnId: string },
): boolean {
  const compactionScope = allOf(
    eq(events.threadId, args.threadId),
    eq(events.itemKind, "contextCompaction"),
    eq(events.turnId, args.turnId),
    sql`${events.parentToolCallId} IS NULL`,
  );
  const started = findProjectedOne<{ sequence: number }>(
    db,
    events,
    { sequence: events.sequence },
    allOf(compactionScope, eq(events.type, "item/started")),
    [desc(events.sequence)],
  );
  if (!started) {
    return false;
  }
  return !rowExists(
    db,
    events,
    allOf(
      compactionScope,
      eq(events.type, "item/completed"),
      gt(events.sequence, started.sequence),
    ),
  );
}

export function countContextCompactions(
  db: DbConnection,
  args: ListContextWindowUsageRowsArgs,
): number {
  const selectTurns = (signal: SQL | undefined) =>
    db
      .select({ turnId: events.turnId })
      .from(events)
      .where(
        allOf(
          eq(events.threadId, args.threadId),
          signal,
          gte(events.sequence, args.sequenceStart),
          sql`${events.parentToolCallId} IS NULL`,
          isNotNestedTurnUsageEvent,
        ),
      );

  const rows = unionAll(
    selectTurns(eq(events.type, "thread/compacted")),
    selectTurns(
      allOf(
        eq(events.type, "item/completed"),
        eq(events.itemKind, "contextCompaction"),
      ),
    ),
  ).all();

  const turns = new Set<string>();
  for (const row of rows) {
    if (row.turnId !== null) {
      turns.add(row.turnId);
    }
  }
  return turns.size;
}

export function latestContextResetSequence(
  db: DbQueryConnection,
  threadId: string,
): number {
  const maxFor = (signal: SQL | undefined) =>
    db
      .select({ sequence: max(events.sequence) })
      .from(events)
      .where(
        allOf(
          eq(events.threadId, threadId),
          signal,
          sql`${events.parentToolCallId} IS NULL`,
          isNotNestedTurnUsageEvent,
        ),
      );

  const maxReset = unionAll(
    maxFor(eq(events.type, "thread/compacted")),
    maxFor(
      allOf(
        eq(events.type, "item/completed"),
        eq(events.itemKind, "contextCompaction"),
      ),
    ),
    maxFor(eq(events.type, "thread/context/cleared")),
  )
    .all()
    .reduce((hi, row) => Math.max(hi, row.sequence ?? 0), 0);

  const clearSeq =
    getLatestCompletedThreadContextClearSequence(db, { threadId }) ?? 0;
  return Math.max(maxReset, clearSeq);
}

export function pruneThreadEventsBeforeSequence(
  db: DbConnection,
  args: PruneThreadEventsBeforeSequenceArgs,
): number {
  if (args.sequenceCutoff <= 0 || args.types.length === 0) {
    return 0;
  }
  const deleted = deleteWhere(
    db,
    events,
    allOf(
      eq(events.threadId, args.threadId),
      lte(events.sequence, args.sequenceCutoff),
      inArray(events.type, [...args.types]),
    ),
  );
  return notifyRewriteIfChanged(args.threadId, deleted);
}

function pruneUsageEvents(
  db: DbConnection,
  threadId: string,
  sequenceCutoff: number,
  eventType: "thread/contextWindowUsage/updated" | "thread/tokenUsage/updated",
  windowJsonPath: string,
): number {
  if (sequenceCutoff <= 0) {
    return 0;
  }

  const res = db.run(sql`
    WITH root_usage AS (
      SELECT u.id, u.sequence, u.data
      FROM events AS u
      WHERE u.thread_id = ${threadId}
        AND u.type = ${eventType}
        AND NOT EXISTS (
          SELECT 1 FROM events AS nt
          WHERE nt.thread_id = u.thread_id
            AND nt.turn_id = u.turn_id
            AND nt.type = 'turn/started'
            AND nt.parent_tool_call_id IS NOT NULL
        )
    )
    DELETE FROM events
    WHERE ${events.threadId} = ${threadId}
      AND ${events.type} = ${eventType}
      AND ${events.sequence} <= ${sequenceCutoff}
      AND ${events.id} NOT IN (SELECT id FROM root_usage ORDER BY sequence DESC LIMIT 1)
      AND ${events.id} NOT IN (
        SELECT id FROM root_usage
        WHERE json_extract(data, ${windowJsonPath}) IS NOT NULL
        ORDER BY sequence DESC LIMIT 1
      )
  `);
  return notifyRewriteIfChanged(threadId, res.changes);
}

export function pruneContextWindowUsageEventsBeforeSequence(
  db: DbConnection,
  args: PruneContextWindowUsageEventsBeforeSequenceArgs,
): number {
  return pruneUsageEvents(
    db,
    args.threadId,
    args.sequenceCutoff,
    "thread/contextWindowUsage/updated",
    "$.contextWindowUsage.modelContextWindow",
  );
}

export function pruneTokenUsageEventsBeforeSequence(
  db: DbConnection,
  args: PruneTokenUsageEventsBeforeSequenceArgs,
): number {
  return pruneUsageEvents(
    db,
    args.threadId,
    args.sequenceCutoff,
    "thread/tokenUsage/updated",
    "$.tokenUsage.modelContextWindow",
  );
}

export function pruneResolvedItemDeltas(
  db: DbConnection,
  args: PruneResolvedItemDeltasArgs,
): number {
  const res = db.run(sql`
    DELETE FROM events
    WHERE rowid IN (
      SELECT d.rowid
      FROM events AS d
      WHERE d.thread_id = ${args.threadId}
        AND d.type IN (
          'item/agentMessage/delta',
          'item/commandExecution/outputDelta',
          'item/reasoning/summaryTextDelta',
          'item/reasoning/textDelta'
        )
        AND d.item_id IS NOT NULL
        AND d.turn_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM events AS c
          WHERE c.thread_id = d.thread_id
            AND c.turn_id = d.turn_id
            AND c.type = 'item/completed'
            AND c.item_kind = CASE d.type
              WHEN 'item/agentMessage/delta' THEN 'agentMessage'
              WHEN 'item/commandExecution/outputDelta' THEN 'commandExecution'
              ELSE 'reasoning'
            END
            AND c.item_id = d.item_id
            AND (
              d.type <> 'item/commandExecution/outputDelta'
              OR json_type(c.data, '$.item.aggregatedOutput') IS NOT NULL
            )
            AND c.parent_tool_call_id IS d.parent_tool_call_id
        )
        AND EXISTS (
          SELECT 1 FROM events AS prev
          WHERE prev.thread_id = d.thread_id
            AND prev.turn_id = d.turn_id
            AND prev.type = d.type
            AND prev.item_id = d.item_id
            AND prev.parent_tool_call_id IS d.parent_tool_call_id
            AND prev.sequence < d.sequence
        )
      LIMIT ${args.limit ?? DEFAULT_DELTA_PRUNE_LIMIT}
    )
  `);
  return notifyRewriteIfChanged(args.threadId, res.changes);
}

export function pruneBackgroundTaskProgressEvents(
  db: DbConnection,
  args: PruneBackgroundTaskProgressEventsArgs,
): number {
  const res = db.run(sql`
    DELETE FROM events
    WHERE ${events.threadId} = ${args.threadId}
      AND ${events.type} = 'item/backgroundTask/progress'
      AND ${events.itemId} IS NOT NULL
      AND (
        EXISTS (
          SELECT 1 FROM events AS done
          WHERE done.thread_id = ${events.threadId}
            AND done.type = 'item/backgroundTask/completed'
            AND done.item_id = ${events.itemId}
        )
        OR ${events.id} NOT IN (
          SELECT newest.id FROM events AS newest
          WHERE newest.thread_id = ${events.threadId}
            AND newest.type = 'item/backgroundTask/progress'
            AND newest.item_id = ${events.itemId}
          ORDER BY newest.sequence DESC LIMIT 1
        )
      )
  `);
  return notifyRewriteIfChanged(args.threadId, res.changes);
}
