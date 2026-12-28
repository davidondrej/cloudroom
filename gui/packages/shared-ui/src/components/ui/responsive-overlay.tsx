import * as React from "react";
import { createPortal } from "react-dom";

import { usePortalScopeProps } from "../../lib/portal-scope.js";
import { cn } from "../../lib/utils.js";
import { useIsCompactViewport } from "./hooks/use-compact-viewport.js";
import { usePointerCoarse } from "./hooks/use-pointer-coarse.js";
import {
  blurActiveKeyboardInputBeforeOverlayClose,
  blurActiveKeyboardInputBeforeOverlayOpen,
  blurActiveKeyboardInputWithin,
  getOverlayTriggerClassName,
  OverlayTriggerHiddenContext,
  preventOverlayTriggerSelection,
} from "./overlay-trigger.js";
import { Slot } from "./slot";

export interface ResponsiveOverlayContextValue {
  isCompactViewport: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const FLOATING_DRAWER_CLASS_NAME =
  "inset-x-2 bottom-2 rounded-[2.75rem] shadow-[0_18px_50px_rgb(0_0_0/0.28)] [--room-drawer-closed-offset:4rem]";

export const COMPACT_SHEET_CONTENT_STYLE: React.CSSProperties = {
  width: "auto",
  minWidth: "auto",
  maxWidth: "none",
};

const REALIZE_FALLBACK_MS = 120;
const KEYBOARD_INSET_VAR = "--room-drawer-keyboard-inset";
const KEYBOARD_MIN_OVERLAP_PX = 80;
const DRAWER_EASING = "cubic-bezier(0.32, 0.72, 0, 1)";
const DRAG_CLOSE_RATIO = 0.25;
const DRAG_CLOSE_VELOCITY_PX_S = 450;

const PORTALED_OVERLAY_SELECTOR =
  "[data-room-portaled-overlay], [data-bb-portaled-overlay]";
const FOCUSABLE_SELECTOR =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

const RADIX_CONTENT_PROP_NAMES = [
  "side",
  "sideOffset",
  "align",
  "alignOffset",
  "collisionPadding",
  "collisionBoundary",
  "arrowPadding",
  "sticky",
  "hideWhenDetached",
  "avoidCollisions",
  "onOpenAutoFocus",
  "onCloseAutoFocus",
  "onEscapeKeyDown",
  "onPointerDownOutside",
  "onFocusOutside",
  "onInteractOutside",
] as const;

type RadixContentPropName = (typeof RADIX_CONTENT_PROP_NAMES)[number];
const RADIX_CONTENT_KEYS: ReadonlySet<string> = new Set(
  RADIX_CONTENT_PROP_NAMES,
);

function useLatestRef<T>(value: T): React.RefObject<T> {
  const ref = React.useRef(value);
  React.useLayoutEffect(() => {
    ref.current = value;
  }, [value]);
  return ref;
}

export function stripRadixContentProps<T extends Record<string, unknown>>(
  props: T,
): Omit<T, RadixContentPropName> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (!RADIX_CONTENT_KEYS.has(key)) clean[key] = value;
  }
  return clean as Omit<T, RadixContentPropName>;
}

export function measureDrawerKeyboardOverlap({
  layoutViewportHeight,
  visualViewportHeight,
  visualViewportOffsetTop,
}: {
  layoutViewportHeight: number;
  visualViewportHeight: number;
  visualViewportOffsetTop: number;
}): number {
  const overlap = Math.round(
    layoutViewportHeight - (visualViewportHeight + visualViewportOffsetTop),
  );
  return overlap >= KEYBOARD_MIN_OVERLAP_PX ? overlap : 0;
}

function clearDrawerKeyboardStyles(panel: HTMLElement | null): void {
  if (!panel) return;
  panel.style.height = "";
  panel.style.bottom = "";
  panel.style.removeProperty(KEYBOARD_INSET_VAR);
}

function useDrawerKeyboardInset(
  panelRef: React.RefObject<HTMLElement | null>,
  open: boolean,
): void {
  React.useEffect(() => {
    const panel = panelRef.current;
    const viewport = window.visualViewport;
    if (!open || !panel || !viewport) return;

    let frame: number | null = null;
    const sync = () => {
      frame = null;
      if (viewport.scale !== 1) {
        clearDrawerKeyboardStyles(panel);
        return;
      }
      const overlap = measureDrawerKeyboardOverlap({
        layoutViewportHeight: panel.ownerDocument.documentElement.clientHeight,
        visualViewportHeight: viewport.height,
        visualViewportOffsetTop: viewport.offsetTop,
      });
      if (overlap === 0) {
        panel.style.bottom = "";
        panel.style.removeProperty(KEYBOARD_INSET_VAR);
      } else {
        const px = `${overlap}px`;
        panel.style.bottom = px;
        panel.style.setProperty(KEYBOARD_INSET_VAR, px);
      }
    };
    const schedule = () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(sync);
    };

    sync();
    viewport.addEventListener("resize", schedule);
    viewport.addEventListener("scroll", schedule);
    return () => {
      viewport.removeEventListener("resize", schedule);
      viewport.removeEventListener("scroll", schedule);
      if (frame !== null) window.cancelAnimationFrame(frame);
      clearDrawerKeyboardStyles(panel);
    };
  }, [open, panelRef]);
}

export function useResponsiveOverlayBehavior() {
  const presentation = useIsCompactViewport() ? "drawer" : "floating";
  const isPointerCoarse = usePointerCoarse();
  return {
    presentation,
    supportsHover: presentation === "floating" && !isPointerCoarse,
  };
}

/** Closes a popover or menu whose trigger sits in an OverlayTriggerHiddenContext. */
export function useCloseWhileTriggerHidden(
  ctx: ResponsiveOverlayContextValue,
): ResponsiveOverlayContextValue {
  const hidden = React.useContext(OverlayTriggerHiddenContext);
  const onOpenChangeRef = useLatestRef(ctx.onOpenChange);
  React.useEffect(() => {
    if (hidden && ctx.open) onOpenChangeRef.current(false);
  }, [hidden, ctx.open, onOpenChangeRef]);
  return hidden && ctx.open ? { ...ctx, open: false } : ctx;
}

export function useResponsiveRoot(
  controlledOpen: boolean | undefined,
  controlledOnChange: ((open: boolean) => void) | undefined,
  defaultOpen = false,
): ResponsiveOverlayContextValue {
  const isCompactViewport =
    useResponsiveOverlayBehavior().presentation === "drawer";
  const [internalOpen, setInternalOpen] = React.useState(defaultOpen);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : internalOpen;

  const onOpenChange = React.useCallback(
    (next: boolean) => {
      if (open && !next && isCompactViewport) {
        blurActiveKeyboardInputBeforeOverlayClose();
      }
      if (!isControlled) setInternalOpen(next);
      controlledOnChange?.(next);
    },
    [controlledOnChange, isCompactViewport, isControlled, open],
  );

  return React.useMemo(
    () => ({ isCompactViewport, open, onOpenChange }),
    [isCompactViewport, open, onOpenChange],
  );
}

interface MobileTriggerProps {
  asChild?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  haspopup: "menu" | "dialog";
  children: React.ReactNode;
  onClick?: React.MouseEventHandler<HTMLButtonElement>;
}

export const MobileTrigger = React.forwardRef<
  HTMLButtonElement,
  MobileTriggerProps &
    Omit<
      React.ButtonHTMLAttributes<HTMLButtonElement>,
      keyof MobileTriggerProps
    >
>(function MobileTrigger(
  {
    asChild,
    open,
    onOpenChange,
    haspopup,
    onClick,
    children,
    className,
    ...domProps
  },
  ref,
) {
  const Comp = asChild ? Slot : "button";
  const handleClick: React.MouseEventHandler<HTMLButtonElement> = (event) => {
    onClick?.(event);
    if (event.defaultPrevented) return;
    if (!open) blurActiveKeyboardInputBeforeOverlayOpen();
    onOpenChange(!open);
  };

  return (
    <Comp
      ref={ref}
      {...(asChild ? undefined : { type: "button" as const })}
      onClick={handleClick}
      onMouseDown={preventOverlayTriggerSelection}
      className={getOverlayTriggerClassName(className)}
      aria-expanded={open}
      aria-haspopup={haspopup}
      data-state={open ? "open" : "closed"}
      {...domProps}
    >
      {children}
    </Comp>
  );
});
MobileTrigger.displayName = "MobileTrigger";

export function useResponsiveDrawerRealization({
  open,
  enabled = true,
}: {
  open: boolean;
  enabled?: boolean;
}): { isContentRealized: boolean; realizeContent: () => void } {
  const [realized, setRealized] = React.useState(false);
  const realizeContent = React.useCallback(() => setRealized(true), []);

  React.useEffect(() => {
    if (!enabled || !open || realized) return;
    let frame: number | null = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(() => {
        frame = null;
        realizeContent();
      });
    });
    const fallback = window.setTimeout(realizeContent, REALIZE_FALLBACK_MS);
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      window.clearTimeout(fallback);
    };
  }, [enabled, open, realizeContent, realized]);

  return { isContentRealized: enabled && realized, realizeContent };
}

/**
 * The surface of every popup: a lighter card with a neutral edge, quiet like the chat input. The theme's lime-tinted
 * lines and field rings turn gray inside it, and a secondary button shows on it. Lime stays on the main button.
 */
export const POPUP_SURFACE_CLASS =
  "border-menu-border bg-composer shadow-menu [--border:color-mix(in_oklab,var(--ink)_13%,transparent)] [--border-hairline:color-mix(in_oklab,var(--ink)_13%,transparent)] [--input:color-mix(in_oklab,var(--ink)_20%,transparent)] [--secondary:color-mix(in_oklab,var(--ink)_9%,transparent)] [&_:is(input,textarea,[role=combobox])]:[--ring:color-mix(in_oklab,var(--ink)_45%,transparent)]";

interface DrawerShellBaseProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  closeOnBackdropClick?: boolean;
  onAfterCloseAutoFocus?: () => void;
  srLabel?: string;
  labelledBy?: string;
  describedBy?: string;
  contentClassName?: string;
  onContentAnimationEnd?: (open: boolean) => void;
  children: React.ReactNode;
}

export function ResponsiveDrawerShell({
  open,
  onOpenChange,
  onAfterCloseAutoFocus,
  closeOnBackdropClick = true,
  srLabel,
  labelledBy,
  describedBy,
  contentClassName,
  onContentAnimationEnd,
  children,
}: DrawerShellBaseProps) {
  const { isContentRealized } = useResponsiveDrawerRealization({ open });
  if (!open && !isContentRealized) return null;

  return (
    <PersistentResponsiveDrawerShell
      open={open}
      onOpenChange={onOpenChange}
      onAfterCloseAutoFocus={onAfterCloseAutoFocus}
      closeOnBackdropClick={closeOnBackdropClick}
      srLabel={srLabel}
      labelledBy={labelledBy}
      describedBy={describedBy}
      contentClassName={contentClassName}
      onContentAnimationEnd={onContentAnimationEnd}
    >
      {isContentRealized ? (
        children
      ) : (
        <div
          aria-hidden="true"
          className="min-h-32"
          data-responsive-drawer-placeholder=""
        />
      )}
    </PersistentResponsiveDrawerShell>
  );
}

interface DrawerStackEntry {
  panel: () => HTMLElement | null;
  requestClose: () => void;
}

const openDrawerStacks = new WeakMap<
  Document,
  { entries: DrawerStackEntry[]; onKeyDown: (event: KeyboardEvent) => void }
>();

function isNotHiddenOrInert(element: Element): boolean {
  return element.closest('[aria-hidden="true"], [inert]') === null;
}

function isRestorableFocusTarget(
  element: HTMLElement | null,
): element is HTMLElement {
  return element !== null && element.isConnected && isNotHiddenOrInert(element);
}

function trapDrawerTab(event: KeyboardEvent, panel: HTMLElement): void {
  const active = panel.ownerDocument.activeElement;
  if (!panel.contains(active)) {
    const otherOverlay = active?.closest<HTMLElement>(
      PORTALED_OVERLAY_SELECTOR,
    );
    if (otherOverlay && otherOverlay !== panel) return;
  }

  const focusable = Array.from(
    panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter(isNotHiddenOrInert);
  event.preventDefault();
  if (focusable.length === 0) {
    panel.focus({ preventScroll: true });
    return;
  }

  const lastIndex = focusable.length - 1;
  const insidePanel = panel.contains(active) && active !== panel;
  const currentIndex = insidePanel
    ? focusable.indexOf(active as HTMLElement)
    : -1;
  const nextIndex = event.shiftKey
    ? !insidePanel || currentIndex === 0
      ? lastIndex
      : Math.max(0, currentIndex - 1)
    : !insidePanel || currentIndex === lastIndex
      ? 0
      : Math.min(lastIndex, currentIndex + 1);
  focusable[nextIndex]?.focus({ preventScroll: true });
}

function registerOpenDrawer(
  doc: Document,
  entry: DrawerStackEntry,
): () => void {
  let stack = openDrawerStacks.get(doc);
  if (!stack) {
    const entries: DrawerStackEntry[] = [];
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const top = entries[entries.length - 1];
      const panel = top?.panel() ?? null;
      if (!top || !panel) return;
      if (event.key === "Escape") {
        event.preventDefault();
        top.requestClose();
      } else if (event.key === "Tab") {
        trapDrawerTab(event, panel);
      }
    };
    stack = { entries, onKeyDown };
    openDrawerStacks.set(doc, stack);
    doc.addEventListener("keydown", onKeyDown);
  }
  stack.entries.push(entry);

  return () => {
    const current = openDrawerStacks.get(doc);
    if (!current) return;
    const index = current.entries.indexOf(entry);
    if (index >= 0) current.entries.splice(index, 1);
    if (current.entries.length === 0) {
      doc.removeEventListener("keydown", current.onKeyDown);
      openDrawerStacks.delete(doc);
    }
  };
}

export function usePersistentOverlayFocus({
  onAfterCloseAutoFocus,
  onBeforeCloseAutoFocus,
  open,
  panelRef,
  requestClose,
}: {
  onAfterCloseAutoFocus?: () => void;
  onBeforeCloseAutoFocus?: () => void;
  open: boolean;
  panelRef: React.RefObject<HTMLElement | null>;
  requestClose: () => void;
}): void {
  const returnFocusRef = React.useRef<HTMLElement | null>(null);
  const wasOpenRef = React.useRef(open);

  React.useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel) return;
    const doc = panel.ownerDocument;
    const active = doc.activeElement;
    returnFocusRef.current =
      active instanceof HTMLElement && active !== doc.body ? active : null;
    const unregister = registerOpenDrawer(doc, {
      panel: () => panelRef.current,
      requestClose,
    });
    panel.focus({ preventScroll: true });
    return unregister;
  }, [open, panelRef, requestClose]);

  React.useLayoutEffect(() => {
    let cancelDeferred: (() => void) | undefined;
    if (wasOpenRef.current && !open) {
      onBeforeCloseAutoFocus?.();
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      if (isRestorableFocusTarget(target)) {
        target.focus({ preventScroll: true });
        if (target.ownerDocument.activeElement !== target) {
          const win = target.ownerDocument.defaultView;
          if (win) {
            const frame = win.requestAnimationFrame(() => {
              if (isRestorableFocusTarget(target)) {
                target.focus({ preventScroll: true });
              }
              onAfterCloseAutoFocus?.();
            });
            cancelDeferred = () => win.cancelAnimationFrame(frame);
          }
        }
      }
      if (!cancelDeferred) onAfterCloseAutoFocus?.();
    }
    wasOpenRef.current = open;
    return cancelDeferred;
  }, [onAfterCloseAutoFocus, onBeforeCloseAutoFocus, open]);
}

interface DrawerDragState {
  pointerId: number;
  startY: number;
  lastY: number;
  lastTimeMs: number;
  velocityY: number;
  height: number;
}

function useDrawerDrag({
  open,
  panelRef,
  backdropRef,
  panelTransition,
  backdropTransition,
  onDismiss,
}: {
  open: boolean;
  panelRef: React.RefObject<HTMLDivElement | null>;
  backdropRef: React.RefObject<HTMLDivElement | null>;
  panelTransition: string;
  backdropTransition: string;
  onDismiss: () => void;
}) {
  const dragRef = React.useRef<DrawerDragState | null>(null);
  // Closed mid-drag: the finger still moving must not pull it back on screen.
  React.useLayoutEffect(() => {
    if (!open) dragRef.current = null;
  }, [open]);

  const setPosition = (offsetY: number, height: number, animate: boolean) => {
    const panel = panelRef.current;
    const backdrop = backdropRef.current;
    if (!panel || !backdrop) return;
    panel.style.transition = animate ? panelTransition : "none";
    panel.style.transform = `translate3d(0, ${offsetY}px, 0)`;
    backdrop.style.transition = animate ? backdropTransition : "none";
    backdrop.style.opacity = String(
      Math.max(0, Math.min(1, 1 - offsetY / height)),
    );
  };

  const finish = (
    event: React.PointerEvent<HTMLDivElement>,
    cancelled: boolean,
  ) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    const offsetY = Math.max(0, event.clientY - drag.startY);
    const shouldClose =
      !cancelled &&
      (offsetY >= drag.height * DRAG_CLOSE_RATIO ||
        drag.velocityY >= DRAG_CLOSE_VELOCITY_PX_S);
    // Undo the temporary drag styles. Only the controlled open prop can
    // close the drawer, since a pending dialog may decline the dismissal.
    setPosition(0, drag.height, true);
    if (shouldClose) onDismiss();
    event.preventDefault();
  };

  return {
    onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => {
      if (!open || event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      const height = Math.max(panelRef.current?.clientHeight ?? 0, 1);
      dragRef.current = {
        pointerId: event.pointerId,
        startY: event.clientY,
        lastY: event.clientY,
        lastTimeMs: Date.now(),
        velocityY: 0,
        height,
      };
      setPosition(0, height, false);
      event.preventDefault();
    },
    onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const now = Date.now();
      const elapsed = now - drag.lastTimeMs;
      if (elapsed > 0) {
        drag.velocityY = ((event.clientY - drag.lastY) / elapsed) * 1000;
        drag.lastY = event.clientY;
        drag.lastTimeMs = now;
      }
      setPosition(Math.max(0, event.clientY - drag.startY), drag.height, false);
      event.preventDefault();
    },
    onPointerUp: (event: React.PointerEvent<HTMLDivElement>) =>
      finish(event, false),
    onPointerCancel: (event: React.PointerEvent<HTMLDivElement>) =>
      finish(event, true),
  };
}

interface PersistentResponsiveDrawerShellProps extends DrawerShellBaseProps {
  backdropClassName?: string;
  motionDurationMs?: number;
}

export function PersistentResponsiveDrawerShell({
  open,
  onOpenChange,
  onAfterCloseAutoFocus,
  closeOnBackdropClick = true,
  srLabel,
  labelledBy,
  describedBy,
  backdropClassName,
  contentClassName,
  motionDurationMs = 220,
  onContentAnimationEnd,
  children,
}: PersistentResponsiveDrawerShellProps) {
  const panelRef = React.useRef<HTMLDivElement>(null);
  const backdropRef = React.useRef<HTMLDivElement>(null);
  const settledRef = React.useRef<boolean | null>(null);
  const labelId = React.useId();
  const portalScopeProps = usePortalScopeProps();

  const panelTransition = `transform ${motionDurationMs}ms ${DRAWER_EASING}`;
  const backdropTransition = `opacity ${motionDurationMs}ms ${DRAWER_EASING}`;
  const onOpenChangeRef = useLatestRef(onOpenChange);

  const cleanupBeforeClose = React.useCallback(() => {
    blurActiveKeyboardInputWithin(panelRef.current);
    clearDrawerKeyboardStyles(panelRef.current);
  }, []);

  const requestClose = React.useCallback(() => {
    cleanupBeforeClose();
    onOpenChangeRef.current(false);
  }, [cleanupBeforeClose, onOpenChangeRef]);

  usePersistentOverlayFocus({
    onAfterCloseAutoFocus,
    onBeforeCloseAutoFocus: cleanupBeforeClose,
    open,
    panelRef,
    requestClose,
  });
  useDrawerKeyboardInset(panelRef, open);

  const reportSettled = React.useCallback(
    (settledOpen: boolean) => {
      if (settledRef.current === settledOpen) return;
      settledRef.current = settledOpen;
      onContentAnimationEnd?.(settledOpen);
    },
    [onContentAnimationEnd],
  );

  React.useEffect(() => {
    settledRef.current = null;
    const timeout = window.setTimeout(
      () => reportSettled(open),
      motionDurationMs + 50,
    );
    return () => window.clearTimeout(timeout);
  }, [motionDurationMs, open, reportSettled]);

  const dragHandlers = useDrawerDrag({
    open,
    panelRef,
    backdropRef,
    panelTransition,
    backdropTransition,
    onDismiss: requestClose,
  });

  if (typeof document === "undefined") return null;

  return createPortal(
    <>
      <div
        ref={backdropRef}
        {...portalScopeProps}
        aria-hidden="true"
        data-persistent-drawer-backdrop=""
        data-state={open ? "open" : "closed"}
        className={cn("fixed inset-0 z-50 bg-black/40", backdropClassName)}
        style={{
          opacity: open ? 1 : 0,
          pointerEvents: open ? "auto" : "none",
          visibility: open ? "visible" : "hidden",
          transition: `${backdropTransition}, visibility 0s linear ${open ? "0s" : `${motionDurationMs}ms`}`,
        }}
        onClick={closeOnBackdropClick ? requestClose : undefined}
        onTouchMove={(event) => event.preventDefault()}
      />
      <div
        ref={panelRef}
        {...portalScopeProps}
        aria-hidden={!open}
        aria-labelledby={
          labelledBy ?? (srLabel === undefined ? undefined : labelId)
        }
        aria-describedby={describedBy}
        aria-modal={open || undefined}
        data-room-portaled-overlay=""
        data-persistent-drawer-content=""
        data-state={open ? "open" : "closed"}
        inert={!open}
        role="dialog"
        tabIndex={-1}
        className={cn(
          "fixed inset-x-0 bottom-0 z-50 mt-24 flex max-h-[calc(92dvh-var(--room-drawer-keyboard-inset,0px))] flex-col rounded-t-xl border bg-background outline-none",
          contentClassName,
        )}
        style={{
          transform: open
            ? "translate3d(0, 0, 0)"
            : "translate3d(0, calc(100% + var(--room-drawer-closed-offset, 0px)), 0)",
          transition: panelTransition,
          willChange: open ? "transform" : undefined,
        }}
        onTransitionEnd={(event) => {
          if (
            event.currentTarget === event.target &&
            event.propertyName === "transform"
          ) {
            reportSettled(open);
          }
        }}
      >
        <div
          data-persistent-drawer-handle=""
          className="mx-auto flex h-8 w-16 shrink-0 touch-none cursor-grab items-center justify-center active:cursor-grabbing"
          {...dragHandlers}
        >
          <div className="h-1 w-10 rounded-full bg-muted-foreground/20" />
        </div>
        {srLabel === undefined ? null : (
          <h2 id={labelId} className="sr-only">
            {srLabel}
          </h2>
        )}
        {children}
      </div>
    </>,
    document.body,
  );
}
