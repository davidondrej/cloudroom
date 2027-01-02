import {
  and,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
} from "drizzle-orm";
import type { ThreadEventWithMeta } from "@cloudroom/thread-view";
import type { TimelineRow } from "@cloudroom/server-contract";
import {
  events,
  getDatabaseDataVersion,
  getFirstParentedTimelineBoundarySequence,
  getThreadEventRewriteGeneration,
  hasTimelineGroupingContextRowsInRange,
  listTimelineOrderingContext,
  type DbConnection,
} from "@cloudroom/db";

interface TimelineGroupingContext {
  orderingBoundarySequence: number | null;
  acceptedTurnIds: ReadonlyMap<string, string>;
}

interface TimelineGroupingContextArgs {
  dataVersion?: number;
  maxSeq: number;
  sequenceStart: number;
  threadId: string;
}

interface TimelineGroupingContextIncrementalState {
  parentedBoundary: number | null;
  turns: ReadonlyMap<string, { start: number; end: number }>;
  userRequests: readonly { sequence: number; requestId: string }[];
}

interface TimelineGroupingContextEntry {
  context: TimelineGroupingContext;
  dataVersion: number;
  generation: number;
  incremental?: TimelineGroupingContextIncrementalState;
  maxSeq: number;
}

interface TimelineGroupingContextBucket {
  entries: TimelineGroupingContextEntry[];
  threadId: string;
}

interface TimelineGroupingContextCache {
  entries: Map<string, TimelineGroupingContextBucket>;
  invalidationEpoch: number;
}

type TimelineOrderingContextRow = ReturnType<
  typeof listTimelineOrderingContext
>[number];

const GROUPING_CONTEXT_KEY_LIMIT = 128;
const GROUPING_CONTEXT_ENTRIES_PER_KEY = 4;
const GROUPING_CONTEXT_REUSE_SEQUENCE_SPAN = 1024;
const MAX_INCREMENTAL_TURN_PARENT_PROBES = 100;

const orderingContexts = new WeakMap<
  DbConnection,
  TimelineGroupingContextCache
>();
let nextOrderingContextEpoch = 1;

export function clearTimelineOrderingContextCache(db: DbConnection): void {
  orderingContexts.delete(db);
}

export function forgetTimelineOrderingContext(
  db: DbConnection,
  threadId: string,
): void {
  const cache = orderingContexts.get(db);
  if (cache === undefined) return;
  cache.invalidationEpoch = nextOrderingContextEpoch++;
  for (const [key, bucket] of cache.entries) {
    if (bucket.threadId === threadId) {
      cache.entries.delete(key);
    }
  }
}

export function countTimelineOrderingContextEntries(db: DbConnection): number {
  return orderingContexts.get(db)?.entries.size ?? 0;
}

function getOrderingContextCache(
  db: DbConnection,
): TimelineGroupingContextCache {
  let cache = orderingContexts.get(db);
  if (cache === undefined) {
    cache = {
      entries: new Map(),
      invalidationEpoch: nextOrderingContextEpoch++,
    };
    orderingContexts.set(db, cache);
  }
  return cache;
}

function nearestEntry(
  entries: readonly TimelineGroupingContextEntry[],
  maxSeq: number,
  side: "above" | "below",
): TimelineGroupingContextEntry | undefined {
  let nearest: TimelineGroupingContextEntry | undefined;
  for (const entry of entries) {
    const onSide =
      side === "above" ? entry.maxSeq > maxSeq : entry.maxSeq < maxSeq;
    if (
      onSide &&
      Math.abs(entry.maxSeq - maxSeq) <= GROUPING_CONTEXT_REUSE_SEQUENCE_SPAN &&
      (nearest === undefined ||
        Math.abs(entry.maxSeq - maxSeq) < Math.abs(nearest.maxSeq - maxSeq))
    ) {
      nearest = entry;
    }
  }
  return nearest;
}

function findReusableEntry(
  db: DbConnection,
  args: TimelineGroupingContextArgs,
  entries: readonly TimelineGroupingContextEntry[],
): {
  probedBelow?: TimelineGroupingContextEntry;
  reusable?: { advanceMaxSeq: boolean; entry: TimelineGroupingContextEntry };
} {
  const exact = entries.find((entry) => entry.maxSeq === args.maxSeq);
  if (exact !== undefined) {
    return { reusable: { advanceMaxSeq: false, entry: exact } };
  }
  const below = nearestEntry(entries, args.maxSeq, "below");
  if (
    below !== undefined &&
    !hasTimelineGroupingContextRowsInRange(db, {
      afterSequence: below.maxSeq,
      threadId: args.threadId,
      throughSequence: args.maxSeq,
    })
  ) {
    return { reusable: { advanceMaxSeq: true, entry: below } };
  }
  const above = nearestEntry(entries, args.maxSeq, "above");
  if (
    above !== undefined &&
    !hasTimelineGroupingContextRowsInRange(db, {
      afterSequence: args.maxSeq,
      threadId: args.threadId,
      throughSequence: above.maxSeq,
    })
  ) {
    return { reusable: { advanceMaxSeq: false, entry: above } };
  }
  return { probedBelow: below };
}

function findIncrementalBaseEntry(
  entries: readonly TimelineGroupingContextEntry[],
  maxSeq: number,
):
  | (TimelineGroupingContextEntry & {
      incremental: TimelineGroupingContextIncrementalState;
    })
  | undefined {
  let best:
    | (TimelineGroupingContextEntry & {
        incremental: TimelineGroupingContextIncrementalState;
      })
    | undefined;
  for (const entry of entries) {
    if (
      entry.incremental !== undefined &&
      entry.maxSeq < maxSeq &&
      (best === undefined || entry.maxSeq > best.maxSeq)
    ) {
      best = entry as TimelineGroupingContextEntry & {
        incremental: TimelineGroupingContextIncrementalState;
      };
    }
  }
  return best;
}

function storeBucketEntries(
  db: DbConnection,
  cache: TimelineGroupingContextCache,
  invalidationEpoch: number,
  key: string,
  threadId: string,
  entries: readonly TimelineGroupingContextEntry[],
): void {
  if (
    orderingContexts.get(db) !== cache ||
    cache.invalidationEpoch !== invalidationEpoch
  ) {
    return;
  }
  const trimmed = entries.slice(0, GROUPING_CONTEXT_ENTRIES_PER_KEY);
  let highestMaxSeq = -Infinity;
  for (const entry of trimmed) {
    if (entry.maxSeq > highestMaxSeq) highestMaxSeq = entry.maxSeq;
  }
  const normalized = trimmed.map((entry) =>
    entry.incremental !== undefined && entry.maxSeq < highestMaxSeq
      ? {
          context: entry.context,
          dataVersion: entry.dataVersion,
          generation: entry.generation,
          maxSeq: entry.maxSeq,
        }
      : entry,
  );
  cache.entries.delete(key);
  cache.entries.set(key, { entries: normalized, threadId });
  if (cache.entries.size > GROUPING_CONTEXT_KEY_LIMIT) {
    cache.entries.delete(cache.entries.keys().next().value!);
  }
}

function computeOrderingBoundary(
  turns: ReadonlyMap<string, { start: number; end: number }>,
  accepted: ReadonlyMap<string, string>,
  userRequests: readonly { sequence: number; requestId: string }[],
  parentedBoundary: number | null,
): number | null {
  let boundary = parentedBoundary ?? Infinity;
  const spans = turns.entries();
  let next = spans.next();
  let longest: { id: string; end: number } | null = null;
  let secondLongestEnd = -Infinity;
  for (const row of userRequests) {
    if (row.sequence >= boundary) break;
    while (!next.done && next.value[1].start < row.sequence) {
      const [id, turn] = next.value;
      if (longest === null || turn.end > longest.end) {
        secondLongestEnd = longest?.end ?? -Infinity;
        longest = { id, end: turn.end };
      } else {
        secondLongestEnd = Math.max(secondLongestEnd, turn.end);
      }
      next = spans.next();
    }
    const end =
      longest?.id === accepted.get(row.requestId)
        ? secondLongestEnd
        : (longest?.end ?? -Infinity);
    if (row.sequence < end) {
      boundary = row.sequence;
      break;
    }
  }
  return Number.isFinite(boundary) ? boundary : null;
}

function foldOrderingContextRows(
  rows: readonly TimelineOrderingContextRow[],
  base?: {
    accepted: ReadonlyMap<string, string>;
    turns: ReadonlyMap<string, { start: number; end: number }>;
    userRequests: readonly { sequence: number; requestId: string }[];
  },
): {
  accepted: ReadonlyMap<string, string>;
  changed: boolean;
  turns: ReadonlyMap<string, { start: number; end: number }>;
  userRequests: readonly { sequence: number; requestId: string }[];
} {
  let turns: Map<string, { start: number; end: number }> | null =
    base === undefined ? new Map() : null;
  let accepted: Map<string, string> | null =
    base === undefined ? new Map() : null;
  let userRequests: { sequence: number; requestId: string }[] | null =
    base === undefined ? [] : null;
  let changed = false;

  for (const row of rows) {
    if (
      row.type === "client/turn/requested" &&
      (row.initiator === "user" || row.initiator === "agent") &&
      row.requestId !== null
    ) {
      userRequests ??= [...base!.userRequests];
      userRequests.push({ sequence: row.sequence, requestId: row.requestId });
      changed = true;
    }
    if (row.turnId === null) continue;
    if (row.type === "turn/input/accepted" && row.clientRequestId !== null) {
      accepted ??= new Map(base!.accepted);
      accepted.set(row.clientRequestId, row.turnId);
      changed = true;
    }
    const currentTurns = turns ?? base!.turns;
    if (
      row.type === "turn/started" &&
      row.parentToolCallId === null &&
      !currentTurns.has(row.turnId)
    ) {
      turns ??= new Map(base!.turns);
      turns.set(row.turnId, { start: row.sequence, end: row.sequence });
      changed = true;
    }
    const turn = (turns ?? base!.turns).get(row.turnId);
    if (turn !== undefined && turn.end !== row.sequence) {
      turns ??= new Map(base!.turns);
      turns.set(row.turnId, { start: turn.start, end: row.sequence });
      changed = true;
    }
  }

  return {
    accepted: accepted ?? base!.accepted,
    changed,
    turns: turns ?? base!.turns,
    userRequests: userRequests ?? base!.userRequests,
  };
}

function computeTimelineGroupingContextEntry(
  db: DbConnection,
  args: TimelineGroupingContextArgs,
  generation: number,
  dataVersion: number,
): TimelineGroupingContextEntry {
  const { accepted, turns, userRequests } = foldOrderingContextRows(
    listTimelineOrderingContext(db, args),
  );
  const parentedBoundary = getFirstParentedTimelineBoundarySequence(db, args);
  return {
    context: {
      orderingBoundarySequence: computeOrderingBoundary(
        turns,
        accepted,
        userRequests,
        parentedBoundary,
      ),
      acceptedTurnIds: accepted,
    },
    dataVersion,
    generation,
    incremental: { parentedBoundary, turns, userRequests },
    maxSeq: args.maxSeq,
  };
}

function extendTimelineGroupingContextEntry(
  base: TimelineGroupingContextEntry & {
    incremental: TimelineGroupingContextIncrementalState;
  },
  deltaRows: readonly TimelineOrderingContextRow[],
  parentedBoundary: number | null,
  args: TimelineGroupingContextArgs,
  generation: number,
  dataVersion: number,
): TimelineGroupingContextEntry | null {
  const folded = foldOrderingContextRows(deltaRows, {
    accepted: base.context.acceptedTurnIds,
    turns: base.incremental.turns,
    userRequests: base.incremental.userRequests,
  });
  if (
    !folded.changed &&
    parentedBoundary === base.incremental.parentedBoundary
  ) {
    return null;
  }
  return {
    context: {
      orderingBoundarySequence: computeOrderingBoundary(
        folded.turns,
        folded.accepted,
        folded.userRequests,
        parentedBoundary,
      ),
      acceptedTurnIds: folded.accepted,
    },
    dataVersion,
    generation,
    incremental: {
      parentedBoundary,
      turns: folded.turns,
      userRequests: folded.userRequests,
    },
    maxSeq: args.maxSeq,
  };
}

function hasParentedRowsInRange(
  db: DbConnection,
  args: { afterSequence: number; threadId: string; throughSequence: number },
): boolean {
  // Up to the reuse span, events_thread_sequence_idx scans a bounded slice (and
  // hits pages just warmed by hasTimelineGroupingContextRowsInRange) instead of
  // walking every historical parented row in the thread.
  const indexName =
    args.throughSequence - args.afterSequence <=
    GROUPING_CONTEXT_REUSE_SEQUENCE_SPAN
      ? sql.raw("events_thread_sequence_idx")
      : sql.raw("events_parent_tool_call_thread_parent_sequence_idx");
  return (
    db
      .select({ sequence: sql<number>`${events.sequence}` })
      .from(sql`${events} INDEXED BY ${indexName}`)
      .where(
        and(
          eq(events.threadId, args.threadId),
          isNotNull(events.parentToolCallId),
          gt(events.sequence, args.afterSequence),
          lte(events.sequence, args.throughSequence),
        ),
      )
      .limit(1)
      .get() !== undefined
  );
}

function hasPriorDelegatingItemForTurns(
  db: DbConnection,
  args: {
    maxSeq: number;
    sequenceStart: number;
    threadId: string;
    turnIds: readonly string[];
  },
): boolean {
  if (args.turnIds.length === 0) return false;
  if (args.turnIds.length > MAX_INCREMENTAL_TURN_PARENT_PROBES) return true;
  return (
    db
      .select({ sequence: sql<number>`${events.sequence}` })
      .from(sql`${events} INDEXED BY events_thread_turn_type_item_sequence_idx`)
      .where(
        and(
          eq(events.threadId, args.threadId),
          inArray(events.turnId, [...args.turnIds]),
          inArray(events.itemKind, ["toolCall", "delegation"]),
          isNull(events.parentToolCallId),
          gte(events.sequence, args.sequenceStart),
          lte(events.sequence, args.maxSeq),
        ),
      )
      .limit(1)
      .get() !== undefined
  );
}

function resolveIncrementalParentedBoundary(
  db: DbConnection,
  args: TimelineGroupingContextArgs,
  base: TimelineGroupingContextEntry & {
    incremental: TimelineGroupingContextIncrementalState;
  },
  deltaRows: readonly TimelineOrderingContextRow[],
  probedRangeHasContextOrParented: boolean,
): number | null {
  const hasKnownParentedRow =
    deltaRows.some((row) => row.parentToolCallId !== null) ||
    (probedRangeHasContextOrParented && deltaRows.length === 0);
  if (
    hasKnownParentedRow ||
    hasParentedRowsInRange(db, {
      afterSequence: base.maxSeq,
      threadId: args.threadId,
      throughSequence: args.maxSeq,
    })
  ) {
    return getFirstParentedTimelineBoundarySequence(db, args);
  }
  const newRootTurnIds: string[] = [];
  const seen = new Set<string>();
  for (const row of deltaRows) {
    if (
      row.type === "turn/started" &&
      row.parentToolCallId === null &&
      row.turnId !== null &&
      !base.incremental.turns.has(row.turnId) &&
      !seen.has(row.turnId)
    ) {
      seen.add(row.turnId);
      newRootTurnIds.push(row.turnId);
    }
  }
  if (
    hasPriorDelegatingItemForTurns(db, {
      maxSeq: base.maxSeq,
      sequenceStart: args.sequenceStart,
      threadId: args.threadId,
      turnIds: newRootTurnIds,
    })
  ) {
    return getFirstParentedTimelineBoundarySequence(db, args);
  }
  return base.incremental.parentedBoundary;
}

export function getTimelineGroupingContext(
  db: DbConnection,
  args: TimelineGroupingContextArgs,
): TimelineGroupingContext {
  if (args.maxSeq < args.sequenceStart) {
    return {
      orderingBoundarySequence: null,
      acceptedTurnIds: new Map(),
    };
  }
  const cache = getOrderingContextCache(db);
  const invalidationEpoch = cache.invalidationEpoch;
  const key = JSON.stringify([args.threadId, args.sequenceStart]);
  const generation = getThreadEventRewriteGeneration(args.threadId);
  const dataVersion = args.dataVersion ?? getDatabaseDataVersion(db);
  const existingBucket = cache.entries.get(key);
  const entries = (existingBucket?.entries ?? []).filter(
    (entry) =>
      entry.generation === generation && entry.dataVersion === dataVersion,
  );
  if (existingBucket !== undefined && entries.length === 0) {
    cache.entries.delete(key);
  }
  const { probedBelow, reusable } = findReusableEntry(db, args, entries);
  if (reusable !== undefined) {
    if (
      orderingContexts.get(db) === cache &&
      cache.invalidationEpoch === invalidationEpoch
    ) {
      if (reusable.advanceMaxSeq) {
        reusable.entry.maxSeq = args.maxSeq;
      }
      storeBucketEntries(db, cache, invalidationEpoch, key, args.threadId, [
        reusable.entry,
        ...entries.filter((entry) => entry !== reusable.entry),
      ]);
    }
    return reusable.entry.context;
  }
  const base = findIncrementalBaseEntry(entries, args.maxSeq);
  if (base !== undefined) {
    const deltaRows = listTimelineOrderingContext(db, {
      maxSeq: args.maxSeq,
      sequenceStart: base.maxSeq + 1,
      threadId: args.threadId,
    });
    const parentedBoundary = resolveIncrementalParentedBoundary(
      db,
      args,
      base,
      deltaRows,
      probedBelow === base,
    );
    const extended = extendTimelineGroupingContextEntry(
      base,
      deltaRows,
      parentedBoundary,
      args,
      generation,
      dataVersion,
    );
    if (extended === null) {
      if (
        orderingContexts.get(db) === cache &&
        cache.invalidationEpoch === invalidationEpoch
      ) {
        base.maxSeq = args.maxSeq;
        storeBucketEntries(db, cache, invalidationEpoch, key, args.threadId, [
          base,
          ...entries.filter((entry) => entry !== base),
        ]);
      }
      return base.context;
    }
    storeBucketEntries(db, cache, invalidationEpoch, key, args.threadId, [
      extended,
      ...entries,
    ]);
    return extended.context;
  }
  const built = computeTimelineGroupingContextEntry(
    db,
    args,
    generation,
    dataVersion,
  );
  storeBucketEntries(db, cache, invalidationEpoch, key, args.threadId, [
    built,
    ...entries,
  ]);
  return built.context;
}

export function orderTimelineRowsUsingContext(
  rows: readonly TimelineRow[],
  events: readonly ThreadEventWithMeta[],
  parentedBoundary: number | null,
): TimelineRow[] {
  const turns = new Map<string, { start: number; end: number }>();
  const accepted = new Map<string, string>();
  const requests: { sequence: number; requestId: string }[] = [];
  let prevSeq = -Infinity;
  let inOrder = true;
  for (const { event, meta } of events) {
    if (meta.seq < prevSeq) inOrder = false;
    prevSeq = meta.seq;
    if (
      event.type === "client/turn/requested" &&
      (event.initiator === "user" || event.initiator === "agent")
    ) {
      requests.push({ sequence: meta.seq, requestId: event.requestId });
    }
    if (event.scope.kind !== "turn") continue;
    const turnId = event.scope.turnId;
    if (event.type === "turn/input/accepted")
      accepted.set(event.clientRequestId, turnId);
    if (
      event.type === "turn/started" &&
      !event.parentToolCallId &&
      !turns.has(turnId)
    ) {
      turns.set(turnId, { start: meta.seq, end: meta.seq });
    }
    const turn = turns.get(turnId);
    if (turn) turn.end = Math.max(turn.end, meta.seq);
  }
  const orderedTurns = inOrder
    ? turns
    : new Map([...turns.entries()].sort((a, b) => a[1].start - b[1].start));
  if (!inOrder) {
    requests.sort((left, right) => left.sequence - right.sequence);
  }
  const boundary = computeOrderingBoundary(
    orderedTurns,
    accepted,
    requests,
    parentedBoundary,
  );
  if (boundary === null) return [...rows];
  const index = rows.findIndex((row) => row.sourceSeqStart >= boundary);
  if (index < 0) return [...rows];
  return [
    ...rows.slice(0, index),
    ...rows
      .slice(index)
      .sort(
        (left, right) =>
          left.sourceSeqStart - right.sourceSeqStart ||
          left.sourceSeqEnd - right.sourceSeqEnd,
      ),
  ];
}
