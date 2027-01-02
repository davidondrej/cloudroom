import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { formatPendingInteractionUserQuestionOptionLabel } from "@cloudroom/core-ui";
import {
  events,
  getLatestStoredThreadEventOfTypes,
  type DbConnection,
  type StoredTurnRequestEventRow,
  type DbQueryConnection,
  type ThreadHistoryStore,
} from "@cloudroom/db";
import { loadMergedJournalEventRows } from "./history-timeline.js";
import {
  DSH,
  THREAD_CONTEXT_CLEAR_OPERATION,
  THREAD_EDIT_MESSAGE_OPERATION,
  THREAD_HARNESS_SWITCH_OPERATION,
  THREAD_IMPORT_OPERATION,
  THREAD_TELEPORT_LOCAL_OPERATION,
  convertLegacyStoredThreadEvent,
  isUserQuestionInteractionLifecycle,
  promptInputSchema,
  reasoningLevelSchema,
  systemInteractionLifecycleEventDataSchema,
  type PromptInput,
  type ReasoningLevel,
  type Thread,
  type ThreadEventType,
} from "@cloudroom/domain";
import { z } from "zod";

export type ThreadMessage = { role: "user" | "agent"; text: string };

/** A thread's user messages and agent replies, without tool calls, tool output, or agent-only context. */
export function threadMessages(
  db: DbQueryConnection,
  threadId: string,
  range: { after?: number; before?: number } = {},
  historyStore?: ThreadHistoryStore,
): ThreadMessage[] {
  return messagesFromRows(threadMessageRows(db, threadId, range, historyStore));
}

/** The event rows `threadMessages` reads. */
export function threadMessageRows(
  db: DbQueryConnection,
  threadId: string,
  range: { after?: number; before?: number; newest?: number; extraTypes?: ThreadEventType[] } = {},
  historyStore?: ThreadHistoryStore,
): { type: string; data: string }[] {
  const types: ThreadEventType[] = ["client/turn/requested", ...(range.extraTypes ?? [])];
  if (historyStore?.hasHistory(threadId)) {
    const merged = loadMergedJournalEventRows(
      db as DbConnection,
      threadId,
      historyStore,
    ).rows;
    const matched: { type: string; data: string }[] = [];
    for (const row of merged) {
      if (row.parentToolCallId !== null) continue;
      if (range.after !== undefined && row.sequence <= range.after) continue;
      if (range.before !== undefined && row.sequence >= range.before) continue;
      if (
        types.includes(row.type) ||
        (row.type === "item/completed" &&
          (row.itemKind === "agentMessage" || row.itemKind === null))
      ) {
        matched.push({ type: row.type, data: row.data });
      }
    }
    return range.newest ? matched.slice(-range.newest) : matched;
  }
  const query = db
    .select({ type: events.type, data: events.data })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        isNull(events.parentToolCallId),
        range.after === undefined
          ? undefined
          : gt(events.sequence, range.after),
        range.before === undefined
          ? undefined
          : lt(events.sequence, range.before),
        or(
          inArray(events.type, types),
          and(
            eq(events.type, "item/completed"),
            or(eq(events.itemKind, "agentMessage"), isNull(events.itemKind)),
          ),
        ),
      ),
    )
    .orderBy(range.newest ? desc(events.sequence) : asc(events.sequence));
  return range.newest ? query.limit(range.newest).all().reverse() : query.all();
}

/** The latest turn's effort in `threadMessageRows`, so a harness switch needs no second read (#2692). */
export function lastTurnReasoningLevel(
  rows: readonly { type: string; data: string }[],
): ReasoningLevel | null {
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]!;
    if (row.type !== "client/turn/requested") continue;
    const data = JSON.parse(row.data) as {
      execution?: { reasoningLevel?: unknown };
    };
    return (
      reasoningLevelSchema.safeParse(data.execution?.reasoningLevel).data ??
      null
    );
  }
  return null;
}

export function messagesFromRows(rows: readonly { type: string; data: string }[]): ThreadMessage[] {
  return rows.flatMap((row): ThreadMessage[] => {
    const data = JSON.parse(row.data) as {
      input?: unknown;
      item?: { type?: unknown; text?: unknown };
    };
    if (row.type === "client/turn/requested") {
      const parts = Array.isArray(data.input)
        ? (data.input as {
            type?: unknown;
            text?: unknown;
            visibility?: unknown;
          }[])
        : [];
      const text = parts
        .filter(
          (part) =>
            part.type === "text" &&
            part.visibility !== "agent-only" &&
            typeof part.text === "string",
        )
        .map((part) => part.text)
        .join("\n")
        .trim();
      return text ? [{ role: "user", text }] : [];
    }
    if (row.type === "system/interaction/lifecycle" || row.type === "system/userQuestion/lifecycle") {
      const event = convertLegacyStoredThreadEvent({ type: row.type, data });
      const interaction = systemInteractionLifecycleEventDataSchema.safeParse(event.data).data?.interaction;
      if (interaction?.status !== "resolved" || !isUserQuestionInteractionLifecycle(interaction)) return [];
      return interaction.payload.questions.flatMap((question): ThreadMessage[] => {
        const answer = interaction.resolution?.answers[question.id];
        if (!answer) return [];
        const labels = answer.selected.map((value) =>
          formatPendingInteractionUserQuestionOptionLabel({ question, value }),
        );
        const text = [labels.join(", "), answer.freeText].filter(Boolean).join("\n");
        return text ? [{ role: "agent", text: question.prompt }, { role: "user", text }] : [];
      });
    }
    const text =
      data.item?.type === "agentMessage" && typeof data.item.text === "string"
        ? data.item.text.trim()
        : "";
    if (!text || /^⚠\u{fe0f}?\s*agent executor error:[^\n]*$/u.test(text)) {
      return [];
    }
    return [{ role: "agent", text }];
  });
}

export const transcriptMarkdown = (
  messages: readonly ThreadMessage[],
): string =>
  messages
    .map(
      (message) =>
        `## ${message.role === "user" ? "User" : "Agent"}\n\n${message.text}`,
    )
    .join("\n\n");

const switchMetadataSchema = z.object({ seed: z.array(promptInputSchema), carried: z.literal(true).optional() });

function seedCarrierCondition(seed: readonly PromptInput[]) {
  const first = seed[0];
  if (!first) return null;
  const visibility =
    first.visibility === "agent-only"
      ? sql` AND json_extract(value, '$.visibility') = 'agent-only'`
      : sql``;
  if (first.type === "text") {
    return sql`EXISTS (SELECT 1 FROM json_each(${events.data}, '$.input') WHERE json_extract(value, '$.type') = 'text' AND json_extract(value, '$.text') = ${first.text}${visibility})`;
  }
  if (first.type === "localFile" || first.type === "localImage") {
    return sql`EXISTS (SELECT 1 FROM json_each(${events.data}, '$.input') WHERE json_extract(value, '$.type') = ${first.type} AND json_extract(value, '$.path') = ${first.path}${visibility})`;
  }
  return sql`EXISTS (SELECT 1 FROM json_each(${events.data}, '$.input') WHERE json_extract(value, '$.type') = 'image' AND json_extract(value, '$.url') = ${first.url}${visibility})`;
}

/**
 * After a harness switch (ADR 0211) or a text-only chat import, the first turn carries the earlier conversation as
 * agent-only input, saved on that event. It stays pending until a turn after it completes, is in flight, or the
 * provider accepts a request that carried it — never after a context clear, a newer switch, or a completed message
 * edit. Forked imports carry no seed.
 */
export function pendingHarnessSwitchSeed(
  db: DbQueryConnection,
  threadId: string,
  clearedSequence?: number,
): {
  input: PromptInput[];
  requestSequence: number;
  carried?: true;
  retryChainRequestId?: string;
} | null {
  const row = db
    .select({ sequence: events.sequence, data: events.data })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        eq(events.type, "system/operation"),
        or(
          inArray(sql`json_extract(${events.data}, '$.operation')`, [
            THREAD_HARNESS_SWITCH_OPERATION,
            THREAD_IMPORT_OPERATION,
          ]),
          and(
            inArray(sql`json_extract(${events.data}, '$.operation')`, [
              THREAD_CONTEXT_CLEAR_OPERATION,
              THREAD_EDIT_MESSAGE_OPERATION,
            ]),
            sql`json_extract(${events.data}, '$.status') = 'completed'`,
          ),
        ),
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(1)
    .get();
  if (!row) return null;
  if (clearedSequence !== undefined && row.sequence <= clearedSequence) {
    return null;
  }
  const eventData = JSON.parse(row.data) as {
    operation?: unknown;
    metadata?: unknown;
  };
  if (
    eventData.operation !== THREAD_HARNESS_SWITCH_OPERATION &&
    eventData.operation !== THREAD_IMPORT_OPERATION
  ) {
    return null;
  }
  const parsed = switchMetadataSchema.safeParse(eventData.metadata);
  if (!parsed.success || parsed.data.seed.length === 0) return null;
  const seed = {
    input: parsed.data.seed,
    requestSequence: row.sequence,
    ...(parsed.data.carried ? { carried: true as const } : {}),
  };
  const settledOrInFlight = db
    .select({ sequence: events.sequence })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        inArray(events.type, ["turn/completed", "turn/started"]),
        gt(events.sequence, seed.requestSequence),
        isNull(events.parentToolCallId),
        or(
          and(
            eq(events.type, "turn/completed"),
            sql`json_extract(${events.data}, '$.status') = 'completed'`,
          ),
          and(
            eq(events.type, "turn/started"),
            sql`(${events.turnId} IS NULL OR NOT EXISTS (
              SELECT 1 FROM events AS completed
              WHERE completed.thread_id = events.thread_id
                AND completed.turn_id = events.turn_id
                AND completed.type = 'turn/completed'
                AND completed.sequence > events.sequence
            ))`,
          ),
        ),
      ),
    )
    .limit(1)
    .get();
  if (settledOrInFlight) return null;
  const carrierFilter = seedCarrierCondition(seed.input);
  if (carrierFilter) {
    const carriers = db
      .select({
        chain: sql<
          string | null
        >`coalesce(json_extract(${events.data}, '$.retryOfRequestId'), json_extract(${events.data}, '$.requestId'))`,
        accepted: sql<number>`EXISTS (
          SELECT 1 FROM events AS acc
          WHERE acc.thread_id = events.thread_id
            AND acc.type = 'turn/input/accepted'
            AND acc.sequence > events.sequence
            AND json_extract(acc.data, '$.clientRequestId') = json_extract(events.data, '$.requestId')
        )`,
      })
      .from(events)
      .where(
        and(
          eq(events.threadId, threadId),
          eq(events.type, "client/turn/requested"),
          gt(events.sequence, seed.requestSequence),
          carrierFilter,
        ),
      )
      .orderBy(desc(events.sequence))
      .all();
    if (carriers.some((row) => row.accepted === 1)) return null;
    const latestChain = carriers[0]?.chain;
    if (latestChain) {
      return { ...seed, retryChainRequestId: latestChain };
    }
  }
  return seed;
}

/** The agent-only seed saved on the newest of these operations' events. */
export function latestOperationSeed(
  db: DbQueryConnection,
  threadId: string,
  operations: readonly string[],
): { input: PromptInput[]; requestSequence: number; carried?: true } | null {
  const row = db
    .select({ sequence: events.sequence, data: events.data })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        eq(events.type, "system/operation"),
        inArray(sql`json_extract(${events.data}, '$.operation')`, [
          ...operations,
        ]),
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(1)
    .get();
  if (!row) return null;
  const parsed = switchMetadataSchema.safeParse(
    (JSON.parse(row.data) as { metadata?: unknown }).metadata,
  );
  return parsed.success && parsed.data.seed.length > 0
    ? { input: parsed.data.seed, requestSequence: row.sequence, ...(parsed.data.carried ? { carried: true as const } : {}) }
    : null;
}

export function lostSession(provider: string, message: string): boolean {
  return provider === DSH.providerId ? message.includes(DSH.missingSession)
    : /\bno rollout found for thread id\b/i.test(message);
}

/**
 * Whether the turn after this request failed because Claude Code couldn't find the session it resumed (#5307).
 * The Claude bridge sets this `providerCode` only for Claude's own refusal, never for text, so the check is exact.
 * Errors saved before that code existed match only with `savedSession`: Claude's exact words for that session.
 */
export function claudeLostSession(
  db: DbQueryConnection,
  threadId: string,
  afterSequence: number,
  savedSession?: string,
): boolean {
  const row = getLatestStoredThreadEventOfTypes(db, {
    threadId,
    types: ["provider/error"],
    afterSequence,
  });
  return row !== null && claudeLostSessionError(row.data, savedSession);
}

function claudeLostSessionError(raw: string, savedSession?: string): boolean {
  const data = JSON.parse(raw) as { detail?: unknown; errorInfo?: { providerCode?: unknown } };
  return (
    data.errorInfo?.providerCode === "session_not_found" ||
    (savedSession !== undefined && data.detail === `No conversation found with session ID: ${savedSession}`)
  );
}

/**
 * The first request of a failed Claude retry chain when no attempt in it ever ran: each one either never reached
 * Claude or failed, with no output, on this lost session (#5307). Null once any attempt ran, or if it can't tell.
 */
export function unrunClaudeChain(
  db: DbQueryConnection,
  threadId: string,
  originalRequestId: string,
  session: string,
): StoredTurnRequestEventRow | null {
  const ofThread = (type: ThreadEventType) =>
    and(eq(events.threadId, threadId), eq(events.type, type));
  const chain = db
    .select({ data: events.data, sequence: events.sequence, threadId: events.threadId, type: events.type })
    .from(events)
    .where(
      and(
        ofThread("client/turn/requested"),
        or(
          sql`json_extract(${events.data}, '$.requestId') = ${originalRequestId}`,
          sql`json_extract(${events.data}, '$.retryOfRequestId') = ${originalRequestId}`,
        ),
      ),
    )
    .orderBy(asc(events.sequence))
    .all();
  const ids = chain.map((row) => (JSON.parse(row.data) as { requestId: string }).requestId);
  if (ids[0] !== originalRequestId) return null;
  const turns = db
    .select({ turnId: events.turnId })
    .from(events)
    .where(and(ofThread("turn/input/accepted"), inArray(sql`json_extract(${events.data}, '$.clientRequestId')`, ids)))
    .all();
  for (const { turnId } of turns) {
    if (turnId === null) return null;
    const inTurn = and(eq(events.threadId, threadId), eq(events.turnId, turnId));
    const output = db
      .select({ sequence: events.sequence })
      .from(events)
      .where(and(inTurn, inArray(events.type, ["item/started", "item/completed"])))
      .limit(1)
      .get();
    const error = db
      .select({ data: events.data })
      .from(events)
      .where(and(inTurn, eq(events.type, "provider/error")))
      .orderBy(desc(events.sequence))
      .limit(1)
      .get();
    if (output || !error || !claudeLostSessionError(error.data, session)) return null;
  }
  return chain[0]!;
}

/** Antigravity's 24 MiB per-request inline media limit (`mediaresolve`), which permanently poisons that native session. */
export const ANTIGRAVITY_MEDIA_BUDGET_ERROR = /\brequest inline media budget exceeded\b/i;

/** Sequence of the latest completed harness switch, context clear, or message edit, which starts a fresh provider session. */
export function latestSessionResetSequence(
  db: DbQueryConnection,
  threadId: string,
): number {
  return (
    db
      .select({ sequence: events.sequence })
      .from(events)
      .where(
        and(
          eq(events.threadId, threadId),
          eq(events.type, "system/operation"),
          inArray(sql`json_extract(${events.data}, '$.operation')`, [
            THREAD_HARNESS_SWITCH_OPERATION,
            THREAD_CONTEXT_CLEAR_OPERATION,
            THREAD_EDIT_MESSAGE_OPERATION,
          ]),
          sql`json_extract(${events.data}, '$.status') = 'completed'`,
        ),
      )
      .orderBy(desc(events.sequence))
      .limit(1)
      .get()?.sequence ?? 0
  );
}

/**
 * Whether a native session may hold history this transcript lacks (tool output, reasoning): it ran a turn that
 * did not fail empty, or this session came from a fork, a native import, a native edit fork, or a Teleport since
 * the last harness switch, context clear, or message edit.
 */
export function sessionMayHoldHistory(
  db: DbQueryConnection,
  thread: Pick<Thread, "id" | "originKind">,
  providerThreadId: string,
): boolean {
  const reset = latestSessionResetSequence(db, thread.id);
  if (reset === 0 && thread.originKind === "fork") return true;
  const row = db
    .select({ sequence: events.sequence })
    .from(events)
    .where(
      and(
        eq(events.threadId, thread.id),
        // Both types up front, so SQLite seeks events_thread_type_sequence_idx instead of reading the whole thread.
        // Inclusive of `reset` so a native edit fork's own `replacementProviderThreadId` at `reset` is preserved.
        inArray(events.type, ["turn/started", "system/operation"]),
        gte(events.sequence, reset),
        or(
          and(
            eq(events.type, "turn/started"),
            eq(events.providerThreadId, providerThreadId),
            sql`(
              ${events.turnId} IS NULL
              OR NOT EXISTS (
                SELECT 1 FROM events AS completed
                WHERE completed.thread_id = events.thread_id
                  AND completed.turn_id = events.turn_id
                  AND completed.type = 'turn/completed'
                  AND completed.sequence > events.sequence
                  AND json_extract(completed.data, '$.status') = 'failed'
              )
              OR EXISTS (
                SELECT 1 FROM events AS item
                WHERE item.thread_id = events.thread_id
                  AND item.turn_id = events.turn_id
                  AND item.type IN ('item/started', 'item/completed')
                  AND item.sequence > events.sequence
              )
            )`,
          ),
          and(
            eq(events.type, "system/operation"),
            or(
              sql`json_extract(${events.data}, '$.operation') = ${THREAD_TELEPORT_LOCAL_OPERATION}`,
              sql`json_extract(${events.data}, '$.metadata.sourceProviderThreadId') IS NOT NULL`,
              sql`json_extract(${events.data}, '$.metadata.replacementProviderThreadId') IS NOT NULL`,
            ),
          ),
        ),
      ),
    )
    .limit(1)
    .get();
  return row !== undefined;
}
