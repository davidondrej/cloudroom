import {
  createContext,
  useEffect,
  useRef,
  type CSSProperties,
  type ReactNode,
} from "react";
import { recordThreadScrollEvent } from "@/lib/perf";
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
  scrollLogThreadId?: string;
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
  const prevConfiguredRef = useRef<boolean | null>(null);
  const { getScrollElement, itemKeys, measurements, scrollLogThreadId } = props;
  useEffect(() => {
    const prev = prevConfiguredRef.current;
    prevConfiguredRef.current = configured;
    if (prev === null || prev === configured || !scrollLogThreadId) return;
    const el = getScrollElement?.() ?? null;
    const top = el ? Math.round(el.scrollTop) : -1;
    const max = el
      ? Math.round(Math.max(0, el.scrollHeight - el.clientHeight))
      : -1;
    recordThreadScrollEvent({
      threadId: scrollLogThreadId,
      detail: `windowing_${configured ? "on" : "off"} items=${itemKeys.length} meas=${measurements.size} top=${top}/${max}`,
    });
  }, [
    configured,
    getScrollElement,
    itemKeys.length,
    measurements,
    scrollLogThreadId,
  ]);
  if (!configured) return <TimelineWindowedItemsControl {...props} />;
  return <TimelineWindowedItems {...props} />;
}
