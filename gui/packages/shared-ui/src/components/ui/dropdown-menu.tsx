import * as React from "react";
import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";

import { usePortalScopeProps } from "../../lib/portal-scope";
import { cn } from "../../lib/utils";
import { COARSE_POINTER_CHECK_SLOT_CLASS } from "./coarse-pointer-sizing.js";
import { Icon } from "./icon.js";
import {
  MENU_ITEM_LAST_HOVERED_CLASS,
  MenuHoverProvider,
  useMenuItemHover,
} from "./menu-item-hover.js";
import { LIST_HOVER_TRANSITION } from "./motion.js";
import {
  blurActiveKeyboardInputBeforeOverlayOpen,
  getOverlayTriggerClassName,
  isLastInputKeyboard,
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

const SURFACE_CLASS =
  "z-50 max-h-[var(--radix-dropdown-menu-content-available-height)] min-w-28 origin-(--radix-dropdown-menu-content-transform-origin) overflow-y-auto overflow-x-hidden rounded-xl border border-menu-border bg-menu-surface p-[5px] text-popover-foreground shadow-menu data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2";
const ROW_BASE_CLASS =
  "relative flex cursor-default select-none items-center text-xs outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50";
const DESKTOP_ROW_CLASS = `${ROW_BASE_CLASS} rounded-[7px] py-[0.3125rem] ${LIST_HOVER_TRANSITION}`;
const COMPACT_ROW_CLASS = `${ROW_BASE_CLASS} w-full rounded-sm py-2 text-left transition-colors focus:bg-state-hover focus:text-foreground active:bg-state-active active:text-foreground`;
const NEUTRAL_FOCUS_CLASS = `focus:bg-state-hover focus:text-foreground ${MENU_ITEM_LAST_HOVERED_CLASS}`;
const DESTRUCTIVE_DESKTOP_CLASS =
  "text-destructive focus:bg-destructive/15 focus:text-destructive data-[last-hovered]:bg-destructive/15";
const DESTRUCTIVE_COMPACT_CLASS =
  "text-destructive focus:bg-destructive/15 focus:text-destructive active:bg-destructive/20 active:text-destructive";
const ITEM_ICON_CLASS =
  "gap-2 px-2 [&>[data-icon-root]]:size-4 [&>[data-icon-root]]:shrink-0";
const SUBTRIGGER_CLASS = `flex cursor-default gap-2 select-none items-center rounded-[7px] px-2 py-[0.3125rem] text-xs outline-none focus:bg-state-hover focus:text-foreground data-[state=open]:bg-state-active data-[state=open]:text-foreground [&_[data-icon-root]]:pointer-events-none [&_[data-icon-root]]:size-4 [&_[data-icon-root]]:shrink-0 ${LIST_HOVER_TRANSITION} ${MENU_ITEM_LAST_HOVERED_CLASS}`;
const CHECK_SLOT_CLASS = cn(
  "absolute right-2 flex items-center justify-center",
  COARSE_POINTER_CHECK_SLOT_CLASS,
);

const MenuContext = React.createContext<ResponsiveOverlayContextValue>({
  isCompactViewport: false,
  open: false,
  onOpenChange: () => {},
});

interface CompactMenuButtonProps {
  buttonRef?: React.Ref<HTMLButtonElement>;
  role: React.AriaRole;
  disabled?: boolean;
  ariaChecked?: React.AriaAttributes["aria-checked"];
  className?: string;
  onFocus?: React.FocusEventHandler<HTMLElement>;
  onBlur?: React.FocusEventHandler<HTMLElement>;
  onSelect?: (event: Event) => void;
  afterSelect?: () => void;
  children?: React.ReactNode;
}

function CompactMenuButton({
  buttonRef,
  role,
  disabled,
  ariaChecked,
  className,
  onFocus,
  onBlur,
  onSelect,
  afterSelect,
  children,
}: CompactMenuButtonProps) {
  const { onOpenChange } = React.useContext(MenuContext);
  return (
    <button
      ref={buttonRef}
      type="button"
      role={role}
      disabled={disabled}
      aria-disabled={disabled || undefined}
      aria-checked={ariaChecked}
      data-disabled={disabled ? "" : undefined}
      className={className}
      onFocus={onFocus}
      onBlur={onBlur}
      onClick={() => {
        if (disabled) return;
        const event = new Event("select", { cancelable: true });
        onSelect?.(event);
        afterSelect?.();
        if (!event.defaultPrevented) onOpenChange(false);
      }}
    >
      {children}
    </button>
  );
}

function DropdownMenu({
  children,
  open,
  onOpenChange,
  defaultOpen,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Root>) {
  const overlay = useCloseWhileTriggerHidden(
    useResponsiveRoot(open, onOpenChange, defaultOpen),
  );
  return (
    <MenuContext value={overlay}>
      {overlay.isCompactViewport ? (
        children
      ) : (
        <DropdownMenuPrimitive.Root
          open={overlay.open}
          onOpenChange={overlay.onOpenChange}
          {...props}
        >
          {children}
        </DropdownMenuPrimitive.Root>
      )}
    </MenuContext>
  );
}

const DropdownMenuTrigger = React.forwardRef<
  HTMLButtonElement,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Trigger>
>(function DropdownMenuTrigger(
  { asChild, children, className, ...props },
  ref,
) {
  const { isCompactViewport, open, onOpenChange } =
    React.useContext(MenuContext);

  if (isCompactViewport) {
    return (
      <MobileTrigger
        ref={ref}
        asChild={asChild}
        open={open}
        onOpenChange={onOpenChange}
        haspopup="menu"
        className={className}
        {...props}
      >
        {children}
      </MobileTrigger>
    );
  }

  return (
    <DropdownMenuPrimitive.Trigger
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
    </DropdownMenuPrimitive.Trigger>
  );
});
DropdownMenuTrigger.displayName = "DropdownMenuTrigger";

type DropdownMenuContentProps = React.ComponentPropsWithoutRef<
  typeof DropdownMenuPrimitive.Content
> & {
  mobileTitle?: string;
  mobileClassName?: string;
};

const DropdownMenuContent = React.forwardRef<
  HTMLDivElement,
  DropdownMenuContentProps
>(function DropdownMenuContent(
  {
    className,
    sideOffset = 4,
    children,
    mobileTitle,
    mobileClassName,
    onCloseAutoFocus,
    ...props
  },
  ref,
) {
  const { isCompactViewport, open, onOpenChange } =
    React.useContext(MenuContext);
  const scopeProps = usePortalScopeProps();
  const setRefs = usePopperHiddenWithActivity(ref);
  const triggerHidden = React.useContext(OverlayTriggerHiddenContext);
  const returnFocusOnClose = useOverlayCloseFocus();

  if (isCompactViewport) {
    const { style, ...domProps } = stripRadixContentProps(props);
    return (
      <ResponsiveDrawerShell
        open={open}
        onOpenChange={onOpenChange}
        srLabel={mobileTitle ?? "Menu"}
        contentClassName={mobileClassName}
      >
        <div
          ref={ref}
          className={cn(
            "flex flex-col gap-0.5 overflow-y-auto p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]",
            className,
          )}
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
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        ref={setRefs}
        {...scopeProps}
        sideOffset={sideOffset}
        onCloseAutoFocus={(event) => {
          onCloseAutoFocus?.(event);
          returnFocusOnClose(event);
          if (!isLastInputKeyboard()) event.preventDefault();
        }}
        className={cn(SURFACE_CLASS, className)}
        {...props}
      >
        <MenuHoverProvider>{children}</MenuHoverProvider>
      </DropdownMenuPrimitive.Content>
    </DropdownMenuPrimitive.Portal>
  );
});
DropdownMenuContent.displayName = "DropdownMenuContent";

type DropdownMenuItemProps = Omit<
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item>,
  "onBlur" | "onFocus"
> & {
  inset?: boolean;
  variant?: "default" | "destructive";
  onBlur?: React.FocusEventHandler<HTMLElement>;
  onFocus?: React.FocusEventHandler<HTMLElement>;
};

const DropdownMenuItem = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.Item>,
  DropdownMenuItemProps
>(function DropdownMenuItem(
  {
    className,
    inset,
    variant = "default",
    onSelect,
    disabled,
    role = "menuitem",
    "aria-checked": ariaChecked,
    textValue,
    children,
    onPointerEnter,
    onKeyDown,
    onFocus,
    onBlur,
    ...domProps
  },
  ref,
) {
  const { isCompactViewport } = React.useContext(MenuContext);
  const { hoverProps } = useMenuItemHover({ onPointerEnter, onKeyDown });

  if (isCompactViewport) {
    return (
      <CompactMenuButton
        buttonRef={ref as React.Ref<HTMLButtonElement>}
        role={role}
        disabled={disabled}
        ariaChecked={ariaChecked}
        className={cn(
          COMPACT_ROW_CLASS,
          ITEM_ICON_CLASS,
          inset && "pl-8",
          variant === "destructive" && DESTRUCTIVE_COMPACT_CLASS,
          className,
        )}
        onFocus={onFocus}
        onBlur={onBlur}
        onSelect={onSelect}
      >
        {children}
      </CompactMenuButton>
    );
  }

  return (
    <DropdownMenuPrimitive.Item
      ref={ref}
      className={cn(
        DESKTOP_ROW_CLASS,
        ITEM_ICON_CLASS,
        variant === "destructive"
          ? DESTRUCTIVE_DESKTOP_CLASS
          : NEUTRAL_FOCUS_CLASS,
        inset && "pl-8",
        className,
      )}
      disabled={disabled}
      role={role}
      aria-checked={ariaChecked}
      onSelect={onSelect}
      textValue={textValue}
      onFocus={onFocus}
      onBlur={onBlur}
      {...domProps}
      {...hoverProps}
    >
      {children}
    </DropdownMenuPrimitive.Item>
  );
});
DropdownMenuItem.displayName = "DropdownMenuItem";

const DropdownMenuCheckboxItem = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.CheckboxItem>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.CheckboxItem>
>(function DropdownMenuCheckboxItem(
  {
    className,
    children,
    checked,
    onSelect,
    onCheckedChange,
    disabled,
    textValue,
    onPointerEnter,
    onKeyDown,
    ...domProps
  },
  ref,
) {
  const { isCompactViewport } = React.useContext(MenuContext);
  const { hoverProps } = useMenuItemHover({ onPointerEnter, onKeyDown });
  const checkIcon = (
    <Icon name="Check" className={COARSE_POINTER_CHECK_SLOT_CLASS} />
  );

  if (isCompactViewport) {
    return (
      <CompactMenuButton
        buttonRef={ref as React.Ref<HTMLButtonElement>}
        role="menuitemcheckbox"
        disabled={disabled}
        ariaChecked={checked === "indeterminate" ? "mixed" : checked === true}
        className={cn(COMPACT_ROW_CLASS, "pl-2 pr-8", className)}
        onSelect={onSelect}
        afterSelect={() =>
          onCheckedChange?.(checked === "indeterminate" ? true : !checked)
        }
      >
        <span className={CHECK_SLOT_CLASS}>
          {(checked === true || checked === "indeterminate") && checkIcon}
        </span>
        {children}
      </CompactMenuButton>
    );
  }

  return (
    <DropdownMenuPrimitive.CheckboxItem
      ref={ref}
      className={cn(
        DESKTOP_ROW_CLASS,
        NEUTRAL_FOCUS_CLASS,
        "pl-2 pr-8",
        className,
      )}
      checked={checked}
      onSelect={onSelect}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      textValue={textValue}
      {...domProps}
      {...hoverProps}
    >
      <span className={CHECK_SLOT_CLASS}>
        <DropdownMenuPrimitive.ItemIndicator>
          {checkIcon}
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.CheckboxItem>
  );
});
DropdownMenuCheckboxItem.displayName = "DropdownMenuCheckboxItem";

function DropdownMenuRadioGroup(
  props: React.ComponentProps<typeof DropdownMenuPrimitive.RadioGroup>,
) {
  const { isCompactViewport } = React.useContext(MenuContext);
  if (isCompactViewport) return null;
  return <DropdownMenuPrimitive.RadioGroup {...props} />;
}

const DropdownMenuRadioItem = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.RadioItem>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.RadioItem>
>(function DropdownMenuRadioItem(
  { className, children, onPointerEnter, onKeyDown, ...props },
  ref,
) {
  const { isCompactViewport } = React.useContext(MenuContext);
  const { hoverProps } = useMenuItemHover({ onPointerEnter, onKeyDown });
  if (isCompactViewport) return null;

  return (
    <DropdownMenuPrimitive.RadioItem
      ref={ref}
      className={cn(
        DESKTOP_ROW_CLASS,
        NEUTRAL_FOCUS_CLASS,
        "pl-8 pr-2",
        className,
      )}
      {...props}
      {...hoverProps}
    >
      <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
        <DropdownMenuPrimitive.ItemIndicator>
          <Icon name="Circle" className="h-2 w-2 fill-current" />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.RadioItem>
  );
});
DropdownMenuRadioItem.displayName = DropdownMenuPrimitive.RadioItem.displayName;

const DropdownMenuLabel = React.forwardRef<
  HTMLDivElement,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Label> & {
    inset?: boolean;
  }
>(function DropdownMenuLabel({ className, inset, children, ...props }, ref) {
  const { isCompactViewport } = React.useContext(MenuContext);
  const labelClass = cn(
    "px-2 text-xs font-medium text-muted-foreground",
    isCompactViewport ? "py-1.5" : "py-[0.3125rem]",
    inset && "pl-8",
    className,
  );
  if (isCompactViewport) {
    return (
      <div ref={ref} className={labelClass}>
        {children}
      </div>
    );
  }
  return (
    <DropdownMenuPrimitive.Label ref={ref} className={labelClass} {...props}>
      {children}
    </DropdownMenuPrimitive.Label>
  );
});
DropdownMenuLabel.displayName = "DropdownMenuLabel";

const DropdownMenuSeparator = React.forwardRef<
  HTMLHRElement,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Separator>
>(function DropdownMenuSeparator({ className, ...props }, ref) {
  const { isCompactViewport } = React.useContext(MenuContext);
  if (isCompactViewport) {
    return (
      <hr
        ref={ref}
        className={cn("-mx-1 my-1 h-px border-0 bg-muted", className)}
      />
    );
  }
  return (
    <DropdownMenuPrimitive.Separator
      ref={ref as React.Ref<HTMLDivElement>}
      className={cn("mx-2 my-1 h-px bg-foreground/[0.09]", className)}
      {...props}
    />
  );
});
DropdownMenuSeparator.displayName = "DropdownMenuSeparator";

const DropdownMenuGroup = React.forwardRef<
  HTMLDivElement,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Group>
>(function DropdownMenuGroup({ asChild, ...props }, ref) {
  const { isCompactViewport } = React.useContext(MenuContext);
  if (isCompactViewport) return <div ref={ref} role="group" {...props} />;
  return <DropdownMenuPrimitive.Group ref={ref} asChild={asChild} {...props} />;
});
DropdownMenuGroup.displayName = "DropdownMenuGroup";

const DropdownMenuPortal = DropdownMenuPrimitive.Portal;
const DropdownMenuSub = DropdownMenuPrimitive.Sub;

const DropdownMenuSubTrigger = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.SubTrigger>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubTrigger> & {
    inset?: boolean;
  }
>(function DropdownMenuSubTrigger(
  { className, inset, children, onPointerEnter, onKeyDown, ...props },
  ref,
) {
  const { hoverProps } = useMenuItemHover({ onPointerEnter, onKeyDown });
  return (
    <DropdownMenuPrimitive.SubTrigger
      ref={ref}
      className={cn(SUBTRIGGER_CLASS, inset && "pl-8", className)}
      {...props}
      {...hoverProps}
    >
      {children}
      <Icon name="ChevronRight" className="ml-auto" />
    </DropdownMenuPrimitive.SubTrigger>
  );
});
DropdownMenuSubTrigger.displayName =
  DropdownMenuPrimitive.SubTrigger.displayName;

const DropdownMenuSubContent = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.SubContent>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubContent>
>(function DropdownMenuSubContent({ className, ...props }, ref) {
  const scopeProps = usePortalScopeProps();
  return (
    <DropdownMenuPrimitive.SubContent
      ref={ref}
      {...scopeProps}
      className={cn(SURFACE_CLASS, className)}
      {...props}
    />
  );
});
DropdownMenuSubContent.displayName =
  DropdownMenuPrimitive.SubContent.displayName;

function DropdownMenuShortcut({
  className,
  ...props
}: React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      className={cn("ml-auto text-xs tracking-widest opacity-60", className)}
      {...props}
    />
  );
}
DropdownMenuShortcut.displayName = "DropdownMenuShortcut";

export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuGroup,
  DropdownMenuPortal,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuRadioGroup,
};
