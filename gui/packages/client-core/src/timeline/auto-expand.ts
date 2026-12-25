import {
  findTimelineFrontierRow,
  hasTimelineExplorationIntent,
  type ThreadTimelineViewRow,
  type TimelineViewWorkRow,
  type TimelineWorkSummaryChild,
} from "@cloudroom/thread-view";

type RowsByType = {
  [
    Row in ThreadTimelineViewRow as Row extends {
      workKind: infer Kind extends string;
    }
      ? Kind
      : Row["kind"]
  ]: Row;
};
type RowType = keyof RowsByType;

const always = () => true;
const never = () => false;
const hasText = (text: string | null | undefined) => Boolean(text?.trim());
const isPending = (row: ThreadTimelineViewRow) =>
  "status" in row && row.status === "pending";
const hasChildren = (row: { children: readonly unknown[] }) =>
  row.children.length > 0;

/** Which rows can open. A new kind of row fails the type check until it is here. */
const CAN_OPEN: { [Type in RowType]: (row: RowsByType[Type]) => boolean } = {
  // Nothing more to show than the title.
  conversation: never,
  approval: never,
  "file-read": never,
  search: never,
  "web-fetch": never,
  "web-search": never,
  // The details are loaded or drawn once the row is open.
  "file-change": always,
  "image-view": always,
  tool: always,
  command: (row) => !hasTimelineExplorationIntent(row),
  // Only when there is something inside.
  "bundle-summary": hasChildren,
  "step-summary": hasChildren,
  delegation: (row) => row.childRows.length > 0 || hasText(row.output),
  extension: (row) => hasText(row.presentation.detail),
  "image-generation": (row) => !isPending(row) || !!(row.path || row.error),
  "plan-steps": (row) => row.steps.length > 0,
  question: (row) => ["answered", "resolving"].includes(row.lifecycle),
  system: (row) => hasText(row.detail),
  turn: (row) => row.summaryCount > 0 || !!row.children?.length,
  workflow: (row) =>
    row.workflow !== null || row.summary !== null || row.error !== null,
};

/** Which rows open by themselves while they are the newest work. */
const OPENS_WHILE_NEWEST: Partial<
  Record<RowType, (row: ThreadTimelineViewRow) => boolean>
> = {
  "bundle-summary": always,
  delegation: always,
  "image-view": always,
  system: isPending,
  workflow: isPending,
};

const typeOf = (row: ThreadTimelineViewRow): RowType =>
  row.kind === "work" ? row.workKind : row.kind;

function canOpen<Type extends RowType>(type: Type, row: RowsByType[Type]) {
  if (!(type in CAN_OPEN)) throw new Error(`Unexpected value: ${String(row)}`);
  return CAN_OPEN[type](row);
}

export const isRowExpandable = (row: ThreadTimelineViewRow): boolean =>
  canOpen(typeOf(row), row);

export const isWorkRowExpandable: (row: TimelineViewWorkRow) => boolean =
  isRowExpandable;

export const isNonExpandableSummary = (
  children: readonly TimelineWorkSummaryChild[],
): boolean => children.length > 0 && !children.some(isRowExpandable);

/** The list itself, then the list inside each running delegation. A finished one stays closed. */
function* runningScopes(
  rows: readonly ThreadTimelineViewRow[],
): Generator<readonly ThreadTimelineViewRow[]> {
  yield rows;
  for (const row of rows) {
    if ("childRows" in row && isPending(row))
      yield* runningScopes(row.childRows);
  }
}

export function collectTimelineAutoExpansionRowIds({
  rows,
  scopeActive,
}: {
  rows: readonly ThreadTimelineViewRow[];
  scopeActive: boolean;
}): {
  /** Open only while the row is the newest work. */
  liveExpandedRowIds: ReadonlySet<string>;
  /** A final error. Stays open once shown. */
  terminalFrontierRowIds: ReadonlySet<string>;
} {
  const live = new Set<string>();
  const terminal = new Set<string>();
  for (const scope of runningScopes(rows)) {
    const last = scope.at(-1);
    if (last?.kind === "system" && last.status === "error") {
      if (isRowExpandable(last)) terminal.add(last.id);
    }
    const newest = scopeActive ? findTimelineFrontierRow(scope) : null;
    if (!newest || !isRowExpandable(newest)) continue;
    if (OPENS_WHILE_NEWEST[typeOf(newest)]?.(newest)) live.add(newest.id);
  }
  return { liveExpandedRowIds: live, terminalFrontierRowIds: terminal };
}
