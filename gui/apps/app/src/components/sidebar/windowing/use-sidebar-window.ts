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
} from "react";
import {
  SIDEBAR_CONTENT_SELECTOR,
  useSidebarContentElementRef,
} from "@/components/ui/sidebar.js";
import { recordSidebarWindowChurn } from "@/lib/perf";

const MOUNT_MARGIN_PX = 720;
const UNMOUNT_MARGIN_PX = 1_440;
const DEFAULT_ROW_HEIGHT_PX = 30;
const MIN_ROW_UNIT_PX = 20;
const MAX_ROW_UNIT_PX = 80;

export const SELECTED_NEIGHBORHOOD_RADIUS = 15;

export function addItemKeyRange(
  target: Set<string>,
  keys: readonly string[],
  startIndex: number,
  endIndexExclusive: number,
): void {
  const from = Math.max(0, startIndex);
  const to = Math.min(keys.length, endIndexExclusive);
  for (let i = from; i < to; i += 1) {
    const key = keys[i];
    if (key) target.add(key);
  }
}

interface MeasuredSlotHeight {
  height: number;
  rows: number;
}

export interface SlotHeightCache {
  byKey: ReadonlyMap<string, MeasuredSlotHeight>;
  rowUnitPx: number;
}

const EMPTY_KEY_SET: ReadonlySet<string> = new Set();

const INITIAL_HEIGHT_CACHE: SlotHeightCache = {
  byKey: new Map(),
  rowUnitPx: DEFAULT_ROW_HEIGHT_PX,
};

export const WindowOrderTokenContext = createContext<object | null>(null);

function dropStaleHeights(
  cache: SlotHeightCache,
  liveKeys: ReadonlySet<string>,
): SlotHeightCache {
  let hasStale = false;
  for (const key of cache.byKey.keys()) {
    if (!liveKeys.has(key)) {
      hasStale = true;
      break;
    }
  }
  if (!hasStale) return cache;

  const retained = new Map<string, MeasuredSlotHeight>();
  for (const [key, measurement] of cache.byKey) {
    if (liveKeys.has(key)) {
      retained.set(key, measurement);
    }
  }
  return { byKey: retained, rowUnitPx: cache.rowUnitPx };
}

function applyHeightSamples(
  cache: SlotHeightCache,
  samples: ReadonlyArray<readonly [string, number]>,
  rowCounts: ReadonlyMap<string, number>,
): SlotHeightCache {
  let updatedMap: Map<string, MeasuredSlotHeight> | null = null;
  let unitPx = cache.rowUnitPx;

  for (const [key, height] of samples) {
    if (height <= 0) continue;
    const rows = rowCounts.get(key) ?? 0;
    if (rows > 0) {
      const candidateUnit = height / rows;
      if (
        candidateUnit >= MIN_ROW_UNIT_PX &&
        candidateUnit <= MAX_ROW_UNIT_PX
      ) {
        unitPx = candidateUnit;
      }
    }

    const active = updatedMap ?? cache.byKey;
    const prev = active.get(key);
    if (prev && prev.height === height && prev.rows === rows) continue;
    if (!updatedMap) updatedMap = new Map(cache.byKey);
    updatedMap.set(key, { height, rows });
  }

  if (!updatedMap && unitPx === cache.rowUnitPx) return cache;
  return { byKey: updatedMap ?? cache.byKey, rowUnitPx: unitPx };
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

export function useSidebarWindow(args: {
  itemKeys: readonly string[];
  focusItemKey?: string;
  rowEstimates: readonly number[];
}) {
  const { itemKeys, focusItemKey, rowEstimates } = args;
  const scrollerRef = useSidebarContentElementRef();
  const active = itemKeys.length > 0 && scrollerRef !== null;

  const [mountedKeys, setMountedKeys] =
    useState<ReadonlySet<string>>(EMPTY_KEY_SET);
  const [heightCache, setHeightCache] =
    useState<SlotHeightCache>(INITIAL_HEIGHT_CACHE);
  const [visibilityEpoch, setVisibilityEpoch] = useState(0);

  const internals = useRef({
    keyToNode: new Map<string, HTMLDivElement>(),
    nodeToKey: new Map<Element, string>(),
    rowCountByKey: new Map<string, number>(),
    mountObserver: null as IntersectionObserver | null,
    unmountObserver: null as IntersectionObserver | null,
    prevMounted: EMPTY_KEY_SET as ReadonlySet<string>,
    enterBatchAt: null as number | null,
  });

  const keySignature = useMemo(() => itemKeys.join("\u0000"), [itemKeys]);
  const parentToken = useContext(WindowOrderTokenContext);
  const orderToken = useMemo(
    () => ({ parentToken, keySignature }),
    [keySignature, parentToken],
  );

  useLayoutEffect(() => {
    const counts = new Map<string, number>();
    for (let i = 0; i < itemKeys.length; i += 1) {
      const key = itemKeys[i];
      const rows = rowEstimates[i];
      if (key !== undefined && rows !== undefined) {
        counts.set(key, rows);
      }
    }
    internals.current.rowCountByKey = counts;
  });

  useLayoutEffect(() => {
    if (!focusItemKey) return;
    const node = internals.current.keyToNode.get(focusItemKey);
    node
      ?.querySelector<HTMLElement>(
        "a[data-sidebar-thread-id], button[aria-expanded]",
      )
      ?.focus();
  }, [focusItemKey]);

  const registerSlotNode = useCallback(
    (key: string, node: HTMLDivElement | null) => {
      const state = internals.current;
      const existing = state.keyToNode.get(key);
      if (existing && existing !== node) {
        state.nodeToKey.delete(existing);
        state.mountObserver?.unobserve(existing);
        state.unmountObserver?.unobserve(existing);
      }
      if (node) {
        state.keyToNode.set(key, node);
        state.nodeToKey.set(node, key);
        state.mountObserver?.observe(node);
        state.unmountObserver?.observe(node);
      } else {
        state.keyToNode.delete(key);
      }
    },
    [],
  );

  const findScrollRoot = useCallback((): Element | null => {
    if (scrollerRef?.current) return scrollerRef.current;
    const first = internals.current.keyToNode.values().next();
    return first.done ? null : first.value.closest(SIDEBAR_CONTENT_SELECTOR);
  }, [scrollerRef]);

  const recordHeights = useCallback(
    (samples: ReadonlyArray<readonly [string, number]>) => {
      if (samples.length === 0) return;
      setHeightCache((prev) =>
        applyHeightSamples(prev, samples, internals.current.rowCountByKey),
      );
    },
    [],
  );

  useLayoutEffect(() => {
    if (!active) {
      if (mountedKeys.size > 0) setMountedKeys(EMPTY_KEY_SET);
      return;
    }

    const validKeys = new Set(itemKeys);
    setHeightCache((prev) => dropStaleHeights(prev, validKeys));

    const scroller = findScrollRoot();
    const mountAll =
      !scroller ||
      scroller.clientHeight === 0 ||
      typeof IntersectionObserver === "undefined";

    const next = new Set<string>();
    for (const key of mountedKeys) {
      if (validKeys.has(key)) next.add(key);
    }

    if (mountAll) {
      for (const key of itemKeys) next.add(key);
    } else {
      const bounds = scroller.getBoundingClientRect();
      const topEdge = bounds.top - MOUNT_MARGIN_PX;
      const bottomEdge = bounds.bottom + MOUNT_MARGIN_PX;
      // Rows stack in itemKeys order: stop at the first one below the margin
      // instead of measuring every offscreen placeholder on each reorder.
      for (const key of itemKeys) {
        const box = internals.current.keyToNode
          .get(key)
          ?.getBoundingClientRect();
        if (!box) continue;
        if (box.top > bottomEdge) break;
        if (box.bottom >= topEdge) next.add(key);
      }
    }

    if (!setsEqual(next, mountedKeys)) {
      internals.current.enterBatchAt = null;
      setMountedKeys(next);
    }
    // oxlint-disable-next-line react/exhaustive-deps
  }, [active, orderToken, visibilityEpoch]);

  useEffect(() => {
    if (!active || typeof IntersectionObserver === "undefined") return;
    const scroller = findScrollRoot();
    if (!scroller) return;
    if (scroller.clientHeight === 0) {
      if (typeof ResizeObserver === "undefined") return;
      const resizeObserver = new ResizeObserver(() => {
        if (scroller.clientHeight > 0) {
          resizeObserver.disconnect();
          setVisibilityEpoch((epoch) => epoch + 1);
        }
      });
      resizeObserver.observe(scroller);
      return () => resizeObserver.disconnect();
    }

    const state = internals.current;

    const mountObserver = new IntersectionObserver(
      (entries) => {
        const entering: string[] = [];
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const key = state.nodeToKey.get(entry.target);
          if (key !== undefined) entering.push(key);
        }
        if (entering.length === 0) return;

        state.enterBatchAt = performance.now();
        setMountedKeys((prev) => {
          let next: Set<string> | null = null;
          for (const key of entering) {
            if (prev.has(key) || next?.has(key)) continue;
            if (!next) next = new Set(prev);
            next.add(key);
          }
          return next ?? prev;
        });
      },
      { root: scroller, rootMargin: `${MOUNT_MARGIN_PX}px 0px` },
    );

    const unmountObserver = new IntersectionObserver(
      (entries) => {
        const leaving: string[] = [];
        const samples: Array<readonly [string, number]> = [];
        for (const entry of entries) {
          if (entry.isIntersecting) continue;
          const key = state.nodeToKey.get(entry.target);
          if (key === undefined) continue;
          leaving.push(key);
          if (
            state.prevMounted.has(key) &&
            entry.boundingClientRect.height > 0
          ) {
            samples.push([key, entry.boundingClientRect.height]);
          }
        }
        if (leaving.length === 0) return;

        startTransition(() => {
          recordHeights(samples);
          setMountedKeys((prev) => {
            let next: Set<string> | null = null;
            for (const key of leaving) {
              if (!(next ?? prev).has(key)) continue;
              if (!next) next = new Set(prev);
              next.delete(key);
            }
            return next ?? prev;
          });
        });
      },
      { root: scroller, rootMargin: `${UNMOUNT_MARGIN_PX}px 0px` },
    );

    state.mountObserver = mountObserver;
    state.unmountObserver = unmountObserver;
    for (const node of state.keyToNode.values()) {
      mountObserver.observe(node);
      unmountObserver.observe(node);
    }

    return () => {
      state.enterBatchAt = null;
      state.mountObserver = null;
      state.unmountObserver = null;
      mountObserver.disconnect();
      unmountObserver.disconnect();
    };
  }, [active, findScrollRoot, recordHeights, visibilityEpoch]);

  useLayoutEffect(() => {
    const state = internals.current;
    const before = state.prevMounted;
    state.prevMounted = mountedKeys;

    const batchStart = state.enterBatchAt;
    state.enterBatchAt = null;
    if (batchStart === null) return;

    let mountedDelta = 0;
    let unmountedDelta = 0;
    for (const key of mountedKeys) {
      if (!before.has(key)) mountedDelta += 1;
    }
    for (const key of before) {
      if (!mountedKeys.has(key)) unmountedDelta += 1;
    }
    if (mountedDelta === 0) return;

    recordSidebarWindowChurn({
      ms: performance.now() - batchStart,
      mounted: mountedDelta,
      unmounted: unmountedDelta,
      realized: mountedKeys.size,
      total: itemKeys.length,
    });
  }, [itemKeys.length, mountedKeys]);

  return {
    active,
    heightCache,
    mountedKeys,
    orderToken,
    registerSlotNode,
  };
}
