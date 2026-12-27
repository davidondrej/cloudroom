import { useEffect } from "react";
import {
  useLocation,
  useNavigate,
  useNavigationType,
  type Location,
  type NavigationType,
} from "react-router";

interface Trail {
  entries: readonly { key: string; path: string }[];
  index: number;
}

const EMPTY_TRAIL: Trail = { entries: [], index: 0 };

// Outside React: the controls remount when the sidebar changes its layout.
let savedTrail = EMPTY_TRAIL;

function follow(trail: Trail, location: Location, type: NavigationType): Trail {
  const { entries, index } = trail;
  const path = `${location.pathname}${location.search}${location.hash}`;
  // The key alone is not enough: plain hash links all share the default key.
  const known = entries.findIndex(
    (entry) => entry.key === location.key && entry.path === path,
  );
  if (known !== -1) return { entries, index: known };
  const entry = { key: location.key, path };
  if (type === "PUSH" && entries.length > 0) {
    return {
      entries: [...entries.slice(0, index + 1), entry],
      index: index + 1,
    };
  }
  if (type === "REPLACE" && entries.length > 0) {
    return { entries: entries.map((e, i) => (i === index ? entry : e)), index };
  }
  // The browser went somewhere this trail has never seen.
  return { entries: [entry], index: 0 };
}

/** How far away the nearest different page is; 0 when there is none. */
function stepsTo({ entries, index }: Trail, direction: 1 | -1): number {
  let at = index + direction;
  while (entries[at] && entries[at].path === entries[index]?.path) {
    at += direction;
  }
  return entries[at] ? at - index : 0;
}

export function useRouteStateHistoryNavigation() {
  const navigate = useNavigate();
  const trail = follow(savedTrail, useLocation(), useNavigationType());
  useEffect(() => {
    savedTrail = trail;
  });
  const back = stepsTo(trail, -1);
  const forward = stepsTo(trail, 1);
  return {
    canGoBack: back !== 0,
    canGoForward: forward !== 0,
    goBack: () => {
      if (back !== 0) void navigate(back);
    },
    goForward: () => {
      if (forward !== 0) void navigate(forward);
    },
  };
}

export function resetAppRouteHistoryForTest(): void {
  savedTrail = EMPTY_TRAIL;
}
