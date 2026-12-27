import { eq, gte, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type {
  ThreadEventItemType,
  ThreadEventScopeKind,
  ThreadEventType,
} from "@cloudroom/domain";
import { THREAD_CONTEXT_CLEAR_OPERATION } from "@cloudroom/domain";
import type { DbConnection } from "../connection.js";
import { events } from "../schema.js";
import { storedEventItemStatusNotCompletedSql } from "./event-status-sql.js";
import {
  ITEM_EVENT_TYPES,
  isNotSupersededBackgroundTaskProgress,
  scopedItemRefKey,
  storedEventRowFields,
  storedEventRowFieldsWithInlineOutputLimit,
  storedEventRowSqlSelect,
  type GetLatestStoredConversationOutlineSequenceArgs,
  type ItemEventSpanRow,
  type ListItemEventSpansByItemsArgs,
  type ListStoredBufferedTextDeltaRowsByItemsArgs,
  type ListStoredConversationOutlineEventRowsArgs,
  type ListStoredItemLifecycleRowsByItemsArgs,
  type ListStoredToolCallRowsByItemIdsArgs,
  type ScopedItemRef,
  type StoredEventRow,
} from "./event-types.js";
import { allOf, findProjectedMany } from "./table-ops.js";

const LIFECYCLE_OUTLINE_TYPES: ThreadEventType[] = [
  "client/turn/requested",
  "turn/input/accepted",
  "turn/started",
  "turn/completed",
  "system/manager/user_message",
  "system/thread/interrupted",
  "system/error",
  "provider/error",
  "item/agentMessage/delta",
  "item/plan/delta",
];

const COMPLETED_OUTLINE_KINDS: ThreadEventItemType[] = [
  "agentMessage",
  "plan",
];

const STRUCTURAL_OUTLINE_TYPES: ThreadEventType[] = [
  "item/started",
  "item/completed",
  "item/backgroundTask/progress",
  "item/backgroundTask/completed",
];

const STRUCTURAL_OUTLINE_KINDS: ThreadEventItemType[] = [
  "backgroundTask",
  "toolCall",
];

const STRIPPED_STRUCTURAL_DATA = sql<string>`CASE ${events.itemKind}
  WHEN 'toolCall' THEN json_remove(
    ${events.data},
    '$.item.arguments',
    '$.item.result',
    '$.item.error',
    '$.item.durationMs',
    '$.item.truncation'
  )
  WHEN 'backgroundTask' THEN json_remove(
    ${events.data},
    '$.item.workflow',
    '$.item.usage',
    '$.item.summary',
    '$.item.error',
    '$.item.outputFile'
  )
  ELSE ${events.data}
END`;

function dedupeNonEmptyRefs(items: readonly ScopedItemRef[]): ScopedItemRef[] {
  const byKey = new Map<string, ScopedItemRef>();
  for (const ref of items) {
    if (ref.itemId.length > 0) {
      byKey.set(scopedItemRefKey(ref), ref);
    }
  }
  return [...byKey.values()];
}

function scopedItemsFilter(
  refs: readonly ScopedItemRef[],
  shared: readonly SQL[] = [],
): SQL | undefined {
  const itemIds = [...new Set(refs.map((r) => r.itemId))];
  const buckets = new Map<
    string,
    { ids: Set<string>; scopeKind: ThreadEventScopeKind; turnId: string | null }
  >();
  for (const ref of refs) {
    const key = `${ref.scopeKind}\0${ref.turnId ?? ""}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { ids: new Set(), scopeKind: ref.scopeKind, turnId: ref.turnId };
      buckets.set(key, bucket);
    }
    bucket.ids.add(ref.itemId);
  }

  const branchFilters = [...buckets.values()].map((b) =>
    allOf(
      ...shared,
      inArray(events.itemId, [...b.ids]),
      eq(events.scopeKind, b.scopeKind),
      b.turnId === null ? isNull(events.turnId) : eq(events.turnId, b.turnId),
    ),
  );
  return allOf(inArray(events.itemId, itemIds), or(...branchFilters));
}

function outlinePartitionFilters(threadId: string, seqStart: number) {
  const base = [eq(events.threadId, threadId), gte(events.sequence, seqStart)];
  return {
    lifecycle: allOf(...base, inArray(events.type, LIFECYCLE_OUTLINE_TYPES))!,
    completed: allOf(
      ...base,
      eq(events.type, "item/completed"),
      inArray(events.itemKind, COMPLETED_OUTLINE_KINDS),
    )!,
    structural: allOf(
      ...base,
      inArray(events.type, STRUCTURAL_OUTLINE_TYPES),
      inArray(events.itemKind, STRUCTURAL_OUTLINE_KINDS),
    )!,
  };
}

export function listStoredDelegatingItemRowsByItemIds(
  db: DbConnection,
  args: ListStoredToolCallRowsByItemIdsArgs,
): StoredEventRow[] {
  const ids = [...new Set(args.itemIds)].filter(Boolean);
  if (ids.length === 0) {
    return [];
  }
  return findProjectedMany<StoredEventRow>(
    db,
    events,
    storedEventRowFieldsWithInlineOutputLimit(args.maxInlineOutputChars),
    {
      where: allOf(
        eq(events.threadId, args.threadId),
        inArray(events.itemId, ids),
        sql`${events.itemKind} IN ('toolCall', 'delegation')`,
        inArray(events.type, ["item/started", "item/completed"]),
      ),
      orderBy: [events.sequence],
    },
  );
}

export function listItemEventSpansByItems(
  db: DbConnection,
  args: ListItemEventSpansByItemsArgs,
): ItemEventSpanRow[] {
  const refs = dedupeNonEmptyRefs(args.items);
  if (refs.length === 0) {
    return [];
  }
  return db
    .select({
      itemId: sql<string>`${events.itemId}`,
      maxSequence: sql<number>`MAX(${events.sequence})`,
      minSequence: sql<number>`MIN(${events.sequence})`,
      scopeKind: events.scopeKind,
      turnId: events.turnId,
    })
    .from(events)
    .where(
      scopedItemsFilter(refs, [
        eq(events.threadId, args.threadId),
        inArray(events.type, ITEM_EVENT_TYPES),
      ]),
    )
    .groupBy(events.scopeKind, events.turnId, events.itemId)
    .all();
}

export function listStoredItemLifecycleRowsByItems(
  db: DbConnection,
  args: ListStoredItemLifecycleRowsByItemsArgs,
): StoredEventRow[] {
  const refs = dedupeNonEmptyRefs(args.items);
  if (refs.length === 0) {
    return [];
  }
  return findProjectedMany<StoredEventRow>(
    db,
    events,
    storedEventRowFieldsWithInlineOutputLimit(args.maxInlineOutputChars),
    {
      where: allOf(
        eq(events.threadId, args.threadId),
        scopedItemsFilter(refs),
        inArray(events.type, ["item/started", "item/completed"]),
      ),
      orderBy: [events.sequence],
    },
  );
}

export function listStoredBufferedTextDeltaRowsByItems(
  db: DbConnection,
  args: ListStoredBufferedTextDeltaRowsByItemsArgs,
): StoredEventRow[] {
  const refs = dedupeNonEmptyRefs(args.items);
  if (refs.length === 0) {
    return [];
  }
  return findProjectedMany<StoredEventRow>(db, events, storedEventRowFields, {
    where: allOf(
      eq(events.threadId, args.threadId),
      scopedItemsFilter(refs),
      lt(events.sequence, args.beforeSequence),
      inArray(events.type, [
        "item/agentMessage/delta",
        "item/plan/delta",
        "item/reasoning/summaryTextDelta",
        "item/reasoning/textDelta",
      ]),
    ),
    orderBy: [events.sequence],
  });
}

export function getLatestStoredConversationOutlineSequence(
  db: DbConnection,
  args: GetLatestStoredConversationOutlineSequenceArgs,
): number {
  const parts = outlinePartitionFilters(args.threadId, 0);
  const row = db.get<{ sequence: number | null }>(sql`
    with indexed_max as materialized (
      select max(sequence) as sequence from (
        select max(${events.sequence}) as sequence from ${events} where ${parts.lifecycle}
        union all
        select max(${events.sequence}) as sequence from ${events} where ${parts.completed}
        union all
        select max(${events.sequence}) as sequence from ${events} where ${parts.structural}
      )
    )
    select coalesce(
      (
        select ${events.sequence}
        from ${events}
        where ${allOf(
          eq(events.threadId, args.threadId),
          eq(events.type, "system/operation"),
          sql`${events.sequence} > coalesce(indexed_max.sequence, 0)`,
          sql`json_extract(${events.data}, '$.operation') = ${THREAD_CONTEXT_CLEAR_OPERATION}`,
          sql`json_extract(${events.data}, '$.status') = 'completed'`,
        )}
        order by ${events.sequence} desc
        limit 1
      ),
      indexed_max.sequence,
      0
    ) as sequence
    from indexed_max
  `);
  return Math.max(row?.sequence ?? 0, 0);
}

export function listStoredConversationOutlineEventRows(
  db: DbConnection,
  args: ListStoredConversationOutlineEventRowsArgs,
): StoredEventRow[] {
  const parts = outlinePartitionFilters(args.threadId, args.sequenceStart);
  const rows = db.all<StoredEventRow>(sql`
    select ${storedEventRowSqlSelect(events.data)} from ${events} where ${parts.lifecycle}
    union all
    select ${storedEventRowSqlSelect(events.data)} from ${events} where ${parts.completed}
    union all
    select ${storedEventRowSqlSelect(STRIPPED_STRUCTURAL_DATA)} from ${events}
    where ${allOf(
      parts.structural,
      isNotSupersededBackgroundTaskProgress,
      sql`CASE
        WHEN ${eq(events.type, "item/started")} THEN 1
        WHEN NOT EXISTS (
          SELECT 1
          FROM events AS earlier_structural_start
            INDEXED BY events_item_lifecycle_thread_item_sequence_idx
          WHERE earlier_structural_start.thread_id = ${events.threadId}
            AND earlier_structural_start.item_id = ${events.itemId}
            AND earlier_structural_start.type IN ('item/started', 'item/completed', 'item/backgroundTask/completed')
            AND earlier_structural_start.type = 'item/started'
            AND earlier_structural_start.item_kind = ${events.itemKind}
            AND earlier_structural_start.sequence < ${events.sequence}
        ) THEN 1
        ELSE ${storedEventItemStatusNotCompletedSql(events.data)}
      END`,
    )}
  `);
  return rows.sort((a, b) => a.sequence - b.sequence);
}
