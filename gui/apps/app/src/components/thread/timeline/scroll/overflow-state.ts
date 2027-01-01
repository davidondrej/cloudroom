import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

export interface ScrollOverflowBinding<T extends HTMLElement> {
  scrollRef: RefObject<T | null>;
  topSentinelRef: RefObject<HTMLDivElement | null>;
  bottomSentinelRef: RefObject<HTMLDivElement | null>;
  aboveOverflow: boolean;
  belowOverflow: boolean;
}

export function useScrollOverflowState<T extends HTMLElement>(
  options: { enabled?: boolean; measureOverflow?: boolean } = {},
): ScrollOverflowBinding<T> {
  const { enabled = true, measureOverflow = false } = options;
  const scrollRef = useRef<T>(null);
  const topSentinelRef = useRef<HTMLDivElement>(null);
  const bottomSentinelRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ above: false, below: false });

  const commitEdges = useCallback((above: boolean, below: boolean) => {
    setEdges((prev) =>
      prev.above === above && prev.below === below ? prev : { above, below },
    );
  }, []);

  useEffect(() => {
    if (!enabled) {
      commitEdges(false, false);
      return;
    }
    if (!measureOverflow || typeof window === "undefined") return;
    const host = scrollRef.current;
    if (!host) return;

    let pendingFrame: number | null = null;
    const sample = () => {
      pendingFrame = null;
      const hiddenAbove = host.scrollTop > 1;
      const hiddenBelow = host.scrollHeight - host.scrollTop - host.clientHeight > 1;
      commitEdges(hiddenAbove, hiddenBelow);
    };
    const queueSample = () => {
      if (pendingFrame !== null) return;
      pendingFrame =
        typeof window.requestAnimationFrame === "function"
          ? window.requestAnimationFrame(sample)
          : window.setTimeout(sample, 0);
    };

    queueSample();
    host.addEventListener("scroll", queueSample, { passive: true });
    const resizeObs =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(queueSample)
        : null;
    resizeObs?.observe(host);
    const mutationObs =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(queueSample)
        : null;
    mutationObs?.observe(host, {
      childList: true,
      characterData: true,
      subtree: true,
    });

    return () => {
      if (pendingFrame !== null) {
        if (typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(pendingFrame);
        } else {
          window.clearTimeout(pendingFrame);
        }
      }
      host.removeEventListener("scroll", queueSample);
      resizeObs?.disconnect();
      mutationObs?.disconnect();
    };
  }, [commitEdges, enabled, measureOverflow]);

  useEffect(() => {
    if (!enabled || typeof IntersectionObserver === "undefined") return;
    const host = scrollRef.current;
    const topPin = topSentinelRef.current;
    const bottomPin = bottomSentinelRef.current;
    if (!host || !topPin || !bottomPin) return;

    let topInView = true;
    let bottomInView = true;
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.target === topPin) topInView = entry.isIntersecting;
          else if (entry.target === bottomPin) bottomInView = entry.isIntersecting;
        }
        const scrollable = host.scrollHeight - host.clientHeight > 1;
        commitEdges(scrollable && !topInView, scrollable && !bottomInView);
      },
      { root: host, threshold: 0 },
    );

    io.observe(topPin);
    io.observe(bottomPin);
    return () => io.disconnect();
  }, [commitEdges, enabled]);

  return {
    scrollRef,
    topSentinelRef,
    bottomSentinelRef,
    aboveOverflow: edges.above,
    belowOverflow: edges.below,
  };
}
