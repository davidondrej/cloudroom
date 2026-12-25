/**
 * @license
 * The list virtualizer below is ported from @tanstack/virtual-core 3.17.1 and
 * @tanstack/react-virtual 3.14.3 (https://github.com/TanStack/virtual).
 *
 * MIT License
 *
 * Copyright (c) 2021-present Tanner Linsley
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
// The hook re-renders through a mutable Virtualizer and writes refs during
// render, as the package does, so the React Compiler must not memoize this file.
"use no memo";

import {
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { noteScrollWrite } from "./perf";

// The parts of TanStack Virtual the app's lists use: one vertical lane of
// measured items in a scrolling element, scrollToIndex and scrollToOffset,
// scroll corrections that wait out iOS momentum, and the React hook's direct
// DOM updates. Options no caller passes are left out.

type Key = number | string;
type Align = "start" | "center" | "end" | "auto";

export interface VirtualItem {
  key: Key;
  index: number;
  start: number;
  end: number;
  size: number;
}

export interface Range {
  startIndex: number;
  endIndex: number;
  overscan: number;
  count: number;
}

interface VirtualizerOptions<
  TScrollElement extends Element,
  TItemElement extends Element,
> {
  count: number;
  getScrollElement: () => TScrollElement | null;
  estimateSize: (index: number) => number;
  enabled?: boolean;
  gap?: number;
  getItemKey?: (index: number) => Key;
  initialOffset?: number | (() => number);
  measureElement?: (
    element: TItemElement,
    entry: ResizeObserverEntry | undefined,
    instance: Virtualizer<TScrollElement, TItemElement>,
  ) => number;
  onChange?: (
    instance: Virtualizer<TScrollElement, TItemElement>,
    sync: boolean,
  ) => void;
  overscan?: number;
  rangeExtractor?: (range: Range) => number[];
  scrollMargin?: number;
}

interface ScrollState {
  index: number | null;
  align: Align;
  startedAt: number;
  lastTargetOffset: number;
}

const IS_SCROLLING_RESET_DELAY_MS = 150;
const IOS_MOMENTUM_GRACE_MS = 150;
const MAX_RECONCILE_MS = 5000;
const PASSIVE = { passive: true };

// Keeps compute's parameters from steering what getDeps is inferred to return.
type NoInferDeps<T> = [T][T extends unknown ? 0 : never];

// Recomputes only when a dependency changed (by ===).
function memo<TDeps extends unknown[], TResult>(
  getDeps: () => [...TDeps],
  compute: (...deps: NoInferDeps<[...TDeps]>) => TResult,
  initialDeps: unknown[] = [],
) {
  let deps = initialDeps;
  let result: TResult | undefined;
  const memoized = (): TResult => {
    const next = getDeps();
    if (next.length !== deps.length || next.some((dep, i) => dep !== deps[i])) {
      deps = next;
      result = compute(...next);
    }
    return result as TResult;
  };
  memoized.updateDeps = (next: [...TDeps]) => {
    deps = next;
  };
  return memoized;
}

// Writing scrollTop during an iOS momentum scroll cancels it, so scroll
// corrections wait there until the scroll settles.
let isIOS: boolean | undefined;
function isIOSWebKit(): boolean {
  if (isIOS !== undefined) return isIOS;
  if (typeof navigator === "undefined") return (isIOS = false);
  if (/iP(hone|od|ad)/.test(navigator.userAgent)) return (isIOS = true);
  // iPadOS reports MacIntel; touch points tell it from a desktop Mac.
  return (isIOS =
    navigator.platform === "MacIntel" && navigator.maxTouchPoints > 0);
}

const defaultKeyExtractor = (index: number) => index;

export function defaultRangeExtractor(range: Range): number[] {
  const start = Math.max(range.startIndex - range.overscan, 0);
  const end = Math.min(range.endIndex + range.overscan, range.count - 1);
  const indexes = new Array<number>(end - start + 1);
  for (let i = 0; i < indexes.length; i++) indexes[i] = start + i;
  return indexes;
}

// An item's border-box height from its resize entry; without one, the size
// already measured, so a re-render doesn't force a layout read.
function measureItem<
  TScrollElement extends Element,
  TItemElement extends Element,
>(
  element: TItemElement,
  entry: ResizeObserverEntry | undefined,
  instance: Virtualizer<TScrollElement, TItemElement>,
): number {
  const box = entry?.borderBoxSize?.[0];
  if (box) return Math.round(box.blockSize);
  if (!entry) {
    const key = instance.options.getItemKey(instance.indexFromElement(element));
    const cachedSize = instance.itemSizeCache.get(key);
    if (cachedSize !== undefined) return cachedSize;
  }
  return (element as unknown as HTMLElement).offsetHeight;
}

// Item positions live in one typed array (start, size, start, size, ...);
// VirtualItem objects are built only for the indexes someone reads.
function lazyMeasurements(
  count: number,
  flat: Float64Array,
  getItemKey: (index: number) => Key,
): VirtualItem[] {
  const items = new Array<VirtualItem | undefined>(count);
  return new Proxy(items, {
    get(target, prop, receiver) {
      if (typeof prop === "string") {
        const c = prop.charCodeAt(0);
        if (c >= 48 && c <= 57) {
          const i = +prop;
          if (Number.isInteger(i) && i >= 0 && i < count) {
            const start = flat[i * 2];
            const size = flat[i * 2 + 1];
            return (target[i] ??= {
              index: i,
              key: getItemKey(i),
              start,
              size,
              end: start + size,
            });
          }
        }
        if (prop === "length") return count;
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as VirtualItem[];
}

// The last item starting at or before value, or the first item.
function findNearestBinarySearch(
  low: number,
  high: number,
  getValue: (index: number) => number,
  value: number,
): number {
  while (low <= high) {
    const middle = ((low + high) / 2) | 0;
    const current = getValue(middle);
    if (current < value) low = middle + 1;
    else if (current > value) high = middle - 1;
    else return middle;
  }
  return low > 0 ? low - 1 : 0;
}

function calculateRange(
  flat: Float64Array,
  count: number,
  outerSize: number,
  scrollOffset: number,
) {
  const lastIndex = count - 1;
  if (count <= 1) return { startIndex: 0, endIndex: lastIndex };
  const startIndex = findNearestBinarySearch(
    0,
    lastIndex,
    (i) => flat[i * 2],
    scrollOffset,
  );
  let endIndex = startIndex;
  while (
    endIndex < lastIndex &&
    flat[endIndex * 2] + flat[endIndex * 2 + 1] < scrollOffset + outerSize
  ) {
    endIndex++;
  }
  return { startIndex, endIndex };
}

class Virtualizer<
  TScrollElement extends Element,
  TItemElement extends Element,
> {
  options!: Required<VirtualizerOptions<TScrollElement, TItemElement>>;
  scrollElement: TScrollElement | null = null;
  targetWindow: (Window & typeof globalThis) | null = null;
  isScrolling = false;
  scrollOffset: number | null = null;
  range: { startIndex: number; endIndex: number } | null = null;
  measurementsCache: VirtualItem[] = [];
  itemSizeCache = new Map<Key, number>();
  elementsCache = new Map<Key, TItemElement>();
  private unsubs: (void | (() => void))[] = [];
  private scrollState: ScrollState | null = null;
  private flat: Float64Array | null = null;
  private itemSizeCacheVersion = 0;
  // Earliest index resized since the last rebuild of the measurements.
  private pendingMin: number | null = null;
  private viewportSize: number | null = null;
  private iosDeferredAdjustments: { index: number; delta: number }[] = [];
  private iosTouching = false;
  private iosJustTouchEnded = false;
  private iosTouchEndTimerId: number | null = null;
  // Our last scroll write, so the browser's whole-pixel read-back of it isn't
  // taken for a user scroll.
  private intendedScrollOffset: number | null = null;
  private rafId: number | null = null;
  private itemObserver: ResizeObserver | null = null;

  constructor(options: VirtualizerOptions<TScrollElement, TItemElement>) {
    this.setOptions(options);
  }

  setOptions = (options: VirtualizerOptions<TScrollElement, TItemElement>) => {
    const merged: Record<string, unknown> = {
      enabled: true,
      gap: 0,
      getItemKey: defaultKeyExtractor,
      initialOffset: 0,
      measureElement: measureItem,
      onChange: () => {},
      overscan: 1,
      rangeExtractor: defaultRangeExtractor,
      scrollMargin: 0,
    };
    // An option passed as undefined keeps its default.
    for (const [key, value] of Object.entries(options)) {
      if (value !== undefined) merged[key] = value;
    }
    this.options = merged as Required<
      VirtualizerOptions<TScrollElement, TItemElement>
    >;
  };

  private notify(sync: boolean) {
    this.options.onChange(this, sync);
  }

  private maybeNotify = memo(
    () => {
      this.calculateRange();
      return [
        this.isScrolling,
        this.range?.startIndex ?? null,
        this.range?.endIndex ?? null,
      ];
    },
    (isScrolling) => this.notify(isScrolling),
    [false, null, null],
  );

  private getItemObserver() {
    if (!this.itemObserver && this.targetWindow?.ResizeObserver) {
      this.itemObserver = new this.targetWindow.ResizeObserver((entries) => {
        this.resizeEntries(entries);
      });
    }
    return this.itemObserver;
  }

  private cleanup() {
    for (const unsub of this.unsubs) unsub?.();
    this.unsubs = [];
    this.itemObserver?.disconnect();
    this.itemObserver = null;
    if (this.rafId != null && this.targetWindow) {
      this.targetWindow.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.iosDeferredAdjustments = [];
    this.scrollState = null;
    this.scrollElement = null;
    this.targetWindow = null;
  }

  _didMount = () => () => this.cleanup();

  _willUpdate = () => {
    const scrollElement = this.options.enabled
      ? this.options.getScrollElement()
      : null;
    if (this.scrollElement === scrollElement) return;
    this.cleanup();
    if (!scrollElement) {
      this.maybeNotify();
      return;
    }
    this.scrollElement = scrollElement;
    this.targetWindow = scrollElement.ownerDocument.defaultView;
    this.elementsCache.forEach((cached) =>
      this.getItemObserver()?.observe(cached, { box: "border-box" }),
    );
    this.unsubs.push(
      this.observeViewport(scrollElement),
      this.observeScroll(scrollElement),
      this.observeTouch(scrollElement),
    );
    this.writeScrollOffset(this.getScrollOffset(), undefined, "virt:attach");
  };

  private observeViewport(element: TScrollElement) {
    const targetWindow = this.targetWindow;
    if (!targetWindow) return;
    const update = (height: number) => {
      this.viewportSize = Math.round(height);
      this.maybeNotify();
    };
    const offsetHeight = () => (element as unknown as HTMLElement).offsetHeight;
    update(offsetHeight());
    if (!targetWindow.ResizeObserver) return () => {};
    const observer = new targetWindow.ResizeObserver((entries) => {
      const box = entries[0]?.borderBoxSize?.[0];
      update(box ? box.blockSize : offsetHeight());
    });
    observer.observe(element, { box: "border-box" });
    return () => observer.unobserve(element);
  }

  // Scroll events mark the list as scrolling until 150 ms pass without one.
  private observeScroll(element: TScrollElement) {
    const targetWindow = this.targetWindow;
    if (!targetWindow) return;
    let offset = 0;
    let timeoutId: number | undefined;
    const onScroll = () => {
      offset = element.scrollTop;
      targetWindow.clearTimeout(timeoutId);
      timeoutId = targetWindow.setTimeout(
        () => this.onScroll(offset, false),
        IS_SCROLLING_RESET_DELAY_MS,
      );
      this.onScroll(offset, true);
    };
    element.addEventListener("scroll", onScroll, PASSIVE);
    return () => element.removeEventListener("scroll", onScroll);
  }

  private onScroll(offset: number, isScrolling: boolean) {
    if (
      this.intendedScrollOffset !== null &&
      Math.abs(offset - this.intendedScrollOffset) < 1.5
    ) {
      offset = this.intendedScrollOffset;
    }
    this.intendedScrollOffset = null;
    this.scrollOffset = offset;
    this.isScrolling = isScrolling;
    this.flushIosDeferredIfReady();
    if (this.scrollState) this.scheduleScrollReconcile();
    this.maybeNotify();
  }

  // A finger on the screen, and a short window after it lifts (iOS fires no
  // touch events during momentum), also hold back iOS scroll corrections.
  private observeTouch(element: TScrollElement) {
    const clearTouchEndTimer = () => {
      if (this.iosTouchEndTimerId !== null && this.targetWindow != null) {
        this.targetWindow.clearTimeout(this.iosTouchEndTimerId);
        this.iosTouchEndTimerId = null;
      }
    };
    const onTouchStart = () => {
      this.iosTouching = true;
      this.iosJustTouchEnded = false;
      clearTouchEndTimer();
    };
    const onTouchEnd = () => {
      this.iosTouching = false;
      if (!isIOSWebKit() || this.targetWindow == null) return;
      this.iosJustTouchEnded = true;
      this.iosTouchEndTimerId = this.targetWindow.setTimeout(() => {
        this.iosJustTouchEnded = false;
        this.iosTouchEndTimerId = null;
        this.flushIosDeferredIfReady();
      }, IOS_MOMENTUM_GRACE_MS);
    };
    element.addEventListener("touchstart", onTouchStart, PASSIVE);
    element.addEventListener("touchend", onTouchEnd, PASSIVE);
    return () => {
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchend", onTouchEnd);
      clearTouchEndTimer();
    };
  }

  private flushIosDeferredIfReady() {
    if (
      this.iosDeferredAdjustments.length === 0 ||
      this.isScrolling ||
      this.iosTouching ||
      this.iosJustTouchEnded
    ) {
      return;
    }
    // Safari's rubber-band overscroll snaps back over a scroll write, so the
    // next in-bounds scroll event retries.
    const offset = this.getScrollOffset();
    if (offset < 0 || offset > this.getMaxScrollOffset()) return;
    const pending = this.iosDeferredAdjustments;
    this.iosDeferredAdjustments = [];
    if (offset <= 0) return;
    let delta = 0;
    for (const entry of pending) {
      if (entry.index < 0 || entry.index >= this.options.count) continue;
      const itemEnd =
        this.flat !== null
          ? this.flat[entry.index * 2] + this.flat[entry.index * 2 + 1]
          : this.measurementsCache[entry.index]?.end;
      if (itemEnd !== undefined && itemEnd <= offset) {
        delta += entry.delta;
      }
    }
    if (delta === 0) return;
    this.applyScrollOffsetAfterLayout(
      offset,
      delta,
      `virt:iosFlush(${delta > 0 ? "+" : ""}${Math.round(delta)})`,
    );
  }

  private scheduleScrollReconcile() {
    if (!this.targetWindow) {
      this.iosDeferredAdjustments = [];
    this.scrollState = null;
      return;
    }
    if (this.rafId != null) return;
    this.rafId = this.targetWindow.requestAnimationFrame(() => {
      this.rafId = null;
      this.reconcileScroll();
    });
  }

  // Each frame, follows a scrollToIndex target that items measured on the
  // way moved, until one frame lands on it (or 5 seconds pass).
  private reconcileScroll() {
    const state = this.scrollState;
    if (!state || !this.scrollElement) return;
    if (this.now() - state.startedAt > MAX_RECONCILE_MS) {
      this.iosDeferredAdjustments = [];
    this.scrollState = null;
      return;
    }
    const targetOffset =
      (state.index != null
        ? this.getOffsetForIndex(state.index, state.align)?.[0]
        : undefined) ?? state.lastTargetOffset;
    const targetChanged = targetOffset !== state.lastTargetOffset;
    if (
      !targetChanged &&
      Math.abs(targetOffset - this.getScrollOffset()) < 1.01
    ) {
      // Settled within a pixel: land exactly on the target.
      if (this.getScrollOffset() !== targetOffset) {
        this.writeScrollOffset(targetOffset, "auto", "virt:reconcile");
      }
      this.iosDeferredAdjustments = [];
    this.scrollState = null;
      return;
    }
    if (targetChanged) {
      state.lastTargetOffset = targetOffset;
      this.writeScrollOffset(targetOffset, "auto", "virt:reconcile");
    }
    this.scheduleScrollReconcile();
  }

  private now() {
    return this.targetWindow?.performance?.now?.() ?? Date.now();
  }

  private getViewportSize() {
    if (!this.options.enabled) {
      this.viewportSize = null;
      return 0;
    }
    return (this.viewportSize ??= 0);
  }

  private getScrollOffset() {
    if (!this.options.enabled) {
      this.scrollOffset = null;
      return 0;
    }
    const { initialOffset } = this.options;
    return (this.scrollOffset ??=
      typeof initialOffset === "function" ? initialOffset() : initialOffset);
  }

  private getMeasurementOptions = memo(
    () => [
      this.options.count,
      this.options.scrollMargin,
      this.options.getItemKey,
      this.options.enabled,
    ],
    (count, scrollMargin, getItemKey, enabled) => {
      this.pendingMin = null;
      return { count, scrollMargin, getItemKey, enabled };
    },
  );

  // Rebuilds positions from the earliest resized item on.
  private getMeasurements = memo(
    () => [this.getMeasurementOptions(), this.itemSizeCacheVersion],
    ({ count, scrollMargin, getItemKey, enabled }): VirtualItem[] => {
      if (!enabled) {
        this.measurementsCache = [];
        this.itemSizeCache.clear();
        return [];
      }
      const min = this.pendingMin ?? 0;
      this.pendingMin = null;
      const { gap } = this.options;
      let flat = this.flat;
      if (!flat || flat.length < count * 2) {
        const next = new Float64Array(count * 2);
        if (flat && min > 0) next.set(flat.subarray(0, min * 2));
        this.flat = flat = next;
      }
      let start =
        min === 0
          ? scrollMargin
          : flat[(min - 1) * 2] + flat[(min - 1) * 2 + 1] + gap;
      for (let i = min; i < count; i++) {
        const size =
          this.itemSizeCache.get(getItemKey(i)) ?? this.options.estimateSize(i);
        flat[i * 2] = start;
        flat[i * 2 + 1] = size;
        start += size + gap;
      }
      return (this.measurementsCache = lazyMeasurements(
        count,
        flat,
        getItemKey,
      ));
    },
  );

  private calculateRange = memo(
    () => [
      this.getMeasurements(),
      this.getViewportSize(),
      this.getScrollOffset(),
    ],
    (measurements, outerSize, scrollOffset) =>
      (this.range =
        measurements.length > 0 && outerSize > 0 && this.flat
          ? calculateRange(
              this.flat,
              measurements.length,
              outerSize,
              scrollOffset,
            )
          : null),
  );

  private getVirtualIndexes = memo(
    () => {
      const range = this.calculateRange();
      const startIndex = range?.startIndex ?? null;
      const endIndex = range?.endIndex ?? null;
      // This render already shows the new range, so no extra notify for it.
      this.maybeNotify.updateDeps([this.isScrolling, startIndex, endIndex]);
      return [
        this.options.rangeExtractor,
        this.options.overscan,
        this.options.count,
        startIndex,
        endIndex,
      ];
    },
    (rangeExtractor, overscan, count, startIndex, endIndex) =>
      startIndex === null || endIndex === null
        ? []
        : rangeExtractor({ startIndex, endIndex, overscan, count }),
  );

  getVirtualItems = memo(
    () => [this.getVirtualIndexes(), this.getMeasurements()],
    (indexes, measurements) => indexes.map((index) => measurements[index]!),
  );

  indexFromElement(node: TItemElement) {
    const index = node.getAttribute("data-index");
    if (!index) {
      console.warn(
        "Missing attribute name 'data-index={index}' on measured element.",
      );
      return -1;
    }
    return parseInt(index, 10);
  }

  // The ref callback for item elements.
  measureElement = (node: TItemElement | null) => {
    if (!node) {
      this.elementsCache.forEach((cached, key) => {
        if (!cached.isConnected) {
          this.getItemObserver()?.unobserve(cached);
          this.elementsCache.delete(key);
        }
      });
      return;
    }
    const index = this.indexFromElement(node);
    const key = this.options.getItemKey(index);
    const prevNode = this.elementsCache.get(key);
    if (prevNode !== node) {
      if (prevNode) this.getItemObserver()?.unobserve(prevNode);
      this.getItemObserver()?.observe(node, { box: "border-box" });
      this.elementsCache.set(key, node);
    }
    // While the user scrolls, the resize observer measures asynchronously.
    // Idle or during scrollToIndex, measure now so the target is current.
    if (!this.isScrolling || this.scrollState) {
      this.resizeItem(
        index,
        this.options.measureElement(node, undefined, this),
        node,
      );
    }
  };

  private getLiveScrollOffset() {
    if (this.intendedScrollOffset !== null || !this.scrollElement) {
      return this.getScrollOffset();
    }
    return this.scrollElement.scrollTop;
  }

  private describeNodeKind(node: Element | undefined): string {
    const kind = node?.getAttribute("data-timeline-row-kind");
    if (!kind) return "";
    return `:${kind}${node?.querySelector("img") ? "+img" : ""}`;
  }

  private recordItemResize(
    index: number,
    size: number,
    scrollTop: number,
  ): { delta: number; shouldAdjust: boolean; straddles: boolean } | null {
    if (index < 0 || index >= this.options.count) return null;
    let key: Key;
    let itemStart: number;
    let cachedSize: number;
    if (this.flat !== null) {
      key = this.options.getItemKey(index);
      itemStart = this.flat[index * 2];
      cachedSize = this.flat[index * 2 + 1];
    } else {
      const item = this.measurementsCache[index];
      if (!item) return null;
      ({ key, start: itemStart, size: cachedSize } = item);
    }
    const prevSize = this.itemSizeCache.get(key) ?? cachedSize;
    const delta = size - prevSize;
    if (delta === 0) return null;
    // Only adjust scroll for items strictly above the viewport (old bottom <=
    // scrollTop). Straddling items can grow below the top edge, so shifting
    // scrollTop for them shoves on-screen content downward.
    const itemEnd = itemStart + prevSize;
    const shouldAdjust = itemEnd <= scrollTop;
    const straddles = itemStart < scrollTop && itemEnd > scrollTop;
    if (this.pendingMin === null || index < this.pendingMin) {
      this.pendingMin = index;
    }
    this.itemSizeCache.set(key, size);
    this.itemSizeCacheVersion++;
    return { delta, shouldAdjust, straddles };
  }

  private applyScrollOffsetAfterLayout(
    baseOffset: number,
    delta: number,
    reason: string,
  ) {
    let nextOffset = Math.max(0, baseOffset + delta);
    // Update scrollOffset and DOM geometry before writing scrollTop so the
    // browser never clamps against the old container height; then reconcile if
    // the updated total height is still smaller than nextOffset.
    this.scrollOffset = nextOffset;
    this.notify(false);
    if (this.scrollElement && this.scrollElement.scrollHeight > 0) {
      const clampedOffset = Math.min(
        nextOffset,
        Math.max(0, this.getMaxScrollOffset()),
      );
      if (clampedOffset !== nextOffset) {
        nextOffset = clampedOffset;
        this.scrollOffset = nextOffset;
        this.notify(false);
      }
    }
    this.writeScrollOffset(nextOffset, undefined, reason);
  }

  private commitResizes(
    baseOffset: number,
    adjusted: { index: number; delta: number }[],
    reason: string,
  ) {
    let totalDelta = 0;
    for (const entry of adjusted) totalDelta += entry.delta;
    if (totalDelta !== 0) {
      if (
        isIOSWebKit() &&
        (this.isScrolling || this.iosTouching || this.iosJustTouchEnded)
      ) {
        this.iosDeferredAdjustments.push(...adjusted);
      } else {
        this.applyScrollOffsetAfterLayout(baseOffset, totalDelta, reason);
        return;
      }
    }
    this.notify(false);
  }

  private resizeEntries(entries: ResizeObserverEntry[]) {
    const baseOffset = this.getLiveScrollOffset();
    let changed = false;
    const adjusted: { index: number; delta: number }[] = [];
    let lastAdjustedNode: TItemElement | undefined;
    for (const entry of entries) {
      const node = entry.target as TItemElement;
      const index = this.indexFromElement(node);
      if (!node.isConnected) {
        this.getItemObserver()?.unobserve(node);
        // By node, not index: the index may be stale once items go.
        for (const [key, cached] of this.elementsCache) {
          if (cached === node) {
            this.elementsCache.delete(key);
            break;
          }
        }
        continue;
      }
      const result = this.recordItemResize(
        index,
        this.options.measureElement(node, entry, this),
        baseOffset,
      );
      if (!result) continue;
      changed = true;
      if (result.shouldAdjust) {
        adjusted.push({ index, delta: result.delta });
        lastAdjustedNode = node;
      } else if (result.straddles && Math.abs(result.delta) >= 40) {
        noteScrollWrite(
          this.scrollElement,
          `virt:straddle#${index}${this.describeNodeKind(node)}(${result.delta > 0 ? "+" : ""}${Math.round(result.delta)})`,
          baseOffset,
        );
      }
    }
    if (!changed) return;
    let totalDelta = 0;
    for (const entry of adjusted) totalDelta += entry.delta;
    const last = adjusted[adjusted.length - 1];
    const kind = this.describeNodeKind(lastAdjustedNode);
    const tag =
      adjusted.length === 1
        ? `#${last!.index}${kind}`
        : `x${adjusted.length}#${last?.index ?? -1}${kind}`;
    this.commitResizes(
      baseOffset,
      adjusted,
      `virt:resize${tag}(${totalDelta > 0 ? "+" : ""}${Math.round(totalDelta)})`,
    );
  }

  private resizeItem(index: number, size: number, node?: TItemElement) {
    const baseOffset = this.getLiveScrollOffset();
    const result = this.recordItemResize(index, size, baseOffset);
    if (!result) return;
    const kind = this.describeNodeKind(node);
    this.commitResizes(
      baseOffset,
      result.shouldAdjust ? [{ index, delta: result.delta }] : [],
      `virt:resize#${index}${kind}(${result.delta > 0 ? "+" : ""}${Math.round(result.delta)})`,
    );
  }

  private getMaxScrollOffset() {
    const element = this.scrollElement;
    return element ? element.scrollHeight - element.clientHeight : 0;
  }

  private getOffsetForAlignment(toOffset: number, align: Align, itemSize = 0) {
    if (!this.scrollElement) return 0;
    const size = this.getViewportSize();
    const scrollOffset = this.getScrollOffset();
    if (align === "auto") {
      align = toOffset >= scrollOffset + size ? "end" : "start";
    }
    if (align === "center") toOffset += (itemSize - size) / 2;
    else if (align === "end") toOffset -= size;
    return Math.max(Math.min(this.getMaxScrollOffset(), toOffset), 0);
  }

  private getOffsetForIndex(
    index: number,
    align: Align = "auto",
  ): [number, Align] | undefined {
    index = Math.max(0, Math.min(index, this.options.count - 1));
    const size = this.getViewportSize();
    const scrollOffset = this.getScrollOffset();
    const item = this.measurementsCache[index];
    if (!item) return undefined;
    if (align === "auto") {
      if (item.end >= scrollOffset + size) align = "end";
      else if (item.start <= scrollOffset) align = "start";
      else return [scrollOffset, align];
    }
    // The last item ends at the browser's real maximum, past borders and
    // padding the measurements leave out.
    if (align === "end" && index === this.options.count - 1) {
      return [this.getMaxScrollOffset(), align];
    }
    const toOffset = align === "end" ? item.end : item.start;
    return [this.getOffsetForAlignment(toOffset, align, item.size), align];
  }

  scrollToOffset = (
    toOffset: number,
    { align = "start" }: { align?: Align } = {},
  ) => {
    const offset = this.getOffsetForAlignment(toOffset, align);
    this.scrollState = {
      index: null,
      align,
      startedAt: this.now(),
      lastTargetOffset: offset,
    };
    this.writeScrollOffset(offset, "auto", "virt:scrollTo");
    this.scheduleScrollReconcile();
  };

  scrollToIndex = (
    index: number,
    { align = "auto" }: { align?: Align } = {},
  ) => {
    index = Math.max(0, Math.min(index, this.options.count - 1));
    const target = this.getOffsetForIndex(index, align);
    if (!target) return;
    const [offset, resolvedAlign] = target;
    this.scrollState = {
      index,
      align: resolvedAlign,
      startedAt: this.now(),
      lastTargetOffset: offset,
    };
    this.writeScrollOffset(offset, "auto", "virt:scrollTo");
    this.scheduleScrollReconcile();
  };

  getTotalSize = () => {
    const last = this.getMeasurements().length - 1;
    const end =
      last < 0 || !this.flat
        ? 0
        : this.flat[last * 2] + this.flat[last * 2 + 1];
    return Math.max(end - this.options.scrollMargin, 0);
  };

  private writeScrollOffset(
    offset: number,
    behavior?: ScrollBehavior,
    reason = "virt:write",
  ) {
    this.intendedScrollOffset = offset;
    noteScrollWrite(this.scrollElement, reason, offset);
    this.scrollElement?.scrollTo?.({ top: offset, behavior });
  }
}

type ReactVirtualizer<
  TScrollElement extends Element,
  TItemElement extends Element,
> = Virtualizer<TScrollElement, TItemElement> & {
  // Ref for the inner size container, whose height directDomUpdates writes.
  containerRef: (node: HTMLElement | null) => void;
};

const useIsomorphicLayoutEffect =
  typeof document !== "undefined" ? useLayoutEffect : useEffect;

// Returns one mutable Virtualizer for the component's lifetime. The React
// Compiler would cache rows read from it and show them stale, so a component
// calling this must opt out with "use no memo" (it only knows to skip callers
// of the npm package).
export function useVirtualizer<
  TScrollElement extends Element,
  TItemElement extends Element,
>({
  useFlushSync = true,
  directDomUpdates = false,
  directDomUpdatesMode = "transform",
  ...options
}: Omit<VirtualizerOptions<TScrollElement, TItemElement>, "onChange"> & {
  useFlushSync?: boolean;
  // Scroll-only updates write item positions and the container's height to
  // the DOM, re-rendering only when the visible range or isScrolling changes.
  // Items must be position: absolute, without a top (or, for "transform", a
  // transform) of their own, and the container takes containerRef without a
  // height. Set once at mount.
  directDomUpdates?: boolean;
  directDomUpdatesMode?: "position" | "transform";
}): ReactVirtualizer<TScrollElement, TItemElement> {
  const rerender = useReducer((x: number) => x + 1, 0)[1];
  const directRef = useRef({
    enabled: directDomUpdates,
    mode: directDomUpdatesMode,
    container: null as HTMLElement | null,
    lastSize: null as number | null,
    // Keyed by element, so a remounted node for the same key gets its style.
    lastPositions: new WeakMap<HTMLElement, number>(),
    prevRange: null as {
      startIndex: number;
      endIndex: number;
      isScrolling: boolean;
    } | null,
  });
  directRef.current.enabled = directDomUpdates;
  directRef.current.mode = directDomUpdatesMode;

  const applyDirectStyles = (
    instance: Virtualizer<TScrollElement, TItemElement>,
  ) => {
    const state = directRef.current;
    if (!state.enabled || !state.container) return;
    const totalSize = instance.getTotalSize();
    if (totalSize !== state.lastSize) {
      state.lastSize = totalSize;
      state.container.style.height = `${totalSize}px`;
    }
    const { scrollMargin } = instance.options;
    for (const item of instance.getVirtualItems()) {
      const top = item.start - scrollMargin;
      const element = instance.elementsCache.get(item.key) as
        | HTMLElement
        | undefined;
      if (!element || state.lastPositions.get(element) === top) continue;
      state.lastPositions.set(element, top);
      if (state.mode === "transform") {
        element.style.transform = `translate3d(0, ${top}px, 0)`;
      } else {
        element.style.top = `${top}px`;
      }
    }
  };

  const resolvedOptions: VirtualizerOptions<TScrollElement, TItemElement> = {
    ...options,
    onChange: (instance, sync) => {
      const state = directRef.current;
      if (state.enabled) {
        applyDirectStyles(instance);
        const { range, isScrolling } = instance;
        const prev = state.prevRange;
        if (
          prev &&
          prev.isScrolling === isScrolling &&
          prev.startIndex === range?.startIndex &&
          prev.endIndex === range?.endIndex
        ) {
          return;
        }
        state.prevRange = range
          ? {
              startIndex: range.startIndex,
              endIndex: range.endIndex,
              isScrolling,
            }
          : null;
      }
      if (useFlushSync && sync) flushSync(rerender);
      else rerender();
    },
  };

  const [instance] = useState(() => {
    const virtualizer = new Virtualizer<TScrollElement, TItemElement>(
      resolvedOptions,
    );
    return Object.assign(virtualizer, {
      containerRef: (node: HTMLElement | null) => {
        const state = directRef.current;
        state.container = node;
        state.lastSize = null;
        if (node && state.enabled) {
          state.lastSize = virtualizer.getTotalSize();
          node.style.height = `${state.lastSize}px`;
        }
      },
    });
  });

  instance.setOptions(resolvedOptions);

  useIsomorphicLayoutEffect(() => instance._didMount(), [instance]);
  useIsomorphicLayoutEffect(() => instance._willUpdate());
  // Items mounted in this commit are in elementsCache now: place them before
  // paint, not at the top until the next change.
  useIsomorphicLayoutEffect(() => applyDirectStyles(instance));

  return instance;
}
