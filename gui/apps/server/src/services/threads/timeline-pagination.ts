import { paginateTimelineContents } from "./timeline-content-pagination.js";
import type { TimelineContentCursor } from "./timeline-snapshot.js";
import type {
  TimelinePaginationCursor,
  TimelineRow,
} from "@cloudroom/server-contract";

export type ThreadTimelinePageKind = "latest" | "older";

interface LatestThreadTimelinePageRequest {
  kind: "latest";
  segmentLimit: number;
}

interface OlderThreadTimelinePageRequest {
  beforeCursor: TimelinePaginationCursor;
  kind: "older";
  segmentLimit: number;
}

export type ThreadTimelinePageRequest =
  | LatestThreadTimelinePageRequest
  | OlderThreadTimelinePageRequest;

interface TimelineLogicalSegment {
  cursor: TimelinePaginationCursor;
  rows: TimelineRow[];
}

interface PaginatedTimelineRowsResult {
  contentCursor?: TimelineContentCursor;
  contentPage?: {
    anchorSeq: number;
    start: number;
    end: number;
    total: number;
  };
  hasOlderRows: boolean;
  olderCursor: TimelinePaginationCursor | null;
  olderRowsSourceSeqEnd: number | null;
  returnedSegmentCount: number;
  rows: TimelineRow[];
}

function isTimelineSegmentAnchorRow(
  row: TimelineRow,
  contextBoundarySeq: number | null,
): boolean {
  return (
    row.sourceSeqStart === contextBoundarySeq ||
    (row.kind === "conversation" &&
      row.role === "user" &&
      row.turnRequest.kind === "message")
  );
}

function buildTimelineLogicalSegment(
  anchorRow: TimelineRow | null,
  rows: TimelineRow[],
  anchorSeq: number | null = null,
): TimelineLogicalSegment {
  const cursorRow = anchorRow ?? rows[0];
  if (!cursorRow) {
    throw new Error("Cannot build a timeline segment without rows");
  }

  return {
    cursor: {
      anchorSeq: anchorSeq ?? cursorRow.sourceSeqStart,
      anchorId: cursorRow.id,
    },
    rows,
  };
}

/**
 * An agent-only prompt (harness-switch resend) can start the window in SQL but
 * renders no row. Its turn's first row stands in for it, so rows from before
 * the window can't swallow the page (#3624).
 */
function findHiddenWindowAnchorRow(
  rows: readonly TimelineRow[],
  contextBoundarySeq: number | null,
  windowStartSeq: number,
): TimelineRow | undefined {
  if (
    rows.some(
      (row) =>
        row.sourceSeqStart === windowStartSeq &&
        isTimelineSegmentAnchorRow(row, contextBoundarySeq),
    )
  ) {
    return undefined;
  }
  // Prefer a turn that began after the prompt; an earlier turn's late rows stay with it.
  // Thread-level rows (no turn id) belong to no earlier turn and must stay on this page.
  const earlierTurnIds = new Set<string | null>(
    rows.flatMap((row) =>
      row.sourceSeqStart < windowStartSeq && row.turnId !== null
        ? [row.turnId]
        : [],
    ),
  );
  const row =
    rows.find(
      (row) =>
        row.sourceSeqStart >= windowStartSeq && !earlierTurnIds.has(row.turnId),
    ) ?? rows.find((row) => row.sourceSeqStart >= windowStartSeq);
  return row && !isTimelineSegmentAnchorRow(row, contextBoundarySeq)
    ? row
    : undefined;
}

function buildTimelineLogicalSegments(
  rows: readonly TimelineRow[],
  contextBoundarySeq: number | null,
  hiddenAnchorSeq: number | null,
): TimelineLogicalSegment[] {
  const hiddenAnchorRow =
    hiddenAnchorSeq === null
      ? undefined
      : findHiddenWindowAnchorRow(rows, contextBoundarySeq, hiddenAnchorSeq);
  const segments: TimelineLogicalSegment[] = [];
  let currentRows: TimelineRow[] = [];
  let anchorRow: TimelineRow | null = null;
  const pushSegment = (): void => {
    segments.push(
      buildTimelineLogicalSegment(
        anchorRow,
        currentRows,
        anchorRow === hiddenAnchorRow ? hiddenAnchorSeq : null,
      ),
    );
  };

  for (const row of rows) {
    if (row === hiddenAnchorRow) {
      if (currentRows.length > 0) pushSegment();
      currentRows = [row];
      anchorRow = row;
      continue;
    }
    if (isTimelineSegmentAnchorRow(row, contextBoundarySeq)) {
      if (
        anchorRow === null &&
        currentRows.every(
          (current) => current.sourceSeqStart > row.sourceSeqStart,
        )
      ) {
        anchorRow = row;
        currentRows.push(row);
        continue;
      }
      const currentAnchorRow = anchorRow ?? currentRows[0];
      if (currentAnchorRow?.sourceSeqStart !== row.sourceSeqStart) {
        pushSegment();
        currentRows = [row];
        anchorRow = row;
        continue;
      }
    }

    currentRows.push(row);
  }

  if (currentRows.length > 0) pushSegment();

  return segments;
}

interface PaginateTimelineRowsArgs {
  contentCursor?: TimelineContentCursor;
  maxLeaves: number;
  maxBytes: number;
  ownedSequenceStart: number;
  ownedSequenceEnd: number;
  contextBoundarySeq: number | null;
  knownHasOlderSegments: boolean | null;
  page: ThreadTimelinePageRequest;
  rows: readonly TimelineRow[];
}

export function paginateTimelineRows(
  args: PaginateTimelineRowsArgs,
): PaginatedTimelineRowsResult {
  const { contextBoundarySeq, knownHasOlderSegments, page, rows } = args;
  const logicalSegments = buildTimelineLogicalSegments(
    rows,
    contextBoundarySeq,
    knownHasOlderSegments === true ? args.ownedSequenceStart : null,
  );
  const returnedSegments = new Set<TimelineLogicalSegment>();
  const olderRowsSourceSeqEnd = (
    omittedContentSourceSeqEnd: number | null,
  ): number | null =>
    logicalSegments
      .filter(
        (segment) =>
          !returnedSegments.has(segment) &&
          segment.cursor.anchorSeq < args.ownedSequenceEnd,
      )
      .flatMap((segment) => segment.rows)
      .reduce<number | null>(
        (sourceSeqEnd, row) => Math.max(sourceSeqEnd ?? 0, row.sourceSeqEnd),
        omittedContentSourceSeqEnd,
      );
  const segments = logicalSegments.filter(
    (segment) =>
      segment.cursor.anchorSeq >= args.ownedSequenceStart &&
      segment.cursor.anchorSeq < args.ownedSequenceEnd,
  );
  const selectedSegments = segments.slice(-page.segmentLimit);
  if (selectedSegments.length === 0) {
    const hasOlderRows =
      knownHasOlderSegments ?? segments.length > selectedSegments.length;
    return {
      hasOlderRows,
      // A hidden prompt whose turn has no rows yet: page back from it.
      olderCursor: hasOlderRows
        ? {
            anchorSeq: args.ownedSequenceStart,
            anchorId: `seq:${args.ownedSequenceStart}`,
          }
        : null,
      olderRowsSourceSeqEnd: olderRowsSourceSeqEnd(null),
      returnedSegmentCount: 0,
      rows: [],
    };
  }
  const resultRows: TimelineRow[] = [];
  let remainingLeaves = args.maxLeaves;
  let remainingBytes = args.maxBytes;
  let returnedSegmentCount = 0;
  for (let index = selectedSegments.length - 1; index >= 0; index -= 1) {
    const segment = selectedSegments[index]!;
    const contents = paginateTimelineContents(
      segment.rows,
      args.contentCursor?.beforeLeaf,
      remainingLeaves,
      remainingBytes,
    );
    resultRows.unshift(...contents.rows);
    returnedSegments.add(segment);
    returnedSegmentCount += 1;
    remainingLeaves -= contents.end - contents.start;
    remainingBytes -= Buffer.byteLength(JSON.stringify(contents.rows));
    if (contents.start > 0 || remainingLeaves <= 0 || remainingBytes <= 0) {
      const hasOlderRows =
        contents.start > 0 ||
        index > 0 ||
        (knownHasOlderSegments ?? segments.length > selectedSegments.length);
      return {
        rows: resultRows,
        returnedSegmentCount,
        hasOlderRows,
        olderCursor: hasOlderRows ? segment.cursor : null,
        olderRowsSourceSeqEnd: olderRowsSourceSeqEnd(
          contents.olderRowsSourceSeqEnd,
        ),
        contentCursor:
          contents.start > 0
            ? {
                beforeLeaf: contents.start,
                beforeSequence:
                  selectedSegments[index + 1]?.cursor.anchorSeq ??
                  args.ownedSequenceEnd,
              }
            : undefined,
        contentPage: {
          anchorSeq: segment.cursor.anchorSeq,
          start: contents.start,
          end: contents.end,
          total: contents.total,
        },
      };
    }
  }
  const hasOlderRows =
    knownHasOlderSegments ?? segments.length > selectedSegments.length;
  return {
    rows: resultRows,
    returnedSegmentCount,
    hasOlderRows,
    olderCursor: hasOlderRows ? selectedSegments[0]!.cursor : null,
    olderRowsSourceSeqEnd: olderRowsSourceSeqEnd(null),
  };
}
