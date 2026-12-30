import { useMemo, type ReactNode } from "react";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  getDetailScrollMaxHeightClass,
  type DetailScrollSize,
} from "@/components/ui/detail-scroll-size.js";
import { useComposedRefs } from "@/hooks/useComposedRefs";
import { useScrollOverflowState } from "./overflow-state.js";
import { useStickyBottomScroll } from "./sticky-bottom.js";
import {
  TimelineWindowingScrollRootContext,
  type TimelineWindowingScrollRoot,
} from "./windowing-context.js";

export function TimelineDetailScroll({
  size,
  overflowX = "auto",
  streaming = false,
  contentKey,
  className,
  scrollClassName,
  showAboveFade = true,
  children,
}: {
  size: DetailScrollSize;
  overflowX?: "auto" | "hidden";
  streaming?: boolean;
  contentKey: string;
  className?: string;
  scrollClassName?: string;
  showAboveFade?: boolean;
  children: ReactNode;
}) {
  const {
    ref: stickyRef,
    contentRef,
    onScroll,
    onPointerDown,
    onTouchMove,
    onTouchStart,
    onWheel,
  } = useStickyBottomScroll<HTMLDivElement>({
    contentKey,
    streaming,
  });
  const {
    scrollRef,
    topSentinelRef,
    bottomSentinelRef,
    aboveOverflow,
    belowOverflow,
  } = useScrollOverflowState<HTMLDivElement>();
  const scrollerRef = useComposedRefs<HTMLDivElement>(stickyRef, scrollRef);
  const scrollRoot = useMemo<TimelineWindowingScrollRoot>(
    () => ({ getScrollElement: () => stickyRef.current }),
    [stickyRef],
  );

  return (
    <div
      className={cn("relative isolate min-w-0", className)}
      data-detail-scroll={size}
    >
      <div
        ref={scrollerRef}
        onScroll={onScroll}
        onPointerDown={onPointerDown}
        onTouchMove={onTouchMove}
        onTouchStart={onTouchStart}
        onWheel={onWheel}
        data-detail-scroll-area={size}
        className={cn(
          "min-w-0 overflow-y-auto",
          overflowX === "auto" ? "overflow-x-auto" : "overflow-x-hidden",
          getDetailScrollMaxHeightClass(size),
          scrollClassName,
        )}
      >
        <div
          ref={topSentinelRef}
          aria-hidden
          className="-mb-px h-px w-full"
        />
        <div ref={contentRef}>
          <TimelineWindowingScrollRootContext.Provider value={scrollRoot}>
            {children}
          </TimelineWindowingScrollRootContext.Provider>
        </div>
        <div
          ref={bottomSentinelRef}
          aria-hidden
          className="h-px w-full"
        />
      </div>
      {showAboveFade && aboveOverflow ? (
        <div
          aria-hidden
          data-detail-scroll-fade="above"
          className="pointer-events-none absolute inset-x-0 top-0 z-10 h-6 bg-gradient-to-b from-background to-transparent"
        />
      ) : null}
      {belowOverflow ? (
        <div
          aria-hidden
          data-detail-scroll-fade="below"
          className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-6 bg-gradient-to-t from-background to-transparent"
        />
      ) : null}
    </div>
  );
}
