import type { TimelineRow } from "@cloudroom/server-contract";

export interface TimelineContentPage {
  olderRowsSourceSeqEnd: number | null;
  remainingBytes: number;
  rows: TimelineRow[];
  start: number;
  end: number;
  total: number;
}

function children(row: TimelineRow): readonly TimelineRow[] | null {
  if (row.kind === "turn" && row.children?.length) return row.children;
  if (
    row.kind === "work" &&
    row.workKind === "delegation" &&
    row.childRows.length
  )
    return row.childRows;
  return null;
}

function withChildren(row: TimelineRow, rows: TimelineRow[]): TimelineRow {
  if (row.kind === "turn") return { ...row, children: rows };
  if (row.kind === "work" && row.workKind === "delegation")
    return { ...row, childRows: rows };
  return row;
}

export function paginateTimelineContents(
  rows: readonly TimelineRow[],
  before: number | undefined,
  maxLeaves: number,
  maxBytes: number,
): TimelineContentPage {
  // Leaves are sized only while filling the page: sizing every row was slow on huge turns (#1032).
  const leaves: { ancestorBytes: number; row: TimelineRow }[] = [];
  // A complete segment pays once per wrapper and one comma between adjacent
  // leaves (at their common ancestor). A partial segment ends the page.
  let remainingBytes = maxBytes - 2; // Outer array brackets.
  const measure = (
    items: readonly TimelineRow[],
    ancestorBytes: number,
  ): void => {
    for (const row of items) {
      const nested = children(row);
      if (nested === null) leaves.push({ ancestorBytes, row });
      else {
        const wrapper = Buffer.byteLength(
          JSON.stringify(withChildren(row, [])),
        );
        if (before === undefined || leaves.length < before)
          remainingBytes -= wrapper;
        measure(nested, ancestorBytes + wrapper);
      }
    }
  };
  measure(rows, 0);
  const end = Math.min(before ?? leaves.length, leaves.length);
  let start = end;
  let bytes = 0;
  while (start > 0 && end - start < Math.max(1, maxLeaves)) {
    const leaf = leaves[start - 1]!;
    const leafBytes = Buffer.byteLength(JSON.stringify(leaf.row));
    const cost = leafBytes + leaf.ancestorBytes;
    if (start < end && bytes + cost > maxBytes) break;
    bytes += cost;
    remainingBytes -= leafBytes + (start < end ? 1 : 0);
    start -= 1;
  }
  let index = 0;
  let olderRowsSourceSeqEnd: number | null = null;
  const recordOlderRow = (row: TimelineRow): void => {
    olderRowsSourceSeqEnd = Math.max(
      olderRowsSourceSeqEnd ?? 0,
      row.sourceSeqEnd,
    );
  };
  const select = (items: readonly TimelineRow[]): TimelineRow[] =>
    items.flatMap((row) => {
      const nested = children(row);
      if (nested === null) {
        const position = index++;
        if (position < start) recordOlderRow(row);
        return position >= start && position < end ? [row] : [];
      }
      const selected = select(nested);
      if (selected.length === 0 && index <= start) recordOlderRow(row);
      return selected.length === 0 ? [] : [withChildren(row, selected)];
    });
  const selectedRows = select(rows);
  return {
    olderRowsSourceSeqEnd,
    remainingBytes: start > 0 ? 0 : remainingBytes,
    rows: selectedRows,
    start,
    end,
    total: leaves.length,
  };
}
