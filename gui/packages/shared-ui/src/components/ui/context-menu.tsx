import * as React from "react";
import * as ContextMenuPrimitive from "@radix-ui/react-context-menu";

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

const SURFACE_CLASS =
  "z-[70] min-w-28 origin-(--radix-context-menu-content-transform-origin) overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95";
const SLIDE_CLASS =
  "data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2";
const ROW_CLASS = `relative flex cursor-default select-none items-center rounded-sm py-[0.3125rem] text-xs outline-none focus:bg-state-hover focus:text-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 ${LIST_HOVER_TRANSITION} ${MENU_ITEM_LAST_HOVERED_CLASS}`;
const SUBTRIGGER_CLASS = `flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-[0.3125rem] text-xs outline-none focus:bg-state-hover focus:text-foreground data-[state=open]:bg-state-active data-[state=open]:text-foreground [&_[data-icon-root]]:pointer-events-none [&_[data-icon-root]]:size-4 [&_[data-icon-root]]:shrink-0 ${LIST_HOVER_TRANSITION} ${MENU_ITEM_LAST_HOVERED_CLASS}`;

const ContextMenu = ContextMenuPrimitive.Root;
const ContextMenuTrigger = ContextMenuPrimitive.Trigger;
const ContextMenuGroup = ContextMenuPrimitive.Group;
const ContextMenuPortal = ContextMenuPrimitive.Portal;
const ContextMenuSub = ContextMenuPrimitive.Sub;
const ContextMenuRadioGroup = ContextMenuPrimitive.RadioGroup;

function IndicatorSlot({
  slotClassName,
  icon,
  iconClassName,
}: {
  slotClassName: string;
  icon: "Check" | "Circle";
  iconClassName: string;
}) {
  return (
    <span className={slotClassName}>
      <ContextMenuPrimitive.ItemIndicator>
        <Icon name={icon} className={iconClassName} />
      </ContextMenuPrimitive.ItemIndicator>
    </span>
  );
}

const ContextMenuSubTrigger = React.forwardRef<
  React.ComponentRef<typeof ContextMenuPrimitive.SubTrigger>,
  React.ComponentPropsWithoutRef<typeof ContextMenuPrimitive.SubTrigger> & {
    inset?: boolean;
  }
>(function ContextMenuSubTrigger(
  { className, inset, children, onPointerEnter, onKeyDown, ...props },
  ref,
) {
  const { hoverProps } = useMenuItemHover({ onPointerEnter, onKeyDown });
  return (
    <ContextMenuPrimitive.SubTrigger
      ref={ref}
      className={cn(SUBTRIGGER_CLASS, inset && "pl-8", className)}
      {...props}
      {...hoverProps}
    >
      {children}
      <Icon name="ChevronRight" className="ml-auto" />
    </ContextMenuPrimitive.SubTrigger>
  );
});
ContextMenuSubTrigger.displayName = ContextMenuPrimitive.SubTrigger.displayName;

const ContextMenuSubContent = React.forwardRef<
  React.ComponentRef<typeof ContextMenuPrimitive.SubContent>,
  React.ComponentPropsWithoutRef<typeof ContextMenuPrimitive.SubContent>
>(function ContextMenuSubContent({ className, ...props }, ref) {
  const scopeProps = usePortalScopeProps();
  return (
    <ContextMenuPrimitive.SubContent
      ref={ref}
      {...scopeProps}
      className={cn(SURFACE_CLASS, SLIDE_CLASS, className)}
      {...props}
    />
  );
});
ContextMenuSubContent.displayName = ContextMenuPrimitive.SubContent.displayName;

const ContextMenuContent = React.forwardRef<
  React.ComponentRef<typeof ContextMenuPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Content>
>(function ContextMenuContent({ className, children, ...props }, ref) {
  const scopeProps = usePortalScopeProps();
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.Content
        ref={ref}
        {...scopeProps}
        className={cn(SURFACE_CLASS, className)}
        {...props}
      >
        <MenuHoverProvider>{children}</MenuHoverProvider>
      </ContextMenuPrimitive.Content>
    </ContextMenuPrimitive.Portal>
  );
});
ContextMenuContent.displayName = ContextMenuPrimitive.Content.displayName;

const ContextMenuItem = React.forwardRef<
  React.ComponentRef<typeof ContextMenuPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Item> & {
    inset?: boolean;
  }
>(function ContextMenuItem(
  { className, inset, onPointerEnter, onKeyDown, ...props },
  ref,
) {
  const { hoverProps } = useMenuItemHover({ onPointerEnter, onKeyDown });
  return (
    <ContextMenuPrimitive.Item
      ref={ref}
      className={cn(
        ROW_CLASS,
        "gap-2 px-2 [&>[data-icon-root]]:size-4 [&>[data-icon-root]]:shrink-0",
        inset && "pl-8",
        className,
      )}
      {...props}
      {...hoverProps}
    />
  );
});
ContextMenuItem.displayName = ContextMenuPrimitive.Item.displayName;

const ContextMenuCheckboxItem = React.forwardRef<
  React.ComponentRef<typeof ContextMenuPrimitive.CheckboxItem>,
  React.ComponentPropsWithoutRef<typeof ContextMenuPrimitive.CheckboxItem>
>(function ContextMenuCheckboxItem(
  { className, children, onPointerEnter, onKeyDown, ...props },
  ref,
) {
  const { hoverProps } = useMenuItemHover({ onPointerEnter, onKeyDown });
  return (
    <ContextMenuPrimitive.CheckboxItem
      ref={ref}
      className={cn(ROW_CLASS, "pl-2 pr-8", className)}
      {...props}
      {...hoverProps}
    >
      <IndicatorSlot
        slotClassName={cn(
          "absolute right-2 flex items-center justify-center",
          COARSE_POINTER_CHECK_SLOT_CLASS,
        )}
        icon="Check"
        iconClassName={COARSE_POINTER_CHECK_SLOT_CLASS}
      />
      {children}
    </ContextMenuPrimitive.CheckboxItem>
  );
});
ContextMenuCheckboxItem.displayName =
  ContextMenuPrimitive.CheckboxItem.displayName;

const ContextMenuRadioItem = React.forwardRef<
  React.ComponentRef<typeof ContextMenuPrimitive.RadioItem>,
  React.ComponentPropsWithoutRef<typeof ContextMenuPrimitive.RadioItem>
>(function ContextMenuRadioItem(
  { className, children, onPointerEnter, onKeyDown, ...props },
  ref,
) {
  const { hoverProps } = useMenuItemHover({ onPointerEnter, onKeyDown });
  return (
    <ContextMenuPrimitive.RadioItem
      ref={ref}
      className={cn(ROW_CLASS, "pl-8 pr-2", className)}
      {...props}
      {...hoverProps}
    >
      <IndicatorSlot
        slotClassName="absolute left-2 flex h-3.5 w-3.5 items-center justify-center"
        icon="Circle"
        iconClassName="h-2 w-2 fill-current"
      />
      {children}
    </ContextMenuPrimitive.RadioItem>
  );
});
ContextMenuRadioItem.displayName = ContextMenuPrimitive.RadioItem.displayName;

const ContextMenuLabel = React.forwardRef<
  React.ComponentRef<typeof ContextMenuPrimitive.Label>,
  React.ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Label> & {
    inset?: boolean;
  }
>(function ContextMenuLabel({ className, inset, ...props }, ref) {
  return (
    <ContextMenuPrimitive.Label
      ref={ref}
      className={cn(
        "px-2 py-[0.3125rem] text-xs font-medium text-muted-foreground",
        inset && "pl-8",
        className,
      )}
      {...props}
    />
  );
});
ContextMenuLabel.displayName = ContextMenuPrimitive.Label.displayName;

const ContextMenuSeparator = React.forwardRef<
  React.ComponentRef<typeof ContextMenuPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Separator>
>(function ContextMenuSeparator({ className, ...props }, ref) {
  return (
    <ContextMenuPrimitive.Separator
      ref={ref}
      className={cn("-mx-1 my-1 h-px bg-muted", className)}
      {...props}
    />
  );
});
ContextMenuSeparator.displayName = ContextMenuPrimitive.Separator.displayName;

function ContextMenuShortcut({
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
ContextMenuShortcut.displayName = "ContextMenuShortcut";

export {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuCheckboxItem,
  ContextMenuRadioItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuGroup,
  ContextMenuPortal,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuRadioGroup,
};
