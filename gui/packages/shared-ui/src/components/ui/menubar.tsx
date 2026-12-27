import * as React from "react";
import * as MenubarPrimitive from "@radix-ui/react-menubar";

import { usePortalScopeProps } from "../../lib/portal-scope";
import { cn } from "../../lib/utils";
import { Check, ChevronRight, Circle } from "./lucide-icons";

const SURFACE_CLASS =
  "z-50 origin-(--radix-menubar-content-transform-origin) overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2";
const ITEM_CLASS =
  "relative flex cursor-default select-none items-center rounded-sm py-1.5 text-sm outline-none focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50";

function createStyled<P extends React.ElementType>(
  Comp: P,
  baseClass: string,
  displayName?: string,
) {
  const Tag = Comp as React.ElementType;
  const Styled = React.forwardRef<
    React.ComponentRef<P>,
    React.ComponentPropsWithoutRef<P>
  >(function Styled({ className, ...props }, ref) {
    return <Tag ref={ref} className={cn(baseClass, className)} {...props} />;
  });
  Styled.displayName = displayName;
  return Styled;
}

function createInset<P extends React.ElementType>(
  Comp: P,
  baseClass: string,
  displayName?: string,
) {
  const Tag = Comp as React.ElementType;
  const Inset = React.forwardRef<
    React.ComponentRef<P>,
    React.ComponentPropsWithoutRef<P> & { inset?: boolean }
  >(function Inset({ className, inset, ...props }, ref) {
    return (
      <Tag
        ref={ref}
        className={cn(baseClass, inset && "pl-8", className)}
        {...props}
      />
    );
  });
  Inset.displayName = displayName;
  return Inset;
}

function createCheckedItem<
  P extends
    | typeof MenubarPrimitive.CheckboxItem
    | typeof MenubarPrimitive.RadioItem,
>(
  Comp: P,
  IndicatorIcon: React.ComponentType<{ className?: string }>,
  iconClassName: string,
  displayName?: string,
) {
  const Tag = Comp as React.ElementType;
  const CheckedItem = React.forwardRef<
    React.ComponentRef<P>,
    React.ComponentPropsWithoutRef<P>
  >(function CheckedItem({ className, children, ...props }, ref) {
    return (
      <Tag
        ref={ref}
        className={cn(ITEM_CLASS, "pl-8 pr-2", className)}
        {...props}
      >
        <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
          <MenubarPrimitive.ItemIndicator>
            <IndicatorIcon className={iconClassName} />
          </MenubarPrimitive.ItemIndicator>
        </span>
        {children}
      </Tag>
    );
  });
  CheckedItem.displayName = displayName;
  return CheckedItem;
}

const MenubarMenu = MenubarPrimitive.Menu;
const MenubarGroup = MenubarPrimitive.Group;
const MenubarPortal = MenubarPrimitive.Portal;
const MenubarRadioGroup = MenubarPrimitive.RadioGroup;

function MenubarSub(props: React.ComponentProps<typeof MenubarPrimitive.Sub>) {
  return <MenubarPrimitive.Sub data-slot="menubar-sub" {...props} />;
}

const Menubar = createStyled(
  MenubarPrimitive.Root,
  "flex h-9 items-center space-x-1 rounded-md border bg-background p-1 shadow-sm",
  MenubarPrimitive.Root.displayName,
);

const MenubarTrigger = createStyled(
  MenubarPrimitive.Trigger,
  "flex cursor-default select-none items-center rounded-sm px-3 py-1 text-sm font-medium outline-none focus:bg-accent focus:text-accent-foreground data-[state=open]:bg-accent data-[state=open]:text-accent-foreground",
  MenubarPrimitive.Trigger.displayName,
);

const MenubarSubTrigger = React.forwardRef<
  React.ComponentRef<typeof MenubarPrimitive.SubTrigger>,
  React.ComponentPropsWithoutRef<typeof MenubarPrimitive.SubTrigger> & {
    inset?: boolean;
  }
>(function MenubarSubTrigger({ className, inset, children, ...props }, ref) {
  return (
    <MenubarPrimitive.SubTrigger
      ref={ref}
      className={cn(
        "flex cursor-default select-none items-center rounded-sm px-2 py-1.5 text-sm outline-none focus:bg-accent focus:text-accent-foreground data-[state=open]:bg-accent data-[state=open]:text-accent-foreground",
        inset && "pl-8",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronRight className="ml-auto h-4 w-4" />
    </MenubarPrimitive.SubTrigger>
  );
});
MenubarSubTrigger.displayName = MenubarPrimitive.SubTrigger.displayName;

const MenubarSubContent = React.forwardRef<
  React.ComponentRef<typeof MenubarPrimitive.SubContent>,
  React.ComponentPropsWithoutRef<typeof MenubarPrimitive.SubContent>
>(function MenubarSubContent({ className, ...props }, ref) {
  const scopeProps = usePortalScopeProps();
  return (
    <MenubarPrimitive.SubContent
      ref={ref}
      {...scopeProps}
      className={cn(
        SURFACE_CLASS,
        "min-w-[8rem] shadow-lg data-[state=closed]:animate-out",
        className,
      )}
      {...props}
    />
  );
});
MenubarSubContent.displayName = MenubarPrimitive.SubContent.displayName;

const MenubarContent = React.forwardRef<
  React.ComponentRef<typeof MenubarPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof MenubarPrimitive.Content>
>(function MenubarContent(
  { className, align = "start", alignOffset = -4, sideOffset = 8, ...props },
  ref,
) {
  const scopeProps = usePortalScopeProps();
  return (
    <MenubarPrimitive.Portal>
      <MenubarPrimitive.Content
        ref={ref}
        {...scopeProps}
        align={align}
        alignOffset={alignOffset}
        sideOffset={sideOffset}
        className={cn(SURFACE_CLASS, "min-w-[12rem] shadow-md", className)}
        {...props}
      />
    </MenubarPrimitive.Portal>
  );
});
MenubarContent.displayName = MenubarPrimitive.Content.displayName;

const MenubarItem = createInset(
  MenubarPrimitive.Item,
  `${ITEM_CLASS} px-2`,
  MenubarPrimitive.Item.displayName,
);

const MenubarCheckboxItem = createCheckedItem(
  MenubarPrimitive.CheckboxItem,
  Check,
  "h-4 w-4",
  MenubarPrimitive.CheckboxItem.displayName,
);

const MenubarRadioItem = createCheckedItem(
  MenubarPrimitive.RadioItem,
  Circle,
  "h-4 w-4 fill-current",
  MenubarPrimitive.RadioItem.displayName,
);

const MenubarLabel = createInset(
  MenubarPrimitive.Label,
  "px-2 py-1.5 text-sm font-semibold",
  MenubarPrimitive.Label.displayName,
);

const MenubarSeparator = createStyled(
  MenubarPrimitive.Separator,
  "-mx-1 my-1 h-px bg-muted",
  MenubarPrimitive.Separator.displayName,
);

function MenubarShortcut({
  className,
  ...props
}: React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      className={cn(
        "ml-auto text-xs tracking-widest text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}
MenubarShortcut.displayName = "MenubarShortcut";

export {
  Menubar,
  MenubarMenu,
  MenubarTrigger,
  MenubarContent,
  MenubarItem,
  MenubarSeparator,
  MenubarLabel,
  MenubarCheckboxItem,
  MenubarRadioGroup,
  MenubarRadioItem,
  MenubarPortal,
  MenubarSubContent,
  MenubarSubTrigger,
  MenubarGroup,
  MenubarSub,
  MenubarShortcut,
};
