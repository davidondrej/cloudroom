import {
  getEnvironment,
  listStoredEventRows,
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
  timelineSnapshotKey,
  type TimelineSnapshot,
} from "./timeline-snapshot.js";
import {
  THREAD_TIMELINE_EVENT_DATA_BYTE_LIMIT,
  toThreadEventWithMeta,
} from "./timeline.js";

const EXCLUDED_TIMELINE_TYPES = new Set<string>(THREAD_TIMELINE_EXCLUDED_EVENT_TYPES);
const CONTEXT_USAGE_TYPES = new Set<ThreadEventType>([
  "thread/tokenUsage/updated",
  "thread/compacted",
]);
const OUTLINE_PREVIEW_MAX_CHARS = 200;

function toMetaEvent(row: StoredEventRow): ThreadEventWithMeta {
  return toThreadEventWithMeta(row);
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
  const snapshot: TimelineSnapshot = {
    maxSeq: effectiveMaxSeq,
    status: thread.status,
    surface: "journal",
    threadId: thread.id,
    version: 1,
  };
  const contentCursor = readTimelineContentCursor(options.page);
  const contextBoundarySeq = findLatestContextClearSeq(allRows, effectiveMaxSeq);
  const epochStart = contextBoundarySeq ?? 0;

  const visibleRows = allRows.filter(
    (row) =>
      row.sequence >= epochStart &&
      row.sequence <= effectiveMaxSeq &&
      !EXCLUDED_TIMELINE_TYPES.has(row.type),
  );
  const decodedRawEvents = visibleRows.map(toMetaEvent);
  const decodedEvents = compactThreadTimelineSummaryEvents(decodedRawEvents);
  const contextWindowEvents = allRows
    .filter(
      (row) =>
        row.sequence >= epochStart &&
        row.sequence <= effectiveMaxSeq &&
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
  const paginated = paginateTimelineRows({
    contentCursor,
    contextBoundarySeq,
    knownHasOlderSegments: false,
    maxBytes: THREAD_TIMELINE_EVENT_DATA_BYTE_LIMIT,
    maxLeaves: Math.max(1, options.eventBudget),
    ownedSequenceEnd: effectiveMaxSeq,
    ownedSequenceStart: epochStart,
    page: options.page,
    rows: orderedRows,
  });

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
    contextWindowUsage:
      options.page.kind === "latest"
        ? (timeline.contextWindowUsage ?? undefined)
        : undefined,
    goal: timeline.goal,
    maxSeq: durableMaxSeq,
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
  const projectionEvents = inRange.map(toMetaEvent);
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
        (CONTEXT_USAGE_TYPES.has(row.type) ||
          (row.type === "item/completed" && row.itemKind === "contextCompaction")),
    )
    .map(toMetaEvent);
  return extractThreadContextWindowUsage(usageEvents);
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
