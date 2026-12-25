import { useEffect, type RefObject } from "react";
import { getDiffShadowRoots } from "@/components/diff/patch-utils";

export const SOURCE_VIEWPORT_ATTR = "data-room-source-code-viewport";

const TARGET_LINE_ATTR = "data-room-source-code-target-line";
const MAX_SCROLL_FRAMES = 40;

interface VisibleLineWindow {
  firstLine: number;
  firstTop: number;
  lastBottom: number;
  lastLine: number;
}

export function findSourceViewport(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[${SOURCE_VIEWPORT_ATTR}]`);
}

export function computeTargetScrollTop(input: {
  gapBlockPx: number;
  lineHeightPx: number;
  scrollTop: number;
  targetLine: number;
  viewportHeight: number;
  viewportTop: number;
  visibleWindow: VisibleLineWindow | null;
}): number | null {
  const {
    gapBlockPx,
    lineHeightPx,
    scrollTop,
    targetLine,
    viewportHeight,
    viewportTop,
    visibleWindow,
  } = input;
  const half = viewportHeight / 2;

  if (visibleWindow === null) {
    return Math.max(0, gapBlockPx + (targetLine - 1) * lineHeightPx - half);
  }
  if (targetLine > visibleWindow.lastLine) {
    const ahead =
      visibleWindow.lastBottom -
      viewportTop +
      (targetLine - visibleWindow.lastLine - 1) * lineHeightPx;
    return scrollTop + Math.max(0, ahead - half);
  }
  if (targetLine < visibleWindow.firstLine) {
    const behind =
      viewportTop -
      visibleWindow.firstTop +
      (visibleWindow.firstLine - targetLine) * lineHeightPx;
    return Math.max(0, scrollTop - behind - half);
  }
  return null;
}

function searchRootsOf(container: HTMLElement): ParentNode[] {
  return [container, ...getDiffShadowRoots(container)];
}

function stripTargetMarkers(roots: readonly ParentNode[]): void {
  for (const root of roots) {
    for (const el of root.querySelectorAll(`[${TARGET_LINE_ATTR}]`)) {
      el.removeAttribute(TARGET_LINE_ATTR);
      el.removeAttribute("data-selected-line");
    }
  }
}

function findLineInRoots(
  roots: readonly ParentNode[],
  lineNumber: number,
): HTMLElement | null {
  const query = `[data-line="${lineNumber}"]`;
  let fallback: HTMLElement | null = null;
  for (const root of roots) {
    for (const el of root.querySelectorAll(query)) {
      if (!(el instanceof HTMLElement)) continue;
      if (el.dataset.lineIndex !== undefined) return el;
      fallback ??= el;
    }
  }
  return fallback;
}

function readVisibleLineWindow(
  roots: readonly ParentNode[],
): VisibleLineWindow | null {
  let firstLine = Infinity;
  let firstTop = 0;
  let lastLine = -Infinity;
  let lastBottom = 0;

  for (const root of roots) {
    for (const el of root.querySelectorAll<HTMLElement>(
      "[data-line][data-line-index]",
    )) {
      const n = Number(el.dataset.line);
      if (!Number.isFinite(n)) continue;
      const rect = el.getBoundingClientRect();
      if (n < firstLine) {
        firstLine = n;
        firstTop = rect.top;
      }
      if (n > lastLine) {
        lastLine = n;
        lastBottom = rect.bottom;
      }
    }
  }
  return Number.isFinite(firstLine)
    ? { firstLine, firstTop, lastBottom, lastLine }
    : null;
}

export function useSourceCodeTargetScroll(args: {
  containerRef: RefObject<HTMLDivElement | null>;
  contents: string;
  fileName: string;
  gapBlockPx: number;
  isHighlighted: boolean;
  isReady: boolean;
  lineHeightPx: number;
  targetLineNumber: number | null;
}): void {
  const {
    containerRef,
    contents,
    fileName,
    gapBlockPx,
    isHighlighted,
    isReady,
    lineHeightPx,
    targetLineNumber,
  } = args;

  useEffect(() => {
    if (!isReady) return;
    const initialContainer = containerRef.current;
    let pendingFrame: number | null = null;
    let remainingFrames = MAX_SCROLL_FRAMES;

    function step(): void {
      const container = containerRef.current;
      if (container === null) return;
      const roots = searchRootsOf(container);
      stripTargetMarkers(roots);
      if (targetLineNumber === null) return;

      const viewport = findSourceViewport(container);
      const targetEl = findLineInRoots(roots, targetLineNumber);
      if (targetEl !== null) {
        targetEl.setAttribute(TARGET_LINE_ATTR, "");
        targetEl.setAttribute("data-selected-line", "single");
        if (viewport !== null) {
          const lineBox = targetEl.getBoundingClientRect();
          const vpBox = viewport.getBoundingClientRect();
          viewport.scrollTop +=
            lineBox.top + lineBox.height / 2 - (vpBox.top + vpBox.height / 2);
        }
        return;
      }

      if (viewport !== null) {
        const vpBox = viewport.getBoundingClientRect();
        const nextTop = computeTargetScrollTop({
          gapBlockPx,
          lineHeightPx,
          scrollTop: viewport.scrollTop,
          targetLine: targetLineNumber,
          viewportHeight: vpBox.height,
          viewportTop: vpBox.top,
          visibleWindow: readVisibleLineWindow(roots),
        });
        if (nextTop !== null) viewport.scrollTop = nextTop;
      }

      remainingFrames -= 1;
      if (remainingFrames > 0) {
        pendingFrame = window.requestAnimationFrame(step);
      }
    }

    step();
    return () => {
      if (initialContainer !== null) {
        stripTargetMarkers(searchRootsOf(initialContainer));
      }
      if (pendingFrame !== null) window.cancelAnimationFrame(pendingFrame);
    };
  }, [
    containerRef,
    contents,
    fileName,
    gapBlockPx,
    isHighlighted,
    isReady,
    lineHeightPx,
    targetLineNumber,
  ]);
}
