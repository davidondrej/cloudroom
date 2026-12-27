import { COMPACT_VIEWPORT_QUERY } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import {
  getMediaQuerySnapshot,
  subscribeMediaQuery,
} from "@cloudroom/shared-ui/hooks/use-media-query";
import {
  TouchSensor,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { useCallback, useEffect } from "react";
import {
  isCompactSidebarDrawerShowing,
  subscribeCompactSidebarDrawerShowing,
} from "@/components/ui/sidebar-mobile-drawer-visibility.js";
import {
  useReorderDnd,
  type UseReorderDndArgs,
  type UseReorderDndResult,
} from "@/components/ui/useReorderDnd";

class NonPassiveTouchGuard {
  private active = false;
  private readonly noopListener = () => {};

  sync(): void {
    const shouldAttach =
      !getMediaQuerySnapshot(COMPACT_VIEWPORT_QUERY) ||
      isCompactSidebarDrawerShowing();
    if (shouldAttach === this.active) return;

    if (shouldAttach) {
      window.addEventListener("touchmove", this.noopListener, {
        capture: false,
        passive: false,
      });
    } else {
      window.removeEventListener("touchmove", this.noopListener);
    }
    this.active = shouldAttach;
  }

  dispose(): void {
    if (!this.active) return;
    window.removeEventListener("touchmove", this.noopListener);
    this.active = false;
  }
}

export class SidebarTouchSensor extends TouchSensor {
  static override setup(): () => void {
    if (typeof window === "undefined") {
      return () => {};
    }

    const guard = new NonPassiveTouchGuard();
    const reconcile = () => guard.sync();
    reconcile();

    const disposers = [
      subscribeCompactSidebarDrawerShowing(reconcile),
      subscribeMediaQuery(COMPACT_VIEWPORT_QUERY, reconcile),
      () => guard.dispose(),
    ];

    return () => {
      for (const dispose of disposers) {
        dispose();
      }
    };
  }
}

function writeDragBodyAttr(active: boolean): void {
  const { dataset } = document.body;
  if (active) {
    dataset.sidebarDragging = "true";
  } else {
    delete dataset.sidebarDragging;
  }
}

export function useSidebarReorderDnd(
  args: Omit<UseReorderDndArgs, "touchSensor">,
): UseReorderDndResult {
  const { onDragStart, onDragCancel, onDragEnd, ...passthrough } = args;

  const handleStart = useCallback(
    (event: DragStartEvent) => {
      writeDragBodyAttr(true);
      onDragStart?.(event);
    },
    [onDragStart],
  );

  const handleCancel = useCallback(() => {
    writeDragBodyAttr(false);
    onDragCancel?.();
  }, [onDragCancel]);

  const handleEnd = useCallback(
    (event: DragEndEvent) => {
      writeDragBodyAttr(false);
      onDragEnd(event);
    },
    [onDragEnd],
  );

  useEffect(() => () => writeDragBodyAttr(false), []);

  return useReorderDnd({
    ...passthrough,
    onDragStart: handleStart,
    onDragCancel: handleCancel,
    onDragEnd: handleEnd,
    touchSensor: SidebarTouchSensor,
  });
}
