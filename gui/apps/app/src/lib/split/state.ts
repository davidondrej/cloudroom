import type { ThreadRoutePathArgs } from "@cloudroom/client-core";
import { atom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import {
  createBooleanPreferenceAtom,
  createTabScopedStorage,
} from "@/lib/settings/storage";
import {
  countPanes,
  deserializeSplitLayout,
  findPane,
  listPanes,
  removePane,
  serializeSplitLayout,
  SPLIT_LAYOUT_STORAGE_KEY,
  type SplitLayout,
} from "@/lib/split/layout";

export const DIM_INACTIVE_SPLITS_STORAGE_KEY =
  "room.splitLayout.dimInactiveSplits";

// The layout and the maximized pane belong to one tab: open tabs must not change each other.
export const splitLayoutAtom = atomWithStorage<SplitLayout | null>(
  SPLIT_LAYOUT_STORAGE_KEY,
  null,
  createTabScopedStorage<SplitLayout | null>({
    parse: deserializeSplitLayout,
    serialize: (layout) => (layout ? serializeSplitLayout(layout) : ""),
  }),
  { getOnInit: true },
);

export const maximizedPaneIdAtom = atomWithStorage<string | null>(
  "room.splitLayout.maximizedPaneId",
  null,
  createTabScopedStorage<string | null>({
    parse: (stored) => stored || null,
    serialize: (paneId) => paneId ?? "",
  }),
  { getOnInit: true },
);

export const dimInactiveSplitsAtom = createBooleanPreferenceAtom(
  DIM_INACTIVE_SPLITS_STORAGE_KEY,
  true,
);

/** The active Director thread. It stays mounted outside the normal limit of mounted threads. */
export const warmDirectorThreadAtom = atom<ThreadRoutePathArgs | null>(null);

export interface ClosePanesForThreadsResult {
  /** The thread the URL should follow. Null when the split view can't say. */
  focusedRoute: ThreadRoutePathArgs | null;
  removedAny: boolean;
}

/** Closes the panes of threads that are going away. */
export const closePanesForThreadsAtom = atom(
  null,
  (get, set, threadIds: readonly string[]): ClosePanesForThreadsResult => {
    const before = get(splitLayoutAtom);
    if (!before) return { focusedRoute: null, removedAny: false };

    const isClosing = ({ content }: ReturnType<typeof listPanes>[number]) =>
      content.kind === "thread" && threadIds.includes(content.threadId);
    const layout = listPanes(before.root)
      .filter(isClosing)
      .reduce((left, { paneId }) => removePane(left, paneId), before);
    if (layout === before) return { focusedRoute: null, removedAny: false };

    // The last pane can't be removed, so the survivor may be a closing thread too.
    const focused = findPane(layout.root, layout.focusedPaneId);
    if (focused?.content.kind !== "thread" || isClosing(focused)) {
      set(splitLayoutAtom, null);
      set(maximizedPaneIdAtom, null);
      return { focusedRoute: null, removedAny: true };
    }

    set(splitLayoutAtom, layout);
    const maximized = get(maximizedPaneIdAtom);
    const canStay =
      maximized === null ||
      (countPanes(layout.root) > 1 && findPane(layout.root, maximized));
    if (!canStay) set(maximizedPaneIdAtom, null);
    const { projectId, threadId } = focused.content;
    return { focusedRoute: { projectId, threadId }, removedAny: true };
  },
);
