import { useCallback, useLayoutEffect, useRef } from "react";
import { SPLIT_PANE_DATA_ATTR } from "@/lib/split/drag";
import type { PaneContent } from "@/lib/split/layout";

export const KEEP_ALIVE_LIMIT = 2;

export interface KeptThreadEntry {
  projectId: string;
  threadId: string;
  content: Extract<PaneContent, { kind: "thread" }>;
  seq: number;
}

const makeEntry = (
  t: { projectId: string; threadId: string },
  seq: number,
): KeptThreadEntry => ({
  projectId: t.projectId,
  threadId: t.threadId,
  content: { kind: "thread", projectId: t.projectId, threadId: t.threadId },
  seq,
});

export function evictOverflowKeptThreads(
  entries: readonly KeptThreadEntry[],
  activeId: string | null,
  pinnedId: string | null,
): readonly KeptThreadEntry[] {
  const result = [...entries];
  for (;;) {
    let lruTotal = 0;
    let oldestIdx = -1;
    for (let i = 0; i < result.length; i += 1) {
      const item = result[i]!;
      if (item.threadId === pinnedId) continue;
      lruTotal += 1;
      if (
        item.threadId !== activeId &&
        (oldestIdx === -1 || item.seq < result[oldestIdx]!.seq)
      ) {
        oldestIdx = i;
      }
    }
    if (lruTotal <= KEEP_ALIVE_LIMIT || oldestIdx === -1) break;
    result.splice(oldestIdx, 1);
  }
  return result.length === entries.length ? entries : result;
}

export function reconcileKeptThreads(
  current: readonly KeptThreadEntry[],
  active: { projectId: string; threadId: string } | null,
  clear: boolean,
  seq: number,
  pinned: { projectId: string; threadId: string } | null = null,
): readonly KeptThreadEntry[] {
  if (clear) return current.length === 0 ? current : [];
  const pinnedId = pinned?.threadId ?? null;

  let next: KeptThreadEntry[] = current.filter(
    (item) =>
      item.seq !== 0 ||
      item.threadId === pinnedId ||
      item.threadId === active?.threadId,
  );
  let changed = next.length !== current.length;

  if (pinned) {
    const idx = next.findIndex((item) => item.threadId === pinnedId);
    if (idx === -1) {
      next.push(makeEntry(pinned, 0));
      changed = true;
    } else if (
      next[idx]!.seq !== 0 ||
      next[idx]!.projectId !== pinned.projectId
    ) {
      next[idx] = makeEntry(pinned, 0);
      changed = true;
    }
  }

  if (active) {
    const isPinned = active.threadId === pinnedId;
    const idx = next.findIndex((item) => item.threadId === active.threadId);
    if (idx === -1) {
      next.push(makeEntry(active, isPinned ? 0 : seq));
      changed = true;
    } else {
      const prev = next[idx]!;
      const alreadyNewest =
        isPinned || next.every((other) => other.seq <= prev.seq);
      if (prev.projectId !== active.projectId || !alreadyNewest) {
        next[idx] =
          prev.projectId === active.projectId
            ? { ...prev, seq: isPinned ? 0 : seq }
            : makeEntry(active, isPinned ? 0 : seq);
        changed = true;
      }
    }
  }

  return changed ? next : current;
}

export function useSplitScrollPreservation(maximizedPaneId: string | null) {
  const workspaceRef = useRef<HTMLDivElement>(null);
  const savedRef = useRef(new Map<HTMLElement, { left: number; top: number }>());
  const prevMaxRef = useRef(maximizedPaneId);

  const capture = useCallback(() => {
    const root = workspaceRef.current;
    if (!root) return;
    for (const pane of root.querySelectorAll<HTMLElement>(
      `[${SPLIT_PANE_DATA_ATTR}]:not([aria-hidden="true"])`,
    )) {
      for (const el of pane.querySelectorAll<HTMLElement>("*")) {
        if (el.scrollLeft === 0 && el.scrollTop === 0) {
          savedRef.current.delete(el);
        } else {
          savedRef.current.set(el, { left: el.scrollLeft, top: el.scrollTop });
        }
      }
    }
  }, []);

  useLayoutEffect(() => {
    if (prevMaxRef.current === maximizedPaneId) return;
    prevMaxRef.current = maximizedPaneId;

    const apply = () => {
      const root = workspaceRef.current;
      let changed = false;
      for (const [el, pos] of savedRef.current) {
        if (!root || !root.contains(el)) {
          savedRef.current.delete(el);
          continue;
        }
        if (el.scrollLeft !== pos.left || el.scrollTop !== pos.top) {
          el.scrollLeft = pos.left;
          el.scrollTop = pos.top;
          changed = true;
        }
      }
      return changed;
    };

    apply();
    let raf: number | null = null;
    let remaining = 5;
    const step = () => {
      const changed = apply();
      remaining -= 1;
      raf = changed && remaining > 0 ? window.requestAnimationFrame(step) : null;
    };
    raf = window.requestAnimationFrame(step);
    return () => {
      if (raf !== null) window.cancelAnimationFrame(raf);
    };
  }, [maximizedPaneId]);

  return { capture, workspaceRef };
}
