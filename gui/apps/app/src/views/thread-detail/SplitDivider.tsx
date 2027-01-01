import {
  useCallback,
  useEffect,
  useRef,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  createSplitResizeFlexPair,
  createSplitResizeSnapSession,
} from "@/lib/split/resize";

function findScrollHost(el: HTMLElement): HTMLElement | null {
  for (let cur = el.parentElement; cur; cur = cur.parentElement) {
    const ov = window.getComputedStyle(cur).overflowY;
    if ((ov === "auto" || ov === "scroll") && cur.scrollHeight > cur.clientHeight) {
      return cur;
    }
  }
  return null;
}

// Temporarily hide far-offscreen timeline rows during drag resize to keep 60fps layout.
function freezeOffscreenRows(a: HTMLElement, b: HTMLElement): () => void {
  const rows = [
    ...a.querySelectorAll<HTMLElement>("[data-timeline-row-id]"),
    ...b.querySelectorAll<HTMLElement>("[data-timeline-row-id]"),
  ];
  const hostRects = new Map<HTMLElement, DOMRect>();
  const toHide: Array<{
    el: HTMLElement;
    height: number;
    intrinsic: string;
    visibility: string;
  }> = [];

  for (const row of rows) {
    const host = findScrollHost(row);
    if (!host) continue;
    let hostRect = hostRects.get(host);
    if (!hostRect) {
      hostRect = host.getBoundingClientRect();
      hostRects.set(host, hostRect);
    }
    const r = row.getBoundingClientRect();
    const pad = hostRect.height;
    if (r.height <= 0) continue;
    if (r.bottom < hostRect.top - pad || r.top > hostRect.bottom + pad) {
      toHide.push({
        el: row,
        height: r.height,
        intrinsic: row.style.containIntrinsicBlockSize,
        visibility: row.style.contentVisibility,
      });
    }
  }

  for (const item of toHide) {
    item.el.style.containIntrinsicBlockSize = `${item.height}px`;
    item.el.style.contentVisibility = "hidden";
  }

  return () => {
    for (const item of toHide) {
      item.el.style.containIntrinsicBlockSize = item.intrinsic;
      item.el.style.contentVisibility = item.visibility;
    }
  };
}

export function SplitDivider({
  boundaryIndex,
  childCount,
  dir,
  hidden,
  onResize,
}: {
  boundaryIndex: number;
  childCount: number;
  dir: "row" | "col";
  hidden: boolean;
  onResize: (fraction: number) => void;
}) {
  const isRow = dir === "row";
  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanupRef.current?.(), []);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      cleanupRef.current?.();
      const hit = event.currentTarget;
      const bar = hit.parentElement;
      if (!(bar instanceof HTMLDivElement)) return;
      const prev = bar.previousElementSibling;
      const next = bar.nextElementSibling;
      if (!(prev instanceof HTMLElement) || !(next instanceof HTMLElement)) {
        return;
      }

      const r1 = prev.getBoundingClientRect();
      const r2 = next.getBoundingClientRect();
      const start = isRow ? r1.left : r1.top;
      const end = isRow ? r2.right : r2.bottom;
      if (end - start <= 0) return;

      const pointerId = event.pointerId;
      hit.setPointerCapture(pointerId);
      bar.dataset.dragging = "true";

      const snap = createSplitResizeSnapSession(bar, isRow ? "x" : "y", {
        boundaryIndex,
        childCount,
      });
      snap.resolve({ end, pointer: isRow ? event.clientX : event.clientY, start });

      const flexPair = createSplitResizeFlexPair(prev, next);
      const unfreeze = freezeOffscreenRows(prev, next);
      let latestFraction: number | null = null;
      let done = false;

      const onMove = (e: PointerEvent) => {
        if (e.pointerId !== pointerId) return;
        const { fraction } = snap.resolve({
          end,
          pointer: isRow ? e.clientX : e.clientY,
          start,
        });
        latestFraction = fraction;
        flexPair.apply(fraction);
      };

      const finish = (commit: boolean) => {
        if (done) return;
        done = true;
        cleanupRef.current = null;
        delete bar.dataset.dragging;
        hit.removeEventListener("pointermove", onMove);
        hit.removeEventListener("pointerup", onUp);
        hit.removeEventListener("pointercancel", onCancel);
        hit.removeEventListener("lostpointercapture", onCancel);
        if (hit.hasPointerCapture?.(pointerId)) hit.releasePointerCapture(pointerId);
        snap.clear();
        unfreeze();
        if (commit && latestFraction !== null) onResize(latestFraction);
        else flexPair.restore();
      };

      const onUp = (e: PointerEvent) => {
        if (e.pointerId === pointerId) finish(true);
      };
      const onCancel = (e: PointerEvent) => {
        if (e.pointerId === pointerId) finish(false);
      };

      hit.addEventListener("pointermove", onMove);
      hit.addEventListener("pointerup", onUp);
      hit.addEventListener("pointercancel", onCancel);
      hit.addEventListener("lostpointercapture", onCancel);
      cleanupRef.current = () => finish(false);
    },
    [boundaryIndex, childCount, isRow, onResize],
  );

  return (
    <div
      role="separator"
      data-split-resize-grid-boundary={boundaryIndex}
      data-split-resize-grid-count={childCount}
      aria-orientation={isRow ? "vertical" : "horizontal"}
      className={cn(
        "group relative z-[25] flex-shrink-0 bg-border-seam transition-colors hover:bg-foreground/40 data-[dragging]:bg-foreground/40",
        hidden && "invisible pointer-events-none",
        isRow ? "w-px cursor-col-resize" : "h-px cursor-row-resize",
      )}
    >
      <div
        aria-hidden
        data-split-divider-hit-target=""
        onPointerDown={onPointerDown}
        className={cn(
          "absolute z-10 touch-none bg-transparent",
          isRow
            ? "-left-1.5 top-0 h-full w-3 cursor-col-resize"
            : "left-0 -top-1.5 h-3 w-full cursor-row-resize",
        )}
      />
    </div>
  );
}
