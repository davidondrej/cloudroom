import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
} from "react";
import { flushSync } from "react-dom";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import {
  OverlayTriggerHiddenContext,
  preventOverlayTriggerSelection,
  usePopperHiddenWithActivity,
} from "@cloudroom/shared-ui/overlay-trigger";
import { PluginActionIcon } from "@/components/plugin/PluginIcon";
import { usePortalScopeProps } from "@/lib/shell/overlay-scope";
import { copyToClipboardWithToast } from "@/lib/composer/clipboard";
import { useOptionalPaneContext } from "@/views/thread-detail/PaneContext";
import type { MessageProseSelection } from "./SelectableMessageProse.js";
import type { ThreadTimelinePluginMessageAction } from "./types.js";

const SELECTION_ACTION_BUTTON_CLASS =
  "inline-flex h-7 min-w-0 max-w-full cursor-pointer items-center justify-center gap-1.5 rounded-[5px] px-[9px] text-xs leading-none font-medium tracking-[-0.01em] text-foreground select-none transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-muted-foreground max-sm:px-2 max-md:pointer-coarse:min-h-8";
const SELECTION_MENU_CONTENT_CLASS =
  "z-50 flex w-max max-w-[var(--radix-popover-content-available-width)] flex-wrap items-center gap-px rounded-[9px] border border-foreground/15 bg-surface-recessed-solid p-[3px] shadow-[0_4px_12px_#0005,0_1px_3px_#0007] outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95";

interface SelectionAction {
  key?: string;
  icon: string | null;
  pluginId?: string | null;
  label: string;
  onSelect: (selection: MessageProseSelection) => void;
}

export interface TimelineSelectionMenuProps {
  selection: MessageProseSelection | null;
  onAddToChat?: (text: string) => void;
  onFork?: () => void;
  pluginActions?: readonly ThreadTimelinePluginMessageAction[];
  onDismiss: () => void;
}

function ActionButton({
  action,
  onDismiss,
  selection,
}: {
  action: SelectionAction;
  onDismiss: () => void;
  selection: MessageProseSelection;
}) {
  const ignoreNextClickRef = useRef(false);
  const activate = () => {
    flushSync(() => {
      action.onSelect(selection);
      window.getSelection()?.removeAllRanges();
      onDismiss();
    });
  };
  const handlePointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === "mouse") return;
    event.preventDefault();
    ignoreNextClickRef.current = true;
  };
  const handlePointerUp = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === "mouse" || !ignoreNextClickRef.current) return;
    activate();
  };
  return (
    <button
      type="button"
      className={SELECTION_ACTION_BUTTON_CLASS}
      onMouseDown={(event: MouseEvent) => preventOverlayTriggerSelection(event)}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      onPointerCancel={() => {
        ignoreNextClickRef.current = false;
      }}
      onClick={() => {
        if (ignoreNextClickRef.current) {
          ignoreNextClickRef.current = false;
          return;
        }
        activate();
      }}
    >
      <PluginActionIcon
        pluginId={action.pluginId ?? null}
        icon={action.icon}
        className="size-[15px] shrink-0 text-subtle-foreground"
      />
      <span className="truncate">{action.label}</span>
    </button>
  );
}

const OVERFLOW_CLIP_PATTERN = /(auto|scroll|overlay|hidden|clip)/u;
const OVERFLOW_SCROLL_PATTERN = /(auto|scroll|overlay)/u;

function getScrollAncestors(element: Element): Element[] {
  const ancestors: Element[] = [];
  let current = element.parentElement;
  while (current !== null) {
    const style = window.getComputedStyle(current);
    if (
      OVERFLOW_CLIP_PATTERN.test(style.overflowX) ||
      OVERFLOW_CLIP_PATTERN.test(style.overflowY)
    ) {
      ancestors.push(current);
    }
    current = current.parentElement;
  }
  return ancestors;
}

function getScrollFooterTop(
  container: Element,
  bounds: DOMRect,
  anchorElement: Element,
): number {
  const footer = container.querySelector<HTMLElement>(
    ":scope > * > [data-scroll-footer]",
  );
  if (footer === null || footer.contains(anchorElement)) {
    return bounds.bottom;
  }
  const footerBounds = footer.getBoundingClientRect();
  if (
    footerBounds.height > 0 &&
    footerBounds.top > bounds.top &&
    footerBounds.top < bounds.bottom
  ) {
    return footerBounds.top;
  }
  return bounds.bottom;
}

function getCollisionOptions(anchorElement: Element | null): {
  boundary: Element | undefined;
  padding: number | { top: number; right: number; bottom: number; left: number };
} {
  if (anchorElement === null || typeof window === "undefined") {
    return { boundary: undefined, padding: 8 };
  }
  let current = anchorElement.parentElement;
  while (current !== null) {
    const style = window.getComputedStyle(current);
    if (OVERFLOW_SCROLL_PATTERN.test(style.overflowY)) {
      const bounds = current.getBoundingClientRect();
      if (bounds.width > 0 && bounds.height > 0) {
        const visibleBottom = getScrollFooterTop(
          current,
          bounds,
          anchorElement,
        );
        const footerInset = Math.max(0, bounds.bottom - visibleBottom);
        return {
          boundary: current,
          padding:
            footerInset > 0
              ? { top: 8, right: 8, bottom: 8 + footerInset, left: 8 }
              : 8,
        };
      }
    }
    current = current.parentElement;
  }
  return { boundary: undefined, padding: 8 };
}

function isAnchorClipped(rect: DOMRect, anchorElement: Element): boolean {
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  if (
    window.innerWidth > 0 &&
    window.innerHeight > 0 &&
    (x < 0 || x > window.innerWidth || y < 0 || y > window.innerHeight)
  ) {
    return true;
  }
  let current = anchorElement.parentElement;
  while (current !== null) {
    const style = window.getComputedStyle(current);
    const clipsX = OVERFLOW_CLIP_PATTERN.test(style.overflowX);
    const clipsY = OVERFLOW_CLIP_PATTERN.test(style.overflowY);
    if (clipsX || clipsY) {
      const bounds = current.getBoundingClientRect();
      if (bounds.width > 0 || bounds.height > 0) {
        if (clipsX && (x < bounds.left || x > bounds.right)) {
          return true;
        }
        if (clipsY) {
          const visibleBottom = getScrollFooterTop(
            current,
            bounds,
            anchorElement,
          );
          if (y < bounds.top || y > visibleBottom) {
            return true;
          }
        }
      }
    }
    current = current.parentElement;
  }
  return false;
}

export function TimelineSelectionMenu({
  selection,
  onAddToChat,
  onFork,
  pluginActions = [],
  onDismiss,
}: TimelineSelectionMenuProps) {
  const portalScopeProps = usePortalScopeProps();
  const contentRef = useRef<HTMLDivElement>(null);
  const popperRef = usePopperHiddenWithActivity<HTMLDivElement>(contentRef);
  const overlayHidden = useContext(OverlayTriggerHiddenContext);
  const paneHidden = useOptionalPaneContext()?.isHidden ?? false;
  const triggerHidden = overlayHidden || paneHidden;
  const [dismissedOnHideSelection, setDismissedOnHideSelection] =
    useState<MessageProseSelection | null>(null);
  if (
    triggerHidden &&
    selection !== null &&
    dismissedOnHideSelection !== selection
  ) {
    setDismissedOnHideSelection(selection);
  }
  const dismissedOnHide =
    selection !== null && dismissedOnHideSelection === selection;
  const visibleSelection =
    triggerHidden || dismissedOnHide ? null : selection;
  const open = visibleSelection !== null;
  const [hiddenForSelection, setHiddenForSelection] =
    useState<MessageProseSelection | null>(null);
  const hidden =
    visibleSelection !== null && hiddenForSelection === visibleSelection;
  const onDismissRef = useRef(onDismiss);
  useLayoutEffect(() => {
    onDismissRef.current = onDismiss;
  });

  useEffect(() => {
    if (dismissedOnHide) {
      onDismissRef.current();
    }
  }, [dismissedOnHide]);

  const anchorSide = visibleSelection?.anchorSide ?? "top";
  const anchorElement = visibleSelection?.anchorElement ?? null;
  const virtualAnchor = useMemo(() => {
    let lastRect =
      visibleSelection === null
        ? new DOMRect(0, 0, 0, 0)
        : visibleSelection.anchorPoint !== undefined
          ? new DOMRect(
              visibleSelection.anchorPoint.x,
              visibleSelection.anchorPoint.y,
              0,
              0,
            )
          : visibleSelection.rect;
    const getBoundingClientRect = () => {
      const live = visibleSelection?.getAnchorRect?.();
      if (live !== null && live !== undefined) {
        lastRect = live;
        return live;
      }
      return lastRect;
    };
    return anchorElement !== null
      ? { getBoundingClientRect, contextElement: anchorElement }
      : { getBoundingClientRect };
  }, [anchorElement, visibleSelection]);
  const virtualAnchorRef = useRef(virtualAnchor);
  virtualAnchorRef.current = virtualAnchor;

  const collisionOptions = useMemo(
    () =>
      visibleSelection === null
        ? { boundary: undefined, padding: 8 }
        : getCollisionOptions(visibleSelection.anchorElement ?? null),
    [visibleSelection],
  );

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const handleOutsidePointerDown = (event: globalThis.PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (contentRef.current?.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest(".thread-scroll-thumb") !== null
      ) {
        return;
      }
      onDismissRef.current();
    };
    document.addEventListener("pointerdown", handleOutsidePointerDown, true);
    return () => {
      document.removeEventListener(
        "pointerdown",
        handleOutsidePointerDown,
        true,
      );
    };
  }, [open]);

  useEffect(() => {
    if (!open || typeof window === "undefined" || anchorElement === null) {
      return;
    }
    const updateVisibility = () => {
      if (!anchorElement.isConnected) {
        onDismissRef.current();
        return;
      }
      const clipped = isAnchorClipped(
        virtualAnchor.getBoundingClientRect(),
        anchorElement,
      );
      setHiddenForSelection((current) => {
        if (clipped) return visibleSelection;
        return current === visibleSelection ? null : current;
      });
    };
    updateVisibility();
    const scrollAncestors = getScrollAncestors(anchorElement);
    for (const ancestor of scrollAncestors) {
      ancestor.addEventListener("scroll", updateVisibility, { passive: true });
    }
    window.addEventListener("scroll", updateVisibility, { passive: true });
    window.addEventListener("resize", updateVisibility);
    return () => {
      for (const ancestor of scrollAncestors) {
        ancestor.removeEventListener("scroll", updateVisibility);
      }
      window.removeEventListener("scroll", updateVisibility);
      window.removeEventListener("resize", updateVisibility);
    };
  }, [anchorElement, open, visibleSelection, virtualAnchor]);

  if (!visibleSelection) return null;

  const actions: SelectionAction[] = [
    ...(onAddToChat
      ? [
          {
            label: "Reply",
            icon: "ArrowTurnBackward",
            onSelect: (currentSelection: MessageProseSelection) =>
              onAddToChat(currentSelection.text),
          },
        ]
      : []),
    ...(onFork ? [{ label: "Fork", icon: "Fork", onSelect: onFork }] : []),
    ...pluginActions.map((action) => ({
      key: action.key,
      icon: action.icon,
      pluginId: action.pluginId,
      label: action.label,
      onSelect: () => action.onSelect(),
    })),
  ];
  if (actions.length === 0) return null;

  return (
    <PopoverPrimitive.Root
      open
      onOpenChange={(next) => {
        if (!next) onDismiss();
      }}
    >
      <PopoverPrimitive.Anchor virtualRef={virtualAnchorRef} />
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          ref={popperRef}
          {...portalScopeProps}
          side={anchorSide}
          align="center"
          sideOffset={6}
          collisionBoundary={collisionOptions.boundary}
          collisionPadding={collisionOptions.padding}
          aria-hidden={hidden || undefined}
          style={
            hidden ? { visibility: "hidden", pointerEvents: "none" } : undefined
          }
          className={SELECTION_MENU_CONTENT_CLASS}
          onMouseDown={(event) => preventOverlayTriggerSelection(event)}
          onEscapeKeyDown={() => onDismiss()}
          onFocusOutside={(event) => event.preventDefault()}
          onPointerDownOutside={(event) => {
            const target = event.target;
            if (
              target instanceof Element &&
              target.closest(".thread-scroll-thumb") !== null
            ) {
              event.preventDefault();
            }
          }}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          {actions.map((action) => (
            <ActionButton
              key={action.key ?? action.label}
              action={action}
              onDismiss={onDismiss}
              selection={visibleSelection}
            />
          ))}
          <div className="flex items-center">
            <span
              aria-hidden="true"
              className="mx-0.5 h-3.5 w-px bg-foreground/15"
            />
            <ActionButton
              action={{
                label: "Copy",
                icon: "Copy",
                onSelect: (current) =>
                  void copyToClipboardWithToast(
                    current.copyText ?? current.text,
                    { chatMessage: true },
                  ),
              }}
              onDismiss={onDismiss}
              selection={visibleSelection}
            />
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
