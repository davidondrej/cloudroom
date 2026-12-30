import {
  useCallback,
  useEffect,
  useRef,
  type PointerEventHandler,
  type RefObject,
  type TouchEventHandler,
  type UIEventHandler,
  type WheelEventHandler,
} from "react";

const BOTTOM_SNAP_SLOP_PX = 4;
const MANUAL_SCROLL_WINDOW_MS = 350;
const SMOOTH_SCROLL_COOLDOWN_MS = 250;

export interface StickyBottomBinding<T extends HTMLElement> {
  contentRef: RefObject<HTMLDivElement | null>;
  onPointerDown: PointerEventHandler<T>;
  onScroll: UIEventHandler<T>;
  onTouchMove: TouchEventHandler<T>;
  onTouchStart: TouchEventHandler<T>;
  onWheel: WheelEventHandler<T>;
  ref: RefObject<T | null>;
}

function maxScrollTopOf(el: HTMLElement): number {
  return Math.max(0, el.scrollHeight - el.clientHeight);
}

export function useStickyBottomScroll<T extends HTMLElement>({
  contentKey,
  streaming,
}: {
  contentKey: string;
  streaming: boolean;
}): StickyBottomBinding<T> {
  const scrollerRef = useRef<T>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef({
    pinned: true,
    pointerHeld: false,
    manualIntentDeadline: 0,
    lastJumpMs: 0,
    initialJump: true,
    prevStreaming: streaming,
    cachedMaxTop: 0,
  });

  const syncMaxTop = useCallback((el: T): number => {
    const top = maxScrollTopOf(el);
    stateRef.current.cachedMaxTop = top;
    return top;
  }, []);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    syncMaxTop(el);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => syncMaxTop(el));
    ro.observe(el);
    if (contentRef.current) ro.observe(contentRef.current);
    return () => ro.disconnect();
  }, [syncMaxTop]);

  useEffect(() => {
    const s = stateRef.current;
    const wasActive = s.prevStreaming;
    s.prevStreaming = streaming;
    if (!streaming && !wasActive) return;

    const el = scrollerRef.current;
    if (!el || !s.pinned) return;

    const now = window.performance.now();
    const targetTop = syncMaxTop(el);
    const useSmooth =
      !s.initialJump && now - s.lastJumpMs >= SMOOTH_SCROLL_COOLDOWN_MS;
    if (useSmooth) {
      el.scrollTo({ top: targetTop, behavior: "smooth" });
    } else {
      el.scrollTop = targetTop;
    }
    s.lastJumpMs = now;
    s.initialJump = false;
  }, [contentKey, streaming, syncMaxTop]);

  const noteManualScroll = useCallback(() => {
    stateRef.current.manualIntentDeadline =
      window.performance.now() + MANUAL_SCROLL_WINDOW_MS;
  }, []);

  const onPointerDown = useCallback<PointerEventHandler<T>>(() => {
    stateRef.current.pointerHeld = true;
  }, []);

  const releasePointer = useCallback(() => {
    stateRef.current.pointerHeld = false;
  }, []);

  const onScroll = useCallback<UIEventHandler<T>>((event) => {
    const s = stateRef.current;
    if (s.cachedMaxTop - event.currentTarget.scrollTop <= BOTTOM_SNAP_SLOP_PX) {
      s.pinned = true;
      return;
    }
    if (
      s.pointerHeld ||
      window.performance.now() <= s.manualIntentDeadline
    ) {
      s.pinned = false;
    }
  }, []);

  useEffect(() => {
    if (!streaming) return;
    window.addEventListener("pointerup", releasePointer);
    window.addEventListener("pointercancel", releasePointer);
    return () => {
      window.removeEventListener("pointerup", releasePointer);
      window.removeEventListener("pointercancel", releasePointer);
    };
  }, [releasePointer, streaming]);

  return {
    contentRef,
    onPointerDown,
    onScroll,
    onTouchMove: noteManualScroll,
    onTouchStart: noteManualScroll,
    onWheel: noteManualScroll,
    ref: scrollerRef,
  };
}
