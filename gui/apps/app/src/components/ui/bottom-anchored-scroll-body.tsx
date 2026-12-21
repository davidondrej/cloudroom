import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode, RefObject } from "react";
import { useStore } from "jotai";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { supportsScrollAnchoring } from "@/lib/scroll-anchoring-support";
import {
  formatRecentScrollWrites,
  hasRecentVirtualizerScrollWrite,
  noteScrollWrite,
  recordThreadScrollJump,
} from "@/lib/perf";
import {
  threadTimelineScrollAnchorAtomFamily,
  type ScrollAnchor,
} from "@/lib/thread-timeline-scroll-anchor.js";

export interface BottomAnchorContextValue {
  getScrollElement: () => HTMLElement | null;
  isAtBottom: boolean;
  scrollToBottom: () => void;
  scrollElementIntoView: (args: ScrollElementIntoViewArgs) => void;
  scrollElementIntoViewClampedToMaxScroll: (
    args: ScrollElementIntoViewClampedToMaxScrollArgs,
  ) => void;
  captureScrollAnchor: () => void;
}

interface BottomAnchoredScrollBodyProps {
  children: ReactNode;
  footer: ReactNode;
  scrollOverlay?: ReactNode;
  scrollAreaClassName?: string;
  contentClassName?: string;
  maxWidthClassName: string;
  scrollAnchorThreadId?: string;
}

interface ScrollElementIntoViewArgs {
  element: HTMLElement;
  options?: ScrollIntoViewOptions;
}

interface ScrollElementIntoViewClampedToMaxScrollArgs {
  element: HTMLElement;
}

interface ElementVisibilityArgs {
  element: HTMLElement;
  scrollArea: HTMLElement;
}

const BOTTOM_ANCHOR_THRESHOLD_PX = 4;
const USER_SCROLL_INTENT_MS = 1_000;
const SCROLL_JUMP_LOG_MIN_PX = 40;
const WHEEL_REVERSE_WINDOW_MS = 500;
const SCROLLBAR_IDLE_DELAY_MS = 600;
const BOTTOM_RESTORE_SETTLE_FRAME_COUNT = 3;
const SCROLL_ANCHOR_CAPTURE_THROTTLE_MS = 100;
const COARSE_SCROLL_ANCHOR_CAPTURE_THROTTLE_MS = 250;
const SCROLL_ANCHOR_RESTORE_MAX_ATTEMPTS = 8;
const TIMELINE_ROW_ID_SELECTOR = "[data-timeline-row-id]";
const TOP_LEVEL_TIMELINE_ROW_LIST_SELECTOR =
  '[data-timeline-row-list="top-level"]';
const TIMELINE_VIRTUAL_SPACER_SELECTOR =
  ":scope > [data-timeline-virtual-spacer]";
const DIRECT_TIMELINE_ROW_SELECTOR = [
  `:scope > ${TIMELINE_ROW_ID_SELECTOR}`,
  `${TIMELINE_VIRTUAL_SPACER_SELECTOR} > ${TIMELINE_ROW_ID_SELECTOR}`,
].join(", ");
// Thread scroll thumb: thin at rest, grows as the mouse comes within reach.
const THUMB_WIDTH_PX = 6;
const THUMB_GROW_WIDTH_PX = 10;
const THUMB_GROW_HEIGHT_PX = 36;
const THUMB_REACH_PX = 70;
const THUMB_EDGE_PX = 2;
const THUMB_INSET_PX = 4;
const THUMB_MIN_HEIGHT_PX = 32;
const THUMB_GROW_TAU_MS = 50;
const SCROLL_INTENT_KEYS = new Set([
  "ArrowDown",
  "ArrowUp",
  "End",
  "Home",
  "PageDown",
  "PageUp",
  " ",
]);

export const BottomAnchorContext =
  createContext<BottomAnchorContextValue | null>(null);

export const TimelineScrollRestoreRowIdContext = createContext<string | null>(
  null,
);

export function useBottomAnchoredScroll(): BottomAnchorContextValue | null {
  return useContext(BottomAnchorContext);
}

function getMaxScrollOffset(element: HTMLElement) {
  return Math.max(0, element.scrollHeight - element.clientHeight);
}

function isScrolledNearBottom(maxScrollOffset: number, scrollTop: number) {
  return maxScrollOffset - scrollTop <= BOTTOM_ANCHOR_THRESHOLD_PX;
}

function isElementFullyVisibleInScrollArea({
  element,
  scrollArea,
}: ElementVisibilityArgs) {
  const elementRect = element.getBoundingClientRect();
  const scrollAreaRect = scrollArea.getBoundingClientRect();
  return (
    elementRect.top >= scrollAreaRect.top &&
    elementRect.bottom <= scrollAreaRect.bottom
  );
}

function getScrollOffsetToRevealElement({
  element,
  scrollArea,
}: ElementVisibilityArgs) {
  const elementRect = element.getBoundingClientRect();
  const scrollAreaRect = scrollArea.getBoundingClientRect();
  return Math.max(
    0,
    elementRect.top - scrollAreaRect.top + scrollArea.scrollTop,
  );
}

interface TopMostVisibleRow {
  element: HTMLElement;
  rowId: string;
  offsetWithinRow: number;
}

interface ScrollAnchorRowQuery {
  rows: NodeListOf<HTMLElement>;
  windowed: boolean;
}

function getScrollAnchorRows(scrollArea: HTMLElement): ScrollAnchorRowQuery {
  const topLevelList = scrollArea.querySelector<HTMLElement>(
    TOP_LEVEL_TIMELINE_ROW_LIST_SELECTOR,
  );
  if (topLevelList) {
    return {
      rows: topLevelList.querySelectorAll<HTMLElement>(
        DIRECT_TIMELINE_ROW_SELECTOR,
      ),
      windowed:
        topLevelList.querySelector(TIMELINE_VIRTUAL_SPACER_SELECTOR) !== null,
    };
  }
  return {
    rows: scrollArea.querySelectorAll<HTMLElement>(TIMELINE_ROW_ID_SELECTOR),
    windowed: false,
  };
}

function getTopMostVisibleRow(
  scrollArea: HTMLElement,
  rows: NodeListOf<HTMLElement>,
): TopMostVisibleRow | null {
  const scrollAreaTop = scrollArea.getBoundingClientRect().top;
  let low = 0;
  let high = rows.length - 1;
  let visibleRow: HTMLElement | null = null;
  let visibleRowRect: DOMRect | null = null;

  while (low <= high) {
    const index = low + Math.floor((high - low) / 2);
    const row = rows[index];
    if (!row) break;
    const rowRect = row.getBoundingClientRect();
    if (rowRect.bottom <= scrollAreaTop + 1) {
      low = index + 1;
      continue;
    }
    visibleRow = row;
    visibleRowRect = rowRect;
    high = index - 1;
  }

  const rowId = visibleRow?.dataset.timelineRowId;
  if (!visibleRow || !rowId || !visibleRowRect) return null;
  return {
    element: visibleRow,
    rowId,
    offsetWithinRow: Math.max(0, scrollAreaTop - visibleRowRect.top),
  };
}

/** The top-level timeline row at the top edge of the scroll area. */
export function getTopVisibleTimelineRow(
  scrollArea: HTMLElement,
): HTMLElement | null {
  return (
    getTopMostVisibleRow(scrollArea, getScrollAnchorRows(scrollArea).rows)
      ?.element ?? null
  );
}

function findTimelineRowElement(
  scrollArea: HTMLElement,
  rowId: string,
): HTMLElement | null {
  const rows = scrollArea.querySelectorAll<HTMLElement>(
    TIMELINE_ROW_ID_SELECTOR,
  );
  for (const row of rows) {
    if (row.dataset.timelineRowId === rowId) return row;
  }
  return null;
}

function isEditableKeyboardTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;

  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable ||
    target.closest("[contenteditable='true']") !== null
  );
}

function isKeyboardEventFromScrollArea(
  event: KeyboardEvent,
  scrollArea: HTMLElement,
) {
  const target = event.target;
  if (!(target instanceof Node)) return true;
  if (target === document.body || target === document.documentElement) {
    return true;
  }
  return scrollArea.contains(target);
}

interface ThreadScrollThumbProps {
  scrollAreaRef: RefObject<HTMLDivElement | null>;
  onDragStart: () => void;
  onWheel: (event: WheelEvent) => void;
}

// Custom scroll thumb for mouse users. The native thumb can't animate its
// size, so this overlay draws the thumb, follows the mouse, and handles drags.
function ThreadScrollThumb({
  scrollAreaRef,
  onDragStart,
  onWheel,
}: ThreadScrollThumbProps) {
  const thumbRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const scrollArea = scrollAreaRef.current;
    const thumb = thumbRef.current;
    const host = scrollArea?.parentElement;
    if (!scrollArea || !thumb || !host) return;

    let grow = 0;
    let targetGrow = 0;
    let frame: number | null = null;
    let lastFrameAt = 0;
    let pointer: { x: number; y: number } | null = null;
    // A drag maps mouse movement from an origin. The origin is reset whenever
    // the content changes (older messages load, a reply streams in), so the
    // chat never jumps back to a stale position.
    let drag: {
      originY: number;
      originScrollTop: number;
      scrollPerPx: number;
      lastY: number;
      lastScrollTop: number;
    } | null = null;

    // Sizes come from ResizeObserver entries, never scrollHeight or
    // clientHeight, so scrolling never forces a layout read.
    const size = { client: 0, content: 0 };
    // Cached container position so pointermove/scroll never call getBoundingClientRect().
    let cachedRect: { right: number; top: number } | null = null;
    const refreshRect = () => {
      const r = scrollArea.getBoundingClientRect();
      cachedRect = { right: r.right, top: r.top };
    };
    // The thumb's place and size at a given growth (0 = rest, 1 = full). It
    // touches the track's ends exactly when the chat reaches its ends.
    const geometry = (growth: number) => {
      const max = size.content - size.client;
      const track = size.client - 2 * THUMB_INSET_PX;
      const height =
        Math.max(
          THUMB_MIN_HEIGHT_PX,
          (track * size.client) / Math.max(1, size.content),
        ) +
        THUMB_GROW_HEIGHT_PX * growth;
      const scrolled = max > 0 ? Math.min(scrollArea.scrollTop, max) / max : 0;
      const top = THUMB_INSET_PX + scrolled * (track - height);
      return {
        max,
        height,
        top,
        scrollPerPx: max / Math.max(1, track - height),
      };
    };

    const render = () => {
      const { max, height, top } = geometry(grow);
      thumb.hidden = max <= 1;
      thumb.style.top = `${top}px`;
      thumb.style.height = `${height}px`;
      thumb.style.width = `${THUMB_WIDTH_PX + THUMB_GROW_WIDTH_PX * grow}px`;
      thumb.style.setProperty("--grow", grow.toFixed(3));
    };

    const animate = (time: number) => {
      const elapsed = lastFrameAt ? time - lastFrameAt : 16;
      lastFrameAt = time;
      grow +=
        (targetGrow - grow) * (1 - Math.exp(-elapsed / THUMB_GROW_TAU_MS));
      if (Math.abs(targetGrow - grow) < 0.005) grow = targetGrow;
      render();
      frame = grow === targetGrow ? null : requestAnimationFrame(animate);
    };

    const setGrow = (next: number) => {
      targetGrow = next;
      if (frame !== null || grow === next) return;
      lastFrameAt = 0;
      frame = requestAnimationFrame(animate);
    };

    const updateProximity = () => {
      if (drag) return setGrow(1);
      if (!pointer) {
        thumb.removeAttribute("data-near");
        return setGrow(0);
      }
      if (!cachedRect) refreshRect();
      const rect = cachedRect!;
      const { height, top } = geometry(0);
      const right = rect.right - THUMB_EDGE_PX;
      const thumbTop = rect.top + top;
      const dx = Math.max(
        0,
        right - THUMB_WIDTH_PX - pointer.x,
        pointer.x - right,
      );
      const dy = Math.max(
        0,
        thumbTop - pointer.y,
        pointer.y - thumbTop - height,
      );
      thumb.toggleAttribute("data-near", right - pointer.x < THUMB_REACH_PX);
      setGrow(Math.max(0, 1 - Math.hypot(dx, dy) / THUMB_REACH_PX) ** 1.6);
    };

    const resetDragOrigin = () => {
      if (!drag) return;
      drag.originY = drag.lastY;
      drag.originScrollTop = drag.lastScrollTop = scrollArea.scrollTop;
      drag.scrollPerPx = geometry(1).scrollPerPx;
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (drag) {
        if (Math.abs(scrollArea.scrollTop - drag.lastScrollTop) > 1) {
          resetDragOrigin();
        }
        const nextTop =
          drag.originScrollTop +
          (event.clientY - drag.originY) * drag.scrollPerPx;
        noteScrollWrite(scrollArea, "scrollThumbDrag", nextTop);
        scrollArea.scrollTop = nextTop;
        drag.lastY = event.clientY;
        drag.lastScrollTop = scrollArea.scrollTop;
      }
      if (event.pointerType !== "mouse") return;
      pointer = { x: event.clientX, y: event.clientY };
      updateProximity();
    };

    const handlePointerLeave = () => {
      pointer = null;
      updateProximity();
    };

    const handlePointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      const { max, scrollPerPx } = geometry(1);
      if (max <= 0) return;
      event.preventDefault();
      thumb.setPointerCapture(event.pointerId);
      const scrollTop = scrollArea.scrollTop;
      drag = {
        originY: event.clientY,
        originScrollTop: scrollTop,
        scrollPerPx,
        lastY: event.clientY,
        lastScrollTop: scrollTop,
      };
      thumb.setAttribute("data-dragging", "");
      onDragStart();
      updateProximity();
    };

    const endDrag = () => {
      if (!drag) return;
      drag = null;
      thumb.removeAttribute("data-dragging");
      updateProximity();
    };

    // The thumb sits outside the scroll area, so pass wheel scrolls through.
    const handleWheel = (event: WheelEvent) => {
      onWheel(event);
      const nextTop = scrollArea.scrollTop + event.deltaY;
      noteScrollWrite(scrollArea, "scrollThumbWheel", nextTop);
      scrollArea.scrollTop = nextTop;
    };

    const handleScroll = () => {
      if (pointer || drag) updateProximity();
      render();
    };

    const handleResize = (entries: ResizeObserverEntry[]) => {
      for (const entry of entries) {
        if (entry.target === scrollArea) {
          size.client =
            entry.contentBoxSize[0]?.blockSize ?? entry.contentRect.height;
          cachedRect = null;
        } else {
          size.content =
            entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height;
        }
      }
      resetDragOrigin();
      render();
    };
    const invalidateRect = () => {
      cachedRect = null;
    };

    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(handleResize);
    resizeObserver?.observe(scrollArea);
    if (scrollArea.firstElementChild) {
      resizeObserver?.observe(scrollArea.firstElementChild);
    }
    host.addEventListener("pointerenter", refreshRect);
    host.addEventListener("pointermove", handlePointerMove);
    host.addEventListener("pointerleave", handlePointerLeave);
    window.addEventListener("resize", invalidateRect, { passive: true });
    thumb.addEventListener("pointerdown", handlePointerDown);
    thumb.addEventListener("pointerup", endDrag);
    thumb.addEventListener("pointercancel", endDrag);
    thumb.addEventListener("lostpointercapture", endDrag);
    thumb.addEventListener("wheel", handleWheel, { passive: true });
    scrollArea.addEventListener("scroll", handleScroll, { passive: true });
    render();

    return () => {
      resizeObserver?.disconnect();
      host.removeEventListener("pointerenter", refreshRect);
      host.removeEventListener("pointermove", handlePointerMove);
      host.removeEventListener("pointerleave", handlePointerLeave);
      window.removeEventListener("resize", invalidateRect);
      thumb.removeEventListener("pointerdown", handlePointerDown);
      thumb.removeEventListener("pointerup", endDrag);
      thumb.removeEventListener("pointercancel", endDrag);
      thumb.removeEventListener("lostpointercapture", endDrag);
      thumb.removeEventListener("wheel", handleWheel);
      scrollArea.removeEventListener("scroll", handleScroll);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [scrollAreaRef, onDragStart, onWheel]);

  return (
    <div
      ref={thumbRef}
      aria-hidden
      className="thread-scroll-thumb"
      style={{ right: THUMB_EDGE_PX }}
    />
  );
}

export function BottomAnchoredScrollBody({
  scrollAreaClassName,
  contentClassName,
  maxWidthClassName,
  footer,
  scrollOverlay,
  children,
  scrollAnchorThreadId,
}: BottomAnchoredScrollBodyProps) {
  const store = useStore();
  const isPointerCoarse = usePointerCoarse();
  const scrollAreaRef = useRef<HTMLDivElement>(null);
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const initialScrollRestoreRowId = useMemo(() => {
    if (scrollAnchorThreadId === undefined) return null;
    const anchor = store.get(
      threadTimelineScrollAnchorAtomFamily(scrollAnchorThreadId),
    );
    return anchor !== null && anchor !== undefined && !anchor.atBottom
      ? anchor.rowId
      : null;
  }, [scrollAnchorThreadId, store]);
  const shouldStickToBottomRef = useRef(initialScrollRestoreRowId === null);
  const userScrollIntentUntilRef = useRef(0);
  const userScrollInputPendingRef = useRef(false);
  const pointerScrollIntentRef = useRef(false);
  const scrollbarPressRef = useRef(false);
  const restoreFrameRef = useRef<number | null>(null);
  const restoreFramesRemainingRef = useRef(0);
  const restoreTailLiveReadRef = useRef(false);
  const pendingPrependAnchorRef = useRef<{
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);
  const pendingScrollRestoreRef = useRef<{
    anchor: ScrollAnchor;
    attemptsRemaining: number;
    lastAppliedScrollTop: number | null;
  } | null>(null);
  const scrollAnchorCaptureThrottleRef = useRef<{
    lastWriteAt: number;
    trailingTimeout: number | null;
  }>({ lastWriteAt: 0, trailingTimeout: null });
  const lastCapturedAnchorScrollTopRef = useRef<number | null>(null);
  const lastCapturedAnchorRef = useRef<{
    rowId: string;
    offsetWithinRow: number;
    scrollTop: number;
  } | null>(null);
  const userDetachedFromBottomRef = useRef(false);
  const maxScrollOffsetRef = useRef(0);
  const resizeObserverHasDeliveredRef = useRef(false);
  const observedScrollGeometryRef = useRef<{
    scrollAreaClientHeight: number | null;
    scrollContentHeight: number | null;
  }>({ scrollAreaClientHeight: null, scrollContentHeight: null });
  const scrollAnchorRowsRef = useRef<NodeListOf<HTMLElement> | null>(null);
  const preservedHiddenScrollRef = useRef<{
    atBottom: boolean;
    maxScrollOffset: number | null;
    scrollTop: number;
  } | null>(null);
  const restoredFromHiddenRef = useRef(false);
  const lastObservedScrollTopRef = useRef<number | null>(null);
  const lastWheelRef = useRef<{ at: number; deltaY: number } | null>(null);
  const [isAtBottom, setIsAtBottom] = useState(
    () => initialScrollRestoreRowId === null,
  );
  const [trackedAnchorThreadId, setTrackedAnchorThreadId] =
    useState(scrollAnchorThreadId);
  if (trackedAnchorThreadId !== scrollAnchorThreadId) {
    setTrackedAnchorThreadId(scrollAnchorThreadId);
    setIsAtBottom(initialScrollRestoreRowId === null);
  }

  const getScrollElement = useCallback(() => scrollAreaRef.current, []);

  const refreshMaxScrollOffset = useCallback((scrollArea: HTMLElement) => {
    const maxScrollOffset = getMaxScrollOffset(scrollArea);
    maxScrollOffsetRef.current = maxScrollOffset;
    return maxScrollOffset;
  }, []);

  const readMaxScrollOffset = useCallback(
    (scrollArea: HTMLElement) =>
      resizeObserverHasDeliveredRef.current
        ? maxScrollOffsetRef.current
        : refreshMaxScrollOffset(scrollArea),
    [refreshMaxScrollOffset],
  );

  const cancelPendingScrollRestore = useCallback(() => {
    pendingScrollRestoreRef.current = null;
  }, []);

  const cancelQueuedRestore = useCallback(() => {
    if (restoreFrameRef.current === null) return;
    window.cancelAnimationFrame(restoreFrameRef.current);
    restoreFrameRef.current = null;
    restoreFramesRemainingRef.current = 0;
    restoreTailLiveReadRef.current = false;
  }, []);

  const restoreBottomOnce = useCallback(() => {
    const scrollArea = scrollAreaRef.current;
    if (!scrollArea || !shouldStickToBottomRef.current) return false;
    const maxScrollOffset = refreshMaxScrollOffset(scrollArea);
    if (isScrolledNearBottom(maxScrollOffset, scrollArea.scrollTop)) {
      return false;
    }
    noteScrollWrite(scrollArea, "restoreBottomLive", maxScrollOffset);
    scrollArea.scrollTop = maxScrollOffset;
    return true;
  }, [refreshMaxScrollOffset]);

  const restoreBottomFromCacheOnce = useCallback(() => {
    const scrollArea = scrollAreaRef.current;
    if (!scrollArea || !shouldStickToBottomRef.current) return false;
    const maxScrollOffset = readMaxScrollOffset(scrollArea);
    if (isScrolledNearBottom(maxScrollOffset, scrollArea.scrollTop)) {
      return false;
    }
    noteScrollWrite(scrollArea, "restoreBottomCache", maxScrollOffset);
    scrollArea.scrollTop = maxScrollOffset;
    return true;
  }, [readMaxScrollOffset]);

  const queueBottomRestore = useCallback(() => {
    if (!shouldStickToBottomRef.current) return;
    restoreBottomFromCacheOnce();
    restoreFramesRemainingRef.current = BOTTOM_RESTORE_SETTLE_FRAME_COUNT;
    restoreTailLiveReadRef.current = false;
    if (restoreFrameRef.current !== null) return;
    const runQueuedRestore = () => {
      restoreFrameRef.current = null;
      const useLiveRead = restoreTailLiveReadRef.current;
      restoreTailLiveReadRef.current = false;
      const restored = useLiveRead
        ? restoreBottomOnce()
        : restoreBottomFromCacheOnce();
      if (!restored) {
        restoreFramesRemainingRef.current = 0;
        return;
      }
      if (!useLiveRead) {
        restoreTailLiveReadRef.current = true;
      }
      restoreFramesRemainingRef.current -= 1;
      if (restoreFramesRemainingRef.current > 0) {
        restoreFrameRef.current =
          window.requestAnimationFrame(runQueuedRestore);
      }
    };
    restoreFrameRef.current = window.requestAnimationFrame(runQueuedRestore);
  }, [restoreBottomOnce, restoreBottomFromCacheOnce]);

  const scrollToBottom = useCallback(() => {
    const scrollArea = scrollAreaRef.current;
    cancelPendingScrollRestore();
    userScrollIntentUntilRef.current = 0;
    lastWheelRef.current = null;
    pointerScrollIntentRef.current = false;
    userDetachedFromBottomRef.current = false;
    shouldStickToBottomRef.current = true;
    setIsAtBottom(true);
    if (scrollArea) {
      const nextTop = refreshMaxScrollOffset(scrollArea);
      noteScrollWrite(scrollArea, "scrollToBottom", nextTop);
      scrollArea.scrollTop = nextTop;
    }
    queueBottomRestore();
  }, [cancelPendingScrollRestore, queueBottomRestore, refreshMaxScrollOffset]);

  const scrollElementIntoView = useCallback(
    ({ element, options }: ScrollElementIntoViewArgs) => {
      const scrollArea = scrollAreaRef.current;
      if (
        scrollArea &&
        isElementFullyVisibleInScrollArea({ element, scrollArea })
      ) {
        return;
      }
      shouldStickToBottomRef.current = false;
      setIsAtBottom(false);
      cancelQueuedRestore();
      element.scrollIntoView(options);
      if (scrollArea) {
        noteScrollWrite(scrollArea, "scrollIntoView", scrollArea.scrollTop);
      }
    },
    [cancelQueuedRestore],
  );

  const scrollElementIntoViewClampedToMaxScroll = useCallback(
    ({ element }: ScrollElementIntoViewClampedToMaxScrollArgs) => {
      const scrollArea = scrollAreaRef.current;
      if (!scrollArea) {
        element.scrollIntoView({ block: "start", inline: "nearest" });
        return;
      }

      const maxScrollOffset = refreshMaxScrollOffset(scrollArea);
      const nextTop = Math.min(
        maxScrollOffset,
        getScrollOffsetToRevealElement({ element, scrollArea }),
      );
      noteScrollWrite(scrollArea, "scrollIntoViewClamped", nextTop);
      scrollArea.scrollTop = nextTop;

      const targetIsAtBottom = isScrolledNearBottom(
        maxScrollOffset,
        scrollArea.scrollTop,
      );
      shouldStickToBottomRef.current = targetIsAtBottom;
      setIsAtBottom(targetIsAtBottom);

      if (targetIsAtBottom) {
        queueBottomRestore();
        return;
      }

      cancelQueuedRestore();
    },
    [cancelQueuedRestore, queueBottomRestore, refreshMaxScrollOffset],
  );

  const captureScrollAnchor = useCallback(() => {
    const scrollArea = scrollAreaRef.current;
    if (!scrollArea) return;
    userScrollInputPendingRef.current = false;
    pendingPrependAnchorRef.current = {
      scrollHeight: scrollArea.scrollHeight,
      scrollTop: scrollArea.scrollTop,
    };
  }, []);

  useLayoutEffect(() => {
    const scrollArea = scrollAreaRef.current;
    const anchor = pendingPrependAnchorRef.current;
    if (!scrollArea || !anchor) return;
    const delta = scrollArea.scrollHeight - anchor.scrollHeight;
    if (delta <= 0) return;
    const nextTop = anchor.scrollTop + delta;
    noteScrollWrite(scrollArea, "prependAnchor", nextTop);
    scrollArea.scrollTop = nextTop;
    pendingPrependAnchorRef.current = null;
    refreshMaxScrollOffset(scrollArea);
  });

  const hasRecentUserScrollIntent = useCallback(() => {
    return (
      pointerScrollIntentRef.current ||
      window.performance.now() <= userScrollIntentUntilRef.current
    );
  }, []);

  const getScrollAnchorRowsCached = useCallback((scrollArea: HTMLElement) => {
    const cached = scrollAnchorRowsRef.current;
    if (
      cached &&
      (cached.length === 0 ||
        (cached[0]?.isConnected === true &&
          cached[cached.length - 1]?.isConnected === true))
    ) {
      return cached;
    }
    const { rows, windowed } = getScrollAnchorRows(scrollArea);
    scrollAnchorRowsRef.current = windowed ? null : rows;
    return rows;
  }, []);

  const writeScrollAnchor = useCallback(
    (scrollAreaOverride?: HTMLElement) => {
      if (scrollAnchorThreadId === undefined) return;
      const scrollArea = scrollAreaOverride ?? scrollAreaRef.current;
      if (!scrollArea) return;
      const cachedMax = readMaxScrollOffset(scrollArea);
      let atBottomByGeometry = isScrolledNearBottom(
        cachedMax,
        scrollArea.scrollTop,
      );
      if (
        (!atBottomByGeometry && shouldStickToBottomRef.current) ||
        (atBottomByGeometry &&
          !shouldStickToBottomRef.current &&
          (scrollArea.scrollTop > cachedMax ||
            hasRecentVirtualizerScrollWrite(scrollArea)))
      ) {
        atBottomByGeometry = isScrolledNearBottom(
          refreshMaxScrollOffset(scrollArea),
          scrollArea.scrollTop,
        );
      }
      const recentUserIntent = hasRecentUserScrollIntent();
      const anchorAtom =
        threadTimelineScrollAnchorAtomFamily(scrollAnchorThreadId);
      if (atBottomByGeometry) {
        userDetachedFromBottomRef.current = false;
        store.set(anchorAtom, {
          rowId: "",
          offsetWithinRow: 0,
          atBottom: true,
        });
        lastCapturedAnchorScrollTopRef.current = scrollArea.scrollTop;
        return;
      }
      if (recentUserIntent) {
        userDetachedFromBottomRef.current = true;
      }
      if (
        shouldStickToBottomRef.current &&
        !userDetachedFromBottomRef.current
      ) {
        store.set(anchorAtom, {
          rowId: "",
          offsetWithinRow: 0,
          atBottom: true,
        });
        lastCapturedAnchorScrollTopRef.current = scrollArea.scrollTop;
        return;
      }
      const topMostRow = getTopMostVisibleRow(
        scrollArea,
        getScrollAnchorRowsCached(scrollArea),
      );
      if (!topMostRow) return;
      store.set(anchorAtom, {
        rowId: topMostRow.rowId,
        offsetWithinRow: topMostRow.offsetWithinRow,
        atBottom: false,
      });
      lastCapturedAnchorScrollTopRef.current = scrollArea.scrollTop;
      lastCapturedAnchorRef.current = {
        rowId: topMostRow.rowId,
        offsetWithinRow: topMostRow.offsetWithinRow,
        scrollTop: scrollArea.scrollTop,
      };
    },
    [
      getScrollAnchorRowsCached,
      hasRecentUserScrollIntent,
      readMaxScrollOffset,
      refreshMaxScrollOffset,
      scrollAnchorThreadId,
      store,
    ],
  );

  const scrollAnchorCaptureThrottleMs = isPointerCoarse
    ? COARSE_SCROLL_ANCHOR_CAPTURE_THROTTLE_MS
    : SCROLL_ANCHOR_CAPTURE_THROTTLE_MS;

  const captureScrollAnchorThrottled = useCallback(() => {
    if (scrollAnchorThreadId === undefined) return;
    const throttle = scrollAnchorCaptureThrottleRef.current;
    const now = window.performance.now();
    const elapsed = now - throttle.lastWriteAt;
    if (elapsed >= scrollAnchorCaptureThrottleMs) {
      throttle.lastWriteAt = now;
      writeScrollAnchor();
      return;
    }
    if (throttle.trailingTimeout !== null) return;
    throttle.trailingTimeout = window.setTimeout(() => {
      throttle.trailingTimeout = null;
      throttle.lastWriteAt = window.performance.now();
      writeScrollAnchor();
    }, scrollAnchorCaptureThrottleMs - elapsed);
  }, [scrollAnchorCaptureThrottleMs, scrollAnchorThreadId, writeScrollAnchor]);

  const applyScrollRestore = useCallback(
    (anchor: ScrollAnchor): number | null => {
      const scrollArea = scrollAreaRef.current;
      if (!scrollArea) return null;
      const rowElement = findTimelineRowElement(scrollArea, anchor.rowId);
      if (!rowElement) return null;
      shouldStickToBottomRef.current = false;
      setIsAtBottom(false);
      cancelQueuedRestore();
      const revealOffset = getScrollOffsetToRevealElement({
        element: rowElement,
        scrollArea,
      });
      const targetScrollTop = Math.min(
        refreshMaxScrollOffset(scrollArea),
        revealOffset + anchor.offsetWithinRow,
      );
      noteScrollWrite(scrollArea, "applyScrollRestore", targetScrollTop);
      scrollArea.scrollTop = targetScrollTop;
      return targetScrollTop;
    },
    [cancelQueuedRestore, refreshMaxScrollOffset],
  );

  const markUserScrollIntent = useCallback(() => {
    scrollbarPressRef.current = false;
    userScrollInputPendingRef.current = true;
    userScrollIntentUntilRef.current =
      window.performance.now() + USER_SCROLL_INTENT_MS;
  }, []);

  const markWheelScrollIntent = useCallback(
    (event: WheelEvent) => {
      lastWheelRef.current = {
        at: window.performance.now(),
        deltaY: event.deltaY,
      };
      const scrollArea = scrollAreaRef.current;
      if (event.deltaY > 0 && scrollArea) {
        const maxScrollOffset = shouldStickToBottomRef.current
          ? refreshMaxScrollOffset(scrollArea)
          : readMaxScrollOffset(scrollArea);
        if (isScrolledNearBottom(maxScrollOffset, scrollArea.scrollTop)) {
          userScrollIntentUntilRef.current = 0;
          return;
        }
      }
      markUserScrollIntent();
    },
    [markUserScrollIntent, readMaxScrollOffset, refreshMaxScrollOffset],
  );

  const markTouchStartScrollIntent = useCallback(() => {
    lastWheelRef.current = null;
    markUserScrollIntent();
  }, [markUserScrollIntent]);

  const markTouchMoveScrollIntent = useCallback(() => {
    markUserScrollIntent();
  }, [markUserScrollIntent]);

  // No event means a ThreadScrollThumb drag. A press on the scroll area itself,
  // not its content, is a native scrollbar thumb, track, or arrow press.
  const startPointerScrollIntent = useCallback((event?: PointerEvent) => {
    lastWheelRef.current = null;
    pointerScrollIntentRef.current = true;
    scrollbarPressRef.current =
      event === undefined || event.target === event.currentTarget;
  }, []);

  // Scrollbar scrolls can land after the release (smooth track scrolls, or a
  // busy main thread delivering pointerdown and pointerup back to back), so
  // their user intent outlives the press like a wheel tick's does.
  const endPointerScrollIntent = useCallback(() => {
    if (pointerScrollIntentRef.current && scrollbarPressRef.current) {
      userScrollIntentUntilRef.current =
        window.performance.now() + USER_SCROLL_INTENT_MS;
    }
    pointerScrollIntentRef.current = false;
  }, []);

  const markKeyboardScrollIntent = useCallback(
    (event: KeyboardEvent) => {
      const scrollArea = scrollAreaRef.current;
      if (!scrollArea) return;
      if (!SCROLL_INTENT_KEYS.has(event.key)) return;
      if (isEditableKeyboardTarget(event.target)) return;
      if (!isKeyboardEventFromScrollArea(event, scrollArea)) return;

      lastWheelRef.current = null;
      markUserScrollIntent();
    },
    [markUserScrollIntent],
  );

  const attachToBottom = useCallback(() => {
    userDetachedFromBottomRef.current = false;
    shouldStickToBottomRef.current = true;
    // A scrollbar press keeps its post-release window: a smooth arrow or track
    // scroll can take its first 1-3 px steps inside the bottom threshold.
    if (!scrollbarPressRef.current) userScrollIntentUntilRef.current = 0;
    setIsAtBottom(true);
    pendingScrollRestoreRef.current = null;
  }, []);

  const syncBottomStateFromScroll = useCallback(() => {
    const scrollArea = scrollAreaRef.current;
    if (!scrollArea) return;
    const hasDirectUserScrollInput =
      userScrollInputPendingRef.current || pointerScrollIntentRef.current;
    userScrollInputPendingRef.current = false;

    const recentUserIntent = hasRecentUserScrollIntent();

    if (pendingPrependAnchorRef.current !== null && recentUserIntent) {
      // A scrollbar gesture that reaches the bottom wins over the older rows
      // loading above, so their anchor can't pull the view back up.
      if (
        scrollbarPressRef.current &&
        isScrolledNearBottom(
          readMaxScrollOffset(scrollArea),
          scrollArea.scrollTop,
        )
      ) {
        pendingPrependAnchorRef.current = null;
        attachToBottom();
        return;
      }
      if (hasDirectUserScrollInput) {
        pendingPrependAnchorRef.current.scrollTop = scrollArea.scrollTop;
      }
      userDetachedFromBottomRef.current = true;
      shouldStickToBottomRef.current = false;
      setIsAtBottom(false);
      cancelQueuedRestore();
      return;
    }

    // While bottom-anchored, read live maxScrollOffset on user scroll so a
    // stale smaller cache during row growth can't mistake upward ticks for
    // "still at bottom". Detached scrolling stays cache-only unless scrollTop
    // outruns the cached max or follows a virtualizer resize write.
    const maxScrollOffset =
      shouldStickToBottomRef.current && recentUserIntent
        ? refreshMaxScrollOffset(scrollArea)
        : readMaxScrollOffset(scrollArea);
    if (
      isScrolledNearBottom(maxScrollOffset, scrollArea.scrollTop) &&
      (shouldStickToBottomRef.current ||
        (scrollArea.scrollTop <= maxScrollOffset &&
          !hasRecentVirtualizerScrollWrite(scrollArea)) ||
        isScrolledNearBottom(
          refreshMaxScrollOffset(scrollArea),
          scrollArea.scrollTop,
        ))
    ) {
      attachToBottom();
      return;
    }

    if (!recentUserIntent) return;

    userDetachedFromBottomRef.current = true;
    shouldStickToBottomRef.current = false;
    setIsAtBottom(false);
    cancelQueuedRestore();
    pendingScrollRestoreRef.current = null;
  }, [
    attachToBottom,
    cancelQueuedRestore,
    hasRecentUserScrollIntent,
    readMaxScrollOffset,
    refreshMaxScrollOffset,
  ]);

  const maybeLogUnexpectedScrollJump = useCallback(() => {
    const scrollArea = scrollAreaRef.current;
    if (!scrollArea) return;
    const prevTop = lastObservedScrollTopRef.current;
    const currentTop = scrollArea.scrollTop;
    lastObservedScrollTopRef.current = currentTop;
    if (scrollAnchorThreadId === undefined || prevTop === null) return;
    const delta = currentTop - prevTop;
    if (Math.abs(delta) < SCROLL_JUMP_LOG_MIN_PX) return;
    const now = window.performance.now();
    const recentIntent = hasRecentUserScrollIntent();
    const lastWheel = lastWheelRef.current;
    const oppositeWheel =
      lastWheel !== null &&
      now - lastWheel.at <= WHEEL_REVERSE_WINDOW_MS &&
      Math.abs(lastWheel.deltaY) >= 4 &&
      Math.sign(delta) !== Math.sign(lastWheel.deltaY);
    if (recentIntent && !oppositeWheel) return;
    const liveMax = getMaxScrollOffset(scrollArea);
    if (
      !oppositeWheel &&
      shouldStickToBottomRef.current &&
      isScrolledNearBottom(liveMax, currentTop)
    ) {
      return;
    }
    const cachedMax = resizeObserverHasDeliveredRef.current
      ? maxScrollOffsetRef.current
      : -1;
    let visDetail = "";
    let measuredVisShift: number | null = null;
    const anchor = lastCapturedAnchorRef.current;
    if (anchor !== null) {
      const rowEl = findTimelineRowElement(scrollArea, anchor.rowId);
      if (rowEl !== null) {
        const currentOffset =
          scrollArea.getBoundingClientRect().top -
          rowEl.getBoundingClientRect().top;
        const anchorLag = Math.round(prevTop - anchor.scrollTop);
        measuredVisShift = Math.round(
          currentOffset - anchor.offsetWithinRow - (prevTop - anchor.scrollTop),
        );
        visDetail = ` vis=${measuredVisShift >= 0 ? "+" : ""}${measuredVisShift}(lag=${anchorLag})`;
      }
    }
    const jumpPx = oppositeWheel
      ? measuredVisShift !== null
        ? Math.abs(measuredVisShift) >= SCROLL_JUMP_LOG_MIN_PX
          ? Math.abs(measuredVisShift)
          : undefined
        : !hasRecentVirtualizerScrollWrite(scrollArea)
          ? Math.round(Math.abs(delta))
          : undefined
      : undefined;
    recordThreadScrollJump({
      threadId: scrollAnchorThreadId,
      detail: `${oppositeWheel ? "reverse" : "no_intent"} from=${Math.round(prevTop)} to=${Math.round(currentTop)} d=${delta > 0 ? "+" : ""}${Math.round(delta)} max=${Math.round(liveMax)} cachedMax=${Math.round(cachedMax)} stick=${shouldStickToBottomRef.current ? 1 : 0} intent=${recentIntent ? 1 : 0}${visDetail} writes=${formatRecentScrollWrites(scrollArea, now)}`,
      ...(jumpPx !== undefined ? { jumpPx } : {}),
    });
  }, [hasRecentUserScrollIntent, scrollAnchorThreadId]);

  const handleScroll = useCallback(() => {
    maybeLogUnexpectedScrollJump();
    syncBottomStateFromScroll();
    captureScrollAnchorThrottled();
  }, [
    maybeLogUnexpectedScrollJump,
    syncBottomStateFromScroll,
    captureScrollAnchorThrottled,
  ]);

  const advancePendingScrollRestore = useCallback((): boolean => {
    const pending = pendingScrollRestoreRef.current;
    if (!pending) return false;
    pending.attemptsRemaining -= 1;
    const appliedScrollTop = applyScrollRestore(pending.anchor);
    if (appliedScrollTop !== null) {
      if (pending.lastAppliedScrollTop === appliedScrollTop) {
        pendingScrollRestoreRef.current = null;
        return true;
      }
      pending.lastAppliedScrollTop = appliedScrollTop;
    }
    if (pending.attemptsRemaining <= 0) {
      pendingScrollRestoreRef.current = null;
      if (appliedScrollTop === null) {
        shouldStickToBottomRef.current = true;
        setIsAtBottom(true);
        queueBottomRestore();
      }
    }
    return true;
  }, [applyScrollRestore, queueBottomRestore]);

  const handleScrollAreaResize = useCallback(
    (entries: ResizeObserverEntry[]) => {
      const scrollArea = scrollAreaRef.current;
      scrollAnchorRowsRef.current = null;
      let shrankOntoBottomWhileDetached = false;
      if (scrollArea) {
        const previousMaxScrollOffset = maxScrollOffsetRef.current;
        const cacheWasAuthoritative = resizeObserverHasDeliveredRef.current;
        const observedGeometry = observedScrollGeometryRef.current;
        for (const entry of entries) {
          if (entry.target === scrollArea) {
            observedGeometry.scrollAreaClientHeight =
              entry.contentBoxSize[0]?.blockSize ?? entry.contentRect.height;
          } else if (entry.target === scrollContentRef.current) {
            observedGeometry.scrollContentHeight =
              entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height;
          }
        }
        let maxScrollOffset: number;
        if (
          observedGeometry.scrollAreaClientHeight !== null &&
          observedGeometry.scrollContentHeight !== null
        ) {
          maxScrollOffset = Math.max(
            0,
            Math.round(observedGeometry.scrollContentHeight) -
              Math.round(observedGeometry.scrollAreaClientHeight),
          );
          maxScrollOffsetRef.current = maxScrollOffset;
        } else {
          maxScrollOffset = refreshMaxScrollOffset(scrollArea);
        }
        resizeObserverHasDeliveredRef.current = true;
        shrankOntoBottomWhileDetached =
          cacheWasAuthoritative &&
          !shouldStickToBottomRef.current &&
          maxScrollOffset < previousMaxScrollOffset &&
          isScrolledNearBottom(maxScrollOffset, scrollArea.scrollTop);
      }
      if (advancePendingScrollRestore()) return;
      if (shrankOntoBottomWhileDetached && scrollArea) {
        noteScrollWrite(scrollArea, "shrankReattach", scrollArea.scrollTop);
        attachToBottom();
        writeScrollAnchor(scrollArea);
      }
      queueBottomRestore();
    },
    [
      advancePendingScrollRestore,
      attachToBottom,
      queueBottomRestore,
      refreshMaxScrollOffset,
      writeScrollAnchor,
    ],
  );

  useLayoutEffect(() => {
    lastCapturedAnchorScrollTopRef.current = null;
    lastCapturedAnchorRef.current = null;
    if (scrollAnchorThreadId === undefined) return;
    const anchor = store.get(
      threadTimelineScrollAnchorAtomFamily(scrollAnchorThreadId),
    );
    if (!anchor || anchor.atBottom) return;
    shouldStickToBottomRef.current = false;
    pendingScrollRestoreRef.current = {
      anchor,
      attemptsRemaining: SCROLL_ANCHOR_RESTORE_MAX_ATTEMPTS,
      lastAppliedScrollTop: null,
    };
    advancePendingScrollRestore();
  }, [scrollAnchorThreadId, store, advancePendingScrollRestore]);

  const bottomAnchorContextValue = useMemo<BottomAnchorContextValue>(
    () => ({
      getScrollElement,
      isAtBottom,
      scrollToBottom,
      scrollElementIntoView,
      scrollElementIntoViewClampedToMaxScroll,
      captureScrollAnchor,
    }),
    [
      getScrollElement,
      isAtBottom,
      scrollToBottom,
      scrollElementIntoView,
      scrollElementIntoViewClampedToMaxScroll,
      captureScrollAnchor,
    ],
  );

  const flushScrollAnchorCapture = useCallback(
    (scrollArea: HTMLElement) => {
      const captureThrottle = scrollAnchorCaptureThrottleRef.current;
      const hadPendingTrailing = captureThrottle.trailingTimeout !== null;
      if (captureThrottle.trailingTimeout !== null) {
        window.clearTimeout(captureThrottle.trailingTimeout);
        captureThrottle.trailingTimeout = null;
      }
      if (scrollAnchorThreadId === undefined) return;
      if (
        shouldStickToBottomRef.current &&
        !userDetachedFromBottomRef.current &&
        !hasRecentUserScrollIntent()
      ) {
        store.set(threadTimelineScrollAnchorAtomFamily(scrollAnchorThreadId), {
          rowId: "",
          offsetWithinRow: 0,
          atBottom: true,
        });
        lastCapturedAnchorScrollTopRef.current = scrollArea.scrollTop;
        return;
      }
      if (
        !hadPendingTrailing &&
        !hasRecentUserScrollIntent() &&
        lastCapturedAnchorScrollTopRef.current !== null &&
        lastCapturedAnchorScrollTopRef.current === scrollArea.scrollTop
      ) {
        return;
      }
      writeScrollAnchor(scrollArea);
    },
    [hasRecentUserScrollIntent, scrollAnchorThreadId, store, writeScrollAnchor],
  );

  const handleScrollAreaResizeRef = useRef(handleScrollAreaResize);
  useLayoutEffect(() => {
    handleScrollAreaResizeRef.current = handleScrollAreaResize;
  });

  useLayoutEffect(() => {
    const scrollArea = scrollAreaRef.current;
    if (!scrollArea) return;
    const scrollContent = scrollContentRef.current;
    const preserved = preservedHiddenScrollRef.current;
    preservedHiddenScrollRef.current = null;
    let revealObserver: ResizeObserver | undefined;
    if (preserved !== null) {
      const maxScrollOffset =
        preserved.maxScrollOffset !== null
          ? preserved.maxScrollOffset
          : readMaxScrollOffset(scrollArea);
      maxScrollOffsetRef.current = maxScrollOffset;
      restoredFromHiddenRef.current = preserved.maxScrollOffset !== null;
      if (preserved.atBottom) {
        noteScrollWrite(scrollArea, "hiddenRestoreBottom", maxScrollOffset);
        scrollArea.scrollTop = maxScrollOffset;
      } else if (
        pendingScrollRestoreRef.current?.lastAppliedScrollTop == null
      ) {
        const nextTop = Math.min(maxScrollOffset, preserved.scrollTop);
        noteScrollWrite(scrollArea, "hiddenRestoreTop", nextTop);
        scrollArea.scrollTop = nextTop;
      }
      // Observe before first paint so size changes while hidden correct before a frame paints, with no forced layout.
      if (
        preserved.maxScrollOffset !== null &&
        scrollContent !== null &&
        typeof ResizeObserver !== "undefined"
      ) {
        revealObserver = new ResizeObserver((entries) => {
          revealObserver?.disconnect();
          revealObserver = undefined;
          handleScrollAreaResizeRef.current(entries);
        });
        revealObserver.observe(scrollArea);
        revealObserver.observe(scrollContent);
      }
    }
    lastObservedScrollTopRef.current = scrollArea.scrollTop;

    return () => {
      revealObserver?.disconnect();
      flushScrollAnchorCapture(scrollArea);
      lastObservedScrollTopRef.current = null;
      preservedHiddenScrollRef.current = {
        atBottom:
          shouldStickToBottomRef.current ||
          isScrolledNearBottom(
            maxScrollOffsetRef.current,
            scrollArea.scrollTop,
          ),
        maxScrollOffset: resizeObserverHasDeliveredRef.current
          ? maxScrollOffsetRef.current
          : null,
        scrollTop: scrollArea.scrollTop,
      };
    };
  }, [flushScrollAnchorCapture, readMaxScrollOffset]);

  useEffect(() => {
    const scrollArea = scrollAreaRef.current;
    const scrollContent = scrollContentRef.current;
    if (!scrollArea || !scrollContent) return;
    lastObservedScrollTopRef.current = scrollArea.scrollTop;

    let scrollbarIdleTimeout: number | null = null;
    const handleScrollEvent = () => {
      if (scrollArea.dataset.scrollbarScrolling !== "true") {
        scrollArea.dataset.scrollbarScrolling = "true";
      }
      if (scrollbarIdleTimeout !== null) {
        window.clearTimeout(scrollbarIdleTimeout);
      }
      scrollbarIdleTimeout = window.setTimeout(() => {
        scrollbarIdleTimeout = null;
        scrollArea.removeAttribute("data-scrollbar-scrolling");
      }, SCROLLBAR_IDLE_DELAY_MS);
      handleScroll();
    };

    let resizeObserver: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(handleScrollAreaResize);
      resizeObserver.observe(scrollArea);
      resizeObserver.observe(scrollContent);
    }

    scrollArea.addEventListener("scroll", handleScrollEvent, {
      passive: true,
    });
    scrollArea.addEventListener("wheel", markWheelScrollIntent, {
      passive: true,
    });
    scrollArea.addEventListener("touchstart", markTouchStartScrollIntent, {
      passive: true,
    });
    scrollArea.addEventListener("touchmove", markTouchMoveScrollIntent, {
      passive: true,
    });
    scrollArea.addEventListener("pointerdown", startPointerScrollIntent, {
      passive: true,
    });
    window.addEventListener("pointerup", endPointerScrollIntent);
    window.addEventListener("pointercancel", endPointerScrollIntent);
    window.addEventListener("keydown", markKeyboardScrollIntent);

    const restoredFromHidden = restoredFromHiddenRef.current;
    restoredFromHiddenRef.current = false;
    if (!restoredFromHidden || resizeObserver === undefined) {
      queueBottomRestore();
    }

    return () => {
      resizeObserver?.disconnect();
      resizeObserverHasDeliveredRef.current = false;
      observedScrollGeometryRef.current = {
        scrollAreaClientHeight: null,
        scrollContentHeight: null,
      };
      scrollArea.removeEventListener("scroll", handleScrollEvent);
      scrollArea.removeEventListener("wheel", markWheelScrollIntent);
      scrollArea.removeEventListener("touchstart", markTouchStartScrollIntent);
      scrollArea.removeEventListener("touchmove", markTouchMoveScrollIntent);
      scrollArea.removeEventListener("pointerdown", startPointerScrollIntent);
      window.removeEventListener("pointerup", endPointerScrollIntent);
      window.removeEventListener("pointercancel", endPointerScrollIntent);
      window.removeEventListener("keydown", markKeyboardScrollIntent);
      if (scrollbarIdleTimeout !== null) {
        window.clearTimeout(scrollbarIdleTimeout);
      }
      scrollArea.removeAttribute("data-scrollbar-scrolling");
      cancelQueuedRestore();
    };
  }, [
    cancelQueuedRestore,
    endPointerScrollIntent,
    handleScroll,
    handleScrollAreaResize,
    markKeyboardScrollIntent,
    markTouchMoveScrollIntent,
    markTouchStartScrollIntent,
    markWheelScrollIntent,
    queueBottomRestore,
    startPointerScrollIntent,
  ]);

  return (
    <BottomAnchorContext.Provider value={bottomAnchorContextValue}>
      <TimelineScrollRestoreRowIdContext.Provider
        value={initialScrollRestoreRowId}
      >
        <div className="relative grid min-h-0 flex-1 grid-rows-[minmax(auto,1fr)] overflow-hidden">
          <div
            ref={scrollAreaRef}
            className={cn(
              "thread-scrollbar @container/page col-start-1 row-start-1 min-h-0 overflow-x-hidden overflow-y-auto",
              !isPointerCoarse && "has-scroll-thumb",
              scrollAreaClassName,
            )}
          >
            <div
              ref={scrollContentRef}
              className="flex min-h-full min-w-0 flex-col"
            >
              {}
              <div
                data-wallpaper-column=""
                className={cn(
                  "mx-auto flex w-full min-w-0 flex-1 flex-col px-4 pb-4 pt-2",
                  maxWidthClassName,
                  contentClassName,
                  isAtBottom &&
                    supportsScrollAnchoring() &&
                    "scroll-bottom-anchor-content",
                )}
              >
                {children}
              </div>
              <div className="scroll-bottom-anchor" aria-hidden />
              {footer ? (
                <div
                  data-scroll-footer=""
                  className="sticky bottom-0 z-20 shrink-0 [overflow-anchor:none]"
                >
                  {footer}
                </div>
              ) : null}
            </div>
          </div>
          {isPointerCoarse ? null : (
            <ThreadScrollThumb
              scrollAreaRef={scrollAreaRef}
              onDragStart={startPointerScrollIntent}
              onWheel={markWheelScrollIntent}
            />
          )}
          {scrollOverlay ? (
            <div
              data-scroll-overlay=""
              className="pointer-events-none z-30 col-start-1 row-start-1 flex min-h-0 min-w-0 items-center justify-end px-3 py-3"
            >
              <div className="pointer-events-auto">{scrollOverlay}</div>
            </div>
          ) : null}
        </div>
      </TimelineScrollRestoreRowIdContext.Provider>
    </BottomAnchorContext.Provider>
  );
}
