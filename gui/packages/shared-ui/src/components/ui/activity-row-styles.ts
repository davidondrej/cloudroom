import { cn } from "../../lib/utils";

export type ActivityRowState =
  | "active"
  | "running"
  | "pending"
  | "completed"
  | "failed"
  | "muted";

interface SlotClasses {
  row: string;
  icon: string;
  text: string;
  meta: string;
}

const ELEVATED_ROW =
  "rounded-md bg-background/70 px-2 py-1 shadow-xs ring-1 ring-border/60";
const FLAT_ROW = "rounded-md px-2 py-0.5";
const SUBTLE = "text-subtle-foreground";
const DESTRUCTIVE = "text-destructive-text";

const STATE_STYLES: Record<ActivityRowState, SlotClasses> = {
  active: {
    row: ELEVATED_ROW,
    icon: "animate-shine-icon text-foreground",
    text: "animate-shine font-medium text-foreground",
    meta: "text-muted-foreground",
  },
  running: {
    row: ELEVATED_ROW,
    icon: "text-foreground",
    text: "font-medium text-foreground",
    meta: "text-muted-foreground",
  },
  pending: {
    row: FLAT_ROW,
    icon: "text-muted-foreground/45",
    text: "text-muted-foreground",
    meta: SUBTLE,
  },
  completed: {
    row: FLAT_ROW,
    icon: SUBTLE,
    text: `${SUBTLE} line-through decoration-subtle-foreground/70`,
    meta: SUBTLE,
  },
  failed: {
    row: "rounded-md bg-destructive/5 px-2 py-1 ring-1 ring-destructive/20",
    icon: DESTRUCTIVE,
    text: DESTRUCTIVE,
    meta: DESTRUCTIVE,
  },
  muted: {
    row: `${FLAT_ROW} opacity-60`,
    icon: SUBTLE,
    text: SUBTLE,
    meta: SUBTLE,
  },
};

const slotClass =
  (slot: keyof SlotClasses) =>
  (state: ActivityRowState, className?: string): string =>
    cn(
      Object.hasOwn(STATE_STYLES, state)
        ? STATE_STYLES[state][slot]
        : undefined,
      className,
    );

export const activityRowClass = slotClass("row");
export const activityIconClass = slotClass("icon");
export const activityTextClass = slotClass("text");
export const activityMetaClass = slotClass("meta");
