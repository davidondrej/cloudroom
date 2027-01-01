import { useCallback, useEffect, useRef, useState } from "react";
import { useBottomAnchoredScroll } from "@/components/ui/bottom-anchored-scroll-body.js";

const PREFETCH_LEAD_PX = 600;

export function useAutoLoadOlderRows({
  hasOlderTimelineRows,
  isLoadingOlderTimelineRows,
  onLoadOlderRows,
}: {
  hasOlderTimelineRows: boolean;
  isLoadingOlderTimelineRows: boolean;
  onLoadOlderRows: (() => Promise<void> | void) | undefined;
}): {
  sentinelRef: (node: HTMLElement | null) => void;
  isAutoLoadEnabled: boolean;
  loadOlderRows: () => void;
} {
  const scrollAnchor = useBottomAnchoredScroll();
  const markerRef = useRef<HTMLElement | null>(null);
  const inRangeRef = useRef(false);
  const [markerRevision, setMarkerRevision] = useState(0);
  const [visiblePulse, setVisiblePulse] = useState(0);
  const [failedAutoLoad, setFailedAutoLoad] = useState(false);

  const sentinelRef = useCallback((el: HTMLElement | null) => {
    markerRef.current = el;
    setMarkerRevision((n) => n + 1);
  }, []);

  const isAutoLoadEnabled =
    scrollAnchor !== null &&
    hasOlderTimelineRows &&
    onLoadOlderRows !== undefined &&
    !failedAutoLoad;

  const triggerFetch = useCallback(() => {
    if (!onLoadOlderRows) return;
    scrollAnchor?.captureScrollAnchor();
    void Promise.resolve(onLoadOlderRows()).catch(() => {
      setFailedAutoLoad(true);
    });
  }, [onLoadOlderRows, scrollAnchor]);

  const loadOlderRows = useCallback(() => {
    setFailedAutoLoad(false);
    triggerFetch();
  }, [triggerFetch]);

  useEffect(() => {
    if (!isAutoLoadEnabled) {
      inRangeRef.current = false;
      return;
    }
    const marker = markerRef.current;
    if (!marker) return;
    const io = new IntersectionObserver(
      (entries) => {
        const hit = entries.at(-1)?.isIntersecting ?? false;
        inRangeRef.current = hit;
        if (hit) setVisiblePulse((n) => n + 1);
      },
      {
        root: scrollAnchor?.getScrollElement() ?? null,
        rootMargin: `${PREFETCH_LEAD_PX}px 0px 0px 0px`,
      },
    );
    io.observe(marker);
    return () => io.disconnect();
  }, [isAutoLoadEnabled, markerRevision, scrollAnchor]);

  useEffect(() => {
    if (
      !isAutoLoadEnabled ||
      isLoadingOlderTimelineRows ||
      !inRangeRef.current
    ) {
      return;
    }
    const marker = markerRef.current;
    const scroller = scrollAnchor?.getScrollElement();
    if (!marker || !scroller) return;

    const scrollerBox = scroller.getBoundingClientRect();
    const markerBox = marker.getBoundingClientRect();
    const withinRange =
      markerBox.bottom >= scrollerBox.top - PREFETCH_LEAD_PX &&
      markerBox.top <= scrollerBox.bottom;
    if (!withinRange) {
      inRangeRef.current = false;
      return;
    }
    triggerFetch();
  }, [
    isAutoLoadEnabled,
    isLoadingOlderTimelineRows,
    scrollAnchor,
    triggerFetch,
    visiblePulse,
  ]);

  return { sentinelRef, isAutoLoadEnabled, loadOlderRows };
}
