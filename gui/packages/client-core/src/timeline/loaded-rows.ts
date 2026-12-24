import type {
  ThreadTimelineResponse,
  TimelinePaginationCursor,
  TimelineRow,
} from "@cloudroom/server-contract";

export const OPTIMISTIC_TIMELINE_ROW_ID_PREFIX = "optimistic-user-";

type NullableCursor = TimelinePaginationCursor | null;

export interface LoadedTimelineState {
  historySnapshot?: string;
  latestWindowEndSequence: number | null;
  olderCursor: NullableCursor;
  rows: TimelineRow[];
  surfaceKey: string;
}

type LatestTimeline = Pick<
  ThreadTimelineResponse,
  "maxSeq" | "rows" | "timelinePage"
>;

interface MergeTimelineArgs {
  current: LoadedTimelineState;
  latestTimeline: LatestTimeline;
  surfaceKey: string;
}

export function resolveLoadedTimelineSurfaceKey(
  baseSurfaceKey: string,
  latestTimeline:
    | Pick<
        ThreadTimelineResponse,
        "completedTurnDisplay" | "contextBoundarySeq"
      >
    | undefined,
): string {
  if (!latestTimeline) return baseSurfaceKey;
  const { completedTurnDisplay, contextBoundarySeq } = latestTimeline;
  const key = `${baseSurfaceKey}:completed-turns:${completedTurnDisplay}`;
  return contextBoundarySeq === null
    ? key
    : `${key}:context-boundary:${contextBoundarySeq}`;
}

export function buildLoadedTimelineState({
  latestRows,
  historySnapshot,
  ...state
}: Omit<LoadedTimelineState, "rows"> & {
  latestRows: TimelineRow[];
}): LoadedTimelineState {
  return {
    ...state,
    rows: latestRows,
    ...(historySnapshot === undefined ? {} : { historySnapshot }),
  };
}

export function areTimelinePaginationCursorsEqual({
  left,
  right,
}: {
  left: NullableCursor;
  right: NullableCursor;
}): boolean {
  return (
    left?.anchorSeq === right?.anchorSeq && left?.anchorId === right?.anchorId
  );
}

const jsonByRow = new WeakMap<TimelineRow, string>();

function rowJson(row: TimelineRow): string {
  let json = jsonByRow.get(row);
  if (json === undefined) {
    json = JSON.stringify(row);
    jsonByRow.set(row, json);
  }
  return json;
}

// Speed trap: rows can be large. The cheap fields settle most changed rows
// before any JSON is built.
function isSameRow(left: TimelineRow, right: TimelineRow): boolean {
  return (
    left === right ||
    (left.kind === right.kind &&
      left.sourceSeqStart === right.sourceSeqStart &&
      left.sourceSeqEnd === right.sourceSeqEnd &&
      left.startedAt === right.startedAt &&
      left.createdAt === right.createdAt &&
      rowJson(left) === rowJson(right))
  );
}

const byId = (rows: readonly TimelineRow[]) =>
  new Map(rows.map((row) => [row.id, row]));

function joinRow(older: TimelineRow, loaded: TimelineRow): TimelineRow {
  const join = (olderRows: TimelineRow[], loadedRows: TimelineRow[]) =>
    prependOlderTimelineRows({ loadedRows, olderRows });
  if ("childRows" in older && "childRows" in loaded) {
    return { ...loaded, childRows: join(older.childRows, loaded.childRows) };
  }
  if (older.kind !== "turn" || loaded.kind !== "turn") return loaded;
  return older.children && loaded.children
    ? { ...loaded, children: join(older.children, loaded.children) }
    : loaded;
}

export function prependOlderTimelineRows({
  loadedRows,
  olderRows,
}: {
  loadedRows: readonly TimelineRow[];
  olderRows: readonly TimelineRow[];
}): TimelineRow[] {
  const firstOfEachId = (rows: readonly TimelineRow[]) => {
    const seenIds = new Set<string>();
    return rows.filter(({ id }) => !seenIds.has(id) && seenIds.add(id));
  };
  const older = firstOfEachId(olderRows);
  const loaded = firstOfEachId(loadedRows);
  const olderById = byId(older);
  const loadedById = byId(loaded);
  return [
    ...older.filter(({ id }) => !loadedById.has(id)),
    ...loaded.map((row) => {
      const olderRow = olderById.get(row.id);
      return olderRow ? joinRow(olderRow, row) : row;
    }),
  ];
}

const isOptimistic = ({ id }: TimelineRow) =>
  id.startsWith(OPTIMISTIC_TIMELINE_ROW_ID_PREFIX);

const reuseIfSame = (rows: TimelineRow[], previous: TimelineRow[]) =>
  rows.length === previous.length &&
  rows.every((row, index) => row === previous[index])
    ? previous
    : rows;

/** Old row objects come back when nothing changed, so React skips them. */
export function mergeLatestTimelineRows({
  latestRows,
  latestWindowStartSequence,
  loadedRows,
}: {
  latestRows: readonly TimelineRow[];
  latestWindowStartSequence: number;
  loadedRows: TimelineRow[];
}): { canMerge: boolean; rows: TimelineRow[] } {
  const loaded = loadedRows.filter((row) => !isOptimistic(row));
  if (loaded.length === 0) return { canMerge: true, rows: [...latestRows] };

  const loadedById = byId(loaded);
  const sharedById = new Map<string, TimelineRow>();
  const sharedIds: string[] = [];
  const newRowsBefore = new Map<string, TimelineRow[]>();
  let newRows: TimelineRow[] = [];
  for (const row of latestRows) {
    const old = loadedById.get(row.id);
    if (!old) {
      newRows.push(row);
      continue;
    }
    sharedById.set(row.id, isSameRow(old, row) ? old : row);
    sharedIds.push(row.id);
    if (newRows.length > 0) newRowsBefore.set(row.id, newRows);
    newRows = [];
  }
  const sharedLoaded = loaded.filter(({ id }) => sharedById.has(id));
  if (
    sharedLoaded.length !== sharedIds.length ||
    sharedLoaded.some(({ id }, index) => id !== sharedIds[index])
  ) {
    return { canMerge: false, rows: [...latestRows] };
  }

  const rows: TimelineRow[] = [];
  for (const row of loaded) {
    const shared = sharedById.get(row.id);
    if (shared) rows.push(...(newRowsBefore.get(row.id) ?? []), shared);
    else if (row.sourceSeqEnd < latestWindowStartSequence) rows.push(row);
  }
  rows.push(...newRows);
  return { canMerge: true, rows: reuseIfSame(rows, loadedRows) };
}

function stateFromLatest(
  { maxSeq, rows, timelinePage }: LatestTimeline,
  surfaceKey: string,
): LoadedTimelineState {
  return buildLoadedTimelineState({
    historySnapshot: timelinePage.historySnapshot,
    latestWindowEndSequence: maxSeq,
    latestRows: rows,
    olderCursor: timelinePage.olderCursor,
    surfaceKey,
  });
}

export function mergeLoadedTimelineWithLatest({
  current,
  latestTimeline,
  surfaceKey,
}: MergeTimelineArgs): LoadedTimelineState {
  const { maxSeq, timelinePage } = latestTimeline;
  const { historySnapshot, olderCursor, olderRowsSourceSeqEnd } = timelinePage;
  const fresh = stateFromLatest(latestTimeline, surfaceKey);
  const loadedEnd = current.latestWindowEndSequence;
  const start = olderCursor?.anchorSeq ?? 0;
  if (
    current.surfaceKey !== surfaceKey ||
    (current.historySnapshot === undefined) !==
      (historySnapshot === undefined) ||
    loadedEnd === null ||
    maxSeq < loadedEnd ||
    start > loadedEnd + 1
  ) {
    return fresh;
  }

  let keptRows: TimelineRow[] = [];
  let loadedRows = current.rows;
  let latestRows = latestTimeline.rows;
  let latestWindowStartSequence = start;
  if (current.historySnapshot !== undefined) {
    // A page can cut a turn in the middle, also when the snapshot moved on. Give
    // its rows back the children loaded earlier: no cursor could load them again.
    const loadedById = byId(loadedRows);
    latestRows = latestRows.map((row) => {
      const loadedRow = loadedById.get(row.id);
      return loadedRow ? joinRow(loadedRow, row) : row;
    });
  }
  if (current.historySnapshot !== historySnapshot) {
    // Older rows may have changed too. The server says how far their events reach.
    if (
      olderRowsSourceSeqEnd === undefined ||
      (olderRowsSourceSeqEnd ?? 0) > loadedEnd
    ) {
      return fresh;
    }
    if (olderCursor) {
      // Match by row id, not by sequence: a turn can reach back past its cut.
      const latestIds = new Set(latestRows.map(({ id }) => id));
      const firstShared = loadedRows.findIndex(({ id }) => latestIds.has(id));
      if (firstShared < 0 && start <= loadedEnd) return fresh;
      const cut = firstShared < 0 ? loadedRows.length : firstShared;
      keptRows = loadedRows.slice(0, cut).filter((row) => !isOptimistic(row));
      loadedRows = loadedRows.slice(cut);
      latestWindowStartSequence = 0;
    }
  }

  const merged = mergeLatestTimelineRows({
    latestRows,
    latestWindowStartSequence,
    loadedRows,
  });
  if (!merged.canMerge) return fresh;
  const cursor =
    current.olderCursor && olderCursor
      ? olderCursor.anchorSeq < current.olderCursor.anchorSeq
        ? olderCursor
        : current.olderCursor
      : null;
  const rows = reuseIfSame([...keptRows, ...merged.rows], current.rows);
  return rows === current.rows &&
    cursor === current.olderCursor &&
    maxSeq === loadedEnd &&
    historySnapshot === current.historySnapshot
    ? current
    : { ...fresh, olderCursor: cursor, rows };
}

/** The server no longer knows the old cursor: keep the rows, take the new cursor. */
export function recoverLoadedTimelineAfterStaleCursor({
  current,
  latestTimeline,
  surfaceKey,
}: MergeTimelineArgs): LoadedTimelineState {
  const fresh = stateFromLatest(latestTimeline, surfaceKey);
  if (
    current.surfaceKey !== surfaceKey ||
    current.historySnapshot !== fresh.historySnapshot
  ) {
    return fresh;
  }
  const { canMerge, rows } = mergeLatestTimelineRows({
    latestRows: fresh.rows,
    latestWindowStartSequence: fresh.olderCursor?.anchorSeq ?? 0,
    loadedRows: current.rows,
  });
  return canMerge ? { ...fresh, rows } : fresh;
}
