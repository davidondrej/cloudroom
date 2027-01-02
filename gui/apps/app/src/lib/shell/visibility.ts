import { useSyncExternalStore } from "react";
import type { RoomDesktopWindowState } from "@cloudroom/desktop-contract";
import { getRoomDesktopInfo } from "@/lib/room-desktop";

const listeners = new Set<() => void>();
let revision = 0;
let isWindowFocused = false;
let isWatchingWindow = false;
/** While the talk bar works in this window: what it was before. */
let wasVisible: boolean | null = null;
let stopWatchingBorrowed: (() => void) | undefined;

function emit(): void {
  revision += 1;
  for (const listener of [...listeners]) listener();
}

/** The talk bar records in this window, so even a hidden one says "visible". Until it's done, nothing here believes that. */
export function setWindowBorrowed(isBorrowed: boolean): void {
  if (isBorrowed) {
    if (wasVisible !== null) return;
    wasVisible = isDocumentVisible();
    // Minimized meanwhile, the page itself doesn't hear of it.
    stopWatchingBorrowed = getRoomDesktopInfo()?.onWindowStateChange?.((state) => {
      if (state.isHidden !== true || wasVisible !== true) return;
      wasVisible = false;
      emit();
    });
  } else if (wasVisible !== null) {
    const before = wasVisible;
    wasVisible = null;
    stopWatchingBorrowed?.();
    if (before !== isDocumentVisible()) emit();
  }
}

export function isDocumentVisible(): boolean {
  return (
    wasVisible ??
    (typeof document === "undefined" || document.visibilityState === "visible")
  );
}

function onVisibilityChange(): void {
  if (wasVisible === null) emit();
}

function onFocus(): void {
  if (wasVisible !== null) wasVisible = true;
  emit();
}

/**
 * Visible, and on Windows also focused. The Windows app turns off Chromium's
 * occlusion tracking (#1944), so a fully covered window still says "visible".
 */
export function isDocumentAttended(): boolean {
  if (!isDocumentVisible()) return false;
  const desktop = getRoomDesktopInfo();
  if (desktop?.platform !== "windows") return true;
  if (!isWatchingWindow) {
    isWatchingWindow = true;
    const update = (state: RoomDesktopWindowState) => {
      isWindowFocused = state.isFocused === true;
      emit();
    };
    desktop.onWindowStateChange?.(update);
    void desktop.getWindowState?.().then(update);
  }
  // Native focus too: the page loses its own to the built-in browser.
  return isWindowFocused || document.hasFocus();
}

export function subscribeToDocumentVisibility(
  listener: () => void,
): () => void {
  if (typeof document === "undefined") return () => {};
  if (listeners.size === 0) {
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pageshow", emit);
    window.addEventListener("focus", onFocus);
    // Older desktop apps don't report window focus: then this is all we have.
    if (getRoomDesktopInfo()?.platform === "windows") {
      window.addEventListener("blur", emit);
    }
  }
  listeners.add(listener);
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return;
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("pageshow", emit);
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("blur", emit);
  };
}

const getRevision = () => revision;

export function useDocumentVisibilityRevision(): number {
  return useSyncExternalStore(
    subscribeToDocumentVisibility,
    getRevision,
    getRevision,
  );
}
