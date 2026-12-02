import * as React from "react";
import { cn } from "../../lib/utils";

function createCardPart(displayName: string, baseClass: string) {
  function CardPart({ className, ...props }: React.ComponentProps<"div">) {
    return <div className={cn(baseClass, className)} {...props} />;
  }
  CardPart.displayName = displayName;
  return CardPart;
}

const Card = createCardPart(
  "Card",
  "rounded-lg border border-border bg-card text-card-foreground",
);
const CardHeader = createCardPart(
  "CardHeader",
  "flex flex-col space-y-1.5 p-6",
);
const CardTitle = createCardPart(
  "CardTitle",
  "font-semibold leading-none tracking-tight",
);
const CardDescription = createCardPart(
  "CardDescription",
  "text-sm text-muted-foreground",
);
const CardContent = createCardPart("CardContent", "p-6 pt-0");
const CardFooter = createCardPart("CardFooter", "flex items-center p-6 pt-0");

export {
  Card,
  CardHeader,
  CardFooter,
  CardTitle,
  CardDescription,
  CardContent,
};
