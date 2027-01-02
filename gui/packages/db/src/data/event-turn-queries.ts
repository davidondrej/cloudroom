import {
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  ne,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type {
  SystemThreadInterruptedEventData,
  SystemThreadInterruptedReason,
  ThreadEventType,
} from "@cloudroom/domain";
import {
  THREAD_CONTEXT_CLEAR_OPERATION,
  THREAD_EDIT_MESSAGE_OPERATION,
  THREAD_HARNESS_SWITCH_OPERATION,
  systemThreadInterruptedEventDataSchema,
  systemThreadInterruptedReasonSchema,
} from "@cloudroom/domain";
import type { DbConnection, DbQueryConnection } from "../connection.js";
import { environments, events, threads } from "../schema.js";
import {
  isRootTurnStartedEventData,
  storedEventRowFields,
  type CompletedRootStoredTurn,
  type FindLastRootStoredTurnStartedArgs,
  type GetLatestCompletedThreadContextClearSequenceArgs,
  type GetLatestThreadInterruptedReasonArgs,
  type GetLatestThreadOutputEventRowArgs,
  type GetLatestThreadSequenceArgs,
  type GetLatestThreadSystemErrorEventRowArgs,
  type HasStoredTurnStartedArgs,
  type ListStoredTurnCompletedRowsByTurnIdsArgs,
  type ListStoredTurnKeysArgs,
  type ListStoredTurnStartedRowsByTurnIdsUpToSequenceArgs,
  type ListThreadIdsWithLatestHostDaemonRestartInterruptionArgs,
  type ListThreadTurnInterruptionEventStatesArgs,
  type StoredEventRow,
  type StoredThreadEventDataRow,
  type StoredTurnStartedKey,
  type ThreadTurnInterruptionEventState,
  type ThreadTurnKey,
} from "./event-types.js";
import { getCachedStatement } from "./statement-cache.js";
import {
  allOf,
  findProjectedMany,
  findProjectedOne,
  rowExists,
} from "./table-ops.js";

const TURN_KEY_BATCH_SIZE = 250;
const SINGLE_TURN_KEY_SQL =
  "SELECT thread_id AS threadId, turn_id AS turnId FROM events WHERE type = ? AND thread_id = ? AND turn_id = ?";

const DATA_ROW_FIELDS = {
  data: events.data,
  sequence: events.sequence,
  turnId: events.turnId,
  type: events.type,
};

function providerResetSubquery(threadExpr: SQL | typeof events.threadId): SQL {
  return sql`COALESCE((
    SELECT MAX(clr.sequence)
    FROM events AS clr
    WHERE clr.thread_id = ${threadExpr}
      AND clr.type = 'system/operation'
      AND json_extract(clr.data, '$.operation') IN (
        ${THREAD_CONTEXT_CLEAR_OPERATION},
        ${THREAD_HARNESS_SWITCH_OPERATION},
        ${THREAD_EDIT_MESSAGE_OPERATION}
      )
      AND json_extract(clr.data, '$.status') = 'completed'
  ), 0)`;
}

function listTurnRowsByType(
  db: DbConnection,
  args: {
    sequenceCutoff?: number;
    threadId: string;
    turnIds: readonly string[];
    type: "turn/started" | "turn/completed";
  },
): StoredEventRow[] {
  if (args.turnIds.length === 0) {
    return [];
  }
  return findProjectedMany<StoredEventRow>(db, events, storedEventRowFields, {
    where: allOf(
      eq(events.threadId, args.threadId),
      eq(events.type, args.type),
      inArray(events.turnId, [...args.turnIds]),
      args.sequenceCutoff !== undefined
        ? lte(events.sequence, args.sequenceCutoff)
        : undefined,
    ),
    orderBy: [events.sequence],
  });
}

function hasTurnStarted(
  db: DbQueryConnection,
  args: HasStoredTurnStartedArgs,
  rootOnly: boolean,
): boolean {
  return rowExists(
    db,
    events,
    allOf(
      eq(events.threadId, args.threadId),
      eq(events.type, "turn/started"),
      eq(events.turnId, args.turnId),
      rootOnly ? isRootTurnStartedEventData : undefined,
    ),
  );
}

function lookupTurnKeys(
  db: DbQueryConnection,
  keys: readonly ThreadTurnKey[],
  eventType: "turn/started" | "turn/completed",
): ThreadTurnKey[] {
  if (keys.length === 0) {
    return [];
  }

  const seen = new Map<string, ThreadTurnKey>();
  for (const key of keys) {
    const id = `${key.threadId}\0${key.turnId}`;
    if (!seen.has(id)) {
      seen.set(id, key);
    }
  }
  const unique = [...seen.values()];

  if (unique.length === 1) {
    const only = unique[0]!;
    return getCachedStatement<
      [string, string, string],
      { threadId: string; turnId: string | null }
    >(db, SINGLE_TURN_KEY_SQL)
      .all(eventType, only.threadId, only.turnId)
      .filter((row): row is ThreadTurnKey => row.turnId !== null);
  }

  const matches: ThreadTurnKey[] = [];
  for (let offset = 0; offset < unique.length; offset += TURN_KEY_BATCH_SIZE) {
    const chunk = unique.slice(offset, offset + TURN_KEY_BATCH_SIZE);
    const clauses = chunk.map((k) =>
      allOf(eq(events.threadId, k.threadId), eq(events.turnId, k.turnId)),
    );
    const rows = findProjectedMany<{ threadId: string; turnId: string | null }>(
      db,
      events,
      { threadId: events.threadId, turnId: events.turnId },
      { where: allOf(eq(events.type, eventType), or(...clauses)) },
    );
    for (const row of rows) {
      if (row.turnId !== null) {
        matches.push({ threadId: row.threadId, turnId: row.turnId });
      }
    }
  }
  return matches;
}

export function getLatestStoredThreadEventOfTypes(
  db: DbQueryConnection,
  args: {
    threadId: string;
    types: readonly ThreadEventType[];
    afterSequence?: number;
  },
): StoredThreadEventDataRow | null {
  if (args.types.length === 0) {
    return null;
  }
  return findProjectedOne<StoredThreadEventDataRow>(
    db,
    events,
    DATA_ROW_FIELDS,
    allOf(
      eq(events.threadId, args.threadId),
      inArray(events.type, [...args.types]),
      args.afterSequence !== undefined
        ? gt(events.sequence, args.afterSequence)
        : undefined,
    ),
    [desc(events.sequence)],
  );
}

export function getLatestStoredRateLimitsEventForProvider(
  db: DbQueryConnection,
  args: { threadId: string; providerId: string },
): StoredThreadEventDataRow | null {
  return findProjectedOne<StoredThreadEventDataRow>(
    db,
    events,
    DATA_ROW_FIELDS,
    allOf(
      eq(events.threadId, args.threadId),
      eq(events.type, "provider/rateLimits/updated"),
      sql`json_extract(${events.data}, '$.rateLimits.providerId') = ${args.providerId}`,
    ),
    [desc(events.sequence)],
  );
}

export function listRecentStoredRateLimitsEventsForProvider(
  db: DbQueryConnection,
  args: { providerId: string; hostId: string; limit?: number },
): Array<{ data: string; createdAt: number }> {
  return db
    .select({ data: events.data, createdAt: events.createdAt })
    .from(events)
    .innerJoin(threads, eq(events.threadId, threads.id))
    .leftJoin(environments, eq(threads.environmentId, environments.id))
    .where(
      allOf(
        eq(events.type, "provider/rateLimits/updated"),
        eq(threads.providerId, args.providerId),
        sql`json_extract(${events.data}, '$.rateLimits.providerId') = ${args.providerId}`,
        or(
          eq(threads.executionTarget, "cloud"),
          eq(environments.hostId, args.hostId),
        ),
      ),
    )
    .orderBy(desc(events.createdAt), desc(events.sequence))
    .limit(args.limit ?? 15)
    .all();
}

export function getLatestThreadInterruptedReason(
  db: DbQueryConnection,
  args: GetLatestThreadInterruptedReasonArgs,
): SystemThreadInterruptedReason | null {
  const row = findProjectedOne<{ reason: string }>(
    db,
    events,
    { reason: sql<string>`json_extract(${events.data}, '$.reason')` },
    allOf(
      eq(events.threadId, args.threadId),
      eq(events.type, "system/thread/interrupted"),
    ),
    [desc(events.sequence)],
  );
  return row ? systemThreadInterruptedReasonSchema.parse(row.reason) : null;
}

export function getRootTurnInterruption(
  db: DbQueryConnection,
  args: { threadId: string; turnId?: string },
): SystemThreadInterruptedEventData | null {
  const findStart = (extra: SQL | undefined, newestFirst: boolean) =>
    findProjectedOne<{ sequence: number; turnId: string | null }>(
      db,
      events,
      { sequence: events.sequence, turnId: events.turnId },
      allOf(
        eq(events.threadId, args.threadId),
        eq(events.type, "turn/started"),
        isRootTurnStartedEventData,
        extra,
      ),
      [newestFirst ? desc(events.sequence) : events.sequence],
    );

  const started = findStart(
    args.turnId !== undefined ? eq(events.turnId, args.turnId) : undefined,
    true,
  );
  if (!started?.turnId) {
    return null;
  }

  const ended = findProjectedOne<{ sequence: number; status: string | null }>(
    db,
    events,
    {
      sequence: events.sequence,
      status: sql<string | null>`json_extract(${events.data}, '$.status')`,
    },
    allOf(
      eq(events.threadId, args.threadId),
      eq(events.type, "turn/completed"),
      eq(events.turnId, started.turnId),
    ),
    [events.sequence],
  );
  if (ended?.status !== "interrupted") {
    return null;
  }

  const followingStart = findStart(gt(events.sequence, started.sequence), false);
  if (followingStart && followingStart.sequence < ended.sequence) {
    return null;
  }

  const priorEnd = alias(events, "prior_turn_done");
  const unfinishedPrior = findStart(
    allOf(
      lt(events.sequence, started.sequence),
      notExists(
        db
          .select({ hit: sql`1` })
          .from(priorEnd)
          .where(
            allOf(
              eq(priorEnd.threadId, events.threadId),
              eq(priorEnd.type, "turn/completed"),
              eq(priorEnd.turnId, events.turnId),
              lt(priorEnd.sequence, started.sequence),
            ),
          ),
      ),
    ),
    true,
  );
  if (unfinishedPrior) {
    return null;
  }

  const interruptions = findProjectedMany<{ data: string }>(
    db,
    events,
    { data: events.data },
    {
      where: allOf(
        eq(events.threadId, args.threadId),
        eq(events.type, "system/thread/interrupted"),
        gt(events.sequence, started.sequence),
        followingStart ? lt(events.sequence, followingStart.sequence) : undefined,
      ),
      limit: 2,
    },
  );
  if (interruptions.length !== 1) {
    return null;
  }

  try {
    const parsed = systemThreadInterruptedEventDataSchema.safeParse(
      JSON.parse(interruptions[0]!.data),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function listStoredTurnStartedRowsByTurnIdsUpToSequence(
  db: DbConnection,
  args: ListStoredTurnStartedRowsByTurnIdsUpToSequenceArgs,
): StoredEventRow[] {
  return listTurnRowsByType(db, {
    threadId: args.threadId,
    turnIds: args.turnIds,
    sequenceCutoff: args.sequenceCutoff,
    type: "turn/started",
  });
}

export function listStoredTurnCompletedRowsByTurnIds(
  db: DbConnection,
  args: ListStoredTurnCompletedRowsByTurnIdsArgs,
): StoredEventRow[] {
  return listTurnRowsByType(db, {
    threadId: args.threadId,
    turnIds: args.turnIds,
    type: "turn/completed",
  });
}

export function listStoredTurnStartedKeys(
  db: DbQueryConnection,
  args: ListStoredTurnKeysArgs,
): ThreadTurnKey[] {
  return lookupTurnKeys(db, args.keys, "turn/started");
}

export function listStoredTurnCompletedKeys(
  db: DbQueryConnection,
  args: ListStoredTurnKeysArgs,
): ThreadTurnKey[] {
  return lookupTurnKeys(db, args.keys, "turn/completed");
}

export function hasStoredTurnStarted(
  db: DbQueryConnection,
  args: HasStoredTurnStartedArgs,
): boolean {
  return hasTurnStarted(db, args, false);
}

export function hasRootStoredTurnStarted(
  db: DbQueryConnection,
  args: HasStoredTurnStartedArgs,
): boolean {
  return hasTurnStarted(db, args, true);
}

export function findLastCompletedRootStoredTurn(
  db: DbQueryConnection,
  args: FindLastRootStoredTurnStartedArgs,
): CompletedRootStoredTurn | null {
  const done = alias(events, "done_root_turn");
  const row = db
    .select({
      completedSequence: done.sequence,
      startedSequence: events.sequence,
      turnId: events.turnId,
    })
    .from(events)
    .innerJoin(
      done,
      allOf(
        eq(done.threadId, events.threadId),
        eq(done.turnId, events.turnId),
        eq(done.type, "turn/completed"),
      ),
    )
    .where(
      allOf(
        eq(events.threadId, args.threadId),
        eq(events.type, "turn/started"),
        isRootTurnStartedEventData,
        args.atOrBeforeSequence !== undefined
          ? lte(events.sequence, args.atOrBeforeSequence)
          : undefined,
      ),
    )
    .orderBy(desc(events.sequence), desc(done.sequence))
    .limit(1)
    .get();

  return row?.turnId
    ? {
        completedSequence: row.completedSequence,
        startedSequence: row.startedSequence,
        turnId: row.turnId,
      }
    : null;
}

export function findLastRootStoredTurnStarted(
  db: DbQueryConnection,
  args: FindLastRootStoredTurnStartedArgs,
): StoredTurnStartedKey | null {
  const row = findProjectedOne<{ sequence: number; turnId: string | null }>(
    db,
    events,
    { sequence: events.sequence, turnId: events.turnId },
    allOf(
      eq(events.threadId, args.threadId),
      eq(events.type, "turn/started"),
      isRootTurnStartedEventData,
      args.atOrBeforeSequence !== undefined
        ? lte(events.sequence, args.atOrBeforeSequence)
        : undefined,
    ),
    [desc(events.sequence)],
  );
  return row?.turnId ? { sequence: row.sequence, turnId: row.turnId } : null;
}

export function getLatestThreadOutputEventRow(
  db: DbConnection,
  args: GetLatestThreadOutputEventRowArgs,
): StoredEventRow | null {
  const turnFilter =
    args.turnId === undefined ? undefined : eq(events.turnId, args.turnId);
  const emptyAgentClause = args.includeEmpty
    ? sql`OR COALESCE((
        SELECT prev.item_kind = 'agentMessage'
        FROM events prev INDEXED BY events_thread_turn_type_item_sequence_idx
        WHERE prev.thread_id = ${events.threadId}
          AND prev.turn_id IS ${events.turnId}
          AND prev.type = 'item/completed'
          AND prev.sequence < ${events.sequence}
          AND (
            prev.item_kind NOT IN ('agentMessage', 'reasoning')
            OR COALESCE(json_extract(prev.data, '$.item.text'), '') <> ''
          )
        ORDER BY prev.sequence DESC
        LIMIT 1
      ), 0) = 0`
    : sql``;

  return findProjectedOne<StoredEventRow>(
    db,
    events,
    storedEventRowFields,
    allOf(
      eq(events.threadId, args.threadId),
      turnFilter,
      sql`(
        (${events.type} = 'system/manager/user_message' AND COALESCE(json_extract(${events.data}, '$.text'), '') <> '')
        OR (
          ${events.type} = 'item/completed'
          AND ${events.itemKind} = 'agentMessage'
          AND (COALESCE(json_extract(${events.data}, '$.item.text'), '') <> '' ${emptyAgentClause})
        )
      )`,
    ),
    [desc(events.sequence)],
  );
}

export function getActiveStoredTurnId(
  db: DbQueryConnection,
  threadId: string,
): string | null {
  const started = findProjectedOne<{ turnId: string | null }>(
    db,
    events,
    { turnId: events.turnId },
    allOf(
      eq(events.threadId, threadId),
      eq(events.type, "turn/started"),
      isNotNull(events.turnId),
      isRootTurnStartedEventData,
    ),
    [desc(events.sequence)],
  );
  if (!started?.turnId) {
    return null;
  }
  const done = rowExists(
    db,
    events,
    allOf(
      eq(events.threadId, threadId),
      eq(events.turnId, started.turnId),
      eq(events.type, "turn/completed"),
    ),
  );
  return done ? null : started.turnId;
}

export function getUnfinishedAgentMessageText(
  db: DbConnection,
  threadId: string,
): string | null {
  const turnId = getActiveStoredTurnId(db, threadId);
  if (turnId === null) {
    return null;
  }
  const scope = allOf(
    eq(events.threadId, threadId),
    eq(events.turnId, turnId),
    isNull(events.parentToolCallId),
  );
  const lastDelta = findProjectedOne<{ itemId: string | null; sequence: number }>(
    db,
    events,
    { itemId: events.itemId, sequence: events.sequence },
    allOf(scope, eq(events.type, "item/agentMessage/delta")),
    [desc(events.sequence)],
  );
  if (!lastDelta?.itemId) {
    return null;
  }
  const finalized = rowExists(
    db,
    events,
    allOf(
      scope,
      eq(events.type, "item/completed"),
      eq(events.itemKind, "agentMessage"),
      gt(events.sequence, lastDelta.sequence),
    ),
  );
  if (finalized) {
    return null;
  }

  const pieces = findProjectedMany<{ delta: unknown }>(
    db,
    events,
    { delta: sql<unknown>`json_extract(${events.data}, '$.delta')` },
    {
      where: allOf(
        scope,
        eq(events.type, "item/agentMessage/delta"),
        eq(events.itemId, lastDelta.itemId),
      ),
      orderBy: [events.sequence],
    },
  );
  const text = pieces
    .map((p) => (typeof p.delta === "string" ? p.delta : ""))
    .join("")
    .trim();
  return text.length > 0 ? text : null;
}

export function getLatestThreadSystemErrorEventRow(
  db: DbConnection,
  args: GetLatestThreadSystemErrorEventRowArgs,
): StoredEventRow | null {
  return findProjectedOne<StoredEventRow>(
    db,
    events,
    storedEventRowFields,
    allOf(
      eq(events.threadId, args.threadId),
      args.turnId !== undefined ? eq(events.turnId, args.turnId) : undefined,
      args.includeProviderErrors
        ? inArray(events.type, ["system/error", "provider/error"])
        : eq(events.type, "system/error"),
    ),
    [desc(events.sequence)],
  );
}

export function getLatestThreadSequence(
  db: DbConnection,
  args: GetLatestThreadSequenceArgs,
): number {
  const row = findProjectedOne<{ seq: number | null }>(
    db,
    events,
    { seq: max(events.sequence) },
    eq(events.threadId, args.threadId),
  );
  return row?.seq ?? 0;
}

export function getLatestCompletedThreadContextClearSequence(
  db: DbQueryConnection,
  args: GetLatestCompletedThreadContextClearSequenceArgs,
): number | null {
  const row = findProjectedOne<{ sequence: number }>(
    db,
    events,
    { sequence: events.sequence },
    allOf(
      eq(events.threadId, args.threadId),
      eq(events.type, "system/operation"),
      sql`json_extract(${events.data}, '$.operation') = ${THREAD_CONTEXT_CLEAR_OPERATION}`,
      sql`json_extract(${events.data}, '$.status') = 'completed'`,
      args.atOrBeforeSequence !== undefined
        ? lte(events.sequence, args.atOrBeforeSequence)
        : undefined,
    ),
    [desc(events.sequence)],
  );
  return row?.sequence ?? null;
}

export function getLastStoredProviderThreadId(
  db: DbQueryConnection,
  threadId: string,
): string | null {
  const row = findProjectedOne<{ providerThreadId: string | null }>(
    db,
    events,
    { providerThreadId: events.providerThreadId },
    allOf(
      eq(events.threadId, threadId),
      isNotNull(events.providerThreadId),
      // An exiting provider can warn about its old session after a reset (#5307).
      ne(events.type, "provider/warning"),
      sql`${events.sequence} > ${providerResetSubquery(sql`${threadId}`)}`,
    ),
    [desc(events.sequence)],
  );
  return row?.providerThreadId ?? null;
}

export function threadHasProviderSession(
  db: DbQueryConnection,
  threadId: string,
): boolean {
  return rowExists(
    db,
    events,
    allOf(eq(events.threadId, threadId), isNotNull(events.providerThreadId)),
  );
}

export function listThreadTurnInterruptionEventStates(
  db: DbQueryConnection,
  args: ListThreadTurnInterruptionEventStatesArgs,
): ThreadTurnInterruptionEventState[] {
  const threadIds = [...new Set(args.threadIds)];
  if (threadIds.length === 0) {
    return [];
  }

  const stateByThread = new Map<string, ThreadTurnInterruptionEventState>(
    threadIds.map((threadId) => [
      threadId,
      { activeTurnId: null, latestProviderThreadId: null, threadId },
    ]),
  );

  const openTurns = findProjectedMany<{ threadId: string; turnId: string | null }>(
    db,
    events,
    { threadId: events.threadId, turnId: events.turnId },
    {
      where: allOf(
        inArray(events.threadId, threadIds),
        eq(events.type, "turn/started"),
        isNotNull(events.turnId),
        isRootTurnStartedEventData,
        sql`${events.sequence} = (
          SELECT MAX(s.sequence) FROM events AS s
          WHERE s.thread_id = ${events.threadId}
            AND s.type = 'turn/started'
            AND s.turn_id IS NOT NULL
            AND s.parent_tool_call_id IS NULL
        )`,
        sql`NOT EXISTS (
          SELECT 1 FROM events AS c
          WHERE c.thread_id = ${events.threadId}
            AND c.turn_id = ${events.turnId}
            AND c.type = 'turn/completed'
        )`,
      ),
    },
  );
  for (const row of openTurns) {
    const target = stateByThread.get(row.threadId);
    if (target && row.turnId !== null) {
      target.activeTurnId = row.turnId;
    }
  }

  const providerSessions = findProjectedMany<{
    providerThreadId: string | null;
    threadId: string;
  }>(
    db,
    events,
    { providerThreadId: events.providerThreadId, threadId: events.threadId },
    {
      where: allOf(
        inArray(events.threadId, threadIds),
        isNotNull(events.providerThreadId),
        sql`${events.sequence} = (
          SELECT MAX(p.sequence) FROM events AS p
          WHERE p.thread_id = ${events.threadId}
            AND p.provider_thread_id IS NOT NULL
            AND p.type <> 'provider/warning'
            AND p.sequence > ${providerResetSubquery(events.threadId)}
        )`,
      ),
    },
  );
  for (const row of providerSessions) {
    const target = stateByThread.get(row.threadId);
    if (target && row.providerThreadId !== null) {
      target.latestProviderThreadId = row.providerThreadId;
    }
  }

  return threadIds.map((id) => stateByThread.get(id)!);
}

export function listThreadIdsWithLatestHostDaemonRestartInterruption(
  db: DbConnection,
  args: ListThreadIdsWithLatestHostDaemonRestartInterruptionArgs,
): string[] {
  if (args.threadIds.length === 0) {
    return [];
  }
  return findProjectedMany<{ threadId: string }>(
    db,
    events,
    { threadId: events.threadId },
    {
      where: allOf(
        inArray(events.threadId, [...args.threadIds]),
        eq(events.type, "system/thread/interrupted"),
        sql`json_extract(${events.data}, '$.reason') = 'host-daemon-restarted'`,
        sql`${events.sequence} = (
          SELECT MAX(e.sequence) FROM events AS e WHERE e.thread_id = ${events.threadId}
        )`,
      ),
    },
  ).map((row) => row.threadId);
}
