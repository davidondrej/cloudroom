import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Slot } from "./slot";
import { cn } from "../../lib/utils";
import { usePortalScopeProps } from "../../lib/portal-scope";
import { useBrowserDimmingModal } from "../../hooks/useBrowserDimmingModal";
import { Icon } from "./icon.js";
import {
  blurActiveKeyboardInputBeforeOverlayOpen,
  getOverlayTriggerClassName,
  preventOverlayTriggerSelection,
} from "./overlay-trigger.js";
import {
  MobileTrigger,
  POPUP_SURFACE_CLASS,
  ResponsiveDrawerShell,
  stripRadixContentProps,
  useResponsiveRoot,
  type ResponsiveOverlayContextValue,
} from "./responsive-overlay.js";

interface SlotId {
  id: string;
  fallbackId: string;
  register: (id: string) => () => void;
}

interface DialogContextValue extends ResponsiveOverlayContextValue {
  title: SlotId;
  description: SlotId;
}

const NOOP_SLOT: SlotId = { id: "", fallbackId: "", register: () => () => {} };

const DialogContext = React.createContext<DialogContextValue>({
  isCompactViewport: false,
  open: false,
  onOpenChange: () => {},
  title: NOOP_SLOT,
  description: NOOP_SLOT,
});

function useSlotId(): SlotId {
  const fallbackId = React.useId();
  const [id, setId] = React.useState(fallbackId);
  const register = React.useCallback(
    (nextId: string) => {
      setId(nextId);
      return () => setId(fallbackId);
    },
    [fallbackId],
  );
  return React.useMemo(
    () => ({ id, fallbackId, register }),
    [fallbackId, id, register],
  );
}

function Dialog({
  children,
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  const overlay = useResponsiveRoot(open, onOpenChange, defaultOpen);
  const title = useSlotId();
  const description = useSlotId();
  const ctx = React.useMemo<DialogContextValue>(
    () => ({ ...overlay, title, description }),
    [description, overlay, title],
  );

  return (
    <DialogContext.Provider value={ctx}>
      {ctx.isCompactViewport ? (
        children
      ) : (
        <DialogPrimitive.Root
          open={ctx.open}
          onOpenChange={ctx.onOpenChange}
          {...props}
        >
          {children}
        </DialogPrimitive.Root>
      )}
    </DialogContext.Provider>
  );
}

function DialogTrigger({
  asChild,
  children,
  className,
  ref,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  const { isCompactViewport, open, onOpenChange } =
    React.useContext(DialogContext);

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
    <DialogPrimitive.Trigger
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
    </DialogPrimitive.Trigger>
  );
}

interface DialogCloseProps extends React.ComponentProps<"button"> {
  asChild?: boolean;
}

function DialogClose({
  asChild,
  onClick,
  children,
  ref,
  ...props
}: DialogCloseProps) {
  const { isCompactViewport, onOpenChange } = React.useContext(DialogContext);
  if (!isCompactViewport) {
    return (
      <DialogPrimitive.Close
        ref={ref}
        asChild={asChild}
        onClick={onClick}
        {...props}
      >
        {children}
      </DialogPrimitive.Close>
    );
  }

  const handleClick: React.MouseEventHandler<HTMLButtonElement> = (event) => {
    onClick?.(event);
    if (!event.defaultPrevented) onOpenChange(false);
  };
  const Comp = asChild ? Slot : "button";
  return (
    <Comp
      ref={ref}
      {...(asChild ? {} : { type: "button" as const })}
      onClick={handleClick}
      {...props}
    >
      {children}
    </Comp>
  );
}

function DialogOverlay({
  className,
  ref,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      ref={ref}
      {...usePortalScopeProps()}
      className={cn(
        "fixed inset-0 z-50 bg-black/40 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
        className,
      )}
      {...props}
    />
  );
}

type DialogContentProps = React.ComponentProps<
  typeof DialogPrimitive.Content
> & {
  onAfterCloseAutoFocus?: () => void;
  hideCloseButton?: boolean;
  overlayClassName?: string;
};

function DialogContent({
  className,
  children,
  hideCloseButton = false,
  overlayClassName,
  onAfterCloseAutoFocus,
  onCloseAutoFocus,
  ref,
  ...props
}: DialogContentProps) {
  const { isCompactViewport, open, onOpenChange, title, description } =
    React.useContext(DialogContext);
  useBrowserDimmingModal(open);
  const scopeProps = usePortalScopeProps();

  if (isCompactViewport) {
    return (
      <ResponsiveDrawerShell
        open={open}
        onOpenChange={onOpenChange}
        onAfterCloseAutoFocus={onAfterCloseAutoFocus}
        labelledBy={title.id}
        describedBy={description.id}
        contentClassName={cn(POPUP_SURFACE_CLASS, "bg-background")}
      >
        <div
          ref={ref}
          className={cn(
            "grid grid-cols-[minmax(0,1fr)] gap-4 overflow-y-auto px-4 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]",
            className,
            "max-w-none",
          )}
          {...stripRadixContentProps(props)}
        >
          {children}
        </div>
      </ResponsiveDrawerShell>
    );
  }

  return (
    <DialogPrimitive.Portal>
      <DialogOverlay className={overlayClassName} />
      <DialogPrimitive.Content
        ref={ref}
        inert={!open}
        {...scopeProps}
        onCloseAutoFocus={(event) => {
          onCloseAutoFocus?.(event);
          queueMicrotask(() => onAfterCloseAutoFocus?.());
        }}
        className={cn(
          "fixed left-[50%] top-[50%] z-50 grid w-full max-w-lg grid-cols-[minmax(0,1fr)] translate-x-[-50%] translate-y-[-50%] gap-4 border p-6 duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 sm:rounded-2xl",
          POPUP_SURFACE_CLASS,
          className,
        )}
        {...props}
      >
        {children}
        {hideCloseButton ? null : (
          <DialogPrimitive.Close className="absolute right-4 top-4 cursor-pointer rounded-sm opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none data-[state=open]:bg-state-active data-[state=open]:text-foreground">
            <Icon name="X" className="h-4 w-4" />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("flex flex-col space-y-1.5 text-left", className)}
      {...props}
    />
  );
}

function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end",
        // Its buttons are pills with a gray focus ring.
        "[&_button]:rounded-full [&_button]:border-transparent [&_button]:px-4 [&_button]:text-[13px] [&_button]:[--ring:color-mix(in_oklab,var(--ink)_45%,transparent)] sm:[&_button]:h-8",
        className,
      )}
      {...props}
    />
  );
}

function createDialogText<
  P extends typeof DialogPrimitive.Title | typeof DialogPrimitive.Description,
>(
  slotKey: "title" | "description",
  compactTag: "h2" | "p",
  Primitive: P,
  baseClass: string,
  displayName: string,
) {
  function DialogText({
    asChild,
    className,
    id,
    children,
    ref,
    ...props
  }: React.ComponentProps<P>) {
    const ctx = React.useContext(DialogContext);
    const { fallbackId, register } = ctx[slotKey];
    const resolvedId = id ?? fallbackId;

    React.useLayoutEffect(() => {
      if (!ctx.isCompactViewport) return;
      return register(resolvedId);
    }, [ctx.isCompactViewport, register, resolvedId]);

    const classes = cn(baseClass, className);
    if (ctx.isCompactViewport) {
      const CompactTag = (asChild ? Slot : compactTag) as React.ElementType;
      return (
        <CompactTag ref={ref} id={resolvedId} className={classes} {...props}>
          {children}
        </CompactTag>
      );
    }

    const RadixText = Primitive as React.ElementType;
    return (
      <RadixText
        ref={ref}
        asChild={asChild}
        {...(id === undefined ? {} : { id })}
        className={classes}
        {...props}
      >
        {children}
      </RadixText>
    );
  }
  DialogText.displayName = displayName;
  return DialogText;
}

const DialogTitle = createDialogText(
  "title",
  "h2",
  DialogPrimitive.Title,
  "text-xl font-semibold leading-tight tracking-[-0.025em]",
  "DialogTitle",
);

const DialogDescription = createDialogText(
  "description",
  "p",
  DialogPrimitive.Description,
  "text-sm text-muted-foreground",
  "DialogDescription",
);

export {
  Dialog,
  DialogOverlay,
  DialogTrigger,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
};
