import { desc, eq, isNull, sql } from "drizzle-orm";
import {
  PROMPT_HISTORY_ENTRY_LIMIT,
  type PromptHistoryScope,
  type PromptInput,
} from "@cloudroom/domain";
import type { DbQueryConnection } from "../connection.js";
import { createPromptHistoryEntryId } from "../ids.js";
import { promptHistoryEntries, threads } from "../schema.js";
import {
  allOf,
  findProjectedMany,
  insertOneRowProjected,
  type OrderExpr,
} from "./table-ops.js";

export interface StoredPromptHistoryEntryRow {
  createdAt: number;
  id: string;
  input: string;
  requestSequence: number;
  threadId: string;
}

export interface PromptHistoryCommandUseRow {
  createdAt: number;
  name: string;
}

export interface CreatePromptHistoryEntryInput {
  createdAt?: number;
  input: PromptInput[];
  projectId: string;
  requestSequence: number;
  scope: PromptHistoryScope;
  threadId: string;
}

export interface ListStoredPromptHistoryArgs {
  limit: number;
}

export interface ListStoredProjectPromptHistoryArgs
  extends ListStoredPromptHistoryArgs {
  projectId: string;
}

export interface ListStoredThreadPromptHistoryArgs
  extends ListStoredPromptHistoryArgs {
  threadId: string;
}

const ENTRY_PROJECTION = {
  createdAt: promptHistoryEntries.createdAt,
  id: promptHistoryEntries.id,
  input: promptHistoryEntries.input,
  requestSequence: promptHistoryEntries.requestSequence,
  threadId: promptHistoryEntries.threadId,
};

const RECENCY_ORDER: readonly OrderExpr[] = [
  desc(promptHistoryEntries.createdAt),
  desc(promptHistoryEntries.requestSequence),
  desc(promptHistoryEntries.id),
];

function boundedRowLimit(requested: number): number {
  const padded = requested + PROMPT_HISTORY_ENTRY_LIMIT;
  const ceiling = PROMPT_HISTORY_ENTRY_LIMIT * 2;
  return Math.min(padded, ceiling);
}

export function createPromptHistoryEntry(
  db: DbQueryConnection,
  input: CreatePromptHistoryEntryInput,
): StoredPromptHistoryEntryRow {
  return insertOneRowProjected(
    db,
    promptHistoryEntries,
    {
      id: createPromptHistoryEntryId(),
      projectId: input.projectId,
      threadId: input.threadId,
      scope: input.scope,
      requestSequence: input.requestSequence,
      input: JSON.stringify(input.input),
      createdAt: input.createdAt ?? Date.now(),
    },
    ENTRY_PROJECTION,
  );
}

export function listStoredProjectPromptHistoryRows(
  db: DbQueryConnection,
  args: ListStoredProjectPromptHistoryArgs,
): StoredPromptHistoryEntryRow[] {
  const filter = allOf(
    eq(promptHistoryEntries.projectId, args.projectId),
    eq(promptHistoryEntries.scope, "project"),
    isNull(threads.deletedAt),
  );
  return db
    .select(ENTRY_PROJECTION)
    .from(promptHistoryEntries)
    .innerJoin(threads, eq(threads.id, promptHistoryEntries.threadId))
    .where(filter)
    .orderBy(...RECENCY_ORDER)
    .limit(boundedRowLimit(args.limit))
    .all();
}

export function listStoredThreadPromptHistoryRows(
  db: DbQueryConnection,
  args: ListStoredThreadPromptHistoryArgs,
): StoredPromptHistoryEntryRow[] {
  return findProjectedMany<StoredPromptHistoryEntryRow>(
    db,
    promptHistoryEntries,
    ENTRY_PROJECTION,
    {
      where: allOf(
        eq(promptHistoryEntries.threadId, args.threadId),
        eq(promptHistoryEntries.scope, "thread"),
      ),
      orderBy: RECENCY_ORDER,
      limit: boundedRowLimit(args.limit),
    },
  );
}

/** Lists command/skill mention invocations recorded in prompt history since `since`. */
export function listPromptHistoryCommandUses(
  db: DbQueryConnection,
  since: number,
): PromptHistoryCommandUseRow[] {
  return db.all<PromptHistoryCommandUseRow>(sql`
    SELECT
      json_extract(m.value, '$.resource.name') AS name,
      p.created_at AS createdAt
    FROM ${promptHistoryEntries} AS p
    JOIN json_each(p.input) AS seg
    JOIN json_each(seg.value, '$.mentions') AS m
    WHERE p.created_at >= ${since}
      AND instr(p.input, '"kind":"command"') > 0
      AND json_extract(m.value, '$.resource.kind') = 'command'
  `);
}
