import {
  createContext,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { recordThreadScrollEvent } from "@/lib/perf";
import {
  DEFAULT_WINDOWING_MIN_ITEM_COUNT,
  NOOP_ITEM_REF,
  TimelineWindowedItems,
} from "./windowed-list.js";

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

const UNWINDOWED_ITEM_STATE: TimelineWindowedItemRenderState = {
  itemIndex: undefined,
  itemRef: NOOP_ITEM_REF,
  itemStyle: undefined,
  windowingEnabled: false,
};

// Static, not React.lazy: a Suspense fallback mounted every row of a long
// thread on the first open per session (#3253).
export function TimelineWindowedItemsLoader(props: TimelineWindowedItemsProps) {
  const enterThreshold =
    props.minItemCount ?? DEFAULT_WINDOWING_MIN_ITEM_COUNT;
  const exitThreshold = Math.max(1, Math.floor(enterThreshold * 0.6));
  const [engaged, setEngaged] = useState(false);

  const eligible = props.enabled && props.getScrollElement !== null;
  const active =
    eligible &&
    props.itemKeys.length >= (engaged ? exitThreshold : enterThreshold);
  if (active !== engaged) {
    setEngaged(active);
  }

  const prevActiveRef = useRef<boolean | null>(null);
  const { getScrollElement, itemKeys, measurements, scrollLogThreadId } = props;
  useEffect(() => {
    const previous = prevActiveRef.current;
    prevActiveRef.current = active;
    if (previous === null || previous === active || !scrollLogThreadId) return;
    const scroller = getScrollElement?.() ?? null;
    const top = scroller ? Math.round(scroller.scrollTop) : -1;
    const max = scroller
      ? Math.round(Math.max(0, scroller.scrollHeight - scroller.clientHeight))
      : -1;
    recordThreadScrollEvent({
      threadId: scrollLogThreadId,
      detail: `windowing_${active ? "on" : "off"} items=${itemKeys.length} meas=${measurements.size} top=${top}/${max}`,
    });
  }, [active, getScrollElement, itemKeys.length, measurements, scrollLogThreadId]);

  if (!active) {
    return props.itemKeys.map((_, idx) =>
      props.renderItem(idx, UNWINDOWED_ITEM_STATE),
    );
  }
  return <TimelineWindowedItems {...props} />;
}
