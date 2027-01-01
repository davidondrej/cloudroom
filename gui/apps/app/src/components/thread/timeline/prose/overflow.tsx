import { useLayoutEffect, useState, type Ref, type RefObject } from "react";
import { cn } from "@cloudroom/shared-ui/lib/utils";

export type OverflowMeasurement = "unmeasured" | "fits" | "overflowing";
type MeasuredOverflow = Exclude<OverflowMeasurement, "unmeasured">;
type OverflowCallback = (status: MeasuredOverflow) => void;

export interface OverflowMeasurementArgs {
  elementRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  measurementKey: string;
}

function checkOverflow(el: HTMLElement): MeasuredOverflow {
  return el.scrollHeight > el.clientHeight + 1 ||
    el.scrollWidth > el.clientWidth + 1
    ? "overflowing"
    : "fits";
}

class SharedOverflowHub {
  private listeners = new Map<HTMLElement, Set<OverflowCallback>>();
  private observer: ResizeObserver | null = null;

  private ensureObserver(): ResizeObserver {
    if (!this.observer) {
      this.observer = new ResizeObserver((entries) => {
        // Batch DOM geometry reads before firing state updates.
        const snapshots: Array<{ el: HTMLElement; status: MeasuredOverflow }> = [];
        for (const entry of entries) {
          if (entry.target instanceof HTMLElement && entry.target.isConnected) {
            snapshots.push({
              el: entry.target,
              status: checkOverflow(entry.target),
            });
          }
        }
        for (const { el, status } of snapshots) {
          for (const cb of this.listeners.get(el) ?? []) {
            cb(status);
          }
        }
      });
    }
    return this.observer;
  }

  subscribe(el: HTMLElement, cb: OverflowCallback): () => void {
    let group = this.listeners.get(el);
    if (!group) {
      group = new Set();
      this.listeners.set(el, group);
      this.ensureObserver().observe(el);
    }
    group.add(cb);

    return () => {
      const current = this.listeners.get(el);
      current?.delete(cb);
      if (current && current.size === 0) {
        this.listeners.delete(el);
        this.observer?.unobserve?.(el);
        if (this.listeners.size === 0) {
          this.observer?.disconnect?.();
          this.observer = null;
        }
      }
    };
  }
}

const overflowHub = new SharedOverflowHub();

export function useOverflowMeasurement({
  elementRef,
  enabled,
  measurementKey,
}: OverflowMeasurementArgs): OverflowMeasurement {
  const [status, setStatus] = useState<OverflowMeasurement>("unmeasured");

  useLayoutEffect(() => {
    if (!enabled) {
      setStatus("fits");
      return;
    }
    const el = elementRef.current;
    if (!el) {
      setStatus("unmeasured");
      return;
    }
    const report: OverflowCallback = (next) => {
      if (el.isConnected) setStatus(next);
    };
    if (typeof ResizeObserver === "undefined") {
      report(checkOverflow(el));
      return;
    }
    return overflowHub.subscribe(el, report);
  }, [elementRef, enabled, measurementKey]);

  return status;
}

export function useIsOverflowing(args: OverflowMeasurementArgs): boolean {
  return useOverflowMeasurement(args) === "overflowing";
}

/**
 * Lines hidden in a collapsed message, recounted whenever its size changes.
 * When only part of the text renders (`scale` > 1), its height is scaled up.
 */
export function useHiddenLineCount({
  elementRef,
  enabled,
  measurementKey,
  scale,
  visibleLines,
}: OverflowMeasurementArgs & {
  scale: number;
  visibleLines: number;
}): number | null {
  const [hidden, setHidden] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = elementRef.current;
    if (!enabled || !el) {
      setHidden(null);
      return;
    }
    const recount = () => {
      if (!el.isConnected) return;
      const lh = Number.parseFloat(getComputedStyle(el).lineHeight);
      const count = Math.round((el.scrollHeight * scale) / lh) - visibleLines;
      setHidden(Number.isFinite(count) && count > 0 ? count : null);
    };
    recount();
    if (typeof ResizeObserver === "undefined") return;
    return overflowHub.subscribe(el, recount);
  }, [elementRef, enabled, measurementKey, scale, visibleLines]);

  return hidden;
}

export function ConversationMessageOverflowToggle({
  buttonRef,
  expanded,
  onToggle,
}: {
  buttonRef?: Ref<HTMLButtonElement>;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="mt-1 flex justify-end">
      <button
        ref={buttonRef}
        type="button"
        onClick={onToggle}
        className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground"
        aria-expanded={expanded}
      >
        {expanded ? "Show less" : "Show more"}
      </button>
    </div>
  );
}

/** Sits between the start and the end of a collapsed message; click to expand. */
export function ConversationMessageCollapsedDivider({
  approximate,
  buttonRef,
  hiddenLines,
  onExpand,
}: {
  /** The count is estimated from part of the text. */
  approximate: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
  hiddenLines: number | null;
  onExpand: () => void;
}) {
  const label =
    hiddenLines === null
      ? "Show more"
      : `${approximate ? "~" : ""}${hiddenLines.toLocaleString("en-US")} more ${hiddenLines === 1 ? "line" : "lines"}`;
  return (
    <div className="flex h-[2lh] items-center">
      <span className="h-px flex-1 bg-gradient-to-l from-foreground/13 to-transparent" />
      <button
        ref={buttonRef}
        type="button"
        onClick={onExpand}
        className="mx-2 inline-flex h-5.5 cursor-pointer items-center whitespace-nowrap rounded-full bg-background px-2.5 text-xs font-medium text-muted-foreground ring-1 ring-inset ring-foreground/13 hover:text-foreground"
        aria-expanded={false}
      >
        {label}
      </button>
      <span className="h-px flex-1 bg-gradient-to-r from-foreground/13 to-transparent" />
    </div>
  );
}

export function ConversationMessageInlineOverflowToggle({
  buttonBackgroundClassName,
  fadeFromClassName,
  label,
  onToggle,
}: {
  buttonBackgroundClassName: string;
  fadeFromClassName: string;
  label: string;
  onToggle: () => void;
}) {
  return (
    <span className="pointer-events-none absolute inset-x-0 bottom-0 flex h-[1lh] items-stretch justify-end">
      <span
        className={cn("w-12 bg-gradient-to-l to-transparent", fadeFromClassName)}
      />
      <button
        type="button"
        onClick={onToggle}
        className={cn(
          "pointer-events-auto cursor-pointer whitespace-nowrap pl-1.5 text-xs font-medium text-muted-foreground hover:text-foreground",
          buttonBackgroundClassName,
        )}
        aria-expanded={false}
      >
        {label}
      </button>
    </span>
  );
}
