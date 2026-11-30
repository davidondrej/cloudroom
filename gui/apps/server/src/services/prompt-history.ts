import { and, desc, eq } from "drizzle-orm";
import {
  createPromptHistoryEntry,
  events,
  listPromptHistoryCommandUses,
  listQueuedThreadMessages,
  listStoredProjectPromptHistoryRows,
  listStoredThreadPromptHistoryRows,
  type DbQueryConnection,
  type QueuedThreadMessageRow,
  type StoredPromptHistoryEntryRow,
} from "@cloudroom/db";
import {
  PROMPT_HISTORY_ENTRY_LIMIT,
  promptInputSchema,
  takeVisiblePromptHistoryEntries,
  type PromptHistoryEntry,
  type PromptHistoryScope,
  type Thread,
  type ThreadQueuedMessage,
  type ThreadTurnInitiator,
  type TurnRequestTarget,
} from "@cloudroom/domain";
import { z } from "zod";
import { toThreadQueuedMessage } from "./threads/thread-queued-messages.js";
import type { AppDeps } from "../types.js";

const storedPromptHistoryInputSchema = z.array(promptInputSchema).min(1);
const COMMAND_USAGE_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
// Older uses weigh under 2% of a fresh one, so skip them.
const COMMAND_USAGE_WINDOW_MS = 6 * COMMAND_USAGE_HALF_LIFE_MS;

interface PromptHistoryArgs {
  limit: number;
}

interface ProjectPromptHistoryArgs extends PromptHistoryArgs {
  projectId: string;
}

interface ThreadPromptHistoryArgs extends PromptHistoryArgs {
  threadId: string;
}

type CloudQueuedPromptMessage = Pick<
  ThreadQueuedMessage,
  "id" | "createdAt" | "content" | "initiator" | "senderThreadId"
>;

interface CloudThreadPromptHistoryArgs extends ThreadPromptHistoryArgs {
  queuedMessages: readonly CloudQueuedPromptMessage[];
}

type PromptHistoryServiceDeps = Pick<AppDeps, "db">;
type PromptHistoryEntryInput = PromptHistoryEntry["input"];
type PromptHistoryScopeThread = Pick<Thread, "parentThreadId" | "visibility">;
type PromptHistoryRecordThread = Pick<
  Thread,
  "id" | "parentThreadId" | "projectId" | "visibility"
>;

interface PromptHistoryRecordDeps {
  db: DbQueryConnection;
}

type InternalPromptHistoryEntryState = "accepted" | "queued";

interface InternalPromptHistoryEntry extends PromptHistoryEntry {
  state: InternalPromptHistoryEntryState;
}

interface ResolveAcceptedPromptHistoryScopeArgs {
  initiator: ThreadTurnInitiator;
  target: TurnRequestTarget;
  thread: PromptHistoryScopeThread;
}

interface RecordAcceptedPromptHistoryEntryArgs {
  initiator: ThreadTurnInitiator;
  input: PromptHistoryEntryInput;
  requestSequence: number;
  target: TurnRequestTarget;
  thread: PromptHistoryRecordThread;
}

interface BuildPromptHistoryEntriesArgs<TRow> {
  buildEntry: (row: TRow) => InternalPromptHistoryEntry;
  rows: readonly TRow[];
}

function parseStoredPromptHistoryInput(
  row: StoredPromptHistoryEntryRow,
): PromptHistoryEntryInput {
  const input = JSON.parse(row.input);
  return storedPromptHistoryInputSchema.parse(input);
}

function buildAcceptedPromptHistoryEntry(
  row: StoredPromptHistoryEntryRow,
): InternalPromptHistoryEntry {
  return {
    id: row.id,
    createdAt: row.createdAt,
    input: parseStoredPromptHistoryInput(row),
    state: "accepted",
  };
}

function buildQueuedPromptHistoryEntry(
  row: QueuedThreadMessageRow,
): InternalPromptHistoryEntry {
  const queuedMessage = toThreadQueuedMessage(row);
  return {
    id: `queued-message:${queuedMessage.id}`,
    createdAt: queuedMessage.createdAt,
    input: queuedMessage.content,
    state: "queued",
  };
}

function comparePromptHistoryEntries(
  left: InternalPromptHistoryEntry,
  right: InternalPromptHistoryEntry,
): number {
  if (left.createdAt !== right.createdAt) {
    return right.createdAt - left.createdAt;
  }
  if (left.state !== right.state) {
    return left.state === "queued" ? -1 : 1;
  }
  return right.id.localeCompare(left.id);
}

function parseVisiblePromptInput(input: unknown): PromptHistoryEntryInput | null {
  if (!Array.isArray(input)) {
    return null;
  }
  const visible = input.filter(
    (item) =>
      item !== null &&
      typeof item === "object" &&
      (item as { visibility?: unknown }).visibility !== "agent-only",
  );
  const parsed = storedPromptHistoryInputSchema.safeParse(visible);
  if (!parsed.success) {
    return null;
  }
  return parsed.data.some(
    (part) => part.type !== "text" || part.text.trim().length > 0,
  )
    ? parsed.data
    : null;
}

function toPromptHistoryEntry(
  entry: InternalPromptHistoryEntry,
): PromptHistoryEntry {
  return {
    id: entry.id,
    createdAt: entry.createdAt,
    input: entry.input,
  };
}

function buildPromptHistoryEntries<TRow>({
  buildEntry,
  rows,
}: BuildPromptHistoryEntriesArgs<TRow>): InternalPromptHistoryEntry[] {
  const entries: InternalPromptHistoryEntry[] = [];

  for (const row of rows) {
    try {
      entries.push(buildEntry(row));
    } catch {
      continue;
    }
  }

  return entries;
}

function resolveAcceptedPromptHistoryScope(
  args: ResolveAcceptedPromptHistoryScopeArgs,
): PromptHistoryScope | null {
  // Hidden threads are plugin workers, not prompts the user typed.
  if (args.initiator !== "user" || args.thread.visibility !== "visible") {
    return null;
  }

  if (args.target.kind !== "thread-start") {
    return "thread";
  }

  if (args.thread.parentThreadId !== null) {
    return null;
  }

  return "project";
}

function buildVisibleThreadPromptHistory(
  queuedEntries: readonly InternalPromptHistoryEntry[],
  acceptedEntries: readonly InternalPromptHistoryEntry[],
  limit: number,
): PromptHistoryEntry[] {
  const mergedEntries = [...queuedEntries, ...acceptedEntries].sort(
    comparePromptHistoryEntries,
  );
  return takeVisiblePromptHistoryEntries({
    entries: mergedEntries,
    limit,
  }).map(toPromptHistoryEntry);
}

export function listProjectPromptHistory(
  deps: PromptHistoryServiceDeps,
  args: ProjectPromptHistoryArgs,
): PromptHistoryEntry[] {
  const acceptedEntries = buildPromptHistoryEntries({
    rows: listStoredProjectPromptHistoryRows(deps.db, {
      projectId: args.projectId,
      limit: args.limit,
    }),
    buildEntry: buildAcceptedPromptHistoryEntry,
  });

  return takeVisiblePromptHistoryEntries({
    entries: acceptedEntries,
    limit: args.limit,
  }).map(toPromptHistoryEntry);
}

export function listThreadPromptHistory(
  deps: PromptHistoryServiceDeps,
  args: ThreadPromptHistoryArgs,
): PromptHistoryEntry[] {
  const queuedEntries = buildPromptHistoryEntries({
    rows: listQueuedThreadMessages(deps.db, args.threadId),
    buildEntry: buildQueuedPromptHistoryEntry,
  });
  const acceptedEntries = buildPromptHistoryEntries({
    rows: listStoredThreadPromptHistoryRows(deps.db, {
      threadId: args.threadId,
      limit: args.limit,
    }),
    buildEntry: buildAcceptedPromptHistoryEntry,
  });

  return buildVisibleThreadPromptHistory(
    queuedEntries,
    acceptedEntries,
    args.limit,
  );
}

/**
 * Cloud threads already store every sent user prompt in `events` as
 * `client/turn/requested` and pending ones in `cloudroom_commands`, so derive
 * prompt history directly without duplicating rows into `prompt_history_entries`.
 */
export function listCloudThreadPromptHistory(
  deps: PromptHistoryServiceDeps,
  args: CloudThreadPromptHistoryArgs,
): PromptHistoryEntry[] {
  if (args.limit <= 0) {
    return [];
  }

  const queuedEntries: InternalPromptHistoryEntry[] = [];
  for (const message of args.queuedMessages) {
    if (message.initiator !== "user" || message.senderThreadId) {
      continue;
    }
    const input = parseVisiblePromptInput(message.content);
    if (!input) {
      continue;
    }
    queuedEntries.push({
      id: `queued-message:${message.id}`,
      createdAt: message.createdAt,
      input,
      state: "queued",
    });
  }
  queuedEntries.sort(comparePromptHistoryEntries);

  const rawLimit = Math.min(
    PROMPT_HISTORY_ENTRY_LIMIT * 4,
    args.limit + PROMPT_HISTORY_ENTRY_LIMIT * 2,
  );
  const rows = deps.db
    .select({
      id: events.id,
      createdAt: events.createdAt,
      data: events.data,
    })
    .from(events)
    .where(
      and(
        eq(events.threadId, args.threadId),
        eq(events.type, "client/turn/requested"),
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(rawLimit)
    .all();

  const acceptedEntries: InternalPromptHistoryEntry[] = [];
  for (const row of rows) {
    let parsed: {
      initiator?: unknown;
      input?: unknown;
      retryOfRequestId?: unknown;
      senderThreadId?: unknown;
    };
    try {
      parsed = JSON.parse(row.data) as typeof parsed;
    } catch {
      continue;
    }
    if (
      (parsed.initiator ?? "user") !== "user" ||
      parsed.senderThreadId ||
      parsed.retryOfRequestId
    ) {
      continue;
    }
    const input = parseVisiblePromptInput(parsed.input);
    if (!input) {
      continue;
    }
    acceptedEntries.push({
      id: row.id,
      createdAt: row.createdAt,
      input,
      state: "accepted",
    });
  }

  // Queued prompts always come after started turns, and started turns are
  // already ordered newest-first by `events.sequence` (immune to clock skew).
  return takeVisiblePromptHistoryEntries({
    entries: [...queuedEntries, ...acceptedEntries],
    limit: args.limit,
  }).map(toPromptHistoryEntry);
}

export function recordAcceptedPromptHistoryEntry(
  deps: PromptHistoryRecordDeps,
  args: RecordAcceptedPromptHistoryEntryArgs,
): boolean {
  const input = args.input.filter((item) => item.visibility !== "agent-only");
  if (input.length === 0) {
    return false;
  }
  const scope = resolveAcceptedPromptHistoryScope({
    initiator: args.initiator,
    target: args.target,
    thread: args.thread,
  });
  if (scope === null) {
    return false;
  }

  createPromptHistoryEntry(deps.db, {
    projectId: args.thread.projectId,
    threadId: args.thread.id,
    scope,
    requestSequence: args.requestSequence,
    input,
  });
  commandUsageVersion += 1;
  return true;
}

const COMMAND_USAGE_CACHE_TTL_MS = 60_000;
let commandUsageVersion = 0;
const commandUsageCache = new WeakMap<
  object,
  { computedAt: number; version: number; usage: Map<string, number> }
>();

/** Recency-weighted uses per command or skill name: each use halves in weight every 14 days. */
export function listCommandUsage(
  deps: PromptHistoryServiceDeps,
  now = Date.now(),
): Map<string, number> {
  const cached = commandUsageCache.get(deps.db);
  if (
    cached !== undefined &&
    cached.version === commandUsageVersion &&
    Math.abs(now - cached.computedAt) < COMMAND_USAGE_CACHE_TTL_MS
  ) {
    return cached.usage;
  }
  const usage = new Map<string, number>();
  const uses = listPromptHistoryCommandUses(
    deps.db,
    now - COMMAND_USAGE_WINDOW_MS,
  );
  for (const { name, createdAt } of uses) {
    if (typeof name !== "string") continue;
    const weight = 0.5 ** ((now - createdAt) / COMMAND_USAGE_HALF_LIFE_MS);
    usage.set(name, (usage.get(name) ?? 0) + weight);
  }
  commandUsageCache.set(deps.db, {
    computedAt: now,
    version: commandUsageVersion,
    usage,
  });
  return usage;
}
