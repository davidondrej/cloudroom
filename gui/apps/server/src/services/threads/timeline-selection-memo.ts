import { and, eq, gte, inArray, isNotNull, lte, sql } from "drizzle-orm";
import {
  THREAD_TIMELINE_EXCLUDED_EVENT_TYPES,
  type ThreadEventWithMeta,
} from "@cloudroom/thread-view";
import type {
  ThreadEvent,
  ThreadEventItemType,
  ThreadEventType,
} from "@cloudroom/domain";
import type { TimelineRow } from "@cloudroom/server-contract";
import {
  events,
  findTimelineWindowBudgetFloorSequence,
  getDatabaseDataVersion,
  getThreadEventRewriteGeneration,
  hasParentedTimelineBoundaryRequest,
  listStoredEventRowsInSequenceRange,
  RETAINED_EVENT_OUTPUT_TARGETS,
  type DbConnection,
  type StandardTimelineSegmentAnchorRow,
  type StoredEventRow,
} from "@cloudroom/db";
import { getTimelineGroupingContext } from "./timeline-context-order.js";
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
  coveredDelegatingItemIds: ReadonlySet<string>;
  compactions: number | null;
  contextWindowUsage: MemoizedTimelineContextWindowUsage | null;
  selection: TimelineEventRowSelection;
}

/** The rows a build paginated and the page it returned. */
export interface TimelineMemoPage {
  allRows: readonly TimelineRow[];
  rows: readonly TimelineRow[];
}

export interface LatestTimelineSelectionLookup {
  appendedRows: readonly StoredEventRow[] | null;
  basePrepared: MemoizedTimelinePreparedEvents | null;
  baseReleasedItemIds: ReadonlySet<string> | null;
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
  /** toolCall and delegation items whose rows and child rows are all in the selection. */
  coveredDelegatingItemIds: ReadonlySet<string>;
  compactions: number | null;
  contextWindowUsage: MemoizedTimelineContextWindowUsage | null;
  count: number;
  dataChars: number;
  dataVersion: number;
  epochSequenceStart: number;
  generation: number;
  maxSeq: number;
  prepared: MemoizedTimelinePreparedEvents | null;
  /** Items whose output text this entry let go of; their rows show it (#2898). */
  releasedItemIds: ReadonlySet<string> | null;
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
/**
 * Full-size entries the memo holds at once, so two long running turns, or one
 * at two page sizes, don't evict each other on every refresh (#2898).
 */
const TIMELINE_SELECTION_MEMO_FULL_ENTRIES = 2;
/** One entry's cap; the memo's is TIMELINE_SELECTION_MEMO_FULL_ENTRIES times it. */
let maxDataChars = TIMELINE_SELECTION_MEMO_MAX_DATA_CHARS;
const TIMELINE_SELECTION_MEMO_MAX_APPENDED_ROWS = 512;
const TIMELINE_SELECTION_MEMO_MAX_COVERED_DELEGATING_IDS = 256;
/** Leaves before the page whose output an oversized entry keeps (#2898). */
const TIMELINE_SELECTION_MEMO_KEPT_LEAVES = 16;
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
// toolCall and delegation rows extend the memo only after a covering-index
// probe confirms they have no child rows the selection lacks. A child row
// extends it when its parent's rows are in the selection's turns, as a cold
// build reads them (a running subagent, #2898).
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

// Notices a cold build selects like any thread or turn row (#2898): no selection
// step reads them, a rejection only settles its request, and a new interruption
// is on the page. Left out: operations (anchors), plans and goals (head state),
// unhandled rows (diagnostic).
const PLAIN_EVENT_TYPES: ReadonlySet<ThreadEventType> = new Set([
  "provider/rateLimits/updated",
  "provider/warning",
  "provider/modelFallback",
  "provider/error",
  "system/error",
  "thread/name/updated",
  "system/interaction/lifecycle",
  "system/permissionGrant/lifecycle",
  "system/userQuestion/lifecycle",
  "client/turn/rejected",
  "system/thread/interrupted",
]);

const selectionMemos = new WeakMap<DbConnection, TimelineSelectionMemo>();
let nextSelectionMemoEpoch = 1;

export function setTimelineSelectionMemoMaxDataCharsForTesting(
  chars: number | null,
): void {
  maxDataChars = chars ?? TIMELINE_SELECTION_MEMO_MAX_DATA_CHARS;
}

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

const OUTPUT_PATH_BY_ITEM_KIND: ReadonlyMap<string, string> = new Map(
  RETAINED_EVENT_OUTPUT_TARGETS.map((target) => [
    target.itemKind,
    target.outputPath,
  ]),
);

/** The event without its output text, if it holds some and is not kept. */
function releaseEventOutput(
  event: ThreadEvent,
  keptItemIds: ReadonlySet<string>,
): { event: ThreadEvent; itemId: string } | null {
  if (
    event.type === "item/commandExecution/outputDelta" ||
    event.type === "item/fileChange/outputDelta"
  ) {
    return keptItemIds.has(event.itemId) || event.delta.length === 0
      ? null
      : { event: { ...event, delta: "" }, itemId: event.itemId };
  }
  if (event.type !== "item/started" && event.type !== "item/completed") {
    return null;
  }
  const item = event.item;
  if (keptItemIds.has(item.id)) return null;
  if (item.type === "fileChange") {
    if (!item.changes.some((change) => change.diff)) return null;
    const changes = item.changes.map((change) =>
      change.diff ? { ...change, diff: "" } : change,
    );
    return { event: { ...event, item: { ...item, changes } }, itemId: item.id };
  }
  const path = OUTPUT_PATH_BY_ITEM_KIND.get(item.type);
  // Results can be text, objects or arrays (ACP `{stdout, exitCode}`).
  const output =
    path === undefined ? undefined : (item as Record<string, unknown>)[path];
  return output === undefined || output === null || output === ""
    ? null
    : {
        event: { ...event, item: { ...item, [path!]: "" } } as ThreadEvent,
        itemId: item.id,
      };
}

/** Characters in a decoded value's strings: what it holds once parsed. */
function decodedChars(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (typeof value !== "object" || value === null) return 0;
  let chars = 0;
  if (Array.isArray(value)) {
    for (const element of value) chars += decodedChars(element);
  } else {
    for (const key in value) {
      chars += decodedChars((value as Record<string, unknown>)[key]);
    }
  }
  return chars;
}

/** The rows pagination counts as leaves under this row, as it nests them. */
function nestedRows(row: TimelineRow): readonly TimelineRow[] | null {
  if (row.kind === "turn" && row.children?.length) return row.children;
  if (
    row.kind === "work" &&
    row.workKind === "delegation" &&
    row.childRows.length > 0
  ) {
    return row.childRows;
  }
  return null;
}

function visitRows(
  rows: readonly TimelineRow[],
  visit: (row: TimelineRow) => void,
): void {
  for (const row of rows) {
    visit(row);
    const nested = nestedRows(row);
    if (nested !== null) visitRows(nested, visit);
  }
}

/** The fold keeps a call's output on rows whose `callId` is the call's item id. */
function mayHoldReleasedOutput(
  row: TimelineRow,
  releasedItemIds: ReadonlySet<string>,
): boolean {
  return (
    row.kind === "work" && "callId" in row && releasedItemIds.has(row.callId)
  );
}

/**
 * The rows a page build sized: the page's rows, then up to `leavesBefore`
 * leaves before it with their wrappers. Pagination sizes the first leaf
 * before the page to decide where the page starts. Null when the page's first
 * leaf is not one of `allRows`' own row objects.
 */
function pageAndLeavesBefore(
  page: TimelineMemoPage,
  leavesBefore: number,
): TimelineRow[] | null {
  const rows: TimelineRow[] = [];
  visitRows(page.rows, (row) => rows.push(row));
  let firstLeaf = page.rows[0];
  for (
    let nested = firstLeaf && nestedRows(firstLeaf);
    nested;
    nested = nestedRows(firstLeaf!)
  ) {
    firstLeaf = nested[0];
  }
  if (firstLeaf === undefined) return rows;
  const path: TimelineRow[] = [];
  const before: TimelineRow[][] = [];
  let found = false;
  const walk = (items: readonly TimelineRow[]): void => {
    for (const row of items) {
      if (found) return;
      const nested = nestedRows(row);
      if (nested !== null) {
        path.push(row);
        walk(nested);
        path.pop();
      } else if (row === firstLeaf) {
        found = true;
      } else {
        before.push([...path, row]);
        if (before.length > leavesBefore) before.shift();
      }
    }
  };
  walk(page.allRows);
  if (!found) return null;
  for (const leafPath of before) rows.push(...leafPath);
  return rows;
}

/** A page built on released outputs equals a cold one when what it sized kept its output. */
export function pageAvoidsReleasedOutputs(
  page: TimelineMemoPage,
  releasedItemIds: ReadonlySet<string> | null,
): boolean {
  if (releasedItemIds === null) return true;
  const sized = pageAndLeavesBefore(page, 1);
  return (
    sized !== null &&
    !sized.some((row) => mayHoldReleasedOutput(row, releasedItemIds))
  );
}

/**
 * An entry over its cap, or over the memo's room, keeps the output of the
 * items on the page and a few leaves before it, so a page that drifts a little
 * older stays warm. Other output is display-only text of rows off the page, so
 * it is let go. The rest is then charged by what it holds once decoded, not by
 * its stored JSON.
 */
function releaseOffPageOutputs(
  entry: TimelineSelectionMemoEntry,
  page: TimelineMemoPage,
): TimelineSelectionMemoEntry {
  if (entry.prepared === null) return entry;
  const kept = pageAndLeavesBefore(page, TIMELINE_SELECTION_MEMO_KEPT_LEAVES);
  if (kept === null) return entry;
  const keptItemIds = new Set<string>();
  for (const row of kept) {
    if (row.kind === "work" && "callId" in row) keptItemIds.add(row.callId);
  }
  const events = entry.prepared.compactedEvents;
  let compactedEvents: ThreadEventWithMeta[] | null = null;
  let releasedItemIds: Set<string> | null = null;
  let selectionDataChars = 0;
  for (let index = 0; index < events.length; index += 1) {
    let current = events[index]!;
    const released = releaseEventOutput(current.event, keptItemIds);
    if (released !== null) {
      compactedEvents ??= events.slice(0, index);
      releasedItemIds ??= new Set(entry.releasedItemIds);
      releasedItemIds.add(released.itemId);
      current = { ...current, event: released.event };
      compactedEvents.push(current);
    } else if (compactedEvents !== null) {
      compactedEvents.push(current);
    }
    selectionDataChars += decodedChars(current.event);
  }
  return {
    ...entry,
    dataChars: entryDataChars(selectionDataChars, entry.contextWindowUsage),
    prepared:
      compactedEvents === null
        ? entry.prepared
        : { ...entry.prepared, compactedEvents },
    releasedItemIds: releasedItemIds ?? entry.releasedItemIds,
    selectionDataChars,
  };
}

function storeMemoEntry(
  memo: TimelineSelectionMemo,
  key: string,
  candidate: TimelineSelectionMemoEntry,
  page?: TimelineMemoPage,
): void {
  deleteMemoEntry(memo, key);
  const maxMemoDataChars = maxDataChars * TIMELINE_SELECTION_MEMO_FULL_ENTRIES;
  const overCap = candidate.dataChars > maxDataChars;
  let entry = candidate;
  if (
    page !== undefined &&
    (overCap || memo.dataChars + candidate.dataChars > maxMemoDataChars)
  ) {
    // An entry the memo has no room for lets go only if that makes room. Its
    // decoded charge can exceed its stored one, so a release may free too
    // little or push it over its cap; it then stays whole and others go.
    const released = releaseOffPageOutputs(candidate, page);
    if (overCap || memo.dataChars + released.dataChars <= maxMemoDataChars) {
      entry = released;
    }
  }
  if (
    entry.dataChars > maxDataChars ||
    entry.retainedRows > TIMELINE_SELECTION_MEMO_MAX_ROWS
  ) {
    return;
  }
  memo.entries.set(key, entry);
  memo.dataChars += entry.dataChars;
  memo.retainedRows += entry.retainedRows;
  while (
    memo.entries.size > TIMELINE_SELECTION_MEMO_MAX_ENTRIES ||
    memo.dataChars > maxMemoDataChars ||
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
  // The cold build reads every root thread row in its window (#2898).
  if (PLAIN_EVENT_TYPES.has(row.type) && row.turnId === null) {
    return row.parentToolCallId === null;
  }
  return (
    (PLAIN_EVENT_TYPES.has(row.type) ||
      (row.itemKind === null
        ? APPENDABLE_EVENT_TYPES.has(row.type)
        : (row.type === "item/started" || row.type === "item/completed") &&
          APPENDABLE_ITEM_KINDS.has(row.itemKind))) &&
    row.scopeKind === "turn" &&
    row.turnId !== null &&
    appendableTurnIds.has(row.turnId)
  );
}

/** The id of a steer or notice sent to a running turn. It names the turn, so it is never an anchor. */
function readSteerRequestId(row: StoredEventRow): string | null {
  if (
    row.type !== "client/turn/requested" ||
    row.turnId !== null ||
    row.parentToolCallId !== null
  ) {
    return null;
  }
  const data = JSON.parse(row.data) as {
    requestId?: unknown;
    target?: { expectedTurnId?: unknown; kind?: unknown };
  };
  return (data.target?.kind === "steer" || data.target?.kind === "auto") &&
    data.target.expectedTurnId != null &&
    typeof data.requestId === "string"
    ? data.requestId
    : null;
}

/** The request a selected turn accepted; null for any other row. */
function readAcceptedRequestId(
  row: StoredEventRow,
  appendableTurnIds: ReadonlySet<string>,
): string | null {
  if (
    row.type !== "turn/input/accepted" ||
    row.parentToolCallId !== null ||
    row.scopeKind !== "turn" ||
    row.turnId === null ||
    !appendableTurnIds.has(row.turnId)
  ) {
    return null;
  }
  const { clientRequestId } = JSON.parse(row.data) as {
    clientRequestId?: unknown;
  };
  return typeof clientRequestId === "string" ? clientRequestId : null;
}

/**
 * Steers match a cold build when the boundary the cold build computes is the
 * entry's, every request's accepted turn is selected, and each accepted request
 * is in the thread window, so the cold build doesn't fetch it by key.
 */
function steersMatchColdBuild(
  db: DbConnection,
  args: LatestTimelineSelectionMemoArgs,
  entry: TimelineSelectionMemoEntry,
  steers: { accepted: ReadonlySet<string>; requested: ReadonlySet<string> },
): boolean {
  const context = getTimelineGroupingContext(db, {
    dataVersion: entry.dataVersion,
    maxSeq: args.maxSeq,
    sequenceStart: args.epochSequenceStart,
    threadId: args.threadId,
  });
  if (
    context.orderingBoundarySequence !==
    entry.selection.orderingBoundarySequence
  ) {
    return false;
  }
  for (const requestId of steers.requested) {
    const turnId = context.acceptedTurnIds.get(requestId);
    if (turnId !== undefined && !entry.appendableTurnIds.has(turnId)) {
      return false;
    }
  }
  const unseen = [...steers.accepted].filter(
    (requestId) => !steers.requested.has(requestId),
  );
  if (unseen.length === 0) return true;
  // The entry holds every request in its window: compaction and released
  // output keep them. One fetched by key from before the window doesn't count.
  const start = entry.selection.ownedSequenceStart;
  const windowed = new Set<string>();
  if (entry.prepared !== null) {
    for (const { event, meta } of entry.prepared.compactedEvents) {
      if (event.type === "client/turn/requested" && meta.seq >= start) {
        windowed.add(event.requestId);
      }
    }
  } else {
    for (const row of entry.selection.rows) {
      if (row.type === "client/turn/requested" && row.sequence >= start) {
        const { requestId } = JSON.parse(row.data) as { requestId?: unknown };
        if (typeof requestId === "string") windowed.add(requestId);
      }
    }
  }
  return unseen.every((requestId) => windowed.has(requestId));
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
    appendableTurnIds.has(row.turnId)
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

/**
 * A child row matches a cold build when its parent's rows are in the selection's
 * turns, and stretching a root parent's span can't take in a request that
 * moves the ordering boundary (getFirstParentedTimelineBoundarySequence).
 */
function childRowsMatchColdBuild(
  db: DbConnection,
  args: LatestTimelineSelectionMemoArgs,
  entry: TimelineSelectionMemoEntry,
  parentIds: ReadonlySet<string>,
): boolean {
  const rows = db
    .select({
      itemId: sql<string>`${events.itemId}`,
      parentToolCallId: sql<string | null>`${events.parentToolCallId}`,
      sequence: sql<number>`${events.sequence}`,
      turnId: sql<string | null>`${events.turnId}`,
    })
    .from(sql`${events} INDEXED BY events_delegating_item_lookup_idx`)
    .where(
      and(
        eq(events.threadId, args.threadId),
        inArray(events.itemId, [...parentIds]),
        sql`${events.itemKind} IN ('toolCall', 'delegation')`,
        gte(events.sequence, args.epochSequenceStart),
        lte(events.sequence, args.maxSeq),
      ),
    )
    .all();
  const selected = new Set<string>();
  let rootStart = Infinity;
  for (const row of rows) {
    if (row.turnId !== null && entry.appendableTurnIds.has(row.turnId)) {
      selected.add(row.itemId);
    }
    if (row.parentToolCallId === null) {
      rootStart = Math.min(rootStart, row.sequence);
    }
  }
  if (selected.size < parentIds.size) return false;
  // Requests after entry.maxSeq are in this batch, which then fails. One at or
  // after the current boundary can't lower it. Anchors don't record who sent a
  // request, so this reads the few requests in range.
  return !hasParentedTimelineBoundaryRequest(db, {
    afterSequence: rootStart,
    beforeSequence: Math.min(
      entry.maxSeq + 1,
      entry.selection.orderingBoundarySequence ?? Infinity,
    ),
    threadId: args.threadId,
  });
}

interface InspectedAppendedRows {
  appendable: boolean;
  appendableRows: StoredEventRow[];
  coveredDelegatingItemIds: ReadonlySet<string>;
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
      coveredDelegatingItemIds: entry.coveredDelegatingItemIds,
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
  let parentIdsToProbe: Set<string> | null = null;
  let nextCoveredDelegatingIds: Set<string> | null = null;
  let appendable = true;
  let compactionChanged = false;
  let contextWindowUsageChanged = false;
  let steers: { accepted: Set<string>; requested: Set<string> } | null = null;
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
    const parentId = row.parentToolCallId;
    if (
      parentId !== null &&
      !(nextCoveredDelegatingIds ?? entry.coveredDelegatingItemIds).has(
        parentId,
      ) &&
      (isAppendableRow(row, entry.appendableTurnIds) ||
        isAppendableDelegatingRow(row, entry.appendableTurnIds) ||
        IGNORABLE_EVENT_TYPES.has(row.type))
    ) {
      parentIdsToProbe ??= new Set();
      parentIdsToProbe.add(parentId);
      // Covered from here on if the probe passes; a later completion uncovers it.
      const current =
        nextCoveredDelegatingIds ?? entry.coveredDelegatingItemIds;
      if (current.size < TIMELINE_SELECTION_MEMO_MAX_COVERED_DELEGATING_IDS) {
        nextCoveredDelegatingIds ??= new Set(entry.coveredDelegatingItemIds);
        nextCoveredDelegatingIds.add(parentId);
      }
    }
    if (parentId !== null && IGNORABLE_EVENT_TYPES.has(row.type)) {
      continue;
    }
    if (isAppendableRow(row, entry.appendableTurnIds)) {
      appendableRows.push(row);
    } else if (isAppendableDelegatingRow(row, entry.appendableTurnIds)) {
      appendableRows.push(row);
      const itemId = row.itemId!;
      if (!entry.coveredDelegatingItemIds.has(itemId)) {
        delegatingItemIdsToProbe ??= new Set();
        delegatingItemIdsToProbe.add(itemId);
      }
      if (row.type === "item/started") {
        const current =
          nextCoveredDelegatingIds ?? entry.coveredDelegatingItemIds;
        if (
          !current.has(itemId) &&
          current.size < TIMELINE_SELECTION_MEMO_MAX_COVERED_DELEGATING_IDS
        ) {
          nextCoveredDelegatingIds ??= new Set(entry.coveredDelegatingItemIds);
          nextCoveredDelegatingIds.add(itemId);
        }
      } else if (
        (nextCoveredDelegatingIds ?? entry.coveredDelegatingItemIds).has(itemId)
      ) {
        nextCoveredDelegatingIds ??= new Set(entry.coveredDelegatingItemIds);
        nextCoveredDelegatingIds.delete(itemId);
      }
    } else {
      const requested = readSteerRequestId(row);
      const accepted =
        requested === null
          ? readAcceptedRequestId(row, entry.appendableTurnIds)
          : null;
      if (requested !== null || accepted !== null) {
        steers ??= { accepted: new Set(), requested: new Set() };
        if (requested !== null) steers.requested.add(requested);
        if (accepted !== null) steers.accepted.add(accepted);
        appendableRows.push(row);
      } else if (!isIgnorableRow(row)) {
        appendable = false;
      }
    }
  }
  // Child rows after entry.maxSeq are in this batch: appended above, or the batch fails.
  if (
    appendable &&
    delegatingItemIdsToProbe !== null &&
    hasChildRowsForDelegatingItems(db, {
      itemIds: [...delegatingItemIdsToProbe],
      maxSeq: entry.maxSeq,
      threadId: args.threadId,
    })
  ) {
    appendable = false;
  }
  if (
    appendable &&
    parentIdsToProbe !== null &&
    !childRowsMatchColdBuild(db, args, entry, parentIdsToProbe)
  ) {
    appendable = false;
  }
  if (
    appendable &&
    steers !== null &&
    !steersMatchColdBuild(db, args, entry, steers)
  ) {
    appendable = false;
  }
  return {
    appendable,
    appendableRows: appendable ? appendableRows : [],
    coveredDelegatingItemIds: appendable
      ? (nextCoveredDelegatingIds ?? entry.coveredDelegatingItemIds)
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
    baseReleasedItemIds: null,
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
      baseReleasedItemIds: entry.releasedItemIds,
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
      baseReleasedItemIds: entry.releasedItemIds,
      budgetFloor,
      compactions,
      contextWindowUsage,
      pendingAdvance: {
        addedSelectionDataChars: dataCharsOfStoredEventRows(
          inspected.appendableRows,
        ),
        baseMaxSeq: entry.maxSeq,
        coveredDelegatingItemIds: inspected.coveredDelegatingItemIds,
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
    coveredDelegatingItemIds: inspected.coveredDelegatingItemIds,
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
    baseReleasedItemIds: entry.releasedItemIds,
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
  page?: TimelineMemoPage,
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
    storeMemoEntry(
      memo,
      key,
      {
        ...entry,
        coveredDelegatingItemIds: pending.coveredDelegatingItemIds,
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
      },
      page,
    );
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
  storeMemoEntry(
    memo,
    key,
    {
      ...entry,
      dataChars: entryDataChars(
        entry.selectionDataChars,
        entry.contextWindowUsage,
      ),
      prepared,
      releasedItemIds: null,
      retainedRows: entryRetainedRows(
        selectionWithoutRows,
        prepared,
        entry.contextWindowUsage,
      ),
      selection: selectionWithoutRows,
    },
    page,
  );
}

export function rememberLatestTimelineContextWindow(
  db: DbConnection,
  args: LatestTimelineSelectionMemoArgs,
  lookup: LatestTimelineSelectionLookup,
  value: {
    compactions: number | null;
    contextWindowUsage: MemoizedTimelineContextWindowUsage;
  },
  page?: TimelineMemoPage,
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
  storeMemoEntry(
    memo,
    key,
    {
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
    },
    page,
  );
}

export function rememberLatestTimelineSelection(
  db: DbConnection,
  args: LatestTimelineSelectionMemoArgs,
  lookup: LatestTimelineSelectionLookup,
  result: StandardTimelineEventRowSelection,
  prepared: MemoizedTimelinePreparedEvents | null = null,
  page?: TimelineMemoPage,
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
  storeMemoEntry(
    memo,
    selectionMemoKey(args),
    {
      anchors: result.anchors,
      appendableTurnIds: result.fetchedTurnIds,
      budgetFloorDefined: result.budgetFloorDefined,
      coveredDelegatingItemIds: EMPTY_STRING_SET,
      compactions,
      contextWindowUsage,
      count: result.count,
      dataChars: entryDataChars(selectionDataChars, contextWindowUsage),
      dataVersion: lookup.dataVersion,
      epochSequenceStart: args.epochSequenceStart,
      generation: lookup.generation,
      maxSeq: args.maxSeq,
      prepared: storedPrepared,
      releasedItemIds: null,
      retainedRows: entryRetainedRows(
        storedSelection,
        storedPrepared,
        contextWindowUsage,
      ),
      selection: storedSelection,
      selectionDataChars,
      selectionRowCount: result.selection.rows.length,
      threadId: args.threadId,
    },
    page,
  );
}
