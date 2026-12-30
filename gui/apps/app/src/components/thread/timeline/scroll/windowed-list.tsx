// Explicit opt-out for TanStack Virtual's mutable Virtualizer instance.
"use no memo";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type SyntheticEvent,
} from "react";
import { useComposedRefs } from "@/hooks/useComposedRefs";
import {
  defaultRangeExtractor,
  useVirtualizer,
  type Range,
} from "@/lib/virtualizer";
import { touchLruEntry } from "../model/timeline-contracts.js";
import type { TimelineWindowedItemsProps } from "./windowing-context.js";

export const DEFAULT_WINDOWING_MIN_ITEM_COUNT = 20;
export const NOOP_ITEM_REF = () => {};

const MEASUREMENT_CACHE_CAP = 2_000;
const OVERSCAN_ROWS = 4;
const MAX_PINNED_ROWS = 24;
const EMPTY_PINS: ReadonlySet<string> = new Set();
const NULL_SCROLLER = () => null;
const VIRTUAL_ROW_STYLE: CSSProperties = {
  position: "absolute",
  left: 0,
  width: "100%",
};

function watchOffsetAncestors(
  ro: ResizeObserver,
  seen: WeakSet<Element>,
  spacer: HTMLElement | null,
  scroller: HTMLElement,
): void {
  const track = (el: Element | null | undefined) => {
    if (!el || seen.has(el)) return;
    seen.add(el);
    ro.observe(el);
  };
  track(scroller);
  if (!spacer) return;
  if (!scroller.contains(spacer)) {
    track(spacer.parentElement);
    return;
  }
  for (let cur: HTMLElement | null = spacer; cur && cur !== scroller; cur = cur.parentElement) {
    for (let prev = cur.previousElementSibling; prev; prev = prev.previousElementSibling) {
      track(prev);
    }
    if (cur.parentElement && cur.parentElement !== scroller) {
      track(cur.parentElement);
    }
  }
}

function locateWindowKey(
  target: EventTarget | null,
  boundary: HTMLElement,
  keyIndex: ReadonlyMap<string, number>,
): string | null {
  let cursor = target instanceof Element ? target : null;
  while (cursor && cursor !== boundary) {
    const key = cursor.getAttribute("data-timeline-window-key");
    if (key !== null && keyIndex.has(key)) return key;
    cursor = cursor.parentElement;
  }
  return null;
}

function reattachVirtualizer(
  virtualizer: {
    scrollElement: HTMLElement | null;
    scrollOffset: number | null;
    options: { enabled?: boolean };
    _willUpdate: () => void;
  },
  scroller: HTMLElement,
  usable: boolean,
) {
  if (virtualizer.scrollElement === scroller) return;
  virtualizer.scrollOffset = scroller.scrollTop;
  if (usable && virtualizer.options.enabled) {
    virtualizer._willUpdate();
  }
}

export function TimelineWindowedItems({
  enabled,
  alwaysMountedKeys = EMPTY_PINS,
  estimateItemHeight,
  gap,
  getScrollElement,
  itemKeys,
  measurements,
  renderItem,
}: TimelineWindowedItemsProps) {
  // Threshold + hysteresis live in TimelineWindowedItemsLoader.
  const canWindow = enabled && getScrollElement !== null;
  const [hasViewportHeight, setHasViewportHeight] = useState(true);
  const [topMargin, setTopMargin] = useState(0);
  const [pinnedKeys, setPinnedKeys] = useState<readonly string[]>([]);
  const spacerElRef = useRef<HTMLDivElement>(null);
  const visibleRef = useRef(false);

  const activeWindowing = canWindow && hasViewportHeight;
  const resolveScroller = getScrollElement ?? NULL_SCROLLER;

  const keyToIndex = useMemo(
    () => new Map(itemKeys.map((k, idx) => [k, idx])),
    [itemKeys],
  );
  const pinnedIndexes = useMemo(() => {
    const out = new Set<number>();
    for (const key of alwaysMountedKeys) {
      const idx = keyToIndex.get(key);
      if (idx !== undefined) out.add(idx);
    }
    for (const key of pinnedKeys) {
      const idx = keyToIndex.get(key);
      if (idx !== undefined) out.add(idx);
    }
    return out;
  }, [alwaysMountedKeys, keyToIndex, pinnedKeys]);

  const getItemKey = useCallback(
    (idx: number) => itemKeys[idx] ?? idx,
    [itemKeys],
  );
  const estimateSize = useCallback(
    (idx: number) => {
      const key = itemKeys[idx];
      const stored = key !== undefined ? measurements.get(key) : undefined;
      return stored ?? Math.max(1, estimateItemHeight(idx));
    },
    [estimateItemHeight, itemKeys, measurements],
  );
  const measureElement = useCallback(
    (el: HTMLDivElement, entry: ResizeObserverEntry | undefined): number => {
      const idx = Number(el.dataset.index);
      const height =
        entry?.borderBoxSize[0]?.blockSize ?? el.getBoundingClientRect().height;
      const key = Number.isInteger(idx) ? itemKeys[idx] : undefined;
      if (key !== undefined && height > 0) {
        touchLruEntry(measurements, key, height, MEASUREMENT_CACHE_CAP);
      }
      return height > 0 ? height : estimateSize(idx);
    },
    [estimateSize, itemKeys, measurements],
  );
  const rangeExtractor = useCallback(
    (range: Range) => {
      const merged = new Set(defaultRangeExtractor(range));
      for (const idx of pinnedIndexes) merged.add(idx);
      return [...merged].sort((a, b) => a - b);
    },
    [pinnedIndexes],
  );
  const initialOffset = useCallback(
    () => resolveScroller()?.scrollTop ?? 0,
    [resolveScroller],
  );

  const virtualizer = useVirtualizer<HTMLElement, HTMLDivElement>({
    count: itemKeys.length,
    directDomUpdates: true,
    directDomUpdatesMode: "position",
    enabled: activeWindowing,
    estimateSize,
    gap,
    getItemKey,
    getScrollElement: resolveScroller,
    initialOffset,
    measureElement,
    overscan: OVERSCAN_ROWS,
    rangeExtractor,
    scrollMargin: topMargin,
    useFlushSync: false,
  });

  const mergedSpacerRef = useComposedRefs(spacerElRef, virtualizer.containerRef);

  const refreshMargin = useCallback(() => {
    if (!canWindow) return;
    const spacer = spacerElRef.current;
    const scroller = resolveScroller();
    if (!spacer || !scroller) return;
    const next =
      spacer.getBoundingClientRect().top -
      scroller.getBoundingClientRect().top +
      scroller.scrollTop -
      scroller.clientTop;
    setTopMargin((prev) => (Math.abs(prev - next) < 0.5 ? prev : next));
  }, [canWindow, resolveScroller]);

  // Track active visibility in a layout effect so cleanup runs synchronously
  // during React <Activity mode="hidden"> before paint and before any
  // ResizeObserver height-0 callback can un-window a hidden thread.
  useLayoutEffect(() => {
    visibleRef.current = true;
    return () => {
      visibleRef.current = false;
    };
  }, []);

  // Passive effects run after ancestor refs (like BottomAnchoredScrollBody's
  // scrollAreaRef) attach and restore scrollTop — including after React
  // <Activity> transitions hidden -> visible, where child useLayoutEffect runs
  // before the parent ref re-attaches and TanStack Virtual's _willUpdate() sees
  // null. Re-sync scrollOffset and re-attach the virtualizer here so scroll
  // listeners never stay detached.
  useEffect(() => {
    if (!canWindow) return;
    let rafId: number | null = null;
    let ro: ResizeObserver | null = null;

    const bind = (): boolean => {
      if (!visibleRef.current) return false;
      const scroller = resolveScroller();
      if (!scroller) return false;
      const tracked = new WeakSet<Element>();

      const reconcile = () => {
        if (!visibleRef.current) return;
        const usable = scroller.clientHeight > 0;
        setHasViewportHeight(usable);
        refreshMargin();
        if (ro) watchOffsetAncestors(ro, tracked, spacerElRef.current, scroller);
        reattachVirtualizer(virtualizer, scroller, usable);
      };

      if (typeof ResizeObserver !== "undefined") {
        ro = new ResizeObserver(reconcile);
      }
      reconcile();
      return true;
    };

    if (!bind()) {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        bind();
      });
    }
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      ro?.disconnect();
    };
  }, [activeWindowing, canWindow, refreshMargin, resolveScroller, virtualizer]);

  const pinOnInteract = useCallback(
    (event: SyntheticEvent<HTMLDivElement>) => {
      const spacer = spacerElRef.current;
      if (!spacer) return;
      const key = locateWindowKey(event.target, spacer, keyToIndex);
      if (key === null) return;
      setPinnedKeys((prev) => [
        ...prev.filter((item) => item !== key),
        key,
      ].slice(-MAX_PINNED_ROWS));
    },
    [keyToIndex],
  );

  if (!activeWindowing) {
    return (
      <>
        {itemKeys.map((_, idx) =>
          renderItem(idx, {
            itemIndex: undefined,
            itemRef: NOOP_ITEM_REF,
            itemStyle: undefined,
            windowingEnabled: false,
          }),
        )}
      </>
    );
  }

  const mountedByIndex = new Map(
    virtualizer.getVirtualItems().map((entry) => [entry.index, entry]),
  );
  for (const idx of pinnedIndexes) {
    const cached = virtualizer.measurementsCache[idx];
    if (cached !== undefined) mountedByIndex.set(idx, cached);
  }
  const ordered = [...mountedByIndex.values()].sort((a, b) => a.index - b.index);

  return (
    <div
      ref={mergedSpacerRef}
      className="relative w-full [overflow-anchor:none]"
      data-timeline-virtual-spacer=""
      onClickCapture={pinOnInteract}
      onFocusCapture={pinOnInteract}
    >
      {ordered.map((entry) =>
        renderItem(entry.index, {
          itemIndex: entry.index,
          itemRef: virtualizer.measureElement,
          itemStyle: VIRTUAL_ROW_STYLE,
          windowingEnabled: true,
        }),
      )}
    </div>
  );
}
