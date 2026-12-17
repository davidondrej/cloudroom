import {
  createContext,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  SIDEBAR_CONTENT_SELECTOR,
  useSidebarContentElementRef,
} from "@/components/ui/sidebar.js";
import {
  encodeSidebarWindowedNavigationEntries,
  SIDEBAR_WINDOWED_NAV_ATTRIBUTE,
  type SidebarWindowedNavigationEntry,
} from "./sidebarThreadShortcuts";
import { recordSidebarWindowChurn } from "@/lib/perf";

const WINDOW_VIEWPORT_MARGIN_PX = 720;
const WINDOW_UNMOUNT_MARGIN_PX = 1_440;
const DEFAULT_ROW_HEIGHT_PX = 30;
export const SELECTED_NEIGHBORHOOD_RADIUS = 15;

export function addItemKeyRange(
  keys: Set<string>,
  itemKeys: readonly string[],
  startIndex: number,
  endIndexExclusive: number,
): void {
  const from = Math.max(0, startIndex);
  const to = Math.min(itemKeys.length, endIndexExclusive);
  for (let index = from; index < to; index += 1) {
    const key = itemKeys[index];
    if (key) keys.add(key);
  }
}

interface MeasuredItemHeight {
  height: number;
  rows: number;
}

interface SidebarWindowedItemsProps {
  itemKeys: readonly string[];
  focusItemKey?: string;
  estimateRows: (index: number) => number;
  alwaysMountedKeys?: ReadonlySet<string>;
  getNavigationEntries?: (
    index: number,
  ) => readonly SidebarWindowedNavigationEntry[];
  renderItem: (index: number) => ReactNode;
}

const EMPTY_KEY_SET: ReadonlySet<string> = new Set();

const SidebarWindowedOrderContext = createContext<object | null>(null);

interface SidebarHeightCache {
  heights: ReadonlyMap<string, MeasuredItemHeight>;
  rowHeight: number;
}

const INITIAL_HEIGHT_CACHE: SidebarHeightCache = {
  heights: new Map(),
  rowHeight: DEFAULT_ROW_HEIGHT_PX,
};

function SidebarWindowedRow({
  itemKey,
  onNode,
  navigationValue,
  placeholderHeight,
  children,
}: {
  itemKey: string;
  onNode: (key: string, node: HTMLDivElement | null) => void;
  navigationValue: string | undefined;
  placeholderHeight: number | undefined;
  children: ReactNode;
}) {
  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      onNode(itemKey, node);
    },
    [itemKey, onNode],
  );
  return (
    <div
      ref={setRef}
      data-sidebar-windowed-item=""
      {...(navigationValue !== undefined
        ? { [SIDEBAR_WINDOWED_NAV_ATTRIBUTE]: navigationValue }
        : undefined)}
      style={
        placeholderHeight === undefined
          ? undefined
          : { height: placeholderHeight }
      }
    >
      {children}
    </div>
  );
}

export function SidebarWindowedItems({
  itemKeys,
  focusItemKey,
  estimateRows,
  alwaysMountedKeys = EMPTY_KEY_SET,
  getNavigationEntries,
  renderItem,
}: SidebarWindowedItemsProps) {
  const scrollElementRef = useSidebarContentElementRef();
  const windowingEnabled = itemKeys.length > 0 && scrollElementRef !== null;

  const [realizedKeys, setRealizedKeys] =
    useState<ReadonlySet<string>>(EMPTY_KEY_SET);
  const [heightCache, setHeightCache] =
    useState<SidebarHeightCache>(INITIAL_HEIGHT_CACHE);
  const wrapperByKeyRef = useRef(new Map<string, HTMLDivElement>());
  const keyByWrapperRef = useRef(new Map<Element, string>());
  const enterObserverRef = useRef<IntersectionObserver | null>(null);
  const leaveObserverRef = useRef<IntersectionObserver | null>(null);
  const prevRealizedRef = useRef(realizedKeys);
  const enterStartedAtRef = useRef<number | null>(null);
  const rowsByKeyRef = useRef(new Map<string, number>());

  const keySignature = useMemo(() => itemKeys.join("\u0000"), [itemKeys]);
  const ancestorOrder = useContext(SidebarWindowedOrderContext);
  const order = useMemo(
    () => ({ ancestorOrder, keySignature }),
    [ancestorOrder, keySignature],
  );

  const itemRows = itemKeys.map((_, index) =>
    Math.max(1, estimateRows(index)),
  );

  useLayoutEffect(() => {
    const nextRows = new Map<string, number>();
    for (let index = 0; index < itemKeys.length; index += 1) {
      const key = itemKeys[index];
      const rows = itemRows[index];
      if (key !== undefined && rows !== undefined) {
        nextRows.set(key, rows);
      }
    }
    rowsByKeyRef.current = nextRows;
  });

  useLayoutEffect(() => {
    if (!focusItemKey) return;
    const wrapper = wrapperByKeyRef.current.get(focusItemKey);
    const target = wrapper?.querySelector<HTMLElement>(
      "a[data-sidebar-thread-id], button[aria-expanded]",
    );
    target?.focus();
  }, [focusItemKey]);

  const handleWrapperNode = useCallback(
    (key: string, node: HTMLDivElement | null) => {
      const previous = wrapperByKeyRef.current.get(key);
      if (previous && previous !== node) {
        keyByWrapperRef.current.delete(previous);
        enterObserverRef.current?.unobserve(previous);
        leaveObserverRef.current?.unobserve(previous);
      }
      if (node) {
        wrapperByKeyRef.current.set(key, node);
        keyByWrapperRef.current.set(node, key);
        enterObserverRef.current?.observe(node);
        leaveObserverRef.current?.observe(node);
      } else {
        wrapperByKeyRef.current.delete(key);
      }
    },
    [],
  );

  const resolveScrollElement = useCallback((): Element | null => {
    const fromRef = scrollElementRef?.current ?? null;
    if (fromRef) {
      return fromRef;
    }
    const firstWrapper = wrapperByKeyRef.current.values().next();
    return firstWrapper.done
      ? null
      : firstWrapper.value.closest(SIDEBAR_CONTENT_SELECTOR);
  }, [scrollElementRef]);

  const recordMeasuredHeights = useCallback(
    (measurements: ReadonlyArray<readonly [string, number]>) => {
      if (measurements.length === 0) return;
      setHeightCache((previous) => {
        let nextHeights: Map<string, MeasuredItemHeight> | null = null;
        let rowHeight = previous.rowHeight;
        for (const [key, height] of measurements) {
          if (height <= 0) continue;
          const rows = rowsByKeyRef.current.get(key) ?? 0;
          const perRow = rows > 0 ? height / rows : 0;
          if (perRow >= 20 && perRow <= 80) {
            rowHeight = perRow;
          }
          const existing = (nextHeights ?? previous.heights).get(key);
          if (
            existing &&
            existing.height === height &&
            existing.rows === rows
          ) {
            continue;
          }
          if (nextHeights === null) nextHeights = new Map(previous.heights);
          nextHeights.set(key, { height, rows });
        }
        if (nextHeights === null && rowHeight === previous.rowHeight) {
          return previous;
        }
        return { heights: nextHeights ?? previous.heights, rowHeight };
      });
    },
    [],
  );

  useLayoutEffect(() => {
    if (!windowingEnabled) {
      if (realizedKeys.size > 0) {
        setRealizedKeys(EMPTY_KEY_SET);
      }
      return;
    }

    const keySet = new Set(itemKeys);
    setHeightCache((previous) => {
      let hasStale = false;
      for (const key of previous.heights.keys()) {
        if (!keySet.has(key)) {
          hasStale = true;
          break;
        }
      }
      if (!hasStale) return previous;
      const nextHeights = new Map<string, MeasuredItemHeight>();
      for (const [key, entry] of previous.heights) {
        if (keySet.has(key)) nextHeights.set(key, entry);
      }
      return { heights: nextHeights, rowHeight: previous.rowHeight };
    });

    const scrollElement = resolveScrollElement();
    const promoteAll =
      !scrollElement ||
      scrollElement.clientHeight === 0 ||
      typeof IntersectionObserver === "undefined";

    const next = new Set<string>();
    for (const key of realizedKeys) {
      if (keySet.has(key)) {
        next.add(key);
      }
    }

    if (promoteAll) {
      for (const key of itemKeys) {
        next.add(key);
      }
    } else {
      const viewport = scrollElement.getBoundingClientRect();
      const viewportTop = viewport.top - WINDOW_VIEWPORT_MARGIN_PX;
      const viewportBottom = viewport.bottom + WINDOW_VIEWPORT_MARGIN_PX;
      // Rows stack in itemKeys order: stop at the first one below the margin
      // instead of measuring every offscreen placeholder on each reorder.
      for (const key of itemKeys) {
        const rect = wrapperByKeyRef.current.get(key)?.getBoundingClientRect();
        if (!rect) continue;
        if (rect.top > viewportBottom) break;
        if (rect.bottom >= viewportTop) next.add(key);
      }
    }

    if (
      next.size !== realizedKeys.size ||
      ![...next].every((key) => realizedKeys.has(key))
    ) {
      enterStartedAtRef.current = null;
      setRealizedKeys(next);
    }
    // oxlint-disable-next-line react/exhaustive-deps
  }, [windowingEnabled, order]);

  useEffect(() => {
    if (!windowingEnabled || typeof IntersectionObserver === "undefined") {
      return;
    }
    const scrollElement = resolveScrollElement();
    if (!scrollElement || scrollElement.clientHeight === 0) {
      return;
    }

    const enterObserver = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        enterStartedAtRef.current = performance.now();
        setRealizedKeys((previous) => {
          let next: Set<string> | null = null;
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const key = keyByWrapperRef.current.get(entry.target);
            if (key === undefined || previous.has(key) || next?.has(key)) {
              continue;
            }
            if (next === null) next = new Set(previous);
            next.add(key);
          }
          return next ?? previous;
        });
      },
      {
        root: scrollElement,
        rootMargin: `${WINDOW_VIEWPORT_MARGIN_PX}px 0px`,
      },
    );
    const leaveObserver = new IntersectionObserver(
      (entries) => {
        const leavingKeys: string[] = [];
        const measurements: Array<readonly [string, number]> = [];
        for (const entry of entries) {
          if (entry.isIntersecting) continue;
          const key = keyByWrapperRef.current.get(entry.target);
          if (key === undefined) continue;
          leavingKeys.push(key);
          if (
            prevRealizedRef.current.has(key) &&
            entry.boundingClientRect.height > 0
          ) {
            measurements.push([key, entry.boundingClientRect.height]);
          }
        }
        if (leavingKeys.length === 0) return;
        startTransition(() => {
          recordMeasuredHeights(measurements);
          setRealizedKeys((previous) => {
            let next: Set<string> | null = null;
            for (const key of leavingKeys) {
              if (!(next?.has(key) ?? previous.has(key))) continue;
              if (next === null) next = new Set(previous);
              next.delete(key);
            }
            return next ?? previous;
          });
        });
      },
      {
        root: scrollElement,
        rootMargin: `${WINDOW_UNMOUNT_MARGIN_PX}px 0px`,
      },
    );
    enterObserverRef.current = enterObserver;
    leaveObserverRef.current = leaveObserver;
    for (const element of wrapperByKeyRef.current.values()) {
      enterObserver.observe(element);
      leaveObserver.observe(element);
    }
    return () => {
      enterStartedAtRef.current = null;
      enterObserverRef.current = null;
      leaveObserverRef.current = null;
      enterObserver.disconnect();
      leaveObserver.disconnect();
    };
  }, [windowingEnabled, resolveScrollElement, recordMeasuredHeights]);

  useLayoutEffect(() => {
    const prev = prevRealizedRef.current;
    prevRealizedRef.current = realizedKeys;
    const startedAt = enterStartedAtRef.current;
    enterStartedAtRef.current = null;
    if (startedAt === null) return;
    let mounted = 0;
    let unmounted = 0;
    for (const key of realizedKeys) {
      if (!prev.has(key)) mounted += 1;
    }
    for (const key of prev) {
      if (!realizedKeys.has(key)) unmounted += 1;
    }
    if (mounted === 0) return;
    recordSidebarWindowChurn({
      ms: performance.now() - startedAt,
      mounted,
      unmounted,
      realized: realizedKeys.size,
      total: itemKeys.length,
    });
  }, [itemKeys.length, realizedKeys]);

  return (
    <SidebarWindowedOrderContext.Provider value={order}>
      {itemKeys.map((key, index) => {
        const isRealized =
          !windowingEnabled ||
          realizedKeys.has(key) ||
          alwaysMountedKeys.has(key) ||
          focusItemKey === key;
        const rows = itemRows[index] ?? 1;
        let placeholderHeight: number | undefined;
        let navigationValue: string | undefined;
        if (!isRealized) {
          const measured = heightCache.heights.get(key);
          placeholderHeight =
            measured && measured.rows === rows
              ? measured.height
              : rows * heightCache.rowHeight;
          const entries = getNavigationEntries?.(index);
          navigationValue =
            entries && entries.length > 0
              ? encodeSidebarWindowedNavigationEntries(entries)
              : undefined;
        }
        return (
          <SidebarWindowedRow
            key={key}
            itemKey={key}
            onNode={handleWrapperNode}
            navigationValue={navigationValue}
            placeholderHeight={placeholderHeight}
          >
            {isRealized ? renderItem(index) : null}
          </SidebarWindowedRow>
        );
      })}
    </SidebarWindowedOrderContext.Provider>
  );
}
