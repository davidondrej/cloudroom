// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ThreadListEntry } from "@cloudroom/domain";
import { TooltipProvider } from "@cloudroom/shared-ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Provider, createStore } from "jotai";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadListEntry } from "@cloudroom/test-helpers/domain-fixtures";
import { RouteNavigationProvider } from "@/components/ui/app-route-anchor";
import { countPanes, findPaneByThread } from "@/lib/split-layout";
import type { SplitLayout } from "@/lib/split-layout";
import { splitLayoutAtom } from "@/lib/split-layout/atoms";
import { SPLIT_LAYOUT_STORAGE_KEY } from "@/lib/split-layout/persistence";
import { ThreadRow } from "./ThreadRow";

vi.mock("@/components/thread/ThreadActionsProvider", () => ({
  useThreadActions: () => ({
    renameThread: vi.fn(),
    requestRename: vi.fn(),
    requestDelete: vi.fn(),
    archiveThreadAndChildren: vi.fn(),
    unarchiveThread: vi.fn(),
    togglePin: vi.fn(),
    toggleRead: vi.fn(),
  }),
}));

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(SPLIT_LAYOUT_STORAGE_KEY);
  window.sessionStorage.removeItem(SPLIT_LAYOUT_STORAGE_KEY);
});

function singlePane(threadId: string): SplitLayout {
  return {
    root: {
      type: "pane",
      paneId: "pane-1",
      content: { kind: "thread", projectId: "proj_1", threadId },
    },
    focusedPaneId: "pane-1",
  };
}

function makeThread(id: string, title: string): ThreadListEntry {
  return makeThreadListEntry({ id, title, titleFallback: title });
}

// The open thread sits in the single pane; `thread` is the row under test.
function renderRow(thread: ThreadListEntry) {
  const store = createStore();
  store.set(splitLayoutAtom, singlePane("thr_open"));
  render(
    <Provider store={store}>
      <TooltipProvider>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter initialEntries={["/projects/proj_1/threads/thr_open"]}>
            <RouteNavigationProvider>
              <ThreadRow
                thread={thread}
                projectId="proj_1"
                crossProjectId={null}
                isActive={thread.id === "thr_open"}
                hasComposerDraft={false}
                options={{ kind: "default", depth: 0, isCompact: false }}
              />
            </RouteNavigationProvider>
          </MemoryRouter>
        </QueryClientProvider>
      </TooltipProvider>
    </Provider>,
  );
  return { store, link: screen.getByRole("link") };
}

describe("ThreadRow right-click menu: Open in split", () => {
  it("splits the view when the thread is not open yet", async () => {
    const { store, link } = renderRow(makeThread("thr_other", "Other thread"));
    fireEvent.contextMenu(link);
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Open in split" }),
    );
    const layout = store.get(splitLayoutAtom);
    expect(countPanes(layout!.root)).toBe(2);
    expect(findPaneByThread(layout!.root, "thr_other")).not.toBeNull();
  });

  it("is not offered for the thread in the focused pane, where it would do nothing", async () => {
    const { link } = renderRow(makeThread("thr_open", "Open thread"));
    fireEvent.contextMenu(link);
    await screen.findByRole("menuitem", { name: "Rename" });
    expect(
      screen.queryByRole("menuitem", { name: "Open in split" }),
    ).toBeNull();
  });
});
