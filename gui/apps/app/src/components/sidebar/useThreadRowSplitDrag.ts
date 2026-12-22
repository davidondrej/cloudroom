import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { useStore } from "jotai";
import { useCallback, type PointerEvent } from "react";
import { useRouteNavigate } from "@/components/ui/app-route-anchor";
import { openThreadInSplit } from "@/lib/split-layout/openThreadInSplit";
import { beginSidebarPaneContentSplitDrag } from "./usePaneContentSplitDrag";

interface ThreadSplitDragTarget {
  projectId: string;
  threadId: string;
  title: string;
}

export function useThreadRowSplitDrag({
  projectId,
  threadId,
  title,
}: ThreadSplitDragTarget): {
  onPointerDown: ((event: PointerEvent<HTMLElement>) => void) | undefined;
  openInSplit: () => void;
} {
  const store = useStore();
  const isCompact = useIsCompactViewport();
  // Not the router's useNavigate (or usePaneContentSplitActions, which uses it):
  // that one follows the URL, so every row would redraw on every thread switch.
  const navigate = useRouteNavigate();

  const startSplitGesture = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      beginSidebarPaneContentSplitDrag({
        event,
        store,
        navigate,
        content: { kind: "thread", projectId, threadId },
        label: title,
      });
    },
    [navigate, projectId, store, threadId, title],
  );

  const openThreadPane = useCallback(() => {
    openThreadInSplit({ store, navigate, projectId, threadId, isCompact });
  }, [isCompact, navigate, projectId, store, threadId]);

  return {
    onPointerDown: isCompact ? undefined : startSplitGesture,
    openInSplit: openThreadPane,
  };
}
