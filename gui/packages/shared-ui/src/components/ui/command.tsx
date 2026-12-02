import * as React from "react";
import { Command as CommandPrimitive } from "cmdk";
import { Search } from "./lucide-icons";
import { cn } from "../../lib/utils";
import { Dialog, DialogContent } from "./dialog";

function styledCommandPart<T extends React.ElementType>(
  Comp: T,
  baseClass: string,
  displayName: string,
) {
  function CommandPart({ className, ...props }: React.ComponentProps<T>) {
    return React.createElement(Comp, {
      ...props,
      className: cn(baseClass, className),
    });
  }
  CommandPart.displayName = displayName;
  return CommandPart;
}

const Command = styledCommandPart(
  CommandPrimitive,
  "flex h-full w-full flex-col overflow-hidden rounded-md bg-popover text-popover-foreground",
  "Command",
);

function CommandDialog({
  children,
  ...props
}: React.ComponentProps<typeof Dialog>) {
  return (
    <Dialog {...props}>
      <DialogContent className="overflow-hidden p-0">
        <Command className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group]:not([hidden])_~[cmdk-group]]:pt-0 [&_[cmdk-group]]:px-2 [&_[cmdk-input-wrapper]_svg]:h-5 [&_[cmdk-input-wrapper]_svg]:w-5 [&_[cmdk-input]]:h-12 [&_[cmdk-item]]:px-2 [&_[cmdk-item]]:py-3 [&_[cmdk-item]_svg]:h-5 [&_[cmdk-item]_svg]:w-5">
          {children}
        </Command>
      </DialogContent>
    </Dialog>
  );
}

type CommandInputProps = React.ComponentProps<typeof CommandPrimitive.Input> & {
  /** Faint completion right after the typed text, like a shell suggestion. */
  ghost?: string;
};

function CommandInput({ className, ghost, ...props }: CommandInputProps) {
  const inputClassName = cn(
    "flex h-10 w-full rounded-md bg-transparent py-3 text-sm outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50",
    className,
  );
  const input = (
    <CommandPrimitive.Input className={inputClassName} {...props} />
  );

  return (
    <div className="flex items-center border-b px-3" cmdk-input-wrapper="">
      <Search data-icon-root="" className="mr-2 h-4 w-4 shrink-0 opacity-50" />
      {ghost === undefined ? (
        input
      ) : (
        <div className="relative flex min-w-0 flex-1">
          {input}
          {ghost ? (
            <div
              aria-hidden
              className={cn(
                inputClassName,
                "pointer-events-none absolute inset-0 items-center overflow-hidden whitespace-pre py-0",
              )}
            >
              <span className="invisible">{props.value}</span>
              <span className="text-foreground opacity-40">{ghost}</span>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

const CommandList = styledCommandPart(
  CommandPrimitive.List,
  "max-h-[300px] overflow-y-auto overflow-x-hidden",
  "CommandList",
);

const CommandEmpty = styledCommandPart(
  CommandPrimitive.Empty,
  "py-6 text-center text-sm",
  "CommandEmpty",
);

const CommandGroup = styledCommandPart(
  CommandPrimitive.Group,
  "overflow-hidden p-1 text-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground",
  "CommandGroup",
);

const CommandSeparator = styledCommandPart(
  CommandPrimitive.Separator,
  "-mx-1 h-px bg-border",
  "CommandSeparator",
);

const CommandItem = styledCommandPart(
  CommandPrimitive.Item,
  "relative flex cursor-default gap-2 select-none items-center rounded-sm px-2 py-1.5 text-sm outline-none data-[disabled=true]:pointer-events-none data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground data-[disabled=true]:opacity-50 [&_[data-icon-root]]:pointer-events-none [&_[data-icon-root]]:size-4 [&_[data-icon-root]]:shrink-0",
  "CommandItem",
);

const CommandShortcut = styledCommandPart(
  "span",
  "ml-auto text-xs tracking-widest text-muted-foreground",
  "CommandShortcut",
);

export {
  Command,
  CommandDialog,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandShortcut,
  CommandSeparator,
};
