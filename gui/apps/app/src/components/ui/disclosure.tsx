import { useSetAtom } from "jotai";
import {
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { CONTROL_HOVER_TRANSITION } from "@cloudroom/shared-ui/motion";
import {
  observedBorderBoxBlockSize,
  observeSharedResize,
} from "@/lib/shell/resize-observer";
import { layoutAnimationInFlightCountAtom } from "./layoutAnimationAtoms.js";

const PANEL_TRANSITION_MS = 200;
export const COLLAPSIBLE_HEADER_STATIC_TONE_CLASS = "text-muted-foreground";
const COLLAPSED_TONE = `text-muted-foreground ${CONTROL_HOVER_TRANSITION} hover:text-foreground focus-visible:text-foreground`;
const BASE_HEADER_CLASS =
  "inline-flex max-w-full items-center gap-1 overflow-hidden py-0.5 text-left text-sm";
const SUMMARY_TRUNCATE_CLASS = "min-w-0 truncate";

const useIsomorphicLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

export function getCollapsibleHeaderToneClass(isExpanded: boolean): string {
  return isExpanded ? "text-foreground" : COLLAPSED_TONE;
}

export function CollapsibleHeader({
  summaryContent,
  toneClassName,
  summaryClassName = SUMMARY_TRUNCATE_CLASS,
  className,
  forceChevronVisible = false,
  isExpanded = false,
  onToggle,
}: {
  summaryContent: ReactNode;
  toneClassName: string;
  summaryClassName?: string;
  className?: string;
  forceChevronVisible?: boolean;
  isExpanded?: boolean;
  onToggle?: () => void;
}) {
  const classes = cn(
    BASE_HEADER_CLASS,
    toneClassName,
    onToggle && "group/toggle cursor-pointer",
    className,
  );
  if (!onToggle) {
    return (
      <div className={classes}>
        <span className={summaryClassName}>{summaryContent}</span>
      </div>
    );
  }
  return (
    <button
      type="button"
      aria-expanded={isExpanded}
      onClick={onToggle}
      className={classes}
    >
      <span className={summaryClassName}>{summaryContent}</span>
      <svg
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="0.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        data-icon-root=""
        className={cn(
          "lucide lucide-chevron-right pointer-events-none size-3 shrink-0 origin-center text-subtle-foreground/60 transition-[opacity,rotate] duration-200 ease-out",
          isExpanded
            ? "rotate-90"
            : forceChevronVisible
              ? "opacity-100"
              : "opacity-0 group-hover/toggle:opacity-100 group-focus-visible/toggle:opacity-100 max-md:pointer-coarse:opacity-100",
        )}
      >
        <path d="M6 4l4 4-4 4" />
      </svg>
    </button>
  );
}

function useTrackLayoutAnimation(stateKey: boolean): void {
  const setCount = useSetAtom(layoutAnimationInFlightCountAtom);
  const initializedRef = useRef(false);

  useIsomorphicLayoutEffect(() => {
    if (!initializedRef.current) {
      initializedRef.current = true;
      return;
    }
    setCount((n) => n + 1);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      setCount((n) => Math.max(0, n - 1));
    };
    const id = window.setTimeout(finish, PANEL_TRANSITION_MS);
    return () => {
      window.clearTimeout(id);
      finish();
    };
  }, [setCount, stateKey]);
}

function useClosingBodyRetention(
  isExpanded: boolean,
  deferredExpanded: boolean,
  liveBody: ReactNode,
  hasCollapsedContent: boolean,
): { isBodyExpanded: boolean; renderedBody: ReactNode } {
  const [closing, setClosing] = useState<{ body: ReactNode } | null>(null);
  const latestRef = useRef<{ body: ReactNode } | null>(null);

  useIsomorphicLayoutEffect(() => {
    if (deferredExpanded) {
      latestRef.current = liveBody != null ? { body: liveBody } : null;
      return;
    }
    setClosing((current) => (current !== null ? latestRef.current : null));
  }, [deferredExpanded, liveBody]);

  useIsomorphicLayoutEffect(() => {
    if (isExpanded && deferredExpanded) setClosing(null);
  }, [deferredExpanded, isExpanded]);

  useIsomorphicLayoutEffect(() => {
    if (isExpanded) return;
    if (hasCollapsedContent) {
      latestRef.current = null;
      setClosing(null);
      return;
    }
    const snapshot = latestRef.current;
    if (snapshot === null) return;
    setClosing(snapshot);
    const id = window.setTimeout(() => {
      latestRef.current = null;
      setClosing(null);
    }, PANEL_TRANSITION_MS);
    return () => window.clearTimeout(id);
  }, [hasCollapsedContent, isExpanded]);

  return {
    isBodyExpanded: isExpanded && (deferredExpanded || closing !== null),
    renderedBody: deferredExpanded ? liveBody : (closing?.body ?? null),
  };
}

function SwappableHeightBody({
  collapsedContent,
  contentClassName,
  isExpanded,
  lockHeightRef,
  targetExpanded,
  body,
}: {
  collapsedContent: ReactNode;
  contentClassName?: string;
  isExpanded: boolean;
  lockHeightRef: { current: (() => void) | null };
  targetExpanded: boolean;
  body: ReactNode;
}) {
  const clipRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const easeUntilRef = useRef(0);
  const prevExpandedRef = useRef(isExpanded);
  const lockedRef = useRef(false);
  const pendingToggleRef = useRef(targetExpanded !== isExpanded);
  const lockFallbackFrameRef = useRef<number | null>(null);

  const clearLockFallback = () => {
    if (lockFallbackFrameRef.current === null) return;
    window.cancelAnimationFrame(lockFallbackFrameRef.current);
    lockFallbackFrameRef.current = null;
  };

  const lockCurrentHeight = () => {
    const clip = clipRef.current;
    const inner = innerRef.current;
    if (!clip || !inner) return;
    clip.style.transitionDuration = "0s";
    clip.style.height = `${inner.offsetHeight}px`;
    // Commit the starting pixel height before the DOM swaps so CSS can
    // transition cleanly in either direction.
    void clip.offsetHeight;
    lockedRef.current = true;
    clearLockFallback();
    // Safety net: if a toggle is canceled or no-ops, never leave a row clipped.
    lockFallbackFrameRef.current = window.requestAnimationFrame(() => {
      lockFallbackFrameRef.current = null;
      if (
        !lockedRef.current ||
        pendingToggleRef.current ||
        performance.now() < easeUntilRef.current
      ) {
        return;
      }
      lockedRef.current = false;
      clip.style.transitionDuration = "0s";
      clip.style.height = "auto";
    });
  };

  useIsomorphicLayoutEffect(() => {
    lockHeightRef.current = lockCurrentHeight;
    return () => {
      lockHeightRef.current = null;
      clearLockFallback();
    };
  }, [lockHeightRef]);

  useIsomorphicLayoutEffect(() => {
    if (prevExpandedRef.current === isExpanded) return;
    prevExpandedRef.current = isExpanded;
    easeUntilRef.current = performance.now() + PANEL_TRANSITION_MS;
  }, [isExpanded]);

  // Lock the current pixel height before a deferred expand commits, and
  // immediately clear any stale lock if the toggle is canceled before commit.
  useIsomorphicLayoutEffect(() => {
    const isPending = targetExpanded !== isExpanded;
    pendingToggleRef.current = isPending;
    if (isPending) {
      if (!lockedRef.current) {
        lockCurrentHeight();
      }
      return;
    }
    if (lockedRef.current && performance.now() >= easeUntilRef.current) {
      clearLockFallback();
      lockedRef.current = false;
      const clip = clipRef.current;
      if (clip) {
        clip.style.transitionDuration = "0s";
        clip.style.height = "auto";
      }
    }
  }, [isExpanded, targetExpanded]);

  useIsomorphicLayoutEffect(() => {
    const clip = clipRef.current;
    const inner = innerRef.current;
    if (!clip || !inner) return;
    const remaining = easeUntilRef.current - performance.now();
    if (remaining <= 0) {
      if (!lockedRef.current) {
        clip.style.transitionDuration = "0s";
        clip.style.height = "auto";
      }
      return;
    }

    clearLockFallback();
    lockedRef.current = false;
    let settleId: number | null = null;
    let unobserve: (() => void) | undefined;

    const finish = () => {
      if (settleId !== null) {
        window.clearTimeout(settleId);
        settleId = null;
      }
      unobserve?.();
      unobserve = undefined;
      clip.style.transitionDuration = "0s";
      clip.style.height = "auto";
    };

    const scheduleSettle = (delayMs: number) => {
      settleId = window.setTimeout(() => {
        settleId = null;
        const left = easeUntilRef.current - performance.now();
        if (left > 0) {
          scheduleSettle(left);
          return;
        }
        finish();
      }, delayMs);
    };

    const read = (entry: ResizeObserverEntry | undefined) => ({
      ease: performance.now() < easeUntilRef.current,
      px:
        (entry ? observedBorderBoxBlockSize(entry) : undefined) ??
        inner.offsetHeight,
    });
    const write = ({ ease, px }: { ease: boolean; px: number }) => {
      if (!ease) {
        finish();
        return;
      }
      clip.style.transitionDuration = "";
      clip.style.height = `${px}px`;
    };

    write(read(undefined));
    scheduleSettle(remaining);
    if (typeof ResizeObserver !== "undefined") {
      unobserve = observeSharedResize(inner, { read, write });
    }
    return () => {
      if (settleId !== null) {
        window.clearTimeout(settleId);
      }
      unobserve?.();
    };
  }, [body, collapsedContent, isExpanded]);

  return (
    <div
      ref={clipRef}
      className="relative transition-[height] duration-200 ease-out"
      style={{ overflowX: "visible", overflowY: "clip" }}
    >
      <div ref={innerRef}>
        {isExpanded ? (
          <div className={cn("px-2 pb-1 pt-0", contentClassName)}>{body}</div>
        ) : (
          collapsedContent
        )}
      </div>
    </div>
  );
}

export function ExpandablePanel({
  isExpanded,
  summaryContent,
  headerToneClass,
  onToggle,
  collapsedContent,
  forceHeaderChevronVisible = false,
  summaryContentClassName = SUMMARY_TRUNCATE_CLASS,
  children,
  renderBody,
  className,
  headerClassName,
  contentClassName,
}: {
  isExpanded: boolean;
  summaryContent: ReactNode;
  headerToneClass: string;
  onToggle?: () => void;
  collapsedContent?: ReactNode;
  forceHeaderChevronVisible?: boolean;
  summaryContentClassName?: string;
  children?: ReactNode;
  renderBody?: () => ReactNode;
  className?: string;
  headerClassName?: string;
  contentClassName?: string;
}) {
  const hasCollapsedContent = collapsedContent != null;
  const lockHeightRef = useRef<(() => void) | null>(null);
  const deferredExpanded = useDeferredValue(isExpanded);
  const liveBody = useMemo(
    () => (deferredExpanded ? (renderBody ? renderBody() : children) : null),
    [children, deferredExpanded, renderBody],
  );

  const { isBodyExpanded, renderedBody } = useClosingBodyRetention(
    isExpanded,
    deferredExpanded,
    liveBody,
    hasCollapsedContent,
  );
  useTrackLayoutAnimation(isBodyExpanded);
  const handleToggle = onToggle
    ? () => {
        lockHeightRef.current?.();
        onToggle();
      }
    : undefined;

  return (
    <div className={cn("rounded-md text-muted-foreground", className)}>
      <div className="group/timeline-row">
        <CollapsibleHeader
          isExpanded={isExpanded}
          forceChevronVisible={forceHeaderChevronVisible}
          onToggle={handleToggle}
          toneClassName={headerToneClass}
          className={cn("px-2 py-1", headerClassName)}
          summaryClassName={summaryContentClassName}
          summaryContent={summaryContent}
        />
      </div>
      {hasCollapsedContent ? (
        <SwappableHeightBody
          collapsedContent={collapsedContent}
          contentClassName={contentClassName}
          isExpanded={isBodyExpanded}
          lockHeightRef={lockHeightRef}
          targetExpanded={isExpanded}
          body={isBodyExpanded ? renderedBody : null}
        />
      ) : (
        <div
          aria-hidden={!isBodyExpanded}
          className={cn(
            "grid transition-[grid-template-rows,opacity] duration-200 ease-out",
            isBodyExpanded
              ? "pointer-events-auto grid-rows-[1fr] opacity-100"
              : "pointer-events-none grid-rows-[0fr] opacity-0",
          )}
        >
          <div className="overflow-hidden">
            <div
              className={cn(
                "px-2 pb-1 pt-0 transition-[transform,opacity] duration-200 ease-out",
                isBodyExpanded
                  ? "translate-y-0 opacity-100"
                  : "-translate-y-1 opacity-0",
                contentClassName,
              )}
            >
              {renderedBody}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
