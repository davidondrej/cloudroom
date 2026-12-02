import { useCallback, useSyncExternalStore } from "react";

export const DARK_COLOR_SCHEME_QUERY = "(prefers-color-scheme: dark)";
export const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

interface QuerySubscription {
  mql: MediaQueryList;
  listeners: Map<() => void, number>;
  onChange: () => void;
}

type MatchMediaFn = typeof window.matchMedia;

const subscriptions = new WeakMap<
  MatchMediaFn,
  Map<string, QuerySubscription>
>();
const noop = () => {};
const getServerSnapshot = () => false;

function getMatchMedia(): MatchMediaFn | null {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return null;
  }
  return window.matchMedia;
}

export function subscribeMediaQuery(
  query: string,
  notify: () => void,
): () => void {
  const matchMedia = getMatchMedia();
  if (!matchMedia) return noop;

  let byQuery = subscriptions.get(matchMedia);
  let entry = byQuery?.get(query);
  if (!entry) {
    const mql = matchMedia.call(window, query);
    if (!mql) return noop;
    const listeners = new Map<() => void, number>();
    const onChange = () => {
      for (const listener of listeners.keys()) listener();
    };
    mql.addEventListener("change", onChange);
    entry = { mql, listeners, onChange };
    if (!byQuery) {
      byQuery = new Map();
      subscriptions.set(matchMedia, byQuery);
    }
    byQuery.set(query, entry);
  }

  entry.listeners.set(notify, (entry.listeners.get(notify) ?? 0) + 1);
  const ownerMap = byQuery!;
  const current = entry;
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const remaining = (current.listeners.get(notify) ?? 0) - 1;
    if (remaining > 0) {
      current.listeners.set(notify, remaining);
      return;
    }
    current.listeners.delete(notify);
    if (current.listeners.size === 0) {
      current.mql.removeEventListener("change", current.onChange);
      if (ownerMap.get(query) === current) ownerMap.delete(query);
      if (ownerMap.size === 0 && subscriptions.get(matchMedia) === ownerMap) {
        subscriptions.delete(matchMedia);
      }
    }
  };
}

export function getMediaQuerySnapshot(query: string): boolean {
  const matchMedia = getMatchMedia();
  if (!matchMedia) return false;
  const active = subscriptions.get(matchMedia)?.get(query);
  if (active) return active.mql.matches;
  return matchMedia.call(window, query)?.matches ?? false;
}

export function useMediaQuery(query: string): boolean {
  const matchMedia = getMatchMedia();
  const subscribe = useCallback(
    (notify: () => void) =>
      matchMedia ? subscribeMediaQuery(query, notify) : noop,
    [query, matchMedia],
  );
  const getSnapshot = useCallback(
    () => (matchMedia ? getMediaQuerySnapshot(query) : false),
    [query, matchMedia],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

export function usePrefersReducedMotion(): boolean {
  return useMediaQuery(REDUCED_MOTION_QUERY);
}
