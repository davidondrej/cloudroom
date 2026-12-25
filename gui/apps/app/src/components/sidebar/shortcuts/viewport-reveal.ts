import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import { countVisibleSidebarBlanks, recordSidebarReveal } from "@/lib/perf";
import {
  SIDEBAR_WINDOWED_NAV_ATTRIBUTE,
  THREAD_SHORTCUT_TARGET_SELECTOR,
} from "./dom-targets";

const DEFAULT_RETRY_FRAMES = 30;
const STICKY_SETTLE_PASSES = 10;
const PIXEL_EPSILON = 0.5;
const SCROLLER_SELECTOR = '[data-sidebar="content"]';
const STICKY_TIER_SELECTOR = "[data-sidebar-sticky-tier]";

function scheduleFrameLoop(
  maxRetries: number,
  step: (framesAttempted: number) => "done" | "retry",
  onExhausted?: () => void,
): () => void {
  let active = true;
  let pendingRaf: number | null = null;
  let attempts = 0;

  const run = (remaining: number) => {
    if (!active) return;
    attempts += 1;
    if (step(attempts) === "done") {
      return;
    }
    if (remaining > 0) {
      pendingRaf = requestAnimationFrame(() => {
        pendingRaf = null;
        run(remaining - 1);
      });
      return;
    }
    onExhausted?.();
  };

  run(maxRetries);

  return () => {
    active = false;
    if (pendingRaf !== null) {
      cancelAnimationFrame(pendingRaf);
      pendingRaf = null;
    }
  };
}

function boundScrollOffset(scroller: HTMLElement, desired: number): number {
  const upperBound = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  return Math.max(0, Math.min(upperBound, desired));
}

function readTierShieldHeight(tier: Element): number {
  const height = parseFloat(getComputedStyle(tier, "::after").height);
  return Number.isFinite(height) ? height : 0;
}

function measureStickyOverlap(root: HTMLElement, row: HTMLElement): number {
  const rowBox = row.getBoundingClientRect();
  let occludedUntil = rowBox.top;

  for (const tier of root.querySelectorAll(STICKY_TIER_SELECTOR)) {
    if (tier.contains(row)) continue;
    const tierBox = tier.getBoundingClientRect();
    const effectiveBottom = tierBox.bottom + readTierShieldHeight(tier);
    if (tierBox.top >= rowBox.bottom || effectiveBottom <= rowBox.top) {
      continue;
    }
    if (effectiveBottom > occludedUntil) {
      occludedUntil = effectiveBottom;
    }
  }

  return occludedUntil - rowBox.top;
}

function measurePinnedStickyFloor(
  root: HTMLElement,
  scroller: HTMLElement,
  row: HTMLElement,
): number {
  const scrollerBox = scroller.getBoundingClientRect();
  let unobstructedTop = scrollerBox.top;

  for (const tier of root.querySelectorAll(STICKY_TIER_SELECTOR)) {
    if (tier.contains(row)) continue;
    const tierBox = tier.getBoundingClientRect();
    if (tierBox.height <= 0) continue;
    const declaredStickyTop = parseFloat(getComputedStyle(tier).top);
    if (
      !Number.isFinite(declaredStickyTop) ||
      tierBox.top - scrollerBox.top > declaredStickyTop + 1
    ) {
      continue;
    }
    const effectiveBottom = tierBox.bottom + readTierShieldHeight(tier);
    if (
      effectiveBottom > unobstructedTop &&
      effectiveBottom < scrollerBox.bottom
    ) {
      unobstructedTop = effectiveBottom;
    }
  }

  return unobstructedTop;
}

function clearStickyOverlap(root: HTMLElement, row: HTMLElement): void {
  const scroller = row.closest<HTMLElement>(SCROLLER_SELECTOR);
  if (!scroller) return;

  for (let pass = 0; pass < STICKY_SETTLE_PASSES; pass += 1) {
    const overlap = measureStickyOverlap(root, row);
    if (overlap <= PIXEL_EPSILON) return;
    const before = scroller.scrollTop;
    const after = boundScrollOffset(scroller, before - overlap);
    scroller.scrollTop = after;
    if (after === before) return;
  }
}

function alignCenterWithinBand(
  scroller: HTMLElement,
  target: HTMLElement,
  bandTop: number,
  bandBottom: number,
): void {
  const box = target.getBoundingClientRect();
  const targetMid = box.top + box.height / 2;
  const bandMid = (bandTop + bandBottom) / 2;
  const shift = targetMid - bandMid;
  if (Math.abs(shift) <= PIXEL_EPSILON) return;
  scroller.scrollTop = boundScrollOffset(scroller, scroller.scrollTop + shift);
}

type RowVisibility = "visible" | "partial" | "hidden";

function inspectRowVisibility(
  root: HTMLElement,
  scroller: HTMLElement,
  row: HTMLElement,
): RowVisibility {
  const scrollerBox = scroller.getBoundingClientRect();
  const rowBox = row.getBoundingClientRect();
  const overlap = measureStickyOverlap(root, row);

  const visibleTop = Math.max(scrollerBox.top, rowBox.top + overlap);
  const visibleBottom = Math.min(scrollerBox.bottom, rowBox.bottom);
  if (visibleBottom - visibleTop <= PIXEL_EPSILON) {
    return "hidden";
  }

  const fitsVertically =
    rowBox.top >= scrollerBox.top - PIXEL_EPSILON &&
    rowBox.bottom <= scrollerBox.bottom + PIXEL_EPSILON;
  if (fitsVertically && overlap <= PIXEL_EPSILON) {
    return "visible";
  }
  return "partial";
}

function nudgeClippedRow(
  root: HTMLElement,
  scroller: HTMLElement,
  row: HTMLElement,
): void {
  const scrollerBox = scroller.getBoundingClientRect();
  const rowBox = row.getBoundingClientRect();

  if (rowBox.bottom > scrollerBox.bottom + PIXEL_EPSILON) {
    scroller.scrollTop = boundScrollOffset(
      scroller,
      scroller.scrollTop + (rowBox.bottom - scrollerBox.bottom),
    );
  } else if (rowBox.top < scrollerBox.top - PIXEL_EPSILON) {
    scroller.scrollTop = boundScrollOffset(
      scroller,
      scroller.scrollTop - (scrollerBox.top - rowBox.top),
    );
  }

  clearStickyOverlap(root, row);
}

function positionRevealedRow(
  root: HTMLElement,
  row: HTMLElement,
  alwaysCenter: boolean,
): void {
  const scroller = row.closest<HTMLElement>(SCROLLER_SELECTOR);
  if (!scroller) {
    row.scrollIntoView({ block: "center" });
    return;
  }
  if (scroller.clientHeight <= 0) {
    return;
  }

  if (!alwaysCenter) {
    const state = inspectRowVisibility(root, scroller, row);
    if (state === "visible") return;
    if (state === "partial") {
      nudgeClippedRow(root, scroller, row);
      return;
    }
  }

  const scrollerBox = scroller.getBoundingClientRect();
  alignCenterWithinBand(scroller, row, scrollerBox.top, scrollerBox.bottom);

  // Refine once after scrolling so sticky headers pinned at the target position
  // define the real unobstructed top edge.
  const stickyFloor = measurePinnedStickyFloor(root, scroller, row);
  if (stickyFloor > scrollerBox.top + PIXEL_EPSILON) {
    alignCenterWithinBand(scroller, row, stickyFloor, scrollerBox.bottom);
  }

  clearStickyOverlap(root, row);
}

function findMountedThreadAnchor(
  root: HTMLElement,
  threadId: string,
): HTMLAnchorElement | null {
  const candidates = root.querySelectorAll<HTMLAnchorElement>(
    THREAD_SHORTCUT_TARGET_SELECTOR,
  );
  for (const anchor of candidates) {
    if (anchor.dataset.sidebarThreadId === threadId) {
      return anchor;
    }
  }
  return null;
}

function findWindowedPlaceholder(
  root: HTMLElement,
  threadId: string,
): HTMLElement | null {
  const prefix = `${threadId}:`;
  const placeholders = root.querySelectorAll<HTMLElement>(
    `[${SIDEBAR_WINDOWED_NAV_ATTRIBUTE}]`,
  );
  for (const node of placeholders) {
    const raw = node.getAttribute(SIDEBAR_WINDOWED_NAV_ATTRIBUTE);
    if (raw && raw.split(" ").some((entry) => entry.startsWith(prefix))) {
      return node;
    }
  }
  return null;
}

export function locateSidebarProjectSection(
  root: HTMLElement,
  projectId: string,
): HTMLElement | null {
  if (projectId === PERSONAL_PROJECT_ID) {
    return root.querySelector<HTMLElement>(
      '[data-sidebar-section-id="threads"]',
    );
  }
  const items = root.querySelectorAll<HTMLElement>(
    "[data-sidebar-sticky-project-item][data-sidebar-project-id]",
  );
  for (const item of items) {
    if (item.dataset.sidebarProjectId === projectId) {
      return item;
    }
  }
  return null;
}

function alignProjectSectionTop(section: HTMLElement): void {
  section.scrollIntoView({ block: "start" });
  const scroller = section.closest<HTMLElement>(SCROLLER_SELECTOR);
  const stickyStack = section.closest<HTMLElement>(
    "[data-sidebar-sticky-stack]",
  );
  if (!scroller || !stickyStack) return;

  const stackPaddingTop =
    parseFloat(getComputedStyle(stickyStack).paddingTop) || 0;
  // A plugin row (the Director) pins above the labels and covers the top.
  const pinnedTopSlotHeight =
    stickyStack.querySelector<HTMLElement>("[data-sidebar-top-slot]")
      ?.offsetHeight ?? 0;

  const desiredTop =
    scroller.getBoundingClientRect().top +
    stackPaddingTop +
    pinnedTopSlotHeight;
  const coveredAmount = desiredTop - section.getBoundingClientRect().top;
  if (coveredAmount > PIXEL_EPSILON) {
    scroller.scrollTop = Math.max(0, scroller.scrollTop - coveredAmount);
  }
}

export function revealSidebarThread(
  root: HTMLElement | null,
  threadId: string,
  framesLeft = DEFAULT_RETRY_FRAMES,
): () => void {
  if (!root) return () => {};

  const startedAt = performance.now();
  let scrolledPlaceholder = false;
  let lastAttemptCount = 0;

  const emitMetric = (scroller: HTMLElement | null) => {
    recordSidebarReveal({
      threadId,
      ms: performance.now() - startedAt,
      hitPlaceholder: scrolledPlaceholder,
      blankNeighbors: scroller ? countVisibleSidebarBlanks(scroller) : 0,
      frames: lastAttemptCount,
    });
  };

  return scheduleFrameLoop(
    framesLeft,
    (attempts) => {
      lastAttemptCount = attempts;
      const mountedRow = findMountedThreadAnchor(root, threadId);
      if (mountedRow) {
        positionRevealedRow(root, mountedRow, scrolledPlaceholder);
        emitMetric(mountedRow.closest<HTMLElement>(SCROLLER_SELECTOR));
        return "done";
      }

      if (!scrolledPlaceholder) {
        const placeholder = findWindowedPlaceholder(root, threadId);
        if (placeholder) {
          const scroller = placeholder.closest<HTMLElement>(SCROLLER_SELECTOR);
          if (!scroller) {
            placeholder.scrollIntoView({ block: "center" });
          } else if (scroller.clientHeight > 0) {
            const box = scroller.getBoundingClientRect();
            alignCenterWithinBand(scroller, placeholder, box.top, box.bottom);
          }
          scrolledPlaceholder = true;
        }
      }

      return "retry";
    },
    () => {
      if (scrolledPlaceholder) {
        emitMetric(root.querySelector<HTMLElement>(SCROLLER_SELECTOR));
      }
    },
  );
}

export function revealSidebarProject(
  root: HTMLElement | null,
  projectId: string,
  onDone?: () => void,
  framesLeft = DEFAULT_RETRY_FRAMES,
): () => void {
  if (!root) {
    onDone?.();
    return () => {};
  }

  return scheduleFrameLoop(
    framesLeft,
    () => {
      const section = locateSidebarProjectSection(root, projectId);
      if (!section) {
        return "retry";
      }
      alignProjectSectionTop(section);
      onDone?.();
      return "done";
    },
    () => {
      onDone?.();
    },
  );
}
