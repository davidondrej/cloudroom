import type { ClientRect, Collision, UniqueIdentifier } from "@dnd-kit/core";
import { SIDEBAR_CONTENT_SELECTOR } from "@/components/ui/sidebar.js";
import {
  getSidebarThreadRowDroppableId,
  parseSidebarThreadRowDroppableId,
} from "../sidebarThreadRowDroppable";
import {
  NEST_CANCEL_OFFSET_PX,
  type ResolveThreadRowNestCollisionsArgs,
} from "./types";

const SIDEBAR_ROOT_SELECTOR = '[data-sidebar="sidebar"]';
const DND_CAPTURE_ROOT_SELECTOR =
  '[data-sidebar-dnd-root], [data-sidebar="sidebar"]';

export interface CapturedRowGeometry {
  rects: Map<string, ClientRect>;
  scroller: HTMLElement | null;
  originScrollTop: number;
  originScrollLeft: number;
}

export function createEmptyRowGeometry(): CapturedRowGeometry {
  return {
    rects: new Map(),
    scroller: null,
    originScrollTop: 0,
    originScrollLeft: 0,
  };
}

export function readGeometryScrollDelta(geometry: CapturedRowGeometry): {
  x: number;
  y: number;
} {
  if (!geometry.scroller) {
    return { x: 0, y: 0 };
  }
  return {
    x: geometry.scroller.scrollLeft - geometry.originScrollLeft,
    y: geometry.scroller.scrollTop - geometry.originScrollTop,
  };
}

function pointInsideRect(
  point: { x: number; y: number },
  rect: ClientRect,
): boolean {
  return (
    point.x >= rect.left &&
    point.x <= rect.right &&
    point.y >= rect.top &&
    point.y <= rect.bottom
  );
}

function shiftRectByScroll(
  rect: ClientRect,
  scrollDelta: { x: number; y: number },
): ClientRect {
  if (scrollDelta.x === 0 && scrollDelta.y === 0) {
    return rect;
  }
  return {
    top: rect.top - scrollDelta.y,
    bottom: rect.bottom - scrollDelta.y,
    left: rect.left - scrollDelta.x,
    right: rect.right - scrollDelta.x,
    width: rect.width,
    height: rect.height,
  };
}

export function isPointerInsideSidebar(
  pointer: { x: number; y: number } | null,
): boolean {
  if (pointer === null || typeof document.elementsFromPoint !== "function") {
    return true;
  }
  const hitStack = document.elementsFromPoint(pointer.x, pointer.y);
  for (const element of hitStack) {
    if (element.closest(SIDEBAR_ROOT_SELECTOR) !== null) {
      return true;
    }
  }
  return false;
}

function locateSidebarRoot(
  activatorEvent: Event | null,
  activeThreadId: string,
): HTMLElement | null {
  if (activatorEvent?.target instanceof Element) {
    const fromActivator = activatorEvent.target.closest<HTMLElement>(
      DND_CAPTURE_ROOT_SELECTOR,
    );
    if (fromActivator) return fromActivator;
  }
  if (typeof document === "undefined") {
    return null;
  }
  const roots = document.querySelectorAll<HTMLElement>(
    DND_CAPTURE_ROOT_SELECTOR,
  );
  if (roots.length === 1) {
    return roots[0] ?? null;
  }
  for (const root of roots) {
    const rows = root.querySelectorAll<HTMLElement>("[data-sidebar-thread-id]");
    for (const row of rows) {
      if (row.dataset.sidebarThreadId === activeThreadId) {
        return root;
      }
    }
  }
  return roots[0] ?? null;
}

function locateScrollContainer(root: HTMLElement): HTMLElement | null {
  return (
    root.closest<HTMLElement>(SIDEBAR_CONTENT_SELECTOR) ??
    root.querySelector<HTMLElement>(SIDEBAR_CONTENT_SELECTOR)
  );
}

/**
 * Captures pre-collapse DOM bounding boxes and scroll origin for every mounted
 * thread row once upon drag activation (never on ordinary clicks).
 */
export function captureMountedThreadRowRects(
  activatorEvent: Event | null,
  activeThreadId: string,
): CapturedRowGeometry {
  const sidebar = locateSidebarRoot(activatorEvent, activeThreadId);
  if (!sidebar) {
    return createEmptyRowGeometry();
  }

  const scroller = locateScrollContainer(sidebar);
  const rects = new Map<string, ClientRect>();

  for (const row of sidebar.querySelectorAll<HTMLElement>(
    "[data-sidebar-thread-id]",
  )) {
    const threadId = row.dataset.sidebarThreadId;
    if (!threadId) continue;
    const rect = row.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      rects.set(threadId, {
        top: rect.top,
        left: rect.left,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      });
    }
  }

  return {
    rects,
    scroller,
    originScrollTop: scroller?.scrollTop ?? 0,
    originScrollLeft: scroller?.scrollLeft ?? 0,
  };
}

export function seedThreadRowRectsFromDroppables(
  droppableRects: ReadonlyMap<UniqueIdentifier, ClientRect>,
): CapturedRowGeometry {
  const rects = new Map<string, ClientRect>();
  for (const [id, rect] of droppableRects) {
    if (typeof id !== "string") continue;
    const threadId = parseSidebarThreadRowDroppableId(id);
    if (threadId !== null) {
      rects.set(threadId, rect);
    }
  }
  return {
    rects,
    scroller: null,
    originScrollTop: 0,
    originScrollLeft: 0,
  };
}

interface RowCandidate {
  collision: Collision;
  threadId: string;
  rect: ClientRect | undefined;
  retaining: boolean;
}

function partitionRowCollisions(
  collisions: readonly Collision[],
  droppableRects: ReadonlyMap<UniqueIdentifier, ClientRect>,
): { primaryRow: RowCandidate | null; nonRowCollisions: Collision[] } {
  let primaryRow: RowCandidate | null = null;
  const nonRowCollisions: Collision[] = [];

  for (const entry of collisions) {
    const threadId =
      typeof entry.id === "string"
        ? parseSidebarThreadRowDroppableId(entry.id)
        : null;
    if (threadId === null) {
      nonRowCollisions.push(entry);
    } else if (primaryRow === null) {
      primaryRow = {
        collision: entry,
        threadId,
        rect: droppableRects.get(entry.id),
        retaining: false,
      };
    }
  }

  return { primaryRow, nonRowCollisions };
}

function findFallbackRowCandidate(
  pointer: { x: number; y: number },
  fallbackRowRects: ReadonlyMap<string, ClientRect>,
  droppableRects: ReadonlyMap<UniqueIdentifier, ClientRect>,
  scrollDelta: { x: number; y: number },
): RowCandidate | null {
  for (const [threadId, originalRect] of fallbackRowRects) {
    const droppableId = getSidebarThreadRowDroppableId(threadId);
    // Restrict fallback to rows that are still mounted/registered in dnd-kit.
    if (!droppableRects.has(droppableId)) {
      continue;
    }
    const translated = shiftRectByScroll(originalRect, scrollDelta);
    if (pointInsideRect(pointer, translated)) {
      return {
        collision: { id: droppableId },
        threadId,
        rect: translated,
        retaining: false,
      };
    }
  }
  return null;
}

function evaluateRowNestBand(args: {
  threadId: string;
  rect: ClientRect;
  pointer: { x: number; y: number };
  getBandFraction: (threadId: string) => number | null;
  draggedLeft: number | null;
  retaining: boolean;
  retainedRect: ClientRect | null;
}): { threadId: string; relativeY: number; inNestBand: boolean } | null {
  const {
    threadId,
    rect,
    pointer,
    getBandFraction,
    draggedLeft,
    retaining,
    retainedRect,
  } = args;

  if (rect.height <= 0) return null;
  const withinHorizontalBounds =
    pointer.x >= rect.left && pointer.x <= rect.left + rect.width;
  if (!withinHorizontalBounds) return null;

  const withinVerticalRow = pointer.y >= rect.top && pointer.y <= rect.bottom;
  const withinRetainedCorridor =
    retaining &&
    ((retainedRect !== null &&
      pointer.y >= Math.min(rect.top, retainedRect.top) &&
      pointer.y <= Math.max(rect.bottom, retainedRect.bottom)) ||
      (pointer.y > rect.bottom && pointer.y <= rect.bottom + rect.height));

  if (!withinVerticalRow && !withinRetainedCorridor) {
    return null;
  }

  const pulledLeftToCancel =
    draggedLeft !== null && draggedLeft <= rect.left - NEST_CANCEL_OFFSET_PX;
  if (withinRetainedCorridor) {
    return {
      threadId,
      relativeY: 1,
      inNestBand: !pulledLeftToCancel,
    };
  }

  const relativeY = (pointer.y - rect.top) / rect.height;
  const bandFraction = getBandFraction(threadId);
  const insideCenterBand =
    bandFraction !== null && Math.abs(relativeY - 0.5) <= bandFraction / 2;

  return {
    threadId,
    relativeY,
    inNestBand: !pulledLeftToCancel && insideCenterBand,
  };
}

export function resolveThreadRowNestCollisions(
  args: ResolveThreadRowNestCollisionsArgs,
): Collision[] {
  const {
    collisions,
    draggedLeft = null,
    droppableRects,
    pointerCoordinates,
    getBandFraction,
    fallbackRowRects,
    fallbackScrollDelta = { x: 0, y: 0 },
    retainedRect = null,
    retainedThreadId = null,
    onRowPointer,
    onResolvedRow,
    holdNestCandidate = (threadId) => threadId !== null,
  } = args;

  const { primaryRow, nonRowCollisions } = partitionRowCollisions(
    collisions,
    droppableRects,
  );

  let selected = primaryRow;
  const pointerHitsSelected =
    pointerCoordinates !== null &&
    selected?.rect !== undefined &&
    pointInsideRect(pointerCoordinates, selected.rect);

  if (!pointerHitsSelected && pointerCoordinates && fallbackRowRects) {
    const fromFallback = findFallbackRowCandidate(
      pointerCoordinates,
      fallbackRowRects,
      droppableRects,
      fallbackScrollDelta,
    );
    if (fromFallback) {
      selected = fromFallback;
    }
  }

  if (selected === null && retainedThreadId !== null) {
    const retainedDroppableId =
      getSidebarThreadRowDroppableId(retainedThreadId);
    selected = {
      collision: { id: retainedDroppableId },
      threadId: retainedThreadId,
      rect: droppableRects.get(retainedDroppableId),
      retaining: true,
    };
  }

  const evaluation =
    selected && selected.rect && pointerCoordinates
      ? evaluateRowNestBand({
          threadId: selected.threadId,
          rect: selected.rect,
          pointer: pointerCoordinates,
          getBandFraction,
          draggedLeft,
          retaining: selected.retaining,
          retainedRect,
        })
      : null;

  if (evaluation && selected?.rect) {
    onResolvedRow?.({
      threadId: evaluation.threadId,
      rect: selected.rect,
      retaining: selected.retaining,
    });
  }

  const candidateId = evaluation?.inNestBand ? evaluation.threadId : null;
  const nestApproved = holdNestCandidate(candidateId) && candidateId !== null;

  if (evaluation) {
    onRowPointer?.({
      threadId: evaluation.threadId,
      relativeY: evaluation.relativeY,
      nesting: nestApproved,
    });
  }

  return nestApproved && selected !== null
    ? [selected.collision, ...nonRowCollisions]
    : nonRowCollisions;
}
