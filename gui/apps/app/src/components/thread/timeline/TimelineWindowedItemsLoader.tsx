import { createContext, type CSSProperties, type ReactNode } from "react";
import {
  DEFAULT_WINDOWING_MIN_ITEM_COUNT,
  NOOP_ITEM_REF,
  TimelineWindowedItems,
} from "./TimelineWindowedItems.js";

export interface TimelineWindowingScrollRoot {
  getScrollElement: () => HTMLElement | null;
}

export const TimelineWindowingScrollRootContext =
  createContext<TimelineWindowingScrollRoot | null>(null);

export const TimelineWindowingMeasurementsContext = createContext<Map<
  string,
  number
> | null>(null);

export interface TimelineWindowedItemRenderState {
  itemIndex: number | undefined;
  itemRef: (node: HTMLDivElement | null) => void;
  itemStyle: CSSProperties | undefined;
  windowingEnabled: boolean;
}

export interface TimelineWindowedItemsProps {
  enabled: boolean;
  alwaysMountedKeys?: ReadonlySet<string>;
  estimateItemHeight: (index: number) => number;
  gap: number;
  getScrollElement: (() => HTMLElement | null) | null;
  itemKeys: readonly string[];
  measurements: Map<string, number>;
  minItemCount?: number;
  renderItem: (
    index: number,
    state: TimelineWindowedItemRenderState,
  ) => ReactNode;
}

function TimelineWindowedItemsControl({
  itemKeys,
  renderItem,
}: TimelineWindowedItemsProps) {
  return itemKeys.map((_, index) =>
    renderItem(index, {
      itemIndex: undefined,
      itemRef: NOOP_ITEM_REF,
      itemStyle: undefined,
      windowingEnabled: false,
    }),
  );
}

// Static, not React.lazy: a Suspense fallback mounted every row of a long
// thread on the first open per session (#3253).
export function TimelineWindowedItemsLoader(props: TimelineWindowedItemsProps) {
  const configured =
    props.enabled &&
    props.getScrollElement !== null &&
    props.itemKeys.length >=
      (props.minItemCount ?? DEFAULT_WINDOWING_MIN_ITEM_COUNT);
  if (!configured) return <TimelineWindowedItemsControl {...props} />;
  return <TimelineWindowedItems {...props} />;
}
