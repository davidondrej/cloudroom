import {
  canHydrateRetainedEventOutputRowsWithinDataByteLimit,
  findLastRootStoredTurnStarted,
  findStoredEventRow as findStoredEventRowRecord,
  getLastStoredTurnRequestEvent,
  getLatestStoredThreadEventOfTypes,
  getLatestThreadOutputEventRow,
  getLatestThreadSystemErrorEventRow,
  hydrateRetainedEventOutputRows,
  listStoredEventRows as listStoredEventRowRecords,
} from "@cloudroom/db";
import type {
  DbConnection,
  StoredEventRow,
  ThreadHistoryStore,
} from "@cloudroom/db";
import { toRecord } from "@cloudroom/core-ui";
import {
  buildThreadEventRow,
  LEGACY_TOOL_CALL_UPGRADE_ITEM_KINDS,
  maskStoredShellEnvValues,
  parseStoredThreadEvent,
  withoutHtmlPages,
} from "@cloudroom/domain";
import { threadScope, turnScope } from "@cloudroom/domain";
import type {
  ThreadEvent,
  ThreadEventItem,
  ThreadEventItemType,
  ThreadEventRow,
  ThreadEventScope,
  ThreadEventType,
} from "@cloudroom/domain";
import { getFileChangeDiffStats } from "@cloudroom/thread-view";
import { THREAD_EVENT_LIST_PAGE_SIZE } from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";

const THREAD_EVENT_RESPONSE_DATA_BYTE_LIMIT = 8 * 1024 * 1024;

type StoredEventPayloadRow = Pick<
  StoredEventRow,
  "data" | "sequence" | "threadId" | "type"
>;

interface ListThreadEventRowsArgs {
  afterSeq?: number;
  beforeSeq?: number;
  limit?: number;
  order?: "asc" | "desc";
  threadId: string;
  types?: readonly ThreadEventType[];
  itemKinds?: readonly ThreadEventItemType[];
  compact?: boolean;
}

interface FindThreadEventArgs {
  afterSeq?: number;
  threadId: string;
  type: ThreadEventType;
}

export function parseStoredEventPayload(
  row: StoredEventPayloadRow,
): Record<string, unknown> {
  let data: unknown;
  try {
    data = JSON.parse(row.data);
  } catch {
    throw new ApiError(
      500,
      "internal_error",
      `Stored ${row.type} event #${row.sequence} for thread ${row.threadId} is not valid JSON`,
    );
  }

  const record = toRecord(data);
  if (!record) {
    throw new ApiError(
      500,
      "internal_error",
      `Stored ${row.type} event #${row.sequence} for thread ${row.threadId} is malformed`,
    );
  }

  return maskStoredShellEnvValues(row.type, record);
}

function parseStoredEventScope(row: StoredEventRow): ThreadEventScope {
  switch (row.scopeKind) {
    case "thread":
      return threadScope();
    case "turn":
      if (row.turnId === null) {
        throw new ApiError(
          500,
          "internal_error",
          `Stored ${row.type} event #${row.sequence} for thread ${row.threadId} has turn scope without turn_id`,
        );
      }
      return turnScope(row.turnId);
    default:
      throw new ApiError(
        500,
        "internal_error",
        `Stored ${row.type} event #${row.sequence} for thread ${row.threadId} has invalid scope_kind`,
      );
  }
}

export function parseStoredEvent(row: StoredEventRow): ThreadEvent {
  return parseStoredThreadEvent({
    type: row.type,
    data: parseStoredEventPayload(row),
    threadId: row.threadId,
    providerThreadId: row.providerThreadId,
    scope: parseStoredEventScope(row),
  });
}

function parseStoredEventRow(
  row: StoredEventRow,
  compact = false,
): ThreadEventRow {
  const event = parseStoredEvent(row);
  return buildThreadEventRow({
    id: row.id,
    scope: parseStoredEventScope(row),
    threadId: row.threadId,
    seq: row.sequence,
    createdAt: row.createdAt,
    event:
      compact &&
      (event.type === "item/started" || event.type === "item/completed")
        ? { ...event, item: compactThreadEventItem(event.item) }
        : event,
  });
}

/** Drops output, diff and reasoning bodies; file changes keep line counts (#3254). */
function compactThreadEventItem(item: ThreadEventItem): ThreadEventItem {
  switch (item.type) {
    case "commandExecution": {
      const { aggregatedOutput, ...rest } = item;
      return rest;
    }
    case "toolCall": {
      // ACP commands can complete with a nonzero exit. Keep the code without the output.
      const { result, ...rest } = item;
      const output = toRecord(result);
      const exitCode = output?.exitCode ?? output?.exit_code;
      return typeof exitCode === "number" ? { ...rest, result: { exitCode } } : rest;
    }
    case "imageGeneration": {
      const { result, ...rest } = item;
      return rest;
    }
    case "webFetch":
    case "webSearch":
      return { ...item, resultText: null };
    case "reasoning":
      return { ...item, summary: [], content: [] };
    case "fileChange":
      return {
        ...item,
        changes: item.changes.map(({ diff, ...change }) => ({
          ...change,
          diffStats: getFileChangeDiffStats({ ...change, diff }),
        })),
      };
    default:
      return item;
  }
}

function hydrateRawThreadEventRows(
  db: DbConnection,
  rows: readonly StoredEventRow[],
): StoredEventRow[] {
  if (
    !canHydrateRetainedEventOutputRowsWithinDataByteLimit(
      db,
      rows,
      THREAD_EVENT_RESPONSE_DATA_BYTE_LIMIT,
    )
  ) {
    throw new ApiError(
      413,
      "event_data_too_large",
      "Event response exceeds the 8 MiB limit",
    );
  }
  return hydrateRetainedEventOutputRows(db, rows);
}

/**
 * Matches item kinds on the parsed item: stored `toolCall` rows from Cloud and
 * legacy records parse as commands, reads or searches. Other stored kinds never
 * change on parse, so they need one query. Reads that include `toolCall` rows
 * read on in full pages until the page is full or the history ends (#3254).
 */
function listStoredItemKindRows(
  db: DbConnection,
  args: ListThreadEventRowsArgs,
  itemKinds: readonly ThreadEventItemType[],
): StoredEventRow[] {
  const storedKinds = itemKinds.some((kind) =>
    LEGACY_TOOL_CALL_UPGRADE_ITEM_KINDS.includes(kind),
  )
    ? [...new Set<ThreadEventItemType>([...itemKinds, "toolCall"])]
    : itemKinds;
  const limit = args.limit ?? Number.MAX_SAFE_INTEGER;
  const listRows = (
    batchSize: number,
    afterSequence: number | undefined,
    beforeSequence: number | undefined,
  ) =>
    listStoredEventRowRecords(db, {
      afterSequence,
      beforeSequence,
      limit: batchSize,
      order: args.order,
      threadId: args.threadId,
      types: args.types,
      itemKinds: storedKinds,
    });
  if (!storedKinds.includes("toolCall")) {
    return listRows(limit, args.afterSeq, args.beforeSeq);
  }

  const wanted = new Set(itemKinds);
  const matched: StoredEventRow[] = [];
  let afterSequence = args.afterSeq;
  let beforeSequence = args.beforeSeq;
  let batchSize = limit;
  while (matched.length < limit) {
    const rows = listRows(batchSize, afterSequence, beforeSequence);
    for (const row of rows) {
      const event = parseStoredEvent(row);
      if ("item" in event && wanted.has(event.item.type)) matched.push(row);
      if (matched.length === limit) return matched;
    }
    const last = rows.at(-1);
    if (last === undefined || rows.length < batchSize) break;
    if (args.order === "desc") beforeSequence = last.sequence;
    else afterSequence = last.sequence;
    batchSize = Math.max(limit, THREAD_EVENT_LIST_PAGE_SIZE);
  }
  return matched;
}

export function formatStoredEventRows(
  db: DbConnection,
  rows: StoredEventRow[],
  compact = false,
): ThreadEventRow[] {
  if (compact) {
    return rows.map((row) => parseStoredEventRow(row, true));
  }
  return hydrateRawThreadEventRows(db, rows).map((row) =>
    parseStoredEventRow(row),
  );
}

export function listThreadEventRows(
  db: DbConnection,
  args: ListThreadEventRowsArgs,
): ThreadEventRow[] {
  const rows =
    args.itemKinds === undefined
      ? listStoredEventRowRecords(db, {
          afterSequence: args.afterSeq,
          beforeSequence: args.beforeSeq,
          limit: args.limit,
          order: args.order,
          threadId: args.threadId,
          types: args.types,
        })
      : listStoredItemKindRows(db, args, args.itemKinds);
  return formatStoredEventRows(db, rows, args.compact);
}

export function findThreadEvent(
  db: DbConnection,
  args: FindThreadEventArgs,
): ThreadEventRow | null {
  const row = findStoredEventRowRecord(db, {
    afterSequence: args.afterSeq,
    threadId: args.threadId,
    type: args.type,
  });
  if (!row) {
    return null;
  }
  const [hydrated] = hydrateRawThreadEventRows(db, [row]);
  return parseStoredEventRow(hydrated ?? row);
}

export function getLastThreadOutput(
  db: DbConnection,
  threadId: string,
  turnId?: string,
  includeEmpty = false,
  historyStore?: ThreadHistoryStore,
): string | null {
  const row = getLatestThreadOutputEventRow(db, {
    threadId,
    includeEmpty,
    ...(turnId === undefined ? {} : { turnId }),
  });
  if (row) {
    return threadOutputText(row);
  }
  if (!historyStore?.hasHistory(threadId)) {
    return null;
  }
  const journalRows = historyStore.readAll(threadId);
  for (let i = journalRows.length - 1; i >= 0; i -= 1) {
    const candidate = journalRows[i]!;
    if (turnId !== undefined && candidate.turnId !== turnId) continue;
    if (
      candidate.type === "system/manager/user_message" ||
      (candidate.type === "item/completed" && candidate.itemKind === "agentMessage")
    ) {
      const text = threadOutputText(candidate);
      if (text !== null || includeEmpty) return text;
    }
  }
  return null;
}

/** The texts of a turn's replies, oldest first, ending with its last: a Cloud turn's earlier replies show images too
 *  (#3771). Rows without that turn ID (older ones) give only the thread's last reply, as before. Looks back over the
 *  thread's last 100 replies at most. */
export function getTurnOutputs(db: DbConnection, threadId: string, turnId: string): string[] {
  const last = getLatestThreadOutputEventRow(db, { threadId, turnId });
  const text = threadOutputText(last ?? getLatestThreadOutputEventRow(db, { threadId }));
  if (text === null) return [];
  if (!last) return [text];
  const earlier = listStoredEventRowRecords(db, { threadId, types: ["item/completed"], itemKinds: ["agentMessage"], beforeSequence: last.sequence, order: "desc", limit: 100 })
    .filter((row) => row.turnId === turnId).map(threadOutputText).filter((reply) => reply !== null);
  return [...earlier.reverse(), text];
}

/** The text of a row `getLatestThreadOutputEventRow` returned. */
export function threadOutputText(row: StoredEventRow | null): string | null {
  if (!row) return null;

  const eventRow = parseStoredEventRow(row);

  if (eventRow.type === "system/manager/user_message") {
    return eventRow.data.text.length > 0 ? eventRow.data.text : null;
  }

  if (
    eventRow.type === "item/completed" &&
    eventRow.data.item.type === "agentMessage" &&
    eventRow.data.item.text.length > 0
  ) {
    return eventRow.data.item.text;
  }

  return null;
}

/** The latest error, in one turn when given, as "message: detail". */
export function getTurnErrorText(
  db: DbConnection,
  threadId: string,
  turnId?: string,
): string | null {
  const row = getLatestThreadSystemErrorEventRow(db, {
    threadId,
    includeProviderErrors: true,
    ...(turnId === undefined ? {} : { turnId }),
  });
  return row ? formatTurnError(row) : null;
}

function formatTurnError(row: StoredEventRow): string | null {
  const eventRow = parseStoredEventRow(row);
  if (eventRow.type !== "system/error" && eventRow.type !== "provider/error")
    return null;
  // A provider's HTML error page (Cloudflare's challenge, #2601) is named, never pasted into an agent's context (#5181).
  return withoutHtmlPages(
    [eventRow.data.message, eventRow.data.detail]
      .filter((part) => part !== undefined && part.trim() !== "")
      .join(": ")
      // Google's account-check link is for the thread's own card, never for another agent's prompt.
      .replace(/\s*https:\/\/accounts\.google\.com\/\S+/gu, ""),
  );
}

/** Why an idle thread's last turn failed: a Cloud thread goes idle again after one (#3982). Only errors since its
 *  request, never an earlier, recovered one, and none for a turn that never ended, such as a stopped stalled start.
 *  The small end row comes first: only a failed turn loads its request, prompt included (#5181). */
export function getIdleTurnErrorText(
  db: DbConnection,
  threadId: string,
): string | null {
  const done = getLatestStoredThreadEventOfTypes(db, {
    threadId,
    types: ["turn/completed"],
  });
  if (!done || toRecord(JSON.parse(done.data))?.status !== "failed")
    return null;
  const root = findLastRootStoredTurnStarted(db, { threadId });
  if (!root || root.turnId !== done.turnId) return null;
  const request = getLastStoredTurnRequestEvent(db, threadId);
  if (!request || request.sequence > done.sequence) return null;
  const error = getLatestThreadSystemErrorEventRow(db, {
    threadId,
    includeProviderErrors: true,
  });
  if (!error || error.sequence <= request.sequence) return null;
  // Cloud can also report the failure at thread scope.
  if (error.turnId !== null && error.turnId !== root.turnId) return null;
  return formatTurnError(error);
}

/** A turn's start (#3202) or silence (#977) warning, or a provider retry (#1853), while nothing has followed it. */
export function getOpenTurnWarning(
  db: DbConnection,
  threadId: string,
): string | null {
  // The raw row: a large command log is never hydrated or parsed.
  const [newest] = listStoredEventRowRecords(db, {
    threadId,
    order: "desc",
    limit: 1,
  });
  if (newest?.type !== "system/error" && newest?.type !== "provider/error")
    return null;
  const event = parseStoredEventRow(newest);
  if (event.type === "provider/error" && event.data.willRetry === true) {
    const retry = (event.data.detail ?? event.data.message).replace(
      /\s*\n\s*/gu,
      ": ",
    );
    return `The provider is retrying: ${retry}`;
  }
  // A Cloud thread keeps Codex's retries as Reconnecting rows (#2676).
  if (event.type === "system/error" && event.data.code === "provider_reconnect")
    return `The provider is retrying: ${[event.data.message, event.data.detail].filter(Boolean).join(": ")}`;
  return event.type === "system/error" &&
    (event.data.code === "provider_turn_silent" ||
      event.data.code === "steer_mode_rejected" ||
      event.data.code === "provider_turn_start_timeout")
    ? event.data.message
    : null;
}

export function getLastThreadErrorMessage(
  db: DbConnection,
  threadId: string,
): string | null {
  const row = getLatestThreadSystemErrorEventRow(db, { threadId });
  if (!row) return null;
  const eventRow = parseStoredEventRow(row);
  return eventRow.type === "system/error" ? eventRow.data.message : null;
}
