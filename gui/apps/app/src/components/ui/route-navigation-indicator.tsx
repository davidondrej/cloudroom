import { useEffect, useState, useSyncExternalStore } from "react";
import { useIsRouteNavigationPending } from "./app-route-anchor";

export const ROUTE_NAVIGATION_INDICATOR_REVEAL_DELAY_MS = 120;
export const ROUTE_NAVIGATION_INDICATOR_MIN_VISIBLE_MS = 320;

function createDelayedBusyStore() {
  let shownAt: number | null = null;
  let timer: number | null = null;
  const listeners = new Set<() => void>();

  const clearTimer = () => {
    if (timer === null) return;
    window.clearTimeout(timer);
    timer = null;
  };
  const setShownAt = (next: number | null) => {
    const wasVisible = shownAt !== null;
    shownAt = next;
    if (wasVisible !== (next !== null)) {
      for (const listener of listeners) listener();
    }
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) clearTimer();
      };
    },
    getSnapshot: () => shownAt !== null,
    dispose: clearTimer,
    sync(busy: boolean) {
      clearTimer();
      if (busy) {
        if (shownAt !== null) return;
        timer = window.setTimeout(() => {
          timer = null;
          setShownAt(Date.now());
        }, ROUTE_NAVIGATION_INDICATOR_REVEAL_DELAY_MS);
        return;
      }
      if (shownAt === null) return;
      const remaining =
        ROUTE_NAVIGATION_INDICATOR_MIN_VISIBLE_MS - (Date.now() - shownAt);
      if (remaining <= 0) {
        setShownAt(null);
        return;
      }
      timer = window.setTimeout(() => {
        timer = null;
        setShownAt(null);
      }, remaining);
    },
  };
}

export function useDelayedBusyIndicator(busy: boolean): boolean {
  const [store] = useState(createDelayedBusyStore);
  const visible = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );

  useEffect(() => {
    store.sync(busy);
    return () => store.dispose();
  }, [busy, store]);

  return visible;
}

export function RouteNavigationIndicator() {
  const visible = useDelayedBusyIndicator(useIsRouteNavigationPending());
  if (!visible) return null;

  return (
    <div
      data-testid="route-navigation-indicator"
      role="progressbar"
      aria-label="Loading page"
      className="pointer-events-none fixed inset-x-0 top-[env(safe-area-inset-top)] z-100 h-0.5 overflow-hidden bg-transparent"
    >
      <div className="h-full w-1/3 animate-indeterminate-progress rounded-full bg-muted-foreground" />
    </div>
  );
}
