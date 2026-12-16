import { atom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import {
  createBooleanPreferenceAtom,
  createTabScopedStorage,
} from "@/lib/browser-storage";
import type { ThreadRoutePathArgs } from "@/lib/route-paths";
import { countPanes, findPane, listPanes, removePane } from "./ops";
import {
  deserializeSplitLayout,
  serializeSplitLayout,
  SPLIT_LAYOUT_STORAGE_KEY,
} from "./persistence";
import type { SplitLayout } from "./types";

export const MAXIMIZED_PANE_STORAGE_KEY = "room.splitLayout.maximizedPaneId";
export const DIM_INACTIVE_SPLITS_STORAGE_KEY =
  "room.splitLayout.dimInactiveSplits";

export const splitLayoutAtom = atomWithStorage<SplitLayout | null>(
  SPLIT_LAYOUT_STORAGE_KEY,
  null,
  createTabScopedStorage<SplitLayout | null>({
    parse: (raw) => deserializeSplitLayout(raw),
    serialize: (layout) =>
      layout === null ? "" : serializeSplitLayout(layout),
  }),
  { getOnInit: true },
);

export const maximizedPaneIdAtom = atomWithStorage<string | null>(
  MAXIMIZED_PANE_STORAGE_KEY,
  null,
  createTabScopedStorage<string | null>({
    parse: (raw, fallback) => (raw !== null && raw.length > 0 ? raw : fallback),
    serialize: (paneId) => paneId ?? "",
  }),
  { getOnInit: true },
);

export const dimInactiveSplitsAtom = createBooleanPreferenceAtom(
  DIM_INACTIVE_SPLITS_STORAGE_KEY,
  true,
);

/** Active Director thread kept mounted outside the regular thread LRU. */
export const warmDirectorThreadAtom = atom<ThreadRoutePathArgs | null>(null);

export interface ClosePanesForThreadsResult {
  removedAny: boolean;
  focusedRoute: ThreadRoutePathArgs | null;
}

export const closePanesForThreadsAtom = atom(
  null,
  (get, set, threadIds: readonly string[]): ClosePanesForThreadsResult => {
    const initial = get(splitLayoutAtom);
    if (initial === null || threadIds.length === 0) {
      return { removedAny: false, focusedRoute: null };
    }

    const closing = new Set(threadIds);
    let current = initial;
    let removedAny = false;

    for (const pane of listPanes(initial.root)) {
      if (
        pane.content.kind !== "thread" ||
        !closing.has(pane.content.threadId)
      ) {
        continue;
      }
      const next = removePane(current, pane.paneId);
      if (next === current) {
        break;
      }
      current = next;
      removedAny = true;
    }

    if (!removedAny) {
      return { removedAny: false, focusedRoute: null };
    }

    const focusedPane = findPane(current.root, current.focusedPaneId);
    const focusedRoute: ThreadRoutePathArgs | null =
      focusedPane !== null &&
      focusedPane.content.kind === "thread" &&
      !closing.has(focusedPane.content.threadId)
        ? {
            projectId: focusedPane.content.projectId,
            threadId: focusedPane.content.threadId,
          }
        : null;

    if (focusedRoute === null) {
      set(splitLayoutAtom, null);
      set(maximizedPaneIdAtom, null);
      return { removedAny: true, focusedRoute: null };
    }

    const maximizedId = get(maximizedPaneIdAtom);
    if (
      maximizedId !== null &&
      (countPanes(current.root) < 2 ||
        findPane(current.root, maximizedId) === null)
    ) {
      set(maximizedPaneIdAtom, null);
    }

    set(splitLayoutAtom, current);
    return { removedAny: true, focusedRoute };
  },
);
