import { useStore } from "jotai";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { usePrefersReducedMotion } from "@cloudroom/shared-ui/hooks/use-media-query";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import {
  isDocumentVisible,
  subscribeToDocumentVisibility,
} from "@/lib/shell/visibility";
import { supportsScrollAnchoring } from "@/lib/shell/dom";
import {
  observedBorderBoxBlockSize,
  observeSharedResize,
} from "@/lib/shell/resize-observer";
import { layoutAnimationInFlightCountAtom } from "./layoutAnimationAtoms.js";

const EASE_MS = 180;
const EASE_CURVE = "cubic-bezier(0.16, 1, 0.3, 1)";
const PAUSED_DESCENDANTS_CLASS = "[&_*]:![animation-play-state:paused]";
const SETTLE_WINDOW_MS = 250;
const WIDTH_AUTO_SETTLE_MS = 120;

function createSnapDriver(el: HTMLElement) {
  let savedDuration: string | null = null;
  let frame: number | null = null;

  const stopFrame = () => {
    if (frame === null) return;
    cancelAnimationFrame(frame);
    frame = null;
  };

  const pause = () => {
    stopFrame();
    if (savedDuration === null) savedDuration = el.style.transitionDuration;
    el.style.transitionDuration = "0s";
  };

  return {
    pause,
    setPx(px: number, snap: boolean) {
      const prev = parseFloat(el.style.height);
      if (snap || (Number.isFinite(prev) && px < prev)) {
        pause();
        frame = requestAnimationFrame(() => {
          frame = null;
          if (savedDuration === null) return;
          el.style.transitionDuration = savedDuration;
          savedDuration = null;
        });
      }
      el.style.height = `${px}px`;
    },
    setAuto() {
      pause();
      el.style.height = "auto";
    },
    dispose() {
      stopFrame();
      if (savedDuration !== null) {
        el.style.transitionDuration = savedDuration;
        savedDuration = null;
      }
    },
  };
}

function attachHeightObserver({
  wrapper,
  inner,
  store,
  visible,
  autoHeightOnWidthResize,
}: {
  wrapper: HTMLElement;
  inner: HTMLElement;
  store: ReturnType<typeof useStore>;
  visible: boolean;
  autoHeightOnWidthResize: boolean;
}) {
  const driver = createSnapDriver(wrapper);
  let lastWidth: number | null = null;
  let snapNextResize = false;
  let settled = !autoHeightOnWidthResize;
  let inAutoMode = false;
  let autoTimer: number | null = null;
  let settleTimer = autoHeightOnWidthResize
    ? window.setTimeout(() => {
        settled = true;
      }, SETTLE_WINDOW_MS)
    : null;

  const stopAutoTimer = () => {
    if (autoTimer === null) return;
    window.clearTimeout(autoTimer);
    autoTimer = null;
  };

  const extendSettle = () => {
    if (settled) return;
    if (settleTimer !== null) window.clearTimeout(settleTimer);
    settleTimer = window.setTimeout(() => {
      settled = true;
      settleTimer = null;
    }, SETTLE_WINDOW_MS);
  };

  const snapNow = () => {
    stopAutoTimer();
    inAutoMode = false;
    driver.setPx(visible ? inner.offsetHeight : 0, true);
  };

  const unobserve = observeSharedResize(inner, {
    read(entry) {
      const width = entry?.contentRect?.width;
      const widthChanged =
        lastWidth !== null && width !== undefined && width !== lastWidth;
      const snap =
        widthChanged ||
        snapNextResize ||
        !settled ||
        store.get(layoutAnimationInFlightCountAtom) > 0;
      snapNextResize = false;
      if (width !== undefined) lastWidth = width;

      if (autoHeightOnWidthResize && (widthChanged || inAutoMode)) {
        return { kind: "auto" as const };
      }
      const measured =
        (entry ? observedBorderBoxBlockSize(entry) : undefined) ??
        inner.offsetHeight;
      return { kind: "px" as const, px: visible ? measured : 0, snap };
    },
    write(plan) {
      if (plan.kind === "auto") {
        if (inAutoMode) driver.pause();
        else {
          driver.setAuto();
          inAutoMode = true;
        }
        stopAutoTimer();
        autoTimer = window.setTimeout(() => {
          autoTimer = null;
          if (!inAutoMode) return;
          inAutoMode = false;
          driver.setPx(inner.offsetHeight, true);
        }, WIDTH_AUTO_SETTLE_MS);
        extendSettle();
        return;
      }
      driver.setPx(plan.px, plan.snap);
      extendSettle();
    },
  });

  const unsubscribeVisibility = subscribeToDocumentVisibility(() => {
    if (!isDocumentVisible()) return;
    snapNextResize = true;
    snapNow();
  });

  return {
    snapNow,
    dispose() {
      unobserve();
      unsubscribeVisibility();
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      stopAutoTimer();
      driver.dispose();
    },
  };
}

export function HeightTransition({
  visible,
  children,
}: {
  visible: boolean;
  children: ReactNode;
}) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const store = useStore();

  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;
    const inner = innerRef.current;
    if (!wrapper || !inner) return;
    wrapper.style.height = visible ? `${inner.offsetHeight}px` : "0px";
    if (typeof ResizeObserver === "undefined") return;
    return attachHeightObserver({
      wrapper,
      inner,
      store,
      visible,
      autoHeightOnWidthResize: false,
    }).dispose;
  }, [store, visible]);

  return (
    <div
      ref={wrapperRef}
      className={cn(!visible && PAUSED_DESCENDANTS_CLASS)}
      style={{
        overflowX: "visible",
        overflowY: "clip",
        opacity: visible ? 1 : 0,
        transition: `height ${EASE_MS}ms ${EASE_CURVE}, opacity ${EASE_MS}ms ${EASE_CURVE}`,
      }}
    >
      <div ref={innerRef} style={{ display: "flow-root" }}>
        {children}
      </div>
    </div>
  );
}

export function AutoHeightContainer({
  children,
  disabled = false,
  snapRevision,
}: {
  children: ReactNode;
  disabled?: boolean;
  snapRevision?: string;
}) {
  const isCoarse = usePointerCoarse();
  const reducedMotion = usePrefersReducedMotion();
  const durationMs =
    isCoarse || reducedMotion || !supportsScrollAnchoring() ? 0 : EASE_MS;

  const wrapperRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const snapNowRef = useRef<(() => void) | null>(null);
  const prevRevisionRef = useRef(snapRevision);
  const store = useStore();

  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;
    const inner = innerRef.current;
    if (!wrapper || !inner) return;
    if (disabled) {
      wrapper.style.height = "";
      wrapper.style.transitionDuration = "";
      snapNowRef.current = null;
      return;
    }
    if (typeof ResizeObserver === "undefined") return;
    wrapper.style.height = `${inner.offsetHeight}px`;
    const observer = attachHeightObserver({
      wrapper,
      inner,
      store,
      visible: true,
      autoHeightOnWidthResize: true,
    });
    snapNowRef.current = observer.snapNow;
    return () => {
      snapNowRef.current = null;
      observer.dispose();
    };
  }, [disabled, store]);

  useLayoutEffect(() => {
    if (disabled || prevRevisionRef.current === snapRevision) return;
    prevRevisionRef.current = snapRevision;
    snapNowRef.current?.();
  }, [disabled, snapRevision]);

  return (
    <div
      ref={wrapperRef}
      style={
        disabled
          ? undefined
          : {
              overflowX: "visible",
              overflowY: "clip",
              transition: `height ${durationMs}ms ${EASE_CURVE}`,
            }
      }
    >
      <div ref={innerRef} style={{ display: "flow-root" }}>
        {children}
      </div>
    </div>
  );
}
