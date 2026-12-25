import { useEffect, useEffectEvent, useRef } from "react";
import { getDesktopBrowserApi } from "@/lib/room-desktop";

export const BROWSER_VIEW_BOUNDS_SYNC_EVENT = "bb:browser-view-bounds-sync";

export function dispatchBrowserViewBoundsSync(): void {
  window.dispatchEvent(new Event(BROWSER_VIEW_BOUNDS_SYNC_EVENT));
}

/** Shows the browser tab the desktop asks for, as soon as that tab exists. */
export function useDesktopBrowserReveal({
  threadId,
  isFocused,
  browserTabs,
  activateTab,
}: {
  threadId: string;
  isFocused: boolean;
  browserTabs: readonly { id: string }[];
  activateTab: (tabId: string) => void;
}): void {
  const wantedTabId = useRef<string | null>(null);
  const revealWantedTab = useEffectEvent(() => {
    const tab = browserTabs.find(({ id }) => id === wantedTabId.current);
    if (!tab) return;
    wantedTabId.current = null;
    activateTab(tab.id);
  });

  useEffect(() => {
    if (!isFocused) return;
    const stop = getDesktopBrowserApi()?.onReveal?.((request) => {
      if (request.threadId !== threadId) return;
      wantedTabId.current = request.tabId;
      revealWantedTab();
    });
    return () => {
      stop?.();
      wantedTabId.current = null;
    };
  }, [isFocused, threadId]);

  useEffect(() => revealWantedTab(), [browserTabs]);
}
