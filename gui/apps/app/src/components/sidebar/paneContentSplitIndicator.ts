import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { atom, useAtomValue } from "jotai";
import { useMemo } from "react";
import {
  computePaneRects,
  countPanes,
  findPaneByContent,
  listPanes,
  type PaneContent,
  type PaneRect,
  type SplitLayout,
} from "@/lib/split-layout";
import { splitLayoutAtom } from "@/lib/split-layout/atoms";

export interface MiniMapSlot {
  paneId: string;
  rect: PaneRect;
  isMe: boolean;
  isFocused: boolean;
}

export interface ThreadSplitIndicatorTarget {
  id: string;
  projectId: string;
}

interface PaneContentSplitIndicator {
  isOpenInSplit: boolean;
  miniMap: MiniMapSlot[] | null;
}

const EMPTY_SPLIT_INDICATOR: PaneContentSplitIndicator = Object.freeze({
  isOpenInSplit: false,
  miniMap: null,
});

const INACTIVE_LAYOUT_ATOM = atom<SplitLayout | null>(null);

const ACTIVE_MULTI_PANE_LAYOUT_ATOM = atom<SplitLayout | null>((get) => {
  const current = get(splitLayoutAtom);
  if (current === null || countPanes(current.root) < 2) {
    return null;
  }
  return current;
});

function useActiveSplitLayout(enabled: boolean): SplitLayout | null {
  const compactViewport = useIsCompactViewport();
  const shouldSubscribe = enabled && !compactViewport;
  return useAtomValue(
    shouldSubscribe ? ACTIVE_MULTI_PANE_LAYOUT_ATOM : INACTIVE_LAYOUT_ATOM,
  );
}

function projectMiniMap(
  layout: SplitLayout,
  highlightedPaneIds: ReadonlySet<string>,
): PaneContentSplitIndicator {
  if (highlightedPaneIds.size === 0) {
    return EMPTY_SPLIT_INDICATOR;
  }

  const paneRects = computePaneRects(layout.root);
  const slots: MiniMapSlot[] = [];
  for (const leaf of listPanes(layout.root)) {
    const rect = paneRects.get(leaf.paneId);
    if (!rect) continue;
    slots.push({
      paneId: leaf.paneId,
      rect,
      isMe: highlightedPaneIds.has(leaf.paneId),
      isFocused: leaf.paneId === layout.focusedPaneId,
    });
  }

  return {
    isOpenInSplit: true,
    miniMap: slots,
  };
}

export function usePaneContentSplitIndicator(
  content: PaneContent,
  enabled: boolean,
): PaneContentSplitIndicator {
  const layout = useActiveSplitLayout(enabled);

  return useMemo<PaneContentSplitIndicator>(() => {
    if (!layout) {
      return EMPTY_SPLIT_INDICATOR;
    }
    const matchedPane = findPaneByContent(layout.root, content);
    if (!matchedPane) {
      return EMPTY_SPLIT_INDICATOR;
    }
    return projectMiniMap(layout, new Set([matchedPane.paneId]));
  }, [content, layout]);
}

export function useThreadGroupSplitIndicator(
  threads: readonly ThreadSplitIndicatorTarget[],
  enabled: boolean,
): PaneContentSplitIndicator {
  const layout = useActiveSplitLayout(enabled);

  return useMemo<PaneContentSplitIndicator>(() => {
    if (!layout || threads.length === 0) {
      return EMPTY_SPLIT_INDICATOR;
    }
    const memberIds = new Set(threads.map((entry) => entry.id));
    const matchedPaneIds = new Set<string>();
    for (const leaf of listPanes(layout.root)) {
      if (
        leaf.content.kind === "thread" &&
        memberIds.has(leaf.content.threadId)
      ) {
        matchedPaneIds.add(leaf.paneId);
      }
    }
    return projectMiniMap(layout, matchedPaneIds);
  }, [layout, threads]);
}
