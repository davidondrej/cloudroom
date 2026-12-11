import { desc, eq, sql } from "drizzle-orm";
import {
  bumpThreadEventRewriteGeneration,
  events,
  getEnvironment,
  getThread,
  listStoredEventRows,
  threads,
  type DbConnection,
  type LiveStreamBuffer,
  type StoredEventRow,
  type ThreadHistoryStore,
} from "@cloudroom/db";
import {
  THREAD_CONTEXT_CLEAR_OPERATION,
  type CompletedTurnDisplay,
  type ProviderComposerCommand,
  type Thread,
  type ThreadEventItemType,
  type ThreadEventType,
} from "@cloudroom/domain";
import type {
  ThreadConversationOutlineItem,
  ThreadConversationOutlineResponse,
  ThreadTimelineResponse,
  TimelineTurnSummaryDetailsResponse,
} from "@cloudroom/server-contract";
import {
  buildThreadTimelineFromEvents,
  buildThreadTimelineTurnDetailsFromEvents,
  compactThreadTimelineSummaryEvents,
  extractThreadContextWindowUsage,
  THREAD_TIMELINE_EXCLUDED_EVENT_TYPES,
  type ThreadEventWithMeta,
} from "@cloudroom/thread-view";
import { ApiError } from "../../errors.js";
import { orderTimelineRowsUsingContext } from "./timeline-context-order.js";
import { paginateTimelineContents } from "./timeline-content-pagination.js";
import {
  paginateTimelineRows,
  type ThreadTimelinePageRequest,
} from "./timeline-pagination.js";
import {
  bindTimelineCursor,
  readTimelineContentCursor,
  resolveTimelineSnapshot,
  timelineSnapshotKey,
  type TimelineSnapshot,
} from "./timeline-snapshot.js";
import {
  selectPostTurnSwitchRowsFromTail,
  THREAD_TIMELINE_EVENT_DATA_BYTE_LIMIT,
  toThreadEventWithMeta,
} from "./timeline.js";

const EXCLUDED_TIMELINE_TYPES = new Set<string>(THREAD_TIMELINE_EXCLUDED_EVENT_TYPES);
const CONTEXT_USAGE_TYPES = new Set<ThreadEventType>([
  "thread/contextWindowUsage/updated",
  "thread/compacted",
]);
const OUTLINE_PREVIEW_MAX_CHARS = 200;
const CONTEXT_USAGE_HISTORY_MAX_TURNS = 40;

function toMetaEvent(row: StoredEventRow): ThreadEventWithMeta {
  return toThreadEventWithMeta(row);
}

/**
 * Restores a verified migrated Local thread's `.jsonl.gz` journal rows back into SQLite
 * `events`, verifies every journal sequence landed in SQLite before committing, clears
 * `history_migrated_at`, and deletes the journal files only after the transaction commits.
 * Refuses to delete damaged or unverified journals.
 */
export function rehydrateThreadJournalToSqlite(
  db: DbConnection,
  threadId: string,
  historyStore?: ThreadHistoryStore,
): boolean {
  if (!historyStore?.hasHistory(threadId)) return false;
  const verified = historyStore.verifyIntegritySync(threadId);
  if (!verified.ok || verified.rows.length === 0) return false;
  const environmentId = getThread(db, threadId)?.environmentId ?? null;
  db.transaction((tx) => {
    for (const row of verified.rows) {
      tx.run(sql`INSERT OR IGNORE INTO events
        (id, thread_id, environment_id, scope_kind, turn_id, provider_thread_id, sequence, type, item_id, item_kind, parent_tool_call_id, data, created_at)
        VALUES (
          ${row.id},
          ${row.threadId},
          ${environmentId},
          ${row.scopeKind},
          ${row.turnId},
          ${row.providerThreadId},
          ${row.sequence},
          ${row.type},
          ${row.itemId},
          ${row.itemKind},
          ${row.parentToolCallId},
          ${row.data},
          ${row.createdAt}
        )`);
    }
    const storedSeqs = new Set(
      tx
        .select({ sequence: events.sequence })
        .from(events)
        .where(eq(events.threadId, threadId))
        .all()
        .map((r) => r.sequence),
    );
    for (const seq of verified.sequences) {
      if (!storedSeqs.has(seq)) {
        throw new Error(
          `Journal rehydration verification failed for ${threadId}: sequence ${seq} missing in SQLite`,
        );
      }
    }
    tx.update(threads)
      .set({ historyMigratedAt: null })
      .where(eq(threads.id, threadId))
      .run();
  });
  historyStore.deleteThread(threadId);
  bumpThreadEventRewriteGeneration(threadId);
  return true;
}

/** Moved threads a restore could not put back (journal missing or damaged): tried once per app run. */
const unrestorableThreadIds = new Set<string>();

/**
 * Puts one Local thread v194 moved into `history/` back into SQLite, open threads first, newest first.
 * Runs while three-layer storage is gated off, so SQLite again holds each thread's saved model, effort and
 * permission mode. Returns the restored thread's ID.
 */
export function restoreNextMovedThread(
  db: DbConnection,
  historyStore: ThreadHistoryStore,
): string | null {
  const next = db
    .select({ id: threads.id })
    .from(threads)
    .where(
      sql`${threads.historyMigratedAt} IS NOT NULL AND ${threads.deletedAt} IS NULL AND ${threads.status} IN ('idle', 'error')`,
    )
    .orderBy(sql`${threads.archivedAt} IS NOT NULL`, desc(threads.updatedAt))
    .all()
    .find((row) => !unrestorableThreadIds.has(row.id));
  if (!next) return null;
  if (rehydrateThreadJournalToSqlite(db, next.id, historyStore)) return next.id;
  unrestorableThreadIds.add(next.id);
  return null;
}

const READ_ONLY_JOURNAL_ROLLBACK = Symbol("read-only-journal-rollback");

/**
 * Runs a synchronous SQLite-based reader against a migrated Local thread's journal without
 * mutating SQLite or deleting any journal file on disk (rolls back temporary inserts).
 */
export function withReadOnlyJournalEvents<T>(
  db: DbConnection,
  threadId: string,
  historyStore: ThreadHistoryStore | undefined,
  reader: (txDb: DbConnection) => T,
): T {
  if (!historyStore?.hasHistory(threadId)) {
    return reader(db);
  }
  const verified = historyStore.verifyIntegritySync(threadId);
  const rows = verified.ok ? verified.rows : verified.salvagedRows;
  if (rows.length === 0) {
    return reader(db);
  }
  const environmentId = getThread(db, threadId)?.environmentId ?? null;
  let captured!: T;
  let hasCaptured = false;
  try {
    db.transaction((tx) => {
      for (const row of rows) {
        tx.run(sql`INSERT OR IGNORE INTO events
          (id, thread_id, environment_id, scope_kind, turn_id, provider_thread_id, sequence, type, item_id, item_kind, parent_tool_call_id, data, created_at)
          VALUES (
            ${row.id},
            ${row.threadId},
            ${environmentId},
            ${row.scopeKind},
            ${row.turnId},
            ${row.providerThreadId},
            ${row.sequence},
            ${row.type},
            ${row.itemId},
            ${row.itemKind},
            ${row.parentToolCallId},
            ${row.data},
            ${row.createdAt}
          )`);
      }
      captured = reader(tx as unknown as DbConnection);
      hasCaptured = true;
      throw READ_ONLY_JOURNAL_ROLLBACK;
    });
  } catch (error) {
    if (error !== READ_ONLY_JOURNAL_ROLLBACK) throw error;
  }
  if (!hasCaptured) {
    throw new Error(`Read-only journal projection failed for ${threadId}`);
  }
  return captured;
}

/** Finds the latest completed context-clear sequence across both journal and SQLite rows. */
export function findLatestJournalContextClearSequence(
  db: DbConnection,
  threadId: string,
  historyStore: ThreadHistoryStore,
): number | null {
  const { durableMaxSeq, rows } = loadMergedJournalEventRows(
    db,
    threadId,
    historyStore,
  );
  return findLatestContextClearSeq(rows, durableMaxSeq);
}

function extractContextUsageHistoryAndCompactions(
  rows: readonly StoredEventRow[],
  epochStart: number,
  maxSeq: number,
): { compactions: number; history: number[] } {
  const byTurn = new Map<string, number>();
  const compactionTurns = new Set<string>();
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (row.sequence > maxSeq) continue;
    if (row.sequence < epochStart) break;
    if (row.parentToolCallId !== null || row.turnId === null) continue;
    if (
      row.type === "thread/compacted" ||
      (row.type === "item/completed" && row.itemKind === "contextCompaction")
    ) {
      compactionTurns.add(row.turnId);
      continue;
    }
    if (
      row.type === "thread/contextWindowUsage/updated" &&
      byTurn.size < CONTEXT_USAGE_HISTORY_MAX_TURNS &&
      !byTurn.has(row.turnId)
    ) {
      try {
        const parsed = JSON.parse(row.data) as {
          contextWindowUsage?: { usedTokens?: unknown };
        };
        const used = parsed.contextWindowUsage?.usedTokens;
        if (typeof used === "number" && Number.isFinite(used)) {
          byTurn.set(row.turnId, used);
        }
      } catch {
        // Ignore malformed usage JSON.
      }
    }
  }
  return {
    compactions: compactionTurns.size,
    history: [...byTurn.values()].reverse(),
  };
}

/**
 * Loads the complete ordered event stream for a thread whose history has been migrated
 * to `.jsonl.gz`, merging any newer SQLite rows past the journal's `maxSeq` plus any
 * live in-memory deltas from `LiveStreamBuffer`.
 */
export function loadMergedJournalEventRows(
  db: DbConnection,
  threadId: string,
  historyStore: ThreadHistoryStore,
  liveStreamBuffer?: LiveStreamBuffer,
): { durableMaxSeq: number; rows: StoredEventRow[] } {
  const journalRows = historyStore.readAll(threadId);
  const journalMaxSeq =
    journalRows.length > 0 ? journalRows[journalRows.length - 1]!.sequence : 0;
  const newerSqliteRows = listStoredEventRows(db, {
    afterSequence: journalMaxSeq,
    order: "asc",
    threadId,
  });

  let rows: StoredEventRow[];
  if (newerSqliteRows.length === 0) {
    rows = journalRows;
  } else {
    const bySeq = new Map<number, StoredEventRow>();
    for (const row of journalRows) bySeq.set(row.sequence, row);
    for (const row of newerSqliteRows) bySeq.set(row.sequence, row);
    rows = [...bySeq.values()].sort((a, b) => a.sequence - b.sequence);
  }

  const durableMaxSeq = rows.length > 0 ? rows[rows.length - 1]!.sequence : 0;
  const liveRows = liveStreamBuffer?.getThreadRows(threadId, durableMaxSeq) ?? [];
  return {
    durableMaxSeq,
    rows: liveRows.length > 0 ? [...rows, ...liveRows] : rows,
  };
}

function findLatestContextClearSeq(rows: readonly StoredEventRow[], maxSeq: number): number | null {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (row.sequence > maxSeq) continue;
    if (row.type !== "system/operation") continue;
    try {
      const parsed = JSON.parse(row.data) as { operation?: string; status?: string };
      if (
        parsed.operation === THREAD_CONTEXT_CLEAR_OPERATION &&
        parsed.status === "completed"
      ) {
        return row.sequence;
      }
    } catch {
      // Ignore malformed operation JSON.
    }
  }
  return null;
}

function workspaceRootOf(db: DbConnection, thread: Thread): string | null {
  return thread.environmentId === null
    ? null
    : (getEnvironment(db, thread.environmentId)?.path ?? null);
}

export interface BuildJournalTimelineOptions {
  completedTurnDisplay: CompletedTurnDisplay;
  eventBudget: number;
  includeDiagnosticOperations: boolean;
  includeNestedRows: boolean;
  page: ThreadTimelinePageRequest;
  planCommand?: ProviderComposerCommand | null;
  providerDisplayName?: string;
  summaryOnly: boolean;
}

export function buildThreadTimelineFromJournal(
  db: DbConnection,
  thread: Thread,
  historyStore: ThreadHistoryStore,
  options: BuildJournalTimelineOptions,
  liveStreamBuffer?: LiveStreamBuffer,
): ThreadTimelineResponse {
  const { durableMaxSeq, rows: allRows } = loadMergedJournalEventRows(
    db,
    thread.id,
    historyStore,
    liveStreamBuffer,
  );
  const effectiveMaxSeq =
    allRows.length > 0 ? allRows[allRows.length - 1]!.sequence : durableMaxSeq;
  const snapshot: TimelineSnapshot =
    options.page.kind === "older"
      ? resolveTimelineSnapshot(db, thread, options.page, "journal")
      : {
          maxSeq: effectiveMaxSeq,
          status: thread.status,
          surface: "journal",
          threadId: thread.id,
          version: 1,
        };
  const contentCursor = readTimelineContentCursor(options.page);
  const contextBoundarySeq = findLatestContextClearSeq(allRows, snapshot.maxSeq);
  const epochStart = contextBoundarySeq ?? 0;

  const visibleRows = allRows.filter(
    (row) =>
      row.sequence >= epochStart &&
      row.sequence <= snapshot.maxSeq &&
      !EXCLUDED_TIMELINE_TYPES.has(row.type),
  );
  const decodedRawEvents = visibleRows.map(toMetaEvent);
  const decodedEvents = compactThreadTimelineSummaryEvents(decodedRawEvents);
  const contextWindowEvents = allRows
    .filter(
      (row) =>
        row.sequence >= epochStart &&
        row.sequence <= snapshot.maxSeq &&
        row.parentToolCallId === null &&
        (CONTEXT_USAGE_TYPES.has(row.type) ||
          (row.type === "item/completed" && row.itemKind === "contextCompaction")),
    )
    .map(toMetaEvent);

  const timeline = buildThreadTimelineFromEvents({
    acceptedClientRequestContext: {
      acceptedClientRequestEvents: [],
      rejectedClientRequestEvents: [],
    },
    contextWindowEvents,
    events: decodedEvents,
    options: {
      completedTurnDisplay: options.completedTurnDisplay,
      includeDiagnosticOperations: options.includeDiagnosticOperations,
      includeNestedRows: options.includeNestedRows,
      isLatestPage: options.page.kind === "latest",
      planCommand: options.planCommand,
      providerDisplayName: options.providerDisplayName,
      providerId: thread.providerId,
      threadName: thread.title ?? thread.titleFallback ?? "",
      threadStatus: thread.status,
      turnMessageDetail: options.includeNestedRows ? "full" : "summary",
      workspaceRoot: workspaceRootOf(db, thread),
    },
  });

  const orderedRows = orderTimelineRowsUsingContext(
    timeline.rows,
    decodedEvents,
    null,
  );
  const ownedSequenceEnd =
    options.page.kind === "older"
      ? (contentCursor?.beforeSequence ?? options.page.beforeCursor.anchorSeq)
      : snapshot.maxSeq + 1;
  const paginated = paginateTimelineRows({
    contentCursor,
    contextBoundarySeq,
    knownHasOlderSegments: null,
    maxBytes: THREAD_TIMELINE_EVENT_DATA_BYTE_LIMIT,
    maxLeaves: Math.max(1, options.eventBudget),
    ownedSequenceEnd,
    ownedSequenceStart: epochStart,
    page: options.page,
    rows: orderedRows,
  });

  const usageHistory =
    options.page.kind === "latest" && timeline.contextWindowUsage
      ? extractContextUsageHistoryAndCompactions(allRows, epochStart, snapshot.maxSeq)
      : null;
  const contextWindowUsage =
    options.page.kind === "latest" && timeline.contextWindowUsage
      ? {
          ...timeline.contextWindowUsage,
          ...(usageHistory && usageHistory.history.length > 0
            ? { history: usageHistory.history }
            : {}),
          ...(usageHistory && usageHistory.compactions > 0
            ? { compactions: usageHistory.compactions }
            : {}),
        }
      : undefined;

  return {
    activeBackgroundCommands:
      options.page.kind === "latest" ? timeline.activeBackgroundCommands : [],
    activePromptMode:
      options.page.kind === "latest" ? timeline.activePromptMode : null,
    activeThinking:
      options.page.kind === "latest" ? timeline.activeThinking : null,
    activeWorkflows:
      options.page.kind === "latest" ? timeline.activeWorkflows : [],
    completedTurnDisplay: options.completedTurnDisplay,
    contextBoundarySeq,
    contextWindowUsage,
    goal: timeline.goal,
    maxSeq: snapshot.maxSeq,
    modelFallback:
      options.page.kind === "latest" ? timeline.modelFallback : null,
    pendingTodos: timeline.pendingTodos,
    rows: options.summaryOnly ? [] : paginated.rows,
    timelinePage: {
      contentPage: paginated.contentPage,
      hasOlderRows: paginated.hasOlderRows,
      historySnapshot: timelineSnapshotKey(snapshot),
      kind: options.page.kind,
      olderCursor: bindTimelineCursor(
        paginated.olderCursor,
        snapshot,
        paginated.contentCursor,
      ),
      olderRowsSourceSeqEnd: paginated.olderRowsSourceSeqEnd,
      returnedSegmentCount: paginated.returnedSegmentCount,
      segmentLimit: options.page.segmentLimit,
    },
  };
}

export function buildThreadConversationOutlineFromJournal(
  db: DbConnection,
  thread: Thread,
  historyStore: ThreadHistoryStore,
  options: {
    completedTurnDisplay: CompletedTurnDisplay;
    providerDisplayName?: string;
  },
): ThreadConversationOutlineResponse {
  const { durableMaxSeq, rows: allRows } = loadMergedJournalEventRows(
    db,
    thread.id,
    historyStore,
  );
  const contextBoundarySeq = findLatestContextClearSeq(allRows, durableMaxSeq);
  const epochStart = contextBoundarySeq ?? 0;
  const decoded = compactThreadTimelineSummaryEvents(
    allRows
      .filter((row) => row.sequence >= epochStart && !EXCLUDED_TIMELINE_TYPES.has(row.type))
      .map(toMetaEvent),
  );
  const timeline = buildThreadTimelineFromEvents({
    acceptedClientRequestContext: {
      acceptedClientRequestEvents: [],
      rejectedClientRequestEvents: [],
    },
    contextWindowEvents: [],
    events: decoded,
    options: {
      completedTurnDisplay: options.completedTurnDisplay,
      includeDiagnosticOperations: false,
      includeNestedRows: false,
      isLatestPage: true,
      providerDisplayName: options.providerDisplayName,
      providerId: thread.providerId,
      threadName: thread.title ?? thread.titleFallback ?? "",
      threadStatus: thread.status,
      turnMessageDetail: "summary",
      workspaceRoot: workspaceRootOf(db, thread),
    },
  });
  const items: ThreadConversationOutlineItem[] = [];
  for (const row of timeline.rows) {
    if (row.kind !== "conversation") continue;
    const normalized = row.text.replace(/\s+/gu, " ").trim();
    const preview =
      normalized.length <= OUTLINE_PREVIEW_MAX_CHARS
        ? normalized
        : normalized.slice(0, OUTLINE_PREVIEW_MAX_CHARS).trimEnd();
    const imageCount = row.attachments
      ? row.attachments.webImages + row.attachments.localImages
      : 0;
    const fileCount = row.attachments?.localFiles ?? 0;
    items.push({
      attachmentSummary:
        imageCount > 0 || fileCount > 0 ? { fileCount, imageCount } : null,
      id: row.id,
      preview,
      role: row.role,
    });
  }
  return { items, maxSeq: durableMaxSeq };
}

export function buildTimelineTurnSummaryDetailsFromJournal(
  db: DbConnection,
  thread: Thread,
  historyStore: ThreadHistoryStore,
  options: {
    beforeCursor?: string;
    completedTurnDisplay: CompletedTurnDisplay;
    includeDiagnosticOperations: boolean;
    providerDisplayName?: string;
    sourceSeqEnd: number;
    sourceSeqStart: number;
    turnId: string;
  },
): TimelineTurnSummaryDetailsResponse {
  const { durableMaxSeq, rows: allRows } = loadMergedJournalEventRows(
    db,
    thread.id,
    historyStore,
  );
  const snapshot: TimelineSnapshot = {
    maxSeq: durableMaxSeq,
    status: thread.status,
    surface: "journal-turn-details",
    threadId: thread.id,
    version: 1,
  };
  const detailsPage: ThreadTimelinePageRequest =
    options.beforeCursor === undefined
      ? { kind: "latest", segmentLimit: 1 }
      : {
          beforeCursor: {
            anchorId: options.beforeCursor,
            anchorSeq: Math.max(1, options.sourceSeqStart),
          },
          kind: "older",
          segmentLimit: 1,
        };
  const contentCursor = readTimelineContentCursor(detailsPage);
  const inRange = allRows.filter(
    (row) =>
      row.sequence >= options.sourceSeqStart &&
      row.sequence <= options.sourceSeqEnd &&
      !EXCLUDED_TIMELINE_TYPES.has(row.type),
  );
  const postTurnSwitchRows = selectPostTurnSwitchRowsFromTail({
    afterSequence: options.sourceSeqEnd,
    maxSeq: snapshot.maxSeq,
    rowsAfterTurn: allRows,
    turnId: options.turnId,
    turnRows: inRange,
  });
  const projectionEvents = [...inRange, ...postTurnSwitchRows].map(toMetaEvent);
  const children = buildThreadTimelineTurnDetailsFromEvents({
    events: projectionEvents,
    options: {
      completedTurnDisplay: options.completedTurnDisplay,
      includeDiagnosticOperations: options.includeDiagnosticOperations,
      providerDisplayName: options.providerDisplayName,
      sourceSeqEnd: options.sourceSeqEnd,
      sourceSeqStart: options.sourceSeqStart,
      threadName: thread.title ?? thread.titleFallback ?? "",
      threadStatus: thread.status,
      workspaceRoot: workspaceRootOf(db, thread),
    },
  });
  if (children.kind === "missing-match") {
    throw new ApiError(
      400,
      "invalid_request",
      `Timeline turn summary details could not match range ${options.sourceSeqStart}-${options.sourceSeqEnd}`,
    );
  }
  const contents = paginateTimelineContents(
    children.rows,
    contentCursor?.beforeLeaf,
    1_500,
    THREAD_TIMELINE_EVENT_DATA_BYTE_LIMIT,
  );
  const cursor =
    contents.start === 0
      ? null
      : bindTimelineCursor(
          {
            anchorId: options.turnId,
            anchorSeq: Math.max(1, options.sourceSeqStart),
          },
          snapshot,
          { beforeLeaf: contents.start, beforeSequence: durableMaxSeq + 1 },
        );
  return {
    historySnapshot: timelineSnapshotKey(snapshot),
    olderCursor: cursor?.anchorId ?? null,
    rows: contents.rows,
  };
}

export function extractJournalContextWindowUsage(
  db: DbConnection,
  threadId: string,
  historyStore: ThreadHistoryStore,
) {
  const { durableMaxSeq, rows } = loadMergedJournalEventRows(
    db,
    threadId,
    historyStore,
  );
  const boundary = findLatestContextClearSeq(rows, durableMaxSeq) ?? 0;
  const usageEvents = rows
    .filter(
      (row) =>
        row.sequence >= boundary &&
        row.parentToolCallId === null &&
        (CONTEXT_USAGE_TYPES.has(row.type) ||
          (row.type === "item/completed" && row.itemKind === "contextCompaction")),
    )
    .map(toMetaEvent);
  const usage = extractThreadContextWindowUsage(usageEvents);
  if (!usage) return null;
  const { compactions, history } = extractContextUsageHistoryAndCompactions(
    rows,
    boundary,
    durableMaxSeq,
  );
  return {
    ...usage,
    ...(history.length > 0 ? { history } : {}),
    ...(compactions > 0 ? { compactions } : {}),
  };
}

export function listMergedThreadStoredEventRows(
  db: DbConnection,
  historyStore: ThreadHistoryStore,
  args: {
    afterSeq?: number;
    beforeSeq?: number;
    itemKinds?: readonly ThreadEventItemType[];
    limit?: number;
    order?: "asc" | "desc";
    threadId: string;
    types?: readonly ThreadEventType[];
  },
): StoredEventRow[] {
  const { rows } = loadMergedJournalEventRows(db, args.threadId, historyStore);
  const typeSet = args.types && args.types.length > 0 ? new Set(args.types) : null;
  const kindSet =
    args.itemKinds && args.itemKinds.length > 0 ? new Set(args.itemKinds) : null;
  const filtered = rows.filter((row) => {
    if (args.afterSeq !== undefined && row.sequence <= args.afterSeq) return false;
    if (args.beforeSeq !== undefined && row.sequence >= args.beforeSeq) return false;
    if (typeSet !== null && !typeSet.has(row.type)) return false;
    if (kindSet !== null && (row.itemKind === null || !kindSet.has(row.itemKind))) {
      return false;
    }
    return true;
  });
  if (args.order === "desc") {
    filtered.reverse();
  }
  return args.limit !== undefined ? filtered.slice(0, args.limit) : filtered;
}
