import { useEffect, useLayoutEffect, useRef } from "react";
import { useLocation } from "react-router";
import { useBottomAnchoredScroll } from "@/components/ui/bottom-anchored-scroll-body.js";

export interface SequencedRowNode {
  id: string;
  sourceSeqStart: number;
  sourceSeqEnd: number;
  childRows?: readonly SequencedRowNode[];
  children?: readonly SequencedRowNode[] | null;
}

export interface SearchJumpTarget {
  seq: number;
  threadId: string | null;
}

const HIGHLIGHT_CLASS = "room-search-flash";
const HIGHLIGHT_MS = 1_700;
const RETRY_REVEAL_DELAYS_MS = [320, 800] as const;

function escapeAttrValue(raw: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(raw);
  }
  return raw.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function rowSpansSeq(row: SequencedRowNode, seq: number): boolean {
  return row.sourceSeqStart <= seq && seq <= row.sourceSeqEnd;
}

function childListOf(row: SequencedRowNode): readonly SequencedRowNode[] | null {
  if (row.childRows) return row.childRows;
  if ("children" in row) return row.children ?? null;
  return [];
}

function deepestMatchingRow(
  rows: readonly SequencedRowNode[],
  seq: number,
): SequencedRowNode | null {
  for (const row of rows) {
    if (!rowSpansSeq(row, seq)) continue;
    const nested = childListOf(row);
    if (nested === null) return null;
    return deepestMatchingRow(nested, seq) ?? row;
  }
  return null;
}

function seqBoundsOf(
  rows: readonly SequencedRowNode[],
): { min: number; max: number } | null {
  let min = Infinity;
  let max = -Infinity;
  const walk = (list: readonly SequencedRowNode[]) => {
    for (const row of list) {
      if (row.sourceSeqStart < min) min = row.sourceSeqStart;
      if (row.sourceSeqEnd > max) max = row.sourceSeqEnd;
      const nested = childListOf(row);
      if (nested) walk(nested);
    }
  };
  walk(rows);
  return min <= max ? { min, max } : null;
}

function serializeSeqTree(rows: readonly SequencedRowNode[]): string {
  return rows
    .map((row) => {
      const nested = childListOf(row);
      const branch = nested === null ? "collapsed" : serializeSeqTree(nested);
      return `${row.id}:${row.sourceSeqStart}:${row.sourceSeqEnd}:${branch}`;
    })
    .join("|");
}

export function collectSearchedMessageAncestorRowIds(
  rows: readonly SequencedRowNode[],
  seq: number,
): ReadonlySet<string> {
  const ancestors = new Set<string>();
  const trace = (list: readonly SequencedRowNode[]): boolean => {
    for (const row of list) {
      if (!rowSpansSeq(row, seq)) continue;
      const nested = childListOf(row);
      if (nested === null || nested.length === 0) {
        ancestors.add(row.id);
        return true;
      }
      if (trace(nested)) ancestors.add(row.id);
      return true;
    }
    return false;
  };
  trace(rows);
  return ancestors;
}

export function readSearchMessageTarget(state: unknown): SearchJumpTarget | null {
  if (state === null || typeof state !== "object" || !("searchMessageSeq" in state)) {
    return null;
  }
  const candidate = state as { searchMessageSeq: unknown; searchThreadId?: unknown };
  if (typeof candidate.searchMessageSeq !== "number") return null;
  return {
    seq: candidate.searchMessageSeq,
    threadId:
      typeof candidate.searchThreadId === "string"
        ? candidate.searchThreadId
        : null,
  };
}

export function useScrollToSearchedMessage(
  rows: readonly SequencedRowNode[],
  threadId: string | undefined,
  options: {
    hasOlderRows?: boolean;
    isLoadingOlderRows?: boolean;
    onLoadOlderRows?: () => Promise<void> | void;
  } = {},
): void {
  const {
    hasOlderRows = false,
    isLoadingOlderRows = false,
    onLoadOlderRows,
  } = options;
  const location = useLocation();
  const scrollAnchor = useBottomAnchoredScroll();
  const completedNavKeyRef = useRef<string | null>(null);
  const lastOlderFetchKeyRef = useRef<string | null>(null);
  const activeNavKeyRef = useRef(location.key);
  useLayoutEffect(() => { activeNavKeyRef.current = location.key; });
  const timersRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const id of timers) window.clearTimeout(id);
      timers.clear();
      completedNavKeyRef.current = null;
    };
  }, []);

  const target = readSearchMessageTarget(location.state);
  const targetSeq = target?.seq ?? null;
  const targetThreadId = target?.threadId ?? null;

  useEffect(() => {
    if (targetSeq === null || completedNavKeyRef.current === location.key) return;
    if (threadId !== undefined && targetThreadId !== null && threadId !== targetThreadId) {
      return;
    }

    const leaf = deepestMatchingRow(rows, targetSeq);
    if (leaf === null) {
      const bounds = seqBoundsOf(rows);
      const isOlder = bounds !== null && targetSeq < bounds.max;
      const topLevelHasSeq = rows.some((row) => rowSpansSeq(row, targetSeq));
      if (
        isOlder &&
        !topLevelHasSeq &&
        hasOlderRows &&
        !isLoadingOlderRows &&
        onLoadOlderRows !== undefined
      ) {
        const attemptKey = [
          location.key,
          targetThreadId ?? "",
          targetSeq,
          bounds.min,
          bounds.max,
          serializeSeqTree(rows),
        ].join("::");
        if (lastOlderFetchKeyRef.current !== attemptKey) {
          lastOlderFetchKeyRef.current = attemptKey;
          void Promise.resolve(onLoadOlderRows()).catch(() => undefined);
        }
      }
      return;
    }

    const selector = `[data-timeline-row-id="${escapeAttrValue(leaf.id)}"]`;
    if (document.querySelector<HTMLElement>(selector) === null) return;
    completedNavKeyRef.current = location.key;

    let didHighlight = false;
    const focusElement = () => {
      if (activeNavKeyRef.current !== location.key) return;
      const el = document.querySelector<HTMLElement>(selector);
      if (!el) return;
      if (scrollAnchor) {
        scrollAnchor.scrollElementIntoView({
          element: el,
          options: { block: "center" },
        });
      } else {
        el.scrollIntoView({ block: "center" });
      }
      if (!didHighlight) {
        didHighlight = true;
        el.classList.add(HIGHLIGHT_CLASS);
        window.setTimeout(() => el.classList.remove(HIGHLIGHT_CLASS), HIGHLIGHT_MS);
      }
    };

    const rafId = requestAnimationFrame(focusElement);
    for (const delay of RETRY_REVEAL_DELAYS_MS) {
      const timerId = window.setTimeout(() => {
        timersRef.current.delete(timerId);
        focusElement();
      }, delay);
      timersRef.current.add(timerId);
    }

    return () => cancelAnimationFrame(rafId);
  }, [
    hasOlderRows,
    isLoadingOlderRows,
    location.key,
    onLoadOlderRows,
    rows,
    scrollAnchor,
    targetSeq,
    targetThreadId,
    threadId,
  ]);
}
