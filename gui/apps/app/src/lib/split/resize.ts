import { clampSplitPairFraction } from "@/lib/split/layout";

const CAPTURE_PX = 12;
const RELEASE_PX = 30;

const GUIDE_CLASS = {
  x: "pointer-events-none fixed z-[100] w-px -translate-x-1/2 bg-ring/50",
  y: "pointer-events-none fixed z-[100] h-px -translate-y-1/2 bg-ring/50",
};

type Axis = keyof typeof GUIDE_CLASS;

/** Resizes two neighbours during a drag without React. Only their flex-grow moves; its sum stays the same. */
export function createSplitResizeFlexPair(
  previous: HTMLElement,
  next: HTMLElement,
  ownerWindow: Window = window,
) {
  const grow = (element: HTMLElement) =>
    Number.parseFloat(ownerWindow.getComputedStyle(element).flexGrow);
  const sum = grow(previous) + grow(next);
  const total = sum > 0 ? sum : 1;
  const inline = [previous.style.flex, next.style.flex] as const;
  return {
    apply(fraction: number): void {
      previous.style.flex = `${total * fraction} 1 0px`;
      next.style.flex = `${total * (1 - fraction)} 1 0px`;
    },
    restore(): void {
      [previous.style.flex, next.style.flex] = inline;
    },
  };
}

/** Where the divider's middle sits when all children are equally big. */
function readSnapPoint(
  divider: HTMLElement,
  axis: Axis,
  { boundaryIndex, childCount }: { boundaryIndex: number; childCount: number },
) {
  const dividerRect = divider.getBoundingClientRect();
  const grid = divider
    .closest("[data-split-resize-grid-root]")
    ?.getBoundingClientRect();
  if (!grid || boundaryIndex < 1 || boundaryIndex >= childCount) return null;
  const [start, length, thickness] =
    axis === "x"
      ? [grid.left, grid.width, dividerRect.width]
      : [grid.top, grid.height, dividerRect.height];
  const at =
    start + (boundaryIndex * (length + thickness)) / childCount - thickness / 2;
  return { at, grid, thickness };
}

function showGuide(axis: Axis, at: number, grid: DOMRect): HTMLElement {
  const guide = document.createElement("div");
  guide.setAttribute("aria-hidden", "true");
  guide.dataset.splitResizeSnapGuide = axis;
  guide.className = GUIDE_CLASS[axis];
  Object.assign(
    guide.style,
    axis === "x"
      ? { height: `${grid.height}px`, left: `${at}px`, top: `${grid.top}px` }
      : { left: `${grid.left}px`, top: `${at}px`, width: `${grid.width}px` },
  );
  document.body.append(guide);
  return guide;
}

/**
 * Makes a dragged divider stick to the point where all children are equally big. The layout is read once, here:
 * reading it on every pointer move would force a reflow each time.
 */
export function createSplitResizeSnapSession(
  divider: HTMLElement,
  axis: Axis,
  target: { boundaryIndex: number; childCount: number },
) {
  const snap = readSnapPoint(divider, axis, target);
  let guide: HTMLElement | null = null;
  let lastPointer: number | null = null;
  // Where a fast move jumped over the point. The snap also holds near there.
  let crossedAt: number | null = null;
  let leaving = false;

  function clear(): void {
    guide?.remove();
    guide = null;
    lastPointer = null;
    crossedAt = null;
    leaving = false;
  }

  /** Whether the divider sticks to `at` for this pointer event. */
  function holds(at: number, pointer: number): boolean {
    const isNear = (point: number | null, px: number) =>
      point !== null && Math.abs(pointer - point) <= px;
    const crossed =
      lastPointer !== null && (lastPointer - at) * (pointer - at) < 0;
    lastPointer = pointer;
    const sticks = crossed || isNear(at, guide ? RELEASE_PX : CAPTURE_PX);
    if (sticks) crossedAt = isNear(at, RELEASE_PX) ? null : pointer;
    if (sticks || (guide && isNear(crossedAt, RELEASE_PX))) {
      leaving = false;
      return true;
    }
    if (!guide) return false;
    // One event out of range may be noise. The second one lets go.
    leaving = !leaving;
    return leaving;
  }

  return {
    clear,
    resolve({
      end,
      pointer,
      start,
    }: {
      end: number;
      pointer: number;
      start: number;
    }) {
      const size = end - start;
      if (size <= 0) {
        clear();
        return { coordinate: start + size / 2, fraction: 0.5, snapped: false };
      }
      if (snap) {
        // The saved sizes don't include the divider.
        const inset = snap.thickness / 2;
        const room = size - snap.thickness;
        const fraction = (snap.at - inset - start) / room;
        const reachable = clampSplitPairFraction(fraction) === fraction;
        if (reachable && holds(snap.at, pointer)) {
          const coordinate = start + inset + room * fraction;
          guide ??= showGuide(axis, coordinate, snap.grid);
          return { coordinate, fraction, snapped: true };
        }
        guide?.remove();
        guide = null;
        crossedAt = null;
      }
      const fraction = clampSplitPairFraction((pointer - start) / size);
      return { coordinate: start + size * fraction, fraction, snapped: false };
    },
  };
}
