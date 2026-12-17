import { and, eq, inArray, isNotNull, lte, sql } from "drizzle-orm";
import {
  THREAD_TIMELINE_EXCLUDED_EVENT_TYPES,
  type ThreadEventWithMeta,
} from "@cloudroom/thread-view";
import type { ThreadEventItemType, ThreadEventType } from "@cloudroom/domain";
import {
  events,
  findTimelineWindowBudgetFloorSequence,
  getDatabaseDataVersion,
  getThreadEventRewriteGeneration,
  listStoredEventRowsInSequenceRange,
  type DbConnection,
  type StandardTimelineSegmentAnchorRow,
  type StoredEventRow,
} from "@cloudroom/db";
import type {
  ThreadTimelinePageKind,
  ThreadTimelinePageRequest,
} from "./timeline-pagination.js";

export type ThreadTimelineEventSelectionStrategy = "full" | "standard-window";

export interface TimelineEventRowSelection {
  contextOnlyInterruptionSequences: ReadonlySet<number>;
  orderingBoundarySequence: number | null;
  ownedSequenceStart: number;
  ownedSequenceEnd: number;
  knownHasOlderSegments: boolean | null;
  paginationPage: ThreadTimelinePageRequest;
  responsePageKind: ThreadTimelinePageKind;
  rows: StoredEventRow[];
  strategy: ThreadTimelineEventSelectionStrategy;
}

export interface StandardTimelineEventRowSelection {
  anchors: readonly StandardTimelineSegmentAnchorRow[];
  budgetFloorDefined: boolean;
  count: number;
  fetchedTurnIds: ReadonlySet<string>;
  selection: TimelineEventRowSelection;
}

interface TimelineBudgetFloor {
  sequence: number | undefined;
}

export interface LatestTimelineSelectionMemoArgs {
  behindHead: boolean;
  epochSequenceStart: number;
  eventBudget: number;
  excludeDiagnosticEvents: boolean;
  maxInlineOutputChars: number;
  maxSeq: number;
  page: ThreadTimelinePageRequest;
  threadId: string;
}

export interface RetainedOutputTruncation {
  originalLength: number;
  truncatedAt: number;
}

export interface MemoizedTimelinePreparedEvents {
  agentDeltaCount: number;
  compacted: boolean;
  compactedEvents: ThreadEventWithMeta[];
  completedAgentKeys: ReadonlySet<string>;
  decodedEventCount: number;
  eventDataBytes: number;
  keptFirstDeltaKeys: ReadonlySet<string>;
  truncatedOutputs: ReadonlyMap<string, RetainedOutputTruncation>;
}

export interface MemoizedTimelineContextWindowUsage {
  dataBytes: number;
  dataChars: number;
  decodedEvents: ThreadEventWithMeta[];
  history: number[] | null;
}

interface TimelineSelectionPendingAdvance {
  addedSelectionDataChars: number;
  baseMaxSeq: number;
  childlessDelegatingItemIds: ReadonlySet<string>;
  compactions: number | null;
  contextWindowUsage: MemoizedTimelineContextWindowUsage | null;
  selection: TimelineEventRowSelection;
}

export interface LatestTimelineSelectionLookup {
  appendedRows: readonly StoredEventRow[] | null;
  basePrepared: MemoizedTimelinePreparedEvents | null;
  budgetFloor: TimelineBudgetFloor | null;
  compactions: number | null;
  contextWindowUsage: MemoizedTimelineContextWindowUsage | null;
  dataVersion: number;
  generation: number;
  invalidationEpoch: number;
  pendingAdvance: TimelineSelectionPendingAdvance | null;
  selection: TimelineEventRowSelection | null;
}

interface TimelineSelectionMemoEntry {
  anchors: readonly StandardTimelineSegmentAnchorRow[];
  appendableTurnIds: ReadonlySet<string>;
  budgetFloorDefined: boolean;
  childlessDelegatingItemIds: ReadonlySet<string>;
  compactions: number | null;
  contextWindowUsage: MemoizedTimelineContextWindowUsage | null;
  count: number;
  dataChars: number;
  dataVersion: number;
  epochSequenceStart: number;
  generation: number;
  maxSeq: number;
  prepared: MemoizedTimelinePreparedEvents | null;
  retainedRows: number;
  selection: TimelineEventRowSelection;
  selectionDataChars: number;
  selectionRowCount: number;
  threadId: string;
}

interface TimelineSelectionMemo {
  dataChars: number;
  entries: Map<string, TimelineSelectionMemoEntry>;
  invalidationEpoch: number;
  retainedRows: number;
}

export const TIMELINE_SELECTION_MEMO_MAX_ENTRIES = 64;
export const TIMELINE_SELECTION_MEMO_MAX_ROWS = 100_000;
const TIMELINE_SELECTION_MEMO_MAX_DATA_CHARS = 16_000_000;
const TIMELINE_SELECTION_MEMO_MAX_APPENDED_ROWS = 512;
const TIMELINE_SELECTION_MEMO_MAX_CHILDLESS_DELEGATING_IDS = 256;
const EMPTY_STORED_EVENT_ROWS: StoredEventRow[] = [];
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

const APPENDABLE_EVENT_TYPES: ReadonlySet<ThreadEventType> = new Set([
  "item/agentMessage/delta",
  "item/reasoning/textDelta",
  "item/reasoning/summaryTextDelta",
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "item/plan/delta",
  "item/toolCall/progress",
  "item/mcpToolCall/progress",
]);

// Starts and ends of items no selection step looks up by kind (#1032, #2898):
// background tasks pull task state, planSteps and extensions feed head state.
// Root toolCall and delegation rows extend the memo only after a covering-index
// probe confirms they have no child rows at or before maxSeq.
const APPENDABLE_ITEM_KINDS: ReadonlySet<ThreadEventItemType> = new Set([
  "userMessage",
  "agentMessage",
  "reasoning",
  "plan",
  "commandExecution",
  "fileChange",
  "fileRead",
  "search",
  "webSearch",
  "webFetch",
  "imageView",
  "imageGeneration",
  "contextCompaction",
]);

const DELEGATING_ITEM_KINDS: ReadonlySet<ThreadEventItemType> = new Set([
  "toolCall",
  "delegation",
]);

const IGNORABLE_EVENT_TYPES: ReadonlySet<ThreadEventType> = new Set(
  THREAD_TIMELINE_EXCLUDED_EVENT_TYPES,
);

const selectionMemos = new WeakMap<DbConnection, TimelineSelectionMemo>();
let nextSelectionMemoEpoch = 1;

export function clearTimelineSelectionMemo(db: DbConnection): void {
  selectionMemos.delete(db);
}

export function countTimelineSelectionMemoEntries(db: DbConnection): number {
  return selectionMemos.get(db)?.entries.size ?? 0;
}

export function readTimelineSelectionMemoDataChars(db: DbConnection): number {
  return selectionMemos.get(db)?.dataChars ?? 0;
}

export function readTimelineSelectionMemoRetainedRows(
  db: DbConnection,
): number {
  return selectionMemos.get(db)?.retainedRows ?? 0;
}

export function hasTimelineSelectionMemoEntry(
  db: DbConnection,
  threadId: string,
): boolean {
  const memo = selectionMemos.get(db);
  if (memo === undefined) return false;
  for (const entry of memo.entries.values()) {
    if (entry.threadId === threadId) return true;
  }
  return false;
}

export function countAffordableAnchors(
  anchors: readonly { sequence: number }[],
  budgetFloorSequence: number | undefined,
  segmentLimit: number,
): number {
  const affordable =
    budgetFloorSequence === undefined
      ? anchors.length
      : anchors.filter((anchor) => anchor.sequence >= budgetFloorSequence)
          .length;
  return Math.max(1, Math.min(segmentLimit, affordable));
}

function getSelectionMemo(db: DbConnection): TimelineSelectionMemo {
  let memo = selectionMemos.get(db);
  if (memo === undefined) {
    memo = {
      dataChars: 0,
      entries: new Map(),
      invalidationEpoch: nextSelectionMemoEpoch++,
      retainedRows: 0,
    };
    selectionMemos.set(db, memo);
  }
  return memo;
}

export function dataCharsOfStoredEventRows(
  rows: readonly StoredEventRow[],
): number {
  let chars = 0;
  for (const row of rows) {
    chars += row.data.length;
  }
  return chars;
}

function entryDataChars(
  selectionDataChars: number,
  contextWindowUsage: MemoizedTimelineContextWindowUsage | null,
): number {
  return selectionDataChars + (contextWindowUsage?.dataChars ?? 0);
}

function entryRetainedRows(
  selection: TimelineEventRowSelection,
  prepared: MemoizedTimelinePreparedEvents | null,
  contextWindowUsage: MemoizedTimelineContextWindowUsage | null,
): number {
  const eventRows =
    prepared !== null ? prepared.compactedEvents.length : selection.rows.length;
  return eventRows + (contextWindowUsage?.decodedEvents.length ?? 0);
}

function deleteMemoEntry(memo: TimelineSelectionMemo, key: string): void {
  const entry = memo.entries.get(key);
  if (entry === undefined) return;
  memo.entries.delete(key);
  memo.dataChars -= entry.dataChars;
  memo.retainedRows -= entry.retainedRows;
}

function deleteThreadMemoEntries(
  memo: TimelineSelectionMemo,
  threadId: string,
  keep: (entry: TimelineSelectionMemoEntry) => boolean,
): void {
  for (const [key, entry] of memo.entries) {
    if (entry.threadId === threadId && !keep(entry)) {
      deleteMemoEntry(memo, key);
    }
  }
}

function storeMemoEntry(
  memo: TimelineSelectionMemo,
  key: string,
  entry: TimelineSelectionMemoEntry,
): void {
  deleteMemoEntry(memo, key);
  if (
    entry.dataChars > TIMELINE_SELECTION_MEMO_MAX_DATA_CHARS ||
    entry.retainedRows > TIMELINE_SELECTION_MEMO_MAX_ROWS
  ) {
    return;
  }
  memo.entries.set(key, entry);
  memo.dataChars += entry.dataChars;
  memo.retainedRows += entry.retainedRows;
  while (
    memo.entries.size > TIMELINE_SELECTION_MEMO_MAX_ENTRIES ||
    memo.dataChars > TIMELINE_SELECTION_MEMO_MAX_DATA_CHARS ||
    memo.retainedRows > TIMELINE_SELECTION_MEMO_MAX_ROWS
  ) {
    const oldest = memo.entries.keys().next().value;
    if (oldest === undefined) break;
    deleteMemoEntry(memo, oldest);
  }
}

function selectionMemoKey(args: LatestTimelineSelectionMemoArgs): string {
  return JSON.stringify([
    args.threadId,
    args.page.segmentLimit,
    args.eventBudget,
    args.maxInlineOutputChars,
    args.excludeDiagnosticEvents,
    args.epochSequenceStart,
  ]);
}

function isAppendableRow(
  row: StoredEventRow,
  appendableTurnIds: ReadonlySet<string>,
): boolean {
  return (
    (row.itemKind === null
      ? APPENDABLE_EVENT_TYPES.has(row.type)
      : (row.type === "item/started" || row.type === "item/completed") &&
        APPENDABLE_ITEM_KINDS.has(row.itemKind)) &&
    row.scopeKind === "turn" &&
    row.turnId !== null &&
    appendableTurnIds.has(row.turnId) &&
    row.parentToolCallId === null
  );
}

function isAppendableDelegatingRow(
  row: StoredEventRow,
  appendableTurnIds: ReadonlySet<string>,
): boolean {
  return (
    (row.type === "item/started" || row.type === "item/completed") &&
    row.itemKind !== null &&
    DELEGATING_ITEM_KINDS.has(row.itemKind) &&
    row.itemId !== null &&
    row.itemId.length > 0 &&
    row.scopeKind === "turn" &&
    row.turnId !== null &&
    appendableTurnIds.has(row.turnId) &&
    row.parentToolCallId === null
  );
}

function isIgnorableRow(row: StoredEventRow): boolean {
  return IGNORABLE_EVENT_TYPES.has(row.type) && row.parentToolCallId === null;
}

function hasChildRowsForDelegatingItems(
  db: DbConnection,
  args: { itemIds: readonly string[]; maxSeq: number; threadId: string },
): boolean {
  if (args.itemIds.length === 0) return false;
  return (
    db
      .select({ sequence: sql<number>`${events.sequence}` })
      .from(
        sql`${events} INDEXED BY events_parent_tool_call_thread_parent_sequence_idx`,
      )
      .where(
        and(
          eq(events.threadId, args.threadId),
          isNotNull(events.parentToolCallId),
          inArray(events.parentToolCallId, [...args.itemIds]),
          lte(events.sequence, args.maxSeq),
        ),
      )
      .limit(1)
      .get() !== undefined
  );
}

interface InspectedAppendedRows {
  appendable: boolean;
  appendableRows: StoredEventRow[];
  childlessDelegatingItemIds: ReadonlySet<string>;
  compactionChanged: boolean;
  contextWindowUsageChanged: boolean;
}

function inspectAppendedRows(
  db: DbConnection,
  args: LatestTimelineSelectionMemoArgs,
  entry: TimelineSelectionMemoEntry,
): InspectedAppendedRows | null {
  if (args.maxSeq === entry.maxSeq) {
    return {
      appendable: true,
      appendableRows: [],
      childlessDelegatingItemIds: entry.childlessDelegatingItemIds,
      compactionChanged: false,
      contextWindowUsageChanged: false,
    };
  }
  if (
    args.maxSeq < entry.maxSeq ||
    args.maxSeq - entry.maxSeq > TIMELINE_SELECTION_MEMO_MAX_APPENDED_ROWS
  ) {
    return null;
  }
  const appendedRows = listStoredEventRowsInSequenceRange(db, {
    afterSequence: entry.maxSeq,
    limit: TIMELINE_SELECTION_MEMO_MAX_APPENDED_ROWS + 1,
    maxInlineOutputChars: args.maxInlineOutputChars,
    threadId: args.threadId,
    throughSequence: args.maxSeq,
  });
  if (appendedRows.length > TIMELINE_SELECTION_MEMO_MAX_APPENDED_ROWS) {
    return null;
  }
  const appendableRows: StoredEventRow[] = [];
  let delegatingItemIdsToProbe: Set<string> | null = null;
  let nextChildlessDelegatingIds: Set<string> | null = null;
  let appendable = true;
  let compactionChanged = false;
  let contextWindowUsageChanged = false;
  for (const row of appendedRows) {
    if (
      row.type === "thread/compacted" ||
      (row.type === "item/completed" && row.itemKind === "contextCompaction")
    ) {
      compactionChanged = true;
    }
    if (row.type === "thread/contextWindowUsage/updated") {
      contextWindowUsageChanged = true;
    }
    // A nested turn/started can retroactively exclude usage/compaction rows for that turn via isNotNestedTurnUsageEvent.
    if (row.type === "turn/started" && row.parentToolCallId !== null) {
      compactionChanged = true;
      contextWindowUsageChanged = true;
    }
    if (!appendable) {
      continue;
    }
    if (isAppendableRow(row, entry.appendableTurnIds)) {
      appendableRows.push(row);
    } else if (isAppendableDelegatingRow(row, entry.appendableTurnIds)) {
      appendableRows.push(row);
      const itemId = row.itemId!;
      if (!entry.childlessDelegatingItemIds.has(itemId)) {
        delegatingItemIdsToProbe ??= new Set();
        delegatingItemIdsToProbe.add(itemId);
      }
      if (row.type === "item/started") {
        const current =
          nextChildlessDelegatingIds ?? entry.childlessDelegatingItemIds;
        if (
          !current.has(itemId) &&
          current.size < TIMELINE_SELECTION_MEMO_MAX_CHILDLESS_DELEGATING_IDS
        ) {
          nextChildlessDelegatingIds ??= new Set(
            entry.childlessDelegatingItemIds,
          );
          nextChildlessDelegatingIds.add(itemId);
        }
      } else if (
        (nextChildlessDelegatingIds ?? entry.childlessDelegatingItemIds).has(
          itemId,
        )
      ) {
        nextChildlessDelegatingIds ??= new Set(
          entry.childlessDelegatingItemIds,
        );
        nextChildlessDelegatingIds.delete(itemId);
      }
    } else if (!isIgnorableRow(row)) {
      appendable = false;
    }
  }
  if (
    appendable &&
    delegatingItemIdsToProbe !== null &&
    hasChildRowsForDelegatingItems(db, {
      itemIds: [...delegatingItemIdsToProbe],
      maxSeq: args.maxSeq,
      threadId: args.threadId,
    })
  ) {
    appendable = false;
  }
  return {
    appendable,
    appendableRows: appendable ? appendableRows : [],
    childlessDelegatingItemIds: appendable
      ? (nextChildlessDelegatingIds ?? entry.childlessDelegatingItemIds)
      : EMPTY_STRING_SET,
    compactionChanged,
    contextWindowUsageChanged,
  };
}

function budgetFloorCanChange(
  args: LatestTimelineSelectionMemoArgs,
  entry: TimelineSelectionMemoEntry,
): boolean {
  if (entry.budgetFloorDefined) {
    if (entry.count === 1) return false;
    const oldestIncluded = entry.anchors[entry.count - 1];
    if (
      oldestIncluded !== undefined &&
      args.maxSeq - oldestIncluded.sequence <= args.eventBudget
    ) {
      return false;
    }
    return true;
  }
  return args.maxSeq - args.epochSequenceStart + 1 > args.eventBudget;
}

function budgetFloorKeepsWindow(
  args: LatestTimelineSelectionMemoArgs,
  entry: TimelineSelectionMemoEntry,
  budgetFloor: TimelineBudgetFloor,
): boolean {
  return (
    (budgetFloor.sequence !== undefined) === entry.budgetFloorDefined &&
    countAffordableAnchors(
      entry.anchors,
      budgetFloor.sequence,
      args.page.segmentLimit,
    ) === entry.count
  );
}

export function forgetLatestTimelineSelections(
  db: DbConnection,
  threadId: string,
): void {
  const memo = selectionMemos.get(db);
  if (memo === undefined) return;
  memo.invalidationEpoch = nextSelectionMemoEpoch++;
  deleteThreadMemoEntries(memo, threadId, () => false);
}

export function lookupLatestTimelineSelection(
  db: DbConnection,
  args: LatestTimelineSelectionMemoArgs,
): LatestTimelineSelectionLookup {
  const generation = getThreadEventRewriteGeneration(args.threadId);
  const dataVersion = getDatabaseDataVersion(db);
  const memo = getSelectionMemo(db);
  const invalidationEpoch = memo.invalidationEpoch;
  const miss: LatestTimelineSelectionLookup = {
    appendedRows: null,
    basePrepared: null,
    budgetFloor: null,
    compactions: null,
    contextWindowUsage: null,
    dataVersion,
    generation,
    invalidationEpoch,
    pendingAdvance: null,
    selection: null,
  };
  const key = selectionMemoKey(args);
  const entry = memo.entries.get(key);
  if (
    args.behindHead ||
    entry === undefined ||
    entry.generation !== generation ||
    entry.dataVersion !== dataVersion
  ) {
    return miss;
  }
  const inspected = inspectAppendedRows(db, args, entry);
  if (inspected === null) {
    return miss;
  }
  if (
    selectionMemos.get(db) !== memo ||
    memo.invalidationEpoch !== invalidationEpoch
  ) {
    return miss;
  }
  const compactions = inspected.compactionChanged ? null : entry.compactions;
  const contextWindowUsage = inspected.contextWindowUsageChanged
    ? null
    : entry.contextWindowUsage;
  if (!inspected.appendable) {
    return { ...miss, compactions, contextWindowUsage };
  }
  const needsBudgetFloorCheck =
    inspected.appendableRows.length > 0 && budgetFloorCanChange(args, entry);
  let budgetFloor: TimelineBudgetFloor | null = null;
  if (needsBudgetFloorCheck) {
    budgetFloor = {
      sequence: findTimelineWindowBudgetFloorSequence(db, {
        threadId: args.threadId,
        sequenceStart: args.epochSequenceStart,
        beforeSequence: args.maxSeq + 1,
        eventBudget: args.eventBudget,
        excludedTypes: THREAD_TIMELINE_EXCLUDED_EVENT_TYPES,
        excludeDiagnosticEvents: args.excludeDiagnosticEvents,
      }),
    };
    if (
      selectionMemos.get(db) !== memo ||
      memo.invalidationEpoch !== invalidationEpoch
    ) {
      return miss;
    }
    if (!budgetFloorKeepsWindow(args, entry, budgetFloor)) {
      return { ...miss, budgetFloor, compactions, contextWindowUsage };
    }
  }
  if (args.maxSeq === entry.maxSeq) {
    memo.entries.delete(key);
    memo.entries.set(key, entry);
    return {
      ...miss,
      appendedRows: [],
      basePrepared: entry.prepared,
      compactions,
      contextWindowUsage,
      selection: entry.selection,
    };
  }
  const hasAppendedRows = inspected.appendableRows.length > 0;
  if (hasAppendedRows && entry.prepared !== null) {
    const selection: TimelineEventRowSelection = {
      ...entry.selection,
      ownedSequenceEnd: args.maxSeq + 1,
      paginationPage: args.page,
      rows: EMPTY_STORED_EVENT_ROWS,
    };
    return {
      ...miss,
      appendedRows: inspected.appendableRows,
      basePrepared: entry.prepared,
      budgetFloor,
      compactions,
      contextWindowUsage,
      pendingAdvance: {
        addedSelectionDataChars: dataCharsOfStoredEventRows(
          inspected.appendableRows,
        ),
        baseMaxSeq: entry.maxSeq,
        childlessDelegatingItemIds: inspected.childlessDelegatingItemIds,
        compactions,
        contextWindowUsage,
        selection,
      },
      selection,
    };
  }
  const selection: TimelineEventRowSelection = {
    ...entry.selection,
    ownedSequenceEnd: args.maxSeq + 1,
    paginationPage: args.page,
    rows: hasAppendedRows
      ? entry.selection.rows.concat(inspected.appendableRows)
      : entry.selection.rows,
  };
  const nextSelectionDataChars =
    entry.selectionDataChars +
    (hasAppendedRows
      ? dataCharsOfStoredEventRows(inspected.appendableRows)
      : 0);
  const nextPrepared = hasAppendedRows ? null : entry.prepared;
  storeMemoEntry(memo, key, {
    ...entry,
    childlessDelegatingItemIds: inspected.childlessDelegatingItemIds,
    compactions,
    contextWindowUsage,
    dataChars: entryDataChars(nextSelectionDataChars, contextWindowUsage),
    maxSeq: args.maxSeq,
    prepared: nextPrepared,
    retainedRows: entryRetainedRows(
      selection,
      nextPrepared,
      contextWindowUsage,
    ),
    selection,
    selectionDataChars: nextSelectionDataChars,
    selectionRowCount:
      entry.selectionRowCount + inspected.appendableRows.length,
  });
  return {
    ...miss,
    appendedRows: inspected.appendableRows,
    basePrepared: entry.prepared,
    budgetFloor,
    compactions,
    contextWindowUsage,
    selection,
  };
}

export function rememberLatestTimelinePreparedEvents(
  db: DbConnection,
  args: LatestTimelineSelectionMemoArgs,
  lookup: LatestTimelineSelectionLookup,
  prepared: MemoizedTimelinePreparedEvents,
): void {
  if (args.behindHead) return;
  const memo = selectionMemos.get(db);
  if (
    memo === undefined ||
    memo.invalidationEpoch !== lookup.invalidationEpoch
  ) {
    return;
  }
  const key = selectionMemoKey(args);
  const entry = memo.entries.get(key);
  if (
    entry === undefined ||
    entry.generation !== lookup.generation ||
    entry.dataVersion !== lookup.dataVersion
  ) {
    return;
  }
  const pending = lookup.pendingAdvance;
  if (pending !== null) {
    const addedRows = lookup.appendedRows?.length ?? 0;
    if (
      entry.maxSeq !== pending.baseMaxSeq ||
      entry.selectionRowCount + addedRows !== prepared.decodedEventCount
    ) {
      return;
    }
    const nextSelectionDataChars =
      entry.selectionDataChars + pending.addedSelectionDataChars;
    storeMemoEntry(memo, key, {
      ...entry,
      childlessDelegatingItemIds: pending.childlessDelegatingItemIds,
      compactions: pending.compactions,
      contextWindowUsage: pending.contextWindowUsage,
      dataChars: entryDataChars(
        nextSelectionDataChars,
        pending.contextWindowUsage,
      ),
      maxSeq: args.maxSeq,
      prepared,
      retainedRows: entryRetainedRows(
        pending.selection,
        prepared,
        pending.contextWindowUsage,
      ),
      selection: pending.selection,
      selectionDataChars: nextSelectionDataChars,
      selectionRowCount: prepared.decodedEventCount,
    });
    return;
  }
  if (
    entry.maxSeq !== args.maxSeq ||
    entry.selectionRowCount !== prepared.decodedEventCount
  ) {
    return;
  }
  const selectionWithoutRows: TimelineEventRowSelection =
    entry.selection.rows.length === 0
      ? entry.selection
      : { ...entry.selection, rows: EMPTY_STORED_EVENT_ROWS };
  storeMemoEntry(memo, key, {
    ...entry,
    prepared,
    retainedRows: entryRetainedRows(
      selectionWithoutRows,
      prepared,
      entry.contextWindowUsage,
    ),
    selection: selectionWithoutRows,
  });
}

export function rememberLatestTimelineContextWindow(
  db: DbConnection,
  args: LatestTimelineSelectionMemoArgs,
  lookup: LatestTimelineSelectionLookup,
  value: {
    compactions: number | null;
    contextWindowUsage: MemoizedTimelineContextWindowUsage;
  },
): void {
  if (args.behindHead) return;
  const memo = selectionMemos.get(db);
  if (
    memo === undefined ||
    memo.invalidationEpoch !== lookup.invalidationEpoch
  ) {
    return;
  }
  const key = selectionMemoKey(args);
  const entry = memo.entries.get(key);
  if (
    entry === undefined ||
    entry.maxSeq !== args.maxSeq ||
    entry.generation !== lookup.generation ||
    entry.dataVersion !== lookup.dataVersion
  ) {
    return;
  }
  storeMemoEntry(memo, key, {
    ...entry,
    compactions: value.compactions,
    contextWindowUsage: value.contextWindowUsage,
    dataChars: entryDataChars(
      entry.selectionDataChars,
      value.contextWindowUsage,
    ),
    retainedRows: entryRetainedRows(
      entry.selection,
      entry.prepared,
      value.contextWindowUsage,
    ),
  });
}

export function rememberLatestTimelineSelection(
  db: DbConnection,
  args: LatestTimelineSelectionMemoArgs,
  lookup: LatestTimelineSelectionLookup,
  result: StandardTimelineEventRowSelection,
  prepared: MemoizedTimelinePreparedEvents | null = null,
): void {
  const memo = selectionMemos.get(db);
  if (
    memo === undefined ||
    memo.invalidationEpoch !== lookup.invalidationEpoch
  ) {
    return;
  }
  // After an external write, the next refresh can check appends against
  // this freshly read prefix. Leave the thread's current selections alone.
  if (args.behindHead) {
    for (const entry of memo.entries.values()) {
      if (
        entry.threadId === args.threadId &&
        entry.dataVersion === lookup.dataVersion &&
        entry.generation === lookup.generation
      ) {
        return;
      }
    }
  }
  deleteThreadMemoEntries(
    memo,
    args.threadId,
    (entry) => entry.epochSequenceStart === args.epochSequenceStart,
  );
  const compactions = args.behindHead ? null : lookup.compactions;
  const contextWindowUsage = args.behindHead ? null : lookup.contextWindowUsage;
  const storedPrepared = args.behindHead ? null : prepared;
  const selectionDataChars = dataCharsOfStoredEventRows(result.selection.rows);
  const storedSelection: TimelineEventRowSelection =
    storedPrepared !== null && result.selection.rows.length > 0
      ? { ...result.selection, rows: EMPTY_STORED_EVENT_ROWS }
      : result.selection;
  storeMemoEntry(memo, selectionMemoKey(args), {
    anchors: result.anchors,
    appendableTurnIds: result.fetchedTurnIds,
    budgetFloorDefined: result.budgetFloorDefined,
    childlessDelegatingItemIds: EMPTY_STRING_SET,
    compactions,
    contextWindowUsage,
    count: result.count,
    dataChars: entryDataChars(selectionDataChars, contextWindowUsage),
    dataVersion: lookup.dataVersion,
    epochSequenceStart: args.epochSequenceStart,
    generation: lookup.generation,
    maxSeq: args.maxSeq,
    prepared: storedPrepared,
    retainedRows: entryRetainedRows(
      storedSelection,
      storedPrepared,
      contextWindowUsage,
    ),
    selection: storedSelection,
    selectionDataChars,
    selectionRowCount: result.selection.rows.length,
    threadId: args.threadId,
  });
}
