import { useCallback, useEffect, useRef, useState } from "react";
import { useResponsiveOverlayBehavior } from "@cloudroom/shared-ui/responsive-overlay";
import { useLatestRef } from "@/hooks/useLatestRef";

interface HoverPopoverHandlers {
  onBlur: () => void;
  onFocus: () => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  onOpenAutoFocus?: (event: Event) => void;
  onCloseAutoFocus?: (event: Event) => void;
}

interface HoverConfig {
  supportsHover: boolean;
  openDelayMs: number;
  closeDelayMs: number;
  hoverableContent: boolean;
}

interface HoverRuntime {
  open: boolean;
  timer: number | null;
  triggerFocus: boolean;
  contentFocus: boolean;
  triggerPointer: boolean;
  contentPointer: boolean;
}

const noop = () => undefined;
const suppressAutoFocus = (event: Event) => {
  event.preventDefault();
};

function clearPendingTimer(rt: HoverRuntime): void {
  if (rt.timer === null) return;
  window.clearTimeout(rt.timer);
  rt.timer = null;
}

function scheduleOpen(
  rt: HoverRuntime,
  next: boolean,
  delayMs: number,
  setOpen: (next: boolean) => void,
): void {
  rt.timer = window.setTimeout(() => {
    rt.timer = null;
    rt.open = next;
    setOpen(next);
  }, delayMs);
}

function reconcileHoverState(
  rt: HoverRuntime,
  cfg: HoverConfig,
  setOpen: (next: boolean) => void,
): void {
  clearPendingTimer(rt);
  if (!cfg.supportsHover) return;

  if (rt.triggerFocus || rt.contentFocus) {
    if (!rt.open) {
      rt.open = true;
      setOpen(true);
    }
    return;
  }

  if (rt.triggerPointer || (cfg.hoverableContent && rt.contentPointer)) {
    if (rt.open) return;
    if (cfg.openDelayMs <= 0) {
      rt.open = true;
      setOpen(true);
      return;
    }
    scheduleOpen(rt, true, cfg.openDelayMs, setOpen);
    return;
  }

  if (rt.open) scheduleOpen(rt, false, cfg.closeDelayMs, setOpen);
}

export function useHoverPopover({
  openDelayMs = 0,
  closeDelayMs = 160,
  hoverableContent = true,
}: {
  openDelayMs?: number;
  closeDelayMs?: number;
  hoverableContent?: boolean;
} = {}) {
  const { supportsHover } = useResponsiveOverlayBehavior();
  const [open, setOpen] = useState(false);
  const cfgRef = useLatestRef<HoverConfig>({
    supportsHover,
    openDelayMs,
    closeDelayMs,
    hoverableContent,
  });
  const rtRef = useRef<HoverRuntime>({
    open: false,
    timer: null,
    triggerFocus: false,
    contentFocus: false,
    triggerPointer: false,
    contentPointer: false,
  });

  useEffect(() => {
    const rt = rtRef.current;
    if (!supportsHover) {
      clearPendingTimer(rt);
      rt.triggerPointer = false;
      rt.contentPointer = false;
      return;
    }
    if (!hoverableContent) rt.contentPointer = false;

    const focused = rt.triggerFocus || rt.contentFocus;
    const hovered =
      rt.triggerPointer || (hoverableContent && rt.contentPointer);
    if (!focused && hovered && !rt.open && rt.timer !== null) {
      clearPendingTimer(rt);
      scheduleOpen(rt, true, Math.max(0, openDelayMs), setOpen);
    } else if (!focused && !hovered && rt.open) {
      clearPendingTimer(rt);
      scheduleOpen(rt, false, closeDelayMs, setOpen);
    }
  }, [closeDelayMs, hoverableContent, openDelayMs, supportsHover]);

  useEffect(() => {
    const rt = rtRef.current;
    return () => clearPendingTimer(rt);
  }, []);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      const rt = rtRef.current;
      clearPendingTimer(rt);
      if (nextOpen) {
        rt.open = true;
        setOpen(true);
        reconcileHoverState(rt, cfgRef.current, setOpen);
        return;
      }
      rt.triggerFocus = false;
      rt.contentFocus = false;
      rt.triggerPointer = false;
      rt.contentPointer = false;
      rt.open = false;
      setOpen(false);
    },
    [cfgRef],
  );

  const update = (
    key: "triggerFocus" | "contentFocus" | "triggerPointer" | "contentPointer",
    value: boolean,
  ) => {
    if (rtRef.current[key] === value) return;
    rtRef.current[key] = value;
    reconcileHoverState(rtRef.current, cfgRef.current, setOpen);
  };

  const triggerHoverProps: HoverPopoverHandlers = {
    onPointerEnter: supportsHover ? () => update("triggerPointer", true) : noop,
    onPointerLeave: supportsHover
      ? () => update("triggerPointer", false)
      : noop,
    onFocus: () => update("triggerFocus", true),
    onBlur: () => update("triggerFocus", false),
  };

  const contentHoverProps: HoverPopoverHandlers = {
    onPointerEnter:
      supportsHover && hoverableContent
        ? () => update("contentPointer", true)
        : noop,
    onPointerLeave:
      supportsHover && hoverableContent
        ? () => update("contentPointer", false)
        : noop,
    ...(supportsHover && {
      onOpenAutoFocus: suppressAutoFocus,
      onCloseAutoFocus: suppressAutoFocus,
    }),
    onFocus: () => update("contentFocus", true),
    onBlur: () => update("contentFocus", false),
  };

  return { open, triggerHoverProps, contentHoverProps, handleOpenChange };
}
