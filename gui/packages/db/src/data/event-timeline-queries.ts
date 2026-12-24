import {
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { ThreadEventType } from "@cloudroom/domain";
import { THREAD_CONTEXT_CLEAR_OPERATION } from "@cloudroom/domain";
import type { DbConnection, DbQueryConnection } from "../connection.js";
import { events } from "../schema.js";
import { truncatedEventDataColumn } from "./event-output-truncation.js";
import {
  isNotDiagnosticEvent,
  isNotSupersededBackgroundTaskProgress,
  isNotSupersededBackgroundTaskProgressBefore,
  storedEventRowFields,
  storedEventRowFieldsWithInlineOutputLimit,
  storedEventRowSqlFields,
  type FindStoredEventRowArgs,
  type FindStoredTimelineWindowByteBudgetFloorArgs,
  type FindTimelineWindowBudgetFloorSequenceArgs,
  type InlineOutputCharLimit,
  type ListEventsOptions,
  type ListStoredEventRowsArgs,
  type ListStoredEventRowsByParentToolCallIdsArgs,
  type ListStoredTimelineWindowEventRowsArgs,
  type ListTimelineSegmentAnchorsDescendingArgs,
  type StandardTimelineSegmentAnchorRow,
  type StoredEventRow,
  type StoredTimelineWindowByteBudgetFloor,
  type TimelineSegmentAnchorLookupArgs,
} from "./event-types.js";
import { queryInSqliteVariableBatches } from "./sqlite-batches.js";
import {
  allOf,
  findManyRows,
  findProjectedMany,
  findProjectedOne,
  rowExists,
  type FilterPart,
} from "./table-ops.js";

const ANCHOR_TYPES: ThreadEventType[] = [
  "client/turn/requested",
  "system/operation",
];

const ORDERING_CONTEXT_TYPES: ThreadEventType[] = [
  "client/turn/requested",
  "turn/input/accepted",
  "turn/started",
  "turn/completed",
];

function eventsIndexedBy(indexName: string): SQL {
  return sql`${events} INDEXED BY ${sql.raw(indexName)}`;
}

function windowFilterParts(
  args: ListStoredTimelineWindowEventRowsArgs,
): FilterPart[] {
  return [
    eq(events.threadId, args.threadId),
    gte(events.sequence, args.sequenceStart),
    isNotSupersededBackgroundTaskProgressBefore(args.beforeSequence),
    args.beforeSequence !== undefined
      ? lt(events.sequence, args.beforeSequence)
      : undefined,
    args.excludeDiagnosticEvents ? isNotDiagnosticEvent : undefined,
    args.excludedTypes && args.excludedTypes.length > 0
      ? notInArray(events.type, [...args.excludedTypes])
      : undefined,
  ];
}

function anchorEventPredicate(threadId: string): SQL | undefined {
  return allOf(
    eq(events.threadId, threadId),
    or(
      allOf(
        eq(events.type, "client/turn/requested"),
        sql`(
          COALESCE(json_extract(${events.data}, '$.target.kind'), 'new-turn') IN ('thread-start', 'new-turn')
          OR (
            json_extract(${events.data}, '$.target.kind') IN ('auto', 'steer')
            AND json_extract(${events.data}, '$.target.expectedTurnId') IS NULL
          )
        )`,
        sql`EXISTS (
          SELECT 1 FROM json_each(${events.data}, '$.input') AS part
          WHERE (
            json_extract(part.value, '$.type') = 'text'
            AND COALESCE(json_extract(part.value, '$.text'), '') <> ''
          )
          OR json_extract(part.value, '$.type') IN ('image', 'localImage', 'localFile')
        )`,
      ),
      allOf(
        eq(events.type, "system/operation"),
        sql`json_extract(${events.data}, '$.operation') = ${THREAD_CONTEXT_CLEAR_OPERATION}`,
        sql`json_extract(${events.data}, '$.status') = 'completed'`,
      ),
    ),
  );
}

function mergeSortedEventPages(
  pages: readonly (readonly StoredEventRow[])[],
  order: "asc" | "desc",
  limit: number,
): StoredEventRow[] {
  const positions = pages.map(() => 0);
  const out: StoredEventRow[] = [];
  const isBetter = (a: number, b: number) => (order === "desc" ? a > b : a < b);

  while (out.length < limit) {
    let pickIndex = -1;
    let pickRow: StoredEventRow | undefined;
    for (let i = 0; i < pages.length; i += 1) {
      const row = pages[i]![positions[i]!];
      if (row && (!pickRow || isBetter(row.sequence, pickRow.sequence))) {
        pickIndex = i;
        pickRow = row;
      }
    }
    if (pickIndex < 0 || !pickRow) {
      break;
    }
    out.push(pickRow);
    positions[pickIndex] = positions[pickIndex]! + 1;
  }
  return out;
}

export function listEvents(db: DbConnection, options: ListEventsOptions) {
  return findManyRows(db, events, {
    where: allOf(
      eq(events.threadId, options.threadId),
      options.afterSequence != null
        ? gt(events.sequence, options.afterSequence)
        : undefined,
    ),
    orderBy: [events.sequence],
    limit: options.limit || undefined,
  });
}

export function listStoredEventRows(
  db: DbConnection,
  args: ListStoredEventRowsArgs,
): StoredEventRow[] {
  if (args.types?.length === 0 || args.itemKinds?.length === 0) {
    return [];
  }

  const limit = args.limit ?? Number.MAX_SAFE_INTEGER;
  const order = args.order ?? "asc";
  const seqBounds = [
    args.afterSequence !== undefined
      ? gt(events.sequence, args.afterSequence)
      : undefined,
    args.beforeSequence !== undefined
      ? lt(events.sequence, args.beforeSequence)
      : undefined,
  ];

  const loadForType = (type: ThreadEventType | undefined): StoredEventRow[] =>
    findProjectedMany<StoredEventRow>(db, events, storedEventRowFields, {
      where: allOf(
        eq(events.threadId, args.threadId),
        ...seqBounds,
        type !== undefined ? eq(events.type, type) : undefined,
        args.itemKinds !== undefined
          ? inArray(events.itemKind, [...args.itemKinds])
          : undefined,
      ),
      orderBy: [order === "desc" ? desc(events.sequence) : events.sequence],
      limit,
    });

  if (args.types === undefined) {
    return loadForType(undefined);
  }

  const types = [...new Set(args.types)];
  if (
    args.excludeSequences !== undefined &&
    args.excludeSequences.size > 0 &&
    args.itemKinds === undefined &&
    args.limit === undefined
  ) {
    const needed: number[] = [];
    for (const type of types) {
      const seqRows = findProjectedMany<{ sequence: number }>(
        db,
        events,
        { sequence: events.sequence },
        {
          where: allOf(
            eq(events.threadId, args.threadId),
            ...seqBounds,
            eq(events.type, type),
          ),
        },
      );
      for (const row of seqRows) {
        if (!args.excludeSequences.has(row.sequence)) {
          needed.push(row.sequence);
        }
      }
    }
    if (needed.length === 0) {
      return [];
    }

    const hydrated = queryInSqliteVariableBatches({
      values: needed,
      dedupeKey: String,
      fixedVariableCount: 4,
      variableCountPerValue: 1,
      queryBatch: (batch) =>
        findProjectedMany<StoredEventRow>(db, events, storedEventRowFields, {
          where: allOf(
            eq(events.threadId, args.threadId),
            inArray(events.sequence, [...batch]),
          ),
        }),
    });
    return hydrated.sort((a, b) =>
      order === "desc" ? b.sequence - a.sequence : a.sequence - b.sequence,
    );
  }

  return mergeSortedEventPages(
    types.map((type) => loadForType(type)),
    order,
    limit,
  );
}

export function findStoredEventRow(
  db: DbQueryConnection,
  args: FindStoredEventRowArgs,
): StoredEventRow | null {
  return findProjectedOne<StoredEventRow>(
    db,
    events,
    storedEventRowFields,
    allOf(
      eq(events.threadId, args.threadId),
      eq(events.type, args.type),
      args.afterSequence !== undefined
        ? gt(events.sequence, args.afterSequence)
        : undefined,
    ),
    [events.sequence],
  );
}

export function listStoredEventRowsByParentToolCallIds(
  db: DbConnection,
  args: ListStoredEventRowsByParentToolCallIdsArgs,
): StoredEventRow[] {
  const parentIds = [...new Set(args.parentToolCallIds)].filter(Boolean);
  if (parentIds.length === 0) {
    return [];
  }

  return db
    .select(storedEventRowSqlFields(args.maxInlineOutputChars))
    .from(eventsIndexedBy("events_parent_tool_call_thread_parent_sequence_idx"))
    .where(
      allOf(
        eq(events.threadId, args.threadId),
        isNotSupersededBackgroundTaskProgressBefore(args.beforeSequence),
        inArray(events.parentToolCallId, parentIds),
        isNotNull(events.parentToolCallId),
        args.excludeDiagnosticEvents ? isNotDiagnosticEvent : undefined,
        args.excludedTypes && args.excludedTypes.length > 0
          ? notInArray(events.type, [...args.excludedTypes])
          : undefined,
        args.sequenceStart !== undefined
          ? gte(events.sequence, args.sequenceStart)
          : undefined,
        args.beforeSequence !== undefined
          ? lt(events.sequence, args.beforeSequence)
          : undefined,
      ),
    )
    .orderBy(events.sequence)
    .all();
}

export function isTimelineCursorSequencePresent(
  db: DbConnection,
  args: TimelineSegmentAnchorLookupArgs,
): boolean {
  return rowExists(
    db,
    events,
    allOf(
      eq(events.threadId, args.threadId),
      eq(events.sequence, args.sequence),
    ),
  );
}

export function findTimelineWindowBudgetFloorSequence(
  db: DbConnection,
  args: FindTimelineWindowBudgetFloorSequenceArgs,
): number | undefined {
  const rows = findProjectedMany<{ sequence: number }>(
    db,
    events,
    { sequence: events.sequence },
    {
      where: allOf(
        eq(events.threadId, args.threadId),
        gte(events.sequence, args.sequenceStart),
        isNotSupersededBackgroundTaskProgress,
        args.excludeDiagnosticEvents ? isNotDiagnosticEvent : undefined,
        args.excludedTypes.length > 0
          ? notInArray(events.type, [...args.excludedTypes])
          : undefined,
        args.beforeSequence !== undefined
          ? lt(events.sequence, args.beforeSequence)
          : undefined,
      ),
      orderBy: [desc(events.sequence)],
      limit: 1,
      offset: args.eventBudget,
    },
  );
  return rows[0]?.sequence;
}

export function listTimelineInterruptionRows(
  db: DbConnection,
  args: { threadId: string; sequenceStart: number; maxSeq: number },
): StoredEventRow[] {
  return db
    .select(storedEventRowSqlFields(null))
    .from(eventsIndexedBy("events_thread_type_sequence_idx"))
    .where(
      allOf(
        eq(events.threadId, args.threadId),
        eq(events.type, "system/thread/interrupted"),
        gte(events.sequence, args.sequenceStart),
        lte(events.sequence, args.maxSeq),
      ),
    )
    .orderBy(events.sequence)
    .all();
}

export function listTimelineOrderingContext(
  db: DbConnection,
  args: { threadId: string; sequenceStart: number; maxSeq: number },
) {
  return db
    .select({
      sequence: sql<number>`${events.sequence}`,
      turnId: sql<string | null>`${events.turnId}`,
      type: sql<StoredEventRow["type"]>`${events.type}`,
      parentToolCallId: sql<string | null>`${events.parentToolCallId}`,
      requestId: sql<string | null>`json_extract(${events.data}, '$.requestId')`,
      clientRequestId: sql<string | null>`json_extract(${events.data}, '$.clientRequestId')`,
      initiator: sql<string | null>`json_extract(${events.data}, '$.initiator')`,
    })
    .from(eventsIndexedBy("events_thread_type_sequence_idx"))
    .where(
      allOf(
        eq(events.threadId, args.threadId),
        gte(events.sequence, args.sequenceStart),
        lte(events.sequence, args.maxSeq),
        inArray(events.type, ORDERING_CONTEXT_TYPES),
      ),
    )
    .orderBy(events.sequence)
    .all();
}

export function hasTimelineGroupingContextRowsInRange(
  db: DbConnection,
  args: { afterSequence: number; threadId: string; throughSequence: number },
): boolean {
  return (
    db
      .select({ sequence: sql<number>`${events.sequence}` })
      .from(eventsIndexedBy("events_thread_sequence_idx"))
      .where(
        allOf(
          eq(events.threadId, args.threadId),
          gt(events.sequence, args.afterSequence),
          lte(events.sequence, args.throughSequence),
          or(
            inArray(events.type, ORDERING_CONTEXT_TYPES),
            isNotNull(events.parentToolCallId),
          ),
        ),
      )
      .limit(1)
      .get() !== undefined
  );
}

export function listStoredEventRowsInSequenceRange(
  db: DbConnection,
  args: {
    afterSequence: number;
    limit: number;
    maxInlineOutputChars: InlineOutputCharLimit;
    threadId: string;
    throughSequence: number;
  },
): StoredEventRow[] {
  return db
    .select(storedEventRowSqlFields(args.maxInlineOutputChars))
    .from(eventsIndexedBy("events_thread_sequence_idx"))
    .where(
      allOf(
        eq(events.threadId, args.threadId),
        gt(events.sequence, args.afterSequence),
        lte(events.sequence, args.throughSequence),
      ),
    )
    .orderBy(events.sequence)
    .limit(args.limit)
    .all();
}

/** A user's own turn request: what a root delegating span may not cover. */
function parentedBoundaryRequestPredicate(threadId: string): SQL | undefined {
  return allOf(
    eq(events.type, "client/turn/requested"),
    anchorEventPredicate(threadId),
    sql`json_extract(${events.data}, '$.initiator') = 'user'`,
  );
}

/** Whether a request the boundary below counts lies strictly between two sequences. */
export function hasParentedTimelineBoundaryRequest(
  db: DbConnection,
  args: { afterSequence: number; beforeSequence: number; threadId: string },
): boolean {
  if (args.beforeSequence <= args.afterSequence + 1) return false;
  return (
    db.get(sql`
      SELECT 1 FROM ${events} INDEXED BY events_thread_type_sequence_idx
      WHERE ${parentedBoundaryRequestPredicate(args.threadId)}
        AND ${events.sequence} > ${args.afterSequence}
        AND ${events.sequence} < ${args.beforeSequence}
      LIMIT 1
    `) !== undefined
  );
}

export function getFirstParentedTimelineBoundarySequence(
  db: DbConnection,
  args: { threadId: string; sequenceStart: number; maxSeq: number },
): number | null {
  const row = db.get<{ sequence: number | null }>(sql`
    WITH child_max AS MATERIALIZED (
      SELECT parent_tool_call_id AS item_id, max(sequence) AS end_seq
      FROM events INDEXED BY events_parent_tool_call_thread_parent_sequence_idx
      WHERE thread_id = ${args.threadId}
        AND parent_tool_call_id IS NOT NULL
        AND sequence <= ${args.maxSeq}
      GROUP BY parent_tool_call_id
    ), parent_spans AS MATERIALIZED (
      SELECT min(parent.sequence) AS start_seq, child_max.end_seq AS end_seq
      FROM child_max
      CROSS JOIN events AS parent INDEXED BY events_delegating_item_lookup_idx
      WHERE parent.thread_id = ${args.threadId}
        AND parent.item_id = child_max.item_id
        AND parent.item_kind IN ('toolCall', 'delegation')
        AND parent.parent_tool_call_id IS NULL
        AND parent.sequence BETWEEN ${args.sequenceStart} AND ${args.maxSeq}
        AND EXISTS (
          SELECT 1 FROM events AS root_start INDEXED BY events_thread_turn_type_item_sequence_idx
          WHERE root_start.thread_id = parent.thread_id
            AND root_start.turn_id = parent.turn_id
            AND root_start.type = 'turn/started'
            AND root_start.parent_tool_call_id IS NULL
            AND root_start.sequence <= ${args.maxSeq}
        )
      GROUP BY parent.item_id, parent.turn_id
    ), points AS (
      SELECT start_seq AS sequence, end_seq FROM parent_spans
      UNION ALL
      SELECT ${events.sequence}, NULL
      FROM events INDEXED BY events_thread_type_sequence_idx
      WHERE ${parentedBoundaryRequestPredicate(args.threadId)}
        AND ${events.sequence} > (SELECT min(start_seq) FROM parent_spans)
        AND ${events.sequence} < (SELECT max(end_seq) FROM parent_spans)
    ), open_points AS (
      -- A request is inside a span when a span that started before it ends after it. One pass,
      -- not a scan of every request inside every span: settled tasks span to the thread's end (#2742).
      SELECT sequence, end_seq, max(end_seq) OVER (ORDER BY sequence) AS open_until FROM points
    )
    SELECT min(sequence) AS sequence
    FROM open_points
    WHERE end_seq IS NULL AND open_until > sequence
  `);
  return row?.sequence ?? null;
}

export function listTimelineSegmentAnchorsDescending(
  db: DbConnection,
  args: ListTimelineSegmentAnchorsDescendingArgs,
): StandardTimelineSegmentAnchorRow[] {
  const keyExpr = sql<string>`CASE
    WHEN ${events.type} = 'system/operation' THEN ${events.id}
    ELSE ${events.threadId} || ':user-seed:' || ${events.sequence}
  END`;

  const subqueries = ANCHOR_TYPES.map(
    (type) => sql`SELECT * FROM (
      SELECT ${keyExpr} AS row_id, ${events.sequence} AS sequence
      FROM ${events} INDEXED BY events_thread_type_sequence_idx
      WHERE ${allOf(
        eq(events.type, type),
        anchorEventPredicate(args.threadId),
        gte(events.sequence, args.sequenceStart),
        args.beforeSequence !== undefined
          ? lt(events.sequence, args.beforeSequence)
          : undefined,
      )}
      ORDER BY ${events.sequence} DESC
      LIMIT ${args.limit}
    )`,
  );

  return db
    .all<{ row_id: string; sequence: number }>(
      sql`SELECT row_id, sequence FROM (${sql.join(subqueries, sql` UNION ALL `)})
        ORDER BY sequence DESC
        LIMIT ${args.limit}`,
    )
    .map((row) => ({ rowId: row.row_id, sequence: row.sequence }));
}

export function findStoredTimelineWindowByteBudgetFloor(
  db: DbConnection,
  args: FindStoredTimelineWindowByteBudgetFloorArgs,
): StoredTimelineWindowByteBudgetFloor {
  const dataExpr =
    args.maxInlineOutputChars === null
      ? events.data
      : truncatedEventDataColumn(args.maxInlineOutputChars);

  const query = db
    .select({
      createdAt: events.createdAt,
      dataBytes: sql<number>`length(CAST(${dataExpr} AS BLOB))`.as("data_bytes"),
      sequence: events.sequence,
      turnId: events.turnId,
    })
    .from(events)
    .where(allOf(...windowFilterParts(args)))
    .orderBy(desc(events.sequence))
    .toSQL();

  const stmt = db.$client.prepare<
    unknown[],
    {
      created_at: number;
      data_bytes: number;
      sequence: number;
      turn_id: string | null;
    }
  >(query.sql);

  let totalBytes = 0;
  let lastAcceptedSeq: number | null = null;
  let singleOversized: Extract<
    StoredTimelineWindowByteBudgetFloor,
    { kind: "single-event-too-large" }
  > | null = null;

  for (const row of stmt.iterate(...query.params)) {
    if (singleOversized !== null) {
      singleOversized.hasOlderRows = true;
      return singleOversized;
    }
    if (totalBytes + row.data_bytes > args.maxDataBytes) {
      if (lastAcceptedSeq === null) {
        singleOversized = {
          createdAt: row.created_at,
          eventDataBytes: row.data_bytes,
          hasOlderRows: false,
          kind: "single-event-too-large",
          sequenceStart: row.sequence,
          turnId: row.turn_id,
        };
        continue;
      }
      return {
        eventDataBytes: totalBytes,
        kind: "floor",
        sequenceStart: lastAcceptedSeq,
      };
    }
    totalBytes += row.data_bytes;
    lastAcceptedSeq = row.sequence;
  }

  return singleOversized ?? { eventDataBytes: totalBytes, kind: "fits" };
}

export function listStoredTimelineTurnEventRows(
  db: DbConnection,
  args: ListStoredTimelineWindowEventRowsArgs & { turnIds: readonly string[] },
): StoredEventRow[] {
  if (args.turnIds.length === 0) {
    return [];
  }
  const rows = queryInSqliteVariableBatches({
    values: args.turnIds,
    dedupeKey: (id) => id,
    fixedVariableCount: 32,
    variableCountPerValue: 1,
    queryBatch: (batch) =>
      db
        .select(storedEventRowSqlFields(args.maxInlineOutputChars))
        .from(eventsIndexedBy("events_thread_turn_type_item_sequence_idx"))
        .where(
          allOf(...windowFilterParts(args), inArray(events.turnId, [...batch])),
        )
        .all(),
  });
  return rows.sort((a, b) => a.sequence - b.sequence);
}

export function listTimelineRootWindowTurnIds(
  db: DbConnection,
  args: ListStoredTimelineWindowEventRowsArgs,
): string[] {
  const candidates = db
    .selectDistinct({ turnId: sql<string>`${events.turnId}` })
    .from(events)
    .where(
      allOf(
        ...windowFilterParts(args),
        isNotNull(events.turnId),
        isNull(events.parentToolCallId),
      ),
    )
    .all()
    .map((r) => r.turnId);

  if (candidates.length === 0) {
    return [];
  }

  return queryInSqliteVariableBatches({
    values: candidates,
    dedupeKey: (id) => id,
    fixedVariableCount: 8,
    variableCountPerValue: 1,
    queryBatch: (batch) =>
      db
        .selectDistinct({ turnId: sql<string>`${events.turnId}` })
        .from(events)
        .where(
          allOf(
            eq(events.threadId, args.threadId),
            inArray(events.turnId, [...batch]),
            eq(events.type, "turn/started"),
            isNull(events.parentToolCallId),
          ),
        )
        .all()
        .map((r) => r.turnId),
  });
}

export function listStoredTimelineThreadWindowEventRows(
  db: DbConnection,
  args: ListStoredTimelineWindowEventRowsArgs,
): StoredEventRow[] {
  return findProjectedMany<StoredEventRow>(
    db,
    events,
    storedEventRowFieldsWithInlineOutputLimit(args.maxInlineOutputChars),
    {
      where: allOf(...windowFilterParts(args), isNull(events.turnId)),
      orderBy: [events.sequence],
    },
  );
}

export function listStoredTimelineWindowEventRows(
  db: DbConnection,
  args: ListStoredTimelineWindowEventRowsArgs,
): StoredEventRow[] {
  return findProjectedMany<StoredEventRow>(
    db,
    events,
    storedEventRowFieldsWithInlineOutputLimit(args.maxInlineOutputChars),
    {
      where: allOf(...windowFilterParts(args)),
      orderBy: [events.sequence],
    },
  );
}
