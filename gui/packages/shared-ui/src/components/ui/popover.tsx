import * as React from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";

import { usePortalScopeProps } from "../../lib/portal-scope";
import { cn } from "../../lib/utils";
import { usePointerCoarse } from "./hooks/use-pointer-coarse.js";
import {
  blurActiveKeyboardInputBeforeOverlayOpen,
  getOverlayTriggerClassName,
  OverlayCloseFocusContext,
  OverlayTriggerHiddenContext,
  preventOverlayTriggerSelection,
  useOverlayCloseFocus,
  usePopperHiddenWithActivity,
} from "./overlay-trigger.js";
import {
  COMPACT_SHEET_CONTENT_STYLE,
  MobileTrigger,
  ResponsiveDrawerShell,
  stripRadixContentProps,
  useCloseWhileTriggerHidden,
  useResponsiveRoot,
  type ResponsiveOverlayContextValue,
} from "./responsive-overlay.js";

const POPOVER_DESKTOP_CLASS =
  "z-50 w-96 origin-(--radix-popover-content-transform-origin) rounded-md border bg-popover p-4 text-popover-foreground shadow-md outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95";
const POPOVER_COMPACT_CLASS =
  "overflow-y-auto px-4 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]";

const PopoverContext = React.createContext<ResponsiveOverlayContextValue>({
  isCompactViewport: false,
  open: false,
  onOpenChange: () => {},
});

function useDesktopAutoFocus(
  active: boolean,
  targetRef: React.RefObject<HTMLElement | null> | undefined,
) {
  React.useEffect(() => {
    if (!active || !targetRef) return;
    const frame = window.requestAnimationFrame(() => {
      const target = targetRef.current;
      target?.focus();
      if (target instanceof HTMLInputElement) target.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active, targetRef]);
}

function Popover({
  children,
  open,
  onOpenChange,
  defaultOpen,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Root>) {
  const overlay = useCloseWhileTriggerHidden(
    useResponsiveRoot(open, onOpenChange, defaultOpen),
  );
  return (
    <PopoverContext value={overlay}>
      {overlay.isCompactViewport ? (
        children
      ) : (
        <PopoverPrimitive.Root
          open={overlay.open}
          onOpenChange={overlay.onOpenChange}
          {...props}
        >
          {children}
        </PopoverPrimitive.Root>
      )}
    </PopoverContext>
  );
}

const PopoverTrigger = React.forwardRef<
  HTMLButtonElement,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Trigger>
>(function PopoverTrigger({ asChild, children, className, ...props }, ref) {
  const { isCompactViewport, open, onOpenChange } =
    React.useContext(PopoverContext);

  if (isCompactViewport) {
    return (
      <MobileTrigger
        ref={ref}
        asChild={asChild}
        open={open}
        onOpenChange={onOpenChange}
        haspopup="dialog"
        className={className}
        {...props}
      >
        {children}
      </MobileTrigger>
    );
  }

  return (
    <PopoverPrimitive.Trigger
      ref={ref}
      asChild={asChild}
      className={getOverlayTriggerClassName(className)}
      onMouseDown={(event) => {
        if (!open) blurActiveKeyboardInputBeforeOverlayOpen();
        preventOverlayTriggerSelection(event);
      }}
      {...props}
    >
      {children}
    </PopoverPrimitive.Trigger>
  );
});
PopoverTrigger.displayName = "PopoverTrigger";

type PopoverContentProps = React.ComponentPropsWithoutRef<
  typeof PopoverPrimitive.Content
> & {
  dismissOnOutsideInteraction?: boolean;
  mobileTitle?: string;
  mobileClassName?: string;
  onMobileContentAnimationEnd?: (open: boolean) => void;
  autoFocusRef?: React.RefObject<HTMLElement | null>;
};

const PopoverContent = React.forwardRef<HTMLDivElement, PopoverContentProps>(
  function PopoverContent(
    {
      className,
      align = "center",
      sideOffset = 4,
      children,
      dismissOnOutsideInteraction = true,
      onInteractOutside,
      mobileTitle,
      mobileClassName,
      onMobileContentAnimationEnd,
      onOpenAutoFocus,
      onCloseAutoFocus,
      autoFocusRef,
      ...props
    },
    ref,
  ) {
    const { isCompactViewport, open, onOpenChange } =
      React.useContext(PopoverContext);
    const returnFocusOnClose = useOverlayCloseFocus();
    const isPointerCoarse = usePointerCoarse();
    const scopeProps = usePortalScopeProps();
    const setRefs = usePopperHiddenWithActivity(ref);
    const triggerHidden = React.useContext(OverlayTriggerHiddenContext);

    useDesktopAutoFocus(
      open && !isCompactViewport && !isPointerCoarse,
      autoFocusRef,
    );

    if (isCompactViewport) {
      const { style, ...domProps } = stripRadixContentProps(props);
      return (
        <ResponsiveDrawerShell
          open={open}
          onOpenChange={onOpenChange}
          srLabel={mobileTitle ?? "Options"}
          closeOnBackdropClick={dismissOnOutsideInteraction}
          contentClassName={mobileClassName}
          onContentAnimationEnd={onMobileContentAnimationEnd}
        >
          <div
            ref={ref}
            className={cn(POPOVER_COMPACT_CLASS, className)}
            {...domProps}
            style={{ ...style, ...COMPACT_SHEET_CONTENT_STYLE }}
          >
            {children}
          </div>
        </ResponsiveDrawerShell>
      );
    }

    // Skip the exit animation when the trigger is hidden so it cannot flash at (0, 0).
    if (triggerHidden) return null;

    return (
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          ref={setRefs}
          {...scopeProps}
          align={align}
          sideOffset={sideOffset}
          onOpenAutoFocus={(event) => {
            if (isPointerCoarse || autoFocusRef) event.preventDefault();
            if (!isPointerCoarse) onOpenAutoFocus?.(event);
          }}
          onCloseAutoFocus={(event) => {
            onCloseAutoFocus?.(event);
            returnFocusOnClose(event);
          }}
          className={cn(POPOVER_DESKTOP_CLASS, className)}
          {...props}
          onInteractOutside={(event) => {
            if (!dismissOnOutsideInteraction) event.preventDefault();
            onInteractOutside?.(event);
          }}
        >
          {/* Nested popovers return focus to their own trigger rather than an outer editor. */}
          <OverlayCloseFocusContext value={null}>
            {children}
          </OverlayCloseFocusContext>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    );
  },
);
PopoverContent.displayName = "PopoverContent";

const PopoverAnchor = React.forwardRef<
  React.ComponentRef<typeof PopoverPrimitive.Anchor>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Anchor>
>(function PopoverAnchor({ children, ...props }, ref) {
  const { isCompactViewport } = React.useContext(PopoverContext);
  if (isCompactViewport) return <>{children}</>;
  return (
    <PopoverPrimitive.Anchor ref={ref} {...props}>
      {children}
    </PopoverPrimitive.Anchor>
  );
});
PopoverAnchor.displayName = "PopoverAnchor";

export { Popover, PopoverTrigger, PopoverContent, PopoverAnchor };
