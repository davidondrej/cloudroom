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
  const measuredHeightsRef = useRef(new Map<string, MeasuredItemHeight>());
  const rowHeightRef = useRef(DEFAULT_ROW_HEIGHT_PX);
  const wrapperByKeyRef = useRef(new Map<string, HTMLDivElement>());
  const keyByWrapperRef = useRef(new Map<Element, string>());
  const wrapperRefCallbacksRef = useRef(
    new Map<string, (node: HTMLDivElement | null) => void>(),
  );
  const enterObserverRef = useRef<IntersectionObserver | null>(null);
  const leaveObserverRef = useRef<IntersectionObserver | null>(null);
  const prevRealizedRef = useRef(realizedKeys);
  const enterStartedAtRef = useRef<number | null>(null);
  const estimateRowsRef = useRef(estimateRows);
  estimateRowsRef.current = estimateRows;
  const rowsByKeyRef = useRef(new Map<string, number>());

  const keySignature = useMemo(() => itemKeys.join("\u0000"), [itemKeys]);
  const ancestorOrder = useContext(SidebarWindowedOrderContext);
  const order = useMemo(
    () => ({ ancestorOrder, keySignature }),
    [ancestorOrder, keySignature],
  );

  useLayoutEffect(() => {
    if (!focusItemKey) return;
    const wrapper = wrapperByKeyRef.current.get(focusItemKey);
    const target = wrapper?.querySelector<HTMLElement>(
      "a[data-sidebar-thread-id], button[aria-expanded]",
    );
    target?.focus();
  }, [focusItemKey]);

  const getWrapperRefCallback = useCallback((key: string) => {
    const callbacks = wrapperRefCallbacksRef.current;
    let callback = callbacks.get(key);
    if (!callback) {
      callback = (node: HTMLDivElement | null) => {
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
      };
      callbacks.set(key, callback);
    }
    return callback;
  }, []);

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

  const recordMeasuredHeight = useCallback((key: string, height: number) => {
    if (height <= 0) {
      return;
    }
    const rows = rowsByKeyRef.current.get(key) ?? 0;
    measuredHeightsRef.current.set(key, { height, rows });
    if (rows > 0) {
      const perRow = height / rows;
      if (perRow >= 20 && perRow <= 80) {
        rowHeightRef.current = perRow;
      }
    }
  }, []);

  useLayoutEffect(() => {
    if (!windowingEnabled) {
      if (realizedKeys.size > 0) {
        setRealizedKeys(EMPTY_KEY_SET);
      }
      return;
    }

    const keySet = new Set(itemKeys);
    for (const staleMap of [
      measuredHeightsRef.current,
      rowsByKeyRef.current,
      wrapperRefCallbacksRef.current,
    ] as const) {
      for (const key of staleMap.keys()) {
        if (!keySet.has(key)) {
          staleMap.delete(key);
        }
      }
    }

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
      for (const [key, element] of wrapperByKeyRef.current) {
        if (next.has(key) || !keySet.has(key)) {
          continue;
        }
        const rect = element.getBoundingClientRect();
        if (rect.bottom >= viewportTop && rect.top <= viewportBottom) {
          next.add(key);
        }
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
            next ??= new Set(previous);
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
        if (!entries.some((entry) => !entry.isIntersecting)) return;
        startTransition(() => {
          setRealizedKeys((previous) => {
            let next: Set<string> | null = null;
            for (const entry of entries) {
              if (entry.isIntersecting) continue;
              const key = keyByWrapperRef.current.get(entry.target);
              if (key === undefined || !(next?.has(key) ?? previous.has(key))) {
                continue;
              }
              recordMeasuredHeight(key, entry.boundingClientRect.height);
              next ??= new Set(previous);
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
  }, [windowingEnabled, resolveScrollElement, recordMeasuredHeight]);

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
        const rows = Math.max(1, estimateRowsRef.current(index));
        rowsByKeyRef.current.set(key, rows);
        let placeholderHeight: number | undefined;
        let navigationValue: string | undefined;
        if (!isRealized) {
          const measured = measuredHeightsRef.current.get(key);
          placeholderHeight =
            measured && measured.rows === rows
              ? measured.height
              : rows * rowHeightRef.current;
          const entries = getNavigationEntries?.(index);
          navigationValue =
            entries && entries.length > 0
              ? encodeSidebarWindowedNavigationEntries(entries)
              : undefined;
        }
        return (
          <div
            key={key}
            ref={getWrapperRefCallback(key)}
            data-sidebar-windowed-item=""
            {...(navigationValue !== undefined
              ? { [SIDEBAR_WINDOWED_NAV_ATTRIBUTE]: navigationValue }
              : undefined)}
            style={isRealized ? undefined : { height: placeholderHeight }}
          >
            {isRealized ? renderItem(index) : null}
          </div>
        );
      })}
    </SidebarWindowedOrderContext.Provider>
  );
}
