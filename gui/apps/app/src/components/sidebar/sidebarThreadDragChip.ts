import { COARSE_POINTER_COMPACT_ROW_HEIGHT_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type { ClientRect, Modifier } from "@dnd-kit/core";
import { useMemo, type CSSProperties } from "react";
import {
  getSidebarThreadRowPaddingLeft,
  SIDEBAR_ROW_BASE_CLASS,
} from "./sidebarRowClasses";

export const SIDEBAR_THREAD_DRAG_CHIP_CLASS = cn(
  SIDEBAR_ROW_BASE_CLASS,
  COARSE_POINTER_COMPACT_ROW_HEIGHT_CLASS,
  "pointer-events-none w-fit max-w-56 bg-sidebar-accent pr-2 text-sidebar-accent-foreground shadow-sm ring-1 ring-sidebar-border",
);

export const SIDEBAR_THREAD_DRAG_CHIP_STYLE: CSSProperties = {
  paddingLeft: `${getSidebarThreadRowPaddingLeft(0)}px`,
};

interface ViewportPoint {
  x: number;
  y: number;
}

// The viewport point of a touch, mouse, or pointer event; null for others, such as key presses.
// Ported from @dnd-kit/utilities' getEventCoordinates, with its TouchEvent check against the target's own window (for iframes).
function readPointerViewportPoint(event: Event): ViewportPoint | null {
  const ownerWindow =
    (event.target instanceof Node
      ? event.target.ownerDocument?.defaultView
      : null) ?? window;

  if (
    typeof ownerWindow.TouchEvent === "function" &&
    event instanceof ownerWindow.TouchEvent
  ) {
    const primaryTouch = event.touches.item(0) ?? event.changedTouches.item(0);
    return primaryTouch
      ? { x: primaryTouch.clientX, y: primaryTouch.clientY }
      : null;
  }

  if ("clientX" in event && "clientY" in event) {
    const pointer = event as MouseEvent;
    return { x: pointer.clientX, y: pointer.clientY };
  }

  return null;
}

export function createSnapSidebarThreadDragChipToCursor(): Modifier {
  let initialAnchorRect: ClientRect | null = null;

  return (args) => {
    const {
      active,
      activeNodeRect,
      draggingNodeRect,
      activatorEvent,
      transform,
    } = args;
    if (!active) {
      initialAnchorRect = null;
      return transform;
    }

    if (!initialAnchorRect && activeNodeRect) {
      initialAnchorRect = activeNodeRect;
    }

    if (!initialAnchorRect || !draggingNodeRect || !activatorEvent) {
      return transform;
    }

    const pointer = readPointerViewportPoint(activatorEvent);
    if (!pointer) {
      return transform;
    }

    const offsetX =
      pointer.x - initialAnchorRect.left - draggingNodeRect.width / 2;
    const offsetY =
      pointer.y - initialAnchorRect.top - draggingNodeRect.height / 2;

    return {
      ...transform,
      x: transform.x + offsetX,
      y: transform.y + offsetY,
    };
  };
}

export function useSidebarThreadDragOverlayModifiers(): Modifier[] {
  return useMemo(() => [createSnapSidebarThreadDragChipToCursor()], []);
}
