import * as React from "react";
import * as TabsPrimitive from "@radix-ui/react-tabs";

import { cn } from "../../lib/utils";

function createTabsPart<P extends React.ElementType>(
  Primitive: P,
  baseClass: string,
  displayName?: string,
) {
  const Tag = Primitive as React.ElementType;
  const Part = React.forwardRef<
    React.ComponentRef<P>,
    React.ComponentPropsWithoutRef<P>
  >(({ className, ...props }, ref) => (
    <Tag ref={ref} className={cn(baseClass, className)} {...props} />
  ));
  Part.displayName = displayName;
  return Part;
}

export const Tabs = TabsPrimitive.Root;
export const TabsList = createTabsPart(
  TabsPrimitive.List,
  "inline-flex h-9 items-center justify-center rounded-lg bg-muted p-1 text-muted-foreground",
  TabsPrimitive.List.displayName,
);
export const TabsTrigger = createTabsPart(
  TabsPrimitive.Trigger,
  "inline-flex items-center justify-center whitespace-nowrap rounded-md px-3 py-1 text-sm font-medium ring-offset-background transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-xs",
  TabsPrimitive.Trigger.displayName,
);
export const TabsContent = createTabsPart(
  TabsPrimitive.Content,
  "mt-2 ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
  TabsPrimitive.Content.displayName,
);
