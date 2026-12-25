import {
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  lte,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { ClientTurnRequestId, ThreadEventType } from "@cloudroom/domain";
import { clientTurnRequestIdSchema } from "@cloudroom/domain";
import type { DbConnection, DbQueryConnection } from "../connection.js";
import { events } from "../schema.js";
import {
  storedEventRowFields,
  type GetStoredTurnRequestEventForTurnArgs,
  type ListLatestThreadStateEventRowsByThreadIdsArgs,
  type ListOpenTurnInputAcceptedRowsByThreadIdsArgs,
  type ListStoredClientTurnRequestIdsInRangeArgs,
  type ListStoredClientTurnRequestRowsByKeysArgs,
  type ListStoredTurnInputAcceptedRowsByClientRequestIdsArgs,
  type ListStoredTurnRejectedRowsByClientRequestIdsArgs,
  type StoredEventRow,
  type StoredTurnRequestEventRow,
} from "./event-types.js";
import { queryInSqliteVariableBatches } from "./sqlite-batches.js";
import { allOf, findProjectedMany, findProjectedOne } from "./table-ops.js";

const REQUEST_KEY_BATCH_LIMIT = 995;
const THREAD_STATE_TYPES_SQL = sql.raw(
  "IN ('thread/goal/updated', 'thread/goal/cleared', 'thread/extensionState/updated')",
);

function listEventsByClientRequestField(
  db: DbQueryConnection,
  args: {
    afterSequence: number;
    clientRequestIds: readonly ClientTurnRequestId[];
    eventType: ThreadEventType;
    jsonPath: "$.clientRequestId" | "$.requestId";
    threadId: string;
  },
): StoredEventRow[] {
  if (args.clientRequestIds.length === 0) {
    return [];
  }
  const pathLit = sql.raw(`'${args.jsonPath}'`);
  const matches = args.clientRequestIds.map(
    (id) => sql`json_extract(${events.data}, ${pathLit}) = ${id}`,
  );
  return findProjectedMany<StoredEventRow>(db, events, storedEventRowFields, {
    where: allOf(
      eq(events.threadId, args.threadId),
      eq(events.type, args.eventType),
      gt(events.sequence, args.afterSequence),
      or(...matches),
    ),
    orderBy: [events.sequence],
  });
}

export function listLatestThreadStateEventRowsByThreadIds(
  db: DbQueryConnection,
  args: ListLatestThreadStateEventRowsByThreadIdsArgs,
): StoredEventRow[] {
  return queryInSqliteVariableBatches({
    values: args.threadIds,
    dedupeKey: (id) => id,
    fixedVariableCount: 1,
    variableCountPerValue: 1,
    queryBatch: (batch) => {
      const ids = sql.join(
        batch.map((id) => sql`${id}`),
        sql`, `,
      );
      return findProjectedMany<StoredEventRow>(
        db,
        events,
        storedEventRowFields,
        {
          where: sql`${events}.rowid IN (
            SELECT latest_state.rowid
            FROM ${events} AS latest_state INDEXED BY events_thread_state_thread_sequence_idx
            WHERE latest_state.thread_id IN (${ids})
              AND latest_state.type ${THREAD_STATE_TYPES_SQL}
              AND latest_state.sequence = (
                SELECT MAX(c.sequence)
                FROM ${events} AS c INDEXED BY events_thread_state_thread_sequence_idx
                WHERE c.thread_id = latest_state.thread_id
                  AND c.type ${THREAD_STATE_TYPES_SQL}
                  AND (
                    c.type <> 'thread/extensionState/updated'
                    OR json_extract(c.data, '$.kind') = ${args.kind}
                  )
              )
          )`,
        },
      );
    },
  });
}

export function listOpenTurnInputAcceptedRowsByThreadIds(
  db: DbQueryConnection,
  args: ListOpenTurnInputAcceptedRowsByThreadIdsArgs,
): StoredEventRow[] {
  const rows = queryInSqliteVariableBatches({
    values: args.threadIds,
    dedupeKey: (id) => id,
    fixedVariableCount: 3,
    variableCountPerValue: 1,
    queryBatch: (batch) => {
      const doneTurn = alias(events, "done_turn");
      return db
        .select(storedEventRowFields)
        .from(
          sql`(VALUES ${sql.join(
            batch.map((id) => sql`(${id})`),
            sql`, `,
          )}) AS req`,
        )
        .innerJoin(events, eq(events.threadId, sql`req.column1`))
        .where(
          allOf(
            eq(events.type, "turn/input/accepted"),
            isNotNull(events.turnId),
            sql`${events.sequence} > COALESCE((
              SELECT MAX(intr.sequence) FROM events intr
              WHERE intr.thread_id = req.column1
                AND intr.type = 'system/thread/interrupted'
            ), -1)`,
            notExists(
              db
                .select({ hit: sql`1` })
                .from(doneTurn)
                .where(
                  allOf(
                    eq(doneTurn.threadId, events.threadId),
                    eq(doneTurn.turnId, events.turnId),
                    eq(doneTurn.type, "turn/completed"),
                  ),
                ),
            ),
          ),
        )
        .orderBy(events.threadId, events.sequence)
        .all();
    },
  });

  return rows.sort(
    (a, b) => a.threadId.localeCompare(b.threadId) || a.sequence - b.sequence,
  );
}

export function getStampedPlanTurnId(
  db: DbQueryConnection,
  args: { threadId: string; exitOperation: string },
): string | null {
  const acceptedTurn = sql<string | null>`(
    SELECT a.turn_id FROM events a
    WHERE a.thread_id = events.thread_id
      AND a.type = 'turn/input/accepted'
      AND a.sequence > events.sequence
      AND json_extract(a.data, '$.clientRequestId') = json_extract(events.data, '$.requestId')
    LIMIT 1
  )`;

  const row = findProjectedOne<{
    promptMode: string | null;
    turnId: string | null;
  }>(
    db,
    events,
    {
      turnId: acceptedTurn,
      promptMode: sql<string | null>`json_extract(events.data, '$.request.params.promptMode')`,
    },
    allOf(
      eq(events.threadId, args.threadId),
      eq(events.type, "client/turn/requested"),
      sql`${events.sequence} > COALESCE((
        SELECT MAX(ex.sequence) FROM events ex
        WHERE ex.thread_id = ${args.threadId}
          AND ex.type = 'system/operation'
          AND json_extract(ex.data, '$.operation') = ${args.exitOperation}
      ), -1)`,
      sql`json_extract(${events.data}, '$.target.kind') <> 'steer'`,
      isNotNull(acceptedTurn),
    ),
    [desc(events.sequence)],
  );
  return row?.promptMode === "plan" ? row.turnId : null;
}

export function listStoredClientTurnRequestRowsByKeys(
  db: DbQueryConnection,
  args: ListStoredClientTurnRequestRowsByKeysArgs,
): StoredEventRow[] {
  const rows = queryInSqliteVariableBatches({
    values: args.keys,
    dedupeKey: (k) => `${k.threadId}\0${k.requestId}`,
    fixedVariableCount: 1,
    variableCountPerValue: 2,
    maximumValueCount: REQUEST_KEY_BATCH_LIMIT,
    queryBatch: (batch) => {
      const grouped = new Map<string, string[]>();
      for (const item of batch) {
        const list = grouped.get(item.threadId) ?? [];
        list.push(item.requestId);
        grouped.set(item.threadId, list);
      }

      const filters = [...grouped].map(([threadId, requestIds]) =>
        allOf(
          eq(events.threadId, threadId),
          inArray(
            sql<string>`json_extract(${events.data}, '$.requestId')`,
            requestIds,
          ),
        ),
      );
      return findProjectedMany<StoredEventRow>(
        db,
        events,
        storedEventRowFields,
        {
          where: allOf(eq(events.type, "client/turn/requested"), or(...filters)),
          orderBy: [events.threadId, events.sequence],
        },
      );
    },
  });

  return rows.sort(
    (a, b) => a.threadId.localeCompare(b.threadId) || a.sequence - b.sequence,
  );
}

export function listStoredClientTurnRequestIdsInRange(
  db: DbConnection,
  args: ListStoredClientTurnRequestIdsInRangeArgs,
): ClientTurnRequestId[] {
  return findProjectedMany<{ requestId: string | null }>(
    db,
    events,
    { requestId: sql<string | null>`json_extract(${events.data}, '$.requestId')` },
    {
      where: allOf(
        eq(events.threadId, args.threadId),
        eq(events.type, "client/turn/requested"),
        gte(events.sequence, args.seqStart),
        lte(events.sequence, args.seqEnd),
      ),
      orderBy: [events.sequence],
    },
  ).map((row) => clientTurnRequestIdSchema.parse(row.requestId));
}

export function getStoredTurnRequestEventForTurn(
  db: DbQueryConnection,
  args: GetStoredTurnRequestEventForTurnArgs,
): StoredTurnRequestEventRow | null {
  const accepted = findProjectedOne<{ clientRequestId: string | null }>(
    db,
    events,
    {
      clientRequestId: sql<string | null>`json_extract(${events.data}, '$.clientRequestId')`,
    },
    allOf(
      eq(events.threadId, args.threadId),
      eq(events.turnId, args.turnId),
      eq(events.type, "turn/input/accepted"),
    ),
    [desc(events.sequence)],
  );

  const parsed = clientTurnRequestIdSchema.safeParse(accepted?.clientRequestId);
  if (!parsed.success) {
    return null;
  }

  return findProjectedOne<StoredTurnRequestEventRow>(
    db,
    events,
    {
      data: events.data,
      sequence: events.sequence,
      threadId: events.threadId,
      type: events.type,
    },
    allOf(
      eq(events.threadId, args.threadId),
      eq(events.type, "client/turn/requested"),
      sql`json_extract(${events.data}, '$.requestId') = ${parsed.data}`,
    ),
  );
}

export function listRecentNewTurnRequestRows(
  db: DbQueryConnection,
  args: { threadId: string; since: number; limit: number },
): StoredEventRow[] {
  return findProjectedMany<StoredEventRow>(db, events, storedEventRowFields, {
    where: allOf(
      eq(events.threadId, args.threadId),
      eq(events.type, "client/turn/requested"),
      gte(events.createdAt, args.since),
      sql`json_extract(${events.data}, '$.target.kind') IN ('new-turn', 'thread-start')`,
      sql`json_extract(${events.data}, '$.retryOfRequestId') IS NULL`,
    ),
    orderBy: [desc(events.sequence)],
    limit: args.limit,
  });
}

export function listStoredTurnInputAcceptedRowsByClientRequestIds(
  db: DbQueryConnection,
  args: ListStoredTurnInputAcceptedRowsByClientRequestIdsArgs,
): StoredEventRow[] {
  return listEventsByClientRequestField(db, {
    ...args,
    eventType: "turn/input/accepted",
    jsonPath: "$.clientRequestId",
  });
}

export function listStoredTurnRejectedRowsByClientRequestIds(
  db: DbQueryConnection,
  args: ListStoredTurnRejectedRowsByClientRequestIdsArgs,
): StoredEventRow[] {
  return listEventsByClientRequestField(db, {
    ...args,
    eventType: "client/turn/rejected",
    jsonPath: "$.requestId",
  });
}

export function getLastStoredTurnRequestEvent(
  db: DbQueryConnection,
  threadId: string,
): (StoredTurnRequestEventRow & { createdAt: number }) | null {
  return findProjectedOne<StoredTurnRequestEventRow & { createdAt: number }>(
    db,
    events,
    {
      createdAt: events.createdAt,
      data: events.data,
      sequence: events.sequence,
      threadId: events.threadId,
      type: events.type,
    },
    allOf(
      eq(events.threadId, threadId),
      sql`(
        ${events.type} = 'client/turn/requested'
        OR (
          ${events.type} IN ('client/thread/start', 'client/turn/start')
          AND json_type(${events.data}, '$.input') IS NOT NULL
        )
      )`,
    ),
    [desc(events.sequence)],
  );
}

export function isErrorQueueReleaseHeld(
  db: DbQueryConnection,
  args: { graceMs: number; now: number; threadId: string },
): boolean {
  const newestFailure = findProjectedOne<{ createdAt: number }>(
    db,
    events,
    { createdAt: events.createdAt },
    allOf(
      eq(events.threadId, args.threadId),
      inArray(events.type, ["turn/completed", "system/error"]),
    ),
    [desc(events.sequence)],
  );
  if (newestFailure && args.now - newestFailure.createdAt < args.graceMs) {
    return true;
  }

  const lastGoodTurn = findProjectedOne<{ sequence: number }>(
    db,
    events,
    { sequence: events.sequence },
    allOf(
      eq(events.threadId, args.threadId),
      eq(events.type, "turn/completed"),
      sql`json_extract(${events.data}, '$.status') IN ('completed', 'interrupted')`,
      sql`EXISTS (
        SELECT 1 FROM events AS rs
        WHERE rs.thread_id = ${events.threadId}
          AND rs.turn_id = ${events.turnId}
          AND rs.type = 'turn/started'
          AND rs.parent_tool_call_id IS NULL
      )`,
    ),
    [desc(events.sequence)],
  );

  const attempts = findProjectedMany<{ automatic: number }>(
    db,
    events,
    {
      automatic: sql<number>`COALESCE(json_extract(${events.data}, '$.queueDelivered'), 0) = 1
        OR json_extract(${events.data}, '$.initiator') = 'system'`,
    },
    {
      where: allOf(
        eq(events.threadId, args.threadId),
        eq(events.type, "client/turn/requested"),
        gt(events.sequence, lastGoodTurn?.sequence ?? 0),
        sql`COALESCE(json_extract(${events.data}, '$.target.kind'), 'new-turn') <> 'steer'`,
        sql`NOT (
          json_extract(${events.data}, '$.target.kind') = 'auto'
          AND json_extract(${events.data}, '$.target.expectedTurnId') IS NOT NULL
        )`,
      ),
      orderBy: [desc(events.sequence)],
      limit: 2,
    },
  );
  return attempts.length === 2 && attempts[0]?.automatic === 1;
}
