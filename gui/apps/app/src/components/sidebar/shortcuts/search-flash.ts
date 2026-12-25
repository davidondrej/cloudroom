import { THREAD_SHORTCUT_TARGET_SELECTOR } from "./dom-targets";
import { locateSidebarProjectSection } from "./viewport-reveal";

const FLASH_DATA_ATTR = "data-sidebar-search-flash";
const FLASH_ANIMATION_PREFIX = "sidebar-search-flash";
// About 5 seconds of frames: a thread can open well after the palette closes.
const DEFAULT_FLASH_RETRY_FRAMES = 300;

type SearchFlashTarget = { projectId: string } | { threadId: string };

let activeSearchFlashRaf: number | null = null;

function resolveFlashElements(target: SearchFlashTarget): HTMLElement[] {
  if ("threadId" in target) {
    const rows: HTMLElement[] = [];
    const anchors = document.querySelectorAll<HTMLElement>(
      THREAD_SHORTCUT_TARGET_SELECTOR,
    );
    // Wait until the row is the open thread, so a slow navigation can't play the sweep before the row settles.
    for (const anchor of anchors) {
      if (
        anchor.dataset.sidebarThreadId !== target.threadId ||
        anchor.getAttribute("aria-current") !== "page"
      ) {
        continue;
      }
      const row = anchor.closest<HTMLElement>('[class~="group/thread-row"]');
      if (row) {
        rows.push(row);
      }
    }
    return rows;
  }

  const section = locateSidebarProjectSection(
    document.documentElement,
    target.projectId,
  );
  if (!section) {
    return [];
  }
  // Personal's "threads" section is itself the sticky group.
  if (section.matches("[data-sidebar-sticky-group]")) {
    return [section];
  }
  const stickyGroup = section.querySelector<HTMLElement>(
    "[data-sidebar-sticky-group]",
  );
  return [stickyGroup ?? section];
}

function hasRunningFlashAnimation(element: HTMLElement): boolean {
  const animations = element.getAnimations?.() ?? [];
  return animations.some(
    (anim) =>
      "animationName" in anim &&
      String(anim.animationName).startsWith(FLASH_ANIMATION_PREFIX) &&
      anim.playState === "running",
  );
}

function triggerSweepOnElement(element: HTMLElement): void {
  element.removeAttribute(FLASH_DATA_ATTR);
  // Force style flush so repeated searches restart the CSS keyframe animation.
  void element.offsetWidth;
  element.setAttribute(FLASH_DATA_ATTR, "");

  // Also clear on cancel (say the sidebar hides mid-flash), so the sweep can't replay later. A restart queues a cancel
  // for the old sweep, so skip a cancel while a sweep still runs. Ignore other row animations.
  const handleFinish = (event: AnimationEvent) => {
    if (event.target !== element) return;
    if (!event.animationName.startsWith(FLASH_ANIMATION_PREFIX)) return;
    if (event.type === "animationcancel" && hasRunningFlashAnimation(element)) {
      return;
    }
    element.removeAttribute(FLASH_DATA_ATTR);
    element.removeEventListener("animationend", handleFinish);
    element.removeEventListener("animationcancel", handleFinish);
  };

  element.addEventListener("animationend", handleFinish);
  element.addEventListener("animationcancel", handleFinish);
}

/**
 * Visual only: a short blue sweep on the sidebar row a Cmd+K result opened,
 * so the eye finds it (2026-12-06, design C). The CSS lives in theme.css.
 */
export function flashSidebarSearchResult(
  target: SearchFlashTarget,
  framesLeft = DEFAULT_FLASH_RETRY_FRAMES,
): void {
  // A newer search replaces any earlier one still waiting for its row.
  if (activeSearchFlashRaf !== null) {
    cancelAnimationFrame(activeSearchFlashRaf);
    activeSearchFlashRaf = null;
  }

  const targets = resolveFlashElements(target);
  if (targets.length === 0) {
    if (framesLeft > 0) {
      activeSearchFlashRaf = requestAnimationFrame(() => {
        activeSearchFlashRaf = null;
        flashSidebarSearchResult(target, framesLeft - 1);
      });
    }
    return;
  }

  for (const element of targets) {
    triggerSweepOnElement(element);
  }
}
