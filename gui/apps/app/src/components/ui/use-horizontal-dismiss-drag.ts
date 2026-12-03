import * as React from "react";

import { useLatestRef } from "@/hooks/useLatestRef";
import {
  findTouchById,
  hasTextSelectionWithin,
  isHorizontallyScrollableElement,
} from "./gesture-dom";

const DRAG_MIN_PX = 12;
const SETTLE_MS = 220;
const SUPPRESS_CLICK_MS = 400;
const NAV_EDGE_PX = 24;
const VERTICAL_SLOPE = 1.15;
const HORIZONTAL_SLOPE = 1.25;
const DISMISS_PROGRESS = 0.75;
const FLING_PROGRESS = 0.88;
const FLING_VELOCITY = 450;
const EXCLUDED_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [role="slider"], [data-vaul-no-drag], [data-no-sidebar-swipe], [data-no-secondary-panel-swipe]';

type InputMode = "pointer" | "touch";

type DragOptions = {
  direction: "left" | "right";
  dismissTiming: "immediate" | "settled";
  enabled: boolean;
  getWidth: () => number;
  onClear: () => void;
  onDismiss: () => void;
  onProgress: (state: {
    progress: number;
    settling: boolean;
    width: number;
  }) => void;
  resetKey: string;
  suppressClick: boolean;
};

interface DragController {
  activeMode: InputMode | null;
  detach: (() => void) | null;
  settleTimer: number | null;
}

function isExcluded(target: EventTarget | null): boolean {
  return (
    target instanceof Element && target.closest(EXCLUDED_SELECTOR) !== null
  );
}

function readPoint(
  event: Event,
  mode: InputMode,
  id: number,
): { x: number; y: number } | null {
  if (mode === "touch") {
    if (!("touches" in event && "changedTouches" in event)) return null;
    const te = event as TouchEvent;
    const touch =
      findTouchById(te.touches, id) ?? findTouchById(te.changedTouches, id);
    return touch ? { x: touch.clientX, y: touch.clientY } : null;
  }
  const pe = event as Partial<PointerEvent>;
  if (
    pe.pointerId !== id ||
    typeof pe.clientX !== "number" ||
    typeof pe.clientY !== "number"
  ) {
    return null;
  }
  return { x: pe.clientX, y: pe.clientY };
}

function hasScrollableParent(
  start: Element | null,
  boundary: Element,
): boolean {
  for (let node = start; node !== null; node = node.parentElement) {
    if (isHorizontallyScrollableElement(node)) return true;
    if (node === boundary) return false;
  }
  return false;
}

function suppressTrailingClick(): void {
  const onClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    done();
  };
  const done = () => {
    window.removeEventListener("click", onClick, { capture: true });
    window.clearTimeout(timer);
  };
  const timer = window.setTimeout(done, SUPPRESS_CLICK_MS);
  window.addEventListener("click", onClick, { capture: true, once: true });
}

function detachDrag(ctrl: DragController): void {
  ctrl.detach?.();
  ctrl.detach = null;
  ctrl.activeMode = null;
}

function clearSettleTimer(ctrl: DragController): void {
  if (ctrl.settleTimer === null) return;
  window.clearTimeout(ctrl.settleTimer);
  ctrl.settleTimer = null;
}

function resetController(
  ctrl: DragController,
  optsRef: React.RefObject<DragOptions>,
): void {
  detachDrag(ctrl);
  clearSettleTimer(ctrl);
  optsRef.current.onClear();
}

function startGesture(
  ctrl: DragController,
  optsRef: React.RefObject<DragOptions>,
  mode: InputMode,
  id: number,
  originX: number,
  originY: number,
  target: EventTarget | null,
  boundary: Element,
): void {
  if (hasTextSelectionWithin(boundary)) return;
  const { direction } = optsRef.current;
  const win = boundary.ownerDocument.defaultView;
  if (
    (direction === "right" && originX < NAV_EDGE_PX) ||
    (direction === "left" &&
      win !== null &&
      originX > win.innerWidth - NAV_EDGE_PX)
  ) {
    return;
  }

  const width = Math.max(optsRef.current.getWidth(), 1);
  const startEl = target instanceof Element ? target : null;
  let active = true;
  let progress = 1;
  let prevX = originX;
  let prevTime = Date.now();
  let velocityX = 0;
  let claimed = false;

  const finishSettle = (nextProgress: number, dismiss: boolean) => {
    clearSettleTimer(ctrl);
    const opts = optsRef.current;
    opts.onProgress({ progress: nextProgress, settling: true, width });
    if (dismiss && opts.dismissTiming === "immediate") opts.onDismiss();
    const callDismissAtEnd = dismiss && opts.dismissTiming === "settled";
    ctrl.settleTimer = window.setTimeout(() => {
      ctrl.settleTimer = null;
      if (callDismissAtEnd) optsRef.current.onDismiss();
      else optsRef.current.onClear();
    }, SETTLE_MS);
  };

  const onMove = (event: Event) => {
    if (!active) return;
    const pt = readPoint(event, mode, id);
    if (!pt) return;

    if (!claimed && hasTextSelectionWithin(boundary)) {
      detachDrag(ctrl);
      return;
    }

    const sign = optsRef.current.direction === "left" ? -1 : 1;
    const dx = pt.x - originX;
    const dy = pt.y - originY;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);

    if (!claimed) {
      if (absY > DRAG_MIN_PX && absY > absX * VERTICAL_SLOPE) {
        detachDrag(ctrl);
        return;
      }
      if (dx * sign < DRAG_MIN_PX || absX <= absY * HORIZONTAL_SLOPE) return;
      if (
        startEl !== null &&
        (!startEl.isConnected || hasScrollableParent(startEl, boundary))
      ) {
        detachDrag(ctrl);
        return;
      }
      claimed = true;
      clearSettleTimer(ctrl);
    }

    if (event.cancelable) event.preventDefault();
    const now = Date.now();
    const dt = now - prevTime;
    if (dt > 0) {
      velocityX = ((pt.x - prevX) / dt) * 1000;
      prevX = pt.x;
      prevTime = now;
    }
    progress = Math.min(1, Math.max(0, 1 - (dx * sign) / width));
    optsRef.current.onProgress({ progress, settling: false, width });
  };

  const onEnd = (event: Event) => {
    if (!active || !readPoint(event, mode, id)) return;
    detachDrag(ctrl);
    if (!claimed) return;
    if (event.cancelable) event.preventDefault();
    if (optsRef.current.suppressClick) suppressTrailingClick();

    const sign = optsRef.current.direction === "left" ? -1 : 1;
    const dismiss =
      progress <= DISMISS_PROGRESS ||
      (progress <= FLING_PROGRESS && velocityX * sign >= FLING_VELOCITY);
    finishSettle(dismiss ? 0 : 1, dismiss);
  };

  const onCancel = (event: Event) => {
    if (!active || !readPoint(event, mode, id)) return;
    detachDrag(ctrl);
    if (claimed) finishSettle(1, false);
  };

  const [moveName, endName, cancelName] =
    mode === "pointer"
      ? (["pointermove", "pointerup", "pointercancel"] as const)
      : (["touchmove", "touchend", "touchcancel"] as const);

  const teardown = () => {
    active = false;
    window.removeEventListener(moveName, onMove);
    window.removeEventListener(endName, onEnd);
    window.removeEventListener(cancelName, onCancel);
  };

  window.addEventListener(moveName, onMove, { passive: false });
  window.addEventListener(endName, onEnd);
  window.addEventListener(cancelName, onCancel);
  ctrl.activeMode = mode;
  ctrl.detach = teardown;
}

export function useHorizontalDismissDrag(options: DragOptions) {
  const optsRef = useLatestRef(options);
  const ctrlRef = React.useRef<DragController>({
    activeMode: null,
    detach: null,
    settleTimer: null,
  });

  const beginPointerDrag = React.useCallback<
    React.PointerEventHandler<HTMLDivElement>
  >(
    (event) => {
      const ctrl = ctrlRef.current;
      if (
        !optsRef.current.enabled ||
        event.defaultPrevented ||
        event.pointerType !== "touch" ||
        event.button !== 0 ||
        ctrl.activeMode !== null ||
        isExcluded(event.target)
      ) {
        return;
      }
      startGesture(
        ctrl,
        optsRef,
        "pointer",
        event.pointerId,
        event.clientX,
        event.clientY,
        event.target,
        event.currentTarget,
      );
    },
    [optsRef],
  );

  const beginTouchDrag = React.useCallback<
    React.TouchEventHandler<HTMLDivElement>
  >(
    (event) => {
      if (
        !optsRef.current.enabled ||
        event.defaultPrevented ||
        event.touches.length !== 1 ||
        isExcluded(event.target)
      ) {
        return;
      }
      const ctrl = ctrlRef.current;
      if (ctrl.activeMode === "touch") return;
      if (ctrl.activeMode === "pointer") detachDrag(ctrl);
      const touch = event.touches.item(0);
      if (!touch) return;
      startGesture(
        ctrl,
        optsRef,
        "touch",
        touch.identifier,
        touch.clientX,
        touch.clientY,
        event.target,
        event.currentTarget,
      );
    },
    [optsRef],
  );

  React.useLayoutEffect(() => {
    if (!options.enabled && options.dismissTiming !== "settled") return;
    resetController(ctrlRef.current, optsRef);
  }, [options.dismissTiming, options.enabled, options.resetKey, optsRef]);

  React.useEffect(() => {
    const ctrl = ctrlRef.current;
    return () => resetController(ctrl, optsRef);
  }, [optsRef]);

  return { beginPointerDrag, beginTouchDrag };
}
