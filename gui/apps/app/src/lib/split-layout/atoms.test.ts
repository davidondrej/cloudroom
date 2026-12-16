// @vitest-environment jsdom

import { createStore } from "jotai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closePanesForThreadsAtom,
  maximizedPaneIdAtom,
  MAXIMIZED_PANE_STORAGE_KEY,
  splitLayoutAtom,
} from "./atoms";
import { openPaneContentInSplit } from "./openPaneContentInSplit";
import { openThreadInSplit } from "./openThreadInSplit";
import {
  countPanes,
  findPaneByContent,
  findPaneByThread,
  splitPane,
} from "./ops";
import { serializeSplitLayout, SPLIT_LAYOUT_STORAGE_KEY } from "./persistence";
import type { SplitLayout } from "./types";

function singlePane(threadId: string): SplitLayout {
  return {
    root: {
      type: "pane",
      paneId: "pane-1",
      content: { kind: "thread", projectId: "project-1", threadId },
    },
    focusedPaneId: "pane-1",
  };
}

function twoPanes(): SplitLayout {
  return splitPane(singlePane("thread-1"), "pane-1", "right", {
    kind: "thread",
    projectId: "project-1",
    threadId: "thread-2",
  });
}

afterEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});

function writeFromOtherTab(key: string, value: string): void {
  const previous = window.localStorage.getItem(key);
  window.localStorage.setItem(key, value);
  window.dispatchEvent(
    new StorageEvent("storage", {
      key,
      newValue: value,
      oldValue: previous,
      storageArea: window.localStorage,
    }),
  );
}

function hydrateLayoutOnLoad(): SplitLayout | null {
  const store = createStore();
  const unsubscribe = store.sub(splitLayoutAtom, () => {});
  const layout = store.get(splitLayoutAtom);
  unsubscribe();
  return layout;
}

describe("tab-scoped workspace state", () => {
  it("keeps this tab's panes when another tab opens a different thread", () => {
    const store = createStore();
    const unsubscribe = store.sub(splitLayoutAtom, () => {});
    store.set(splitLayoutAtom, singlePane("thread-1"));

    writeFromOtherTab(
      SPLIT_LAYOUT_STORAGE_KEY,
      serializeSplitLayout(singlePane("thread-2")),
    );

    expect(store.get(splitLayoutAtom)).toEqual(singlePane("thread-1"));
    unsubscribe();
  });

  it("keeps this tab's maximized pane when another tab maximizes a different one", () => {
    const store = createStore();
    const unsubscribe = store.sub(maximizedPaneIdAtom, () => {});
    store.set(splitLayoutAtom, twoPanes());
    store.set(maximizedPaneIdAtom, "pane-1");

    writeFromOtherTab(MAXIMIZED_PANE_STORAGE_KEY, "pane-2");

    expect(store.get(maximizedPaneIdAtom)).toBe("pane-1");
    unsubscribe();
  });

  it("seeds a new tab from the last arrangement, then reloads its own", () => {
    window.localStorage.setItem(
      SPLIT_LAYOUT_STORAGE_KEY,
      serializeSplitLayout(twoPanes()),
    );
    expect(countPanes(hydrateLayoutOnLoad()!.root)).toBe(2);

    const store = createStore();
    store.set(splitLayoutAtom, singlePane("thread-3"));
    window.localStorage.setItem(
      SPLIT_LAYOUT_STORAGE_KEY,
      serializeSplitLayout(singlePane("thread-9")),
    );

    expect(hydrateLayoutOnLoad()).toEqual(singlePane("thread-3"));
  });
});

describe("closePanesForThreadsAtom", () => {
  it("persists a maximized pane id and rejects an empty stored id", () => {
    const store = createStore();
    store.set(maximizedPaneIdAtom, "pane-2");

    expect(window.localStorage.getItem(MAXIMIZED_PANE_STORAGE_KEY)).toBe(
      "pane-2",
    );

    window.localStorage.setItem(MAXIMIZED_PANE_STORAGE_KEY, "");
    const rehydrated = createStore();
    expect(rehydrated.get(maximizedPaneIdAtom)).toBeNull();
  });

  it("closes an unfocused pane and reports the unchanged focused survivor", () => {
    const store = createStore();
    store.set(splitLayoutAtom, twoPanes());

    const result = store.set(closePanesForThreadsAtom, ["thread-1"]);

    expect(result.removedAny).toBe(true);
    expect(result.focusedRoute).toEqual({
      projectId: "project-1",
      threadId: "thread-2",
    });
    const layout = store.get(splitLayoutAtom);
    expect(countPanes(layout!.root)).toBe(1);
    expect(findPaneByThread(layout!.root, "thread-1")).toBeNull();
  });

  it("closes the focused pane and reports the survivor the URL should follow", () => {
    const store = createStore();
    store.set(splitLayoutAtom, twoPanes());
    store.set(maximizedPaneIdAtom, "pane-2");

    const result = store.set(closePanesForThreadsAtom, ["thread-2"]);

    expect(result.removedAny).toBe(true);
    expect(result.focusedRoute).toEqual({
      projectId: "project-1",
      threadId: "thread-1",
    });
    const layout = store.get(splitLayoutAtom);
    expect(layout!.focusedPaneId).toBe("pane-1");
    expect(store.get(maximizedPaneIdAtom)).toBeNull();
  });

  it("clears the layout when every open pane is archived (no valid survivor)", () => {
    const store = createStore();
    store.set(splitLayoutAtom, twoPanes());

    const result = store.set(closePanesForThreadsAtom, [
      "thread-1",
      "thread-2",
    ]);

    expect(result.removedAny).toBe(true);
    expect(result.focusedRoute).toBeNull();
    expect(store.get(splitLayoutAtom)).toBeNull();
  });

  it("never removes the last pane, so a single pane falls through to navigation", () => {
    const store = createStore();
    const layout = singlePane("thread-1");
    store.set(splitLayoutAtom, layout);

    const result = store.set(closePanesForThreadsAtom, ["thread-1"]);

    expect(result.removedAny).toBe(false);
    expect(result.focusedRoute).toBeNull();
    expect(store.get(splitLayoutAtom)).toEqual(layout);
  });

  it("does nothing when there is no layout or no target threads", () => {
    const store = createStore();
    expect(store.set(closePanesForThreadsAtom, ["thread-1"])).toEqual({
      removedAny: false,
      focusedRoute: null,
    });

    store.set(splitLayoutAtom, twoPanes());
    expect(store.set(closePanesForThreadsAtom, [])).toEqual({
      removedAny: false,
      focusedRoute: null,
    });
    expect(countPanes(store.get(splitLayoutAtom)!.root)).toBe(2);
  });
});

describe("openPaneContentInSplit and openThreadInSplit", () => {
  function eightPaneLayout(): SplitLayout {
    let layout = singlePane("thread-1");
    for (let i = 2; i <= 8; i += 1) {
      layout = splitPane(layout, layout.focusedPaneId, "right", {
        kind: "thread",
        projectId: "project-1",
        threadId: `thread-${i}`,
      });
    }
    return layout;
  }

  it("opens plugin-panel content in a split, focuses existing ignoring subPath, and respects the cap", () => {
    const store = createStore();
    const navigate = vi.fn();
    store.set(splitLayoutAtom, singlePane("thread-1"));

    openPaneContentInSplit({
      store,
      navigate,
      content: {
        kind: "plugin-panel",
        pluginId: "notes",
        panelPath: "notes",
        subPath: "a.md",
      },
      route: "/plugins/notes/notes/a.md",
      enabled: true,
    });
    expect(countPanes(store.get(splitLayoutAtom)!.root)).toBe(2);
    expect(navigate).toHaveBeenLastCalledWith("/plugins/notes/notes/a.md");

    // Re-opening the same plugin panel with a different subPath focuses the existing pane.
    openPaneContentInSplit({
      store,
      navigate,
      content: {
        kind: "plugin-panel",
        pluginId: "notes",
        panelPath: "notes",
        subPath: "b.md",
      },
      route: "/plugins/notes/notes/b.md",
      enabled: true,
    });
    expect(countPanes(store.get(splitLayoutAtom)!.root)).toBe(2);
    expect(navigate).toHaveBeenLastCalledWith("/plugins/notes/notes/b.md", {
      replace: true,
    });

    // At the 8-pane cap, replaces the focused pane instead of growing past 8.
    store.set(splitLayoutAtom, eightPaneLayout());
    openPaneContentInSplit({
      store,
      navigate,
      content: { kind: "new-thread" },
      route: "/",
      enabled: true,
    });
    const atCap = store.get(splitLayoutAtom)!;
    expect(countPanes(atCap.root)).toBe(8);
    expect(findPaneByContent(atCap.root, { kind: "new-thread" })?.paneId).toBe(
      atCap.focusedPaneId,
    );
    expect(navigate).toHaveBeenLastCalledWith("/");
  });

  it("openThreadInSplit delegates through the shared open helper with exact route and compact handling", () => {
    const store = createStore();
    const navigate = vi.fn();
    store.set(splitLayoutAtom, twoPanes());

    // Already open: focuses existing pane and navigates with replace: true.
    openThreadInSplit({
      store,
      navigate,
      projectId: "project-1",
      threadId: "thread-1",
      isCompact: false,
    });
    expect(store.get(splitLayoutAtom)?.focusedPaneId).toBe("pane-1");
    expect(navigate).toHaveBeenLastCalledWith(
      "/projects/project-1/threads/thread-1",
      {
        replace: true,
      },
    );

    // New thread: splits right and calls navigate with a single argument.
    navigate.mockClear();
    openThreadInSplit({
      store,
      navigate,
      projectId: "project-1",
      threadId: "thread-9",
      isCompact: false,
    });
    expect(countPanes(store.get(splitLayoutAtom)!.root)).toBe(3);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate.mock.calls[0]).toEqual([
      "/projects/project-1/threads/thread-9",
    ]);

    // Compact viewport: plain-navigates without modifying layout.
    const beforeCompact = store.get(splitLayoutAtom);
    openThreadInSplit({
      store,
      navigate,
      projectId: "project-1",
      threadId: "thread-10",
      isCompact: true,
    });
    expect(store.get(splitLayoutAtom)).toBe(beforeCompact);
    expect(navigate).toHaveBeenLastCalledWith(
      "/projects/project-1/threads/thread-10",
    );
  });
});
