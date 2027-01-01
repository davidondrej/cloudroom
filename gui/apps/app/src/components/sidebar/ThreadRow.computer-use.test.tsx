// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { compile, optimize } from "@tailwindcss/node";
import type { ThreadListEntry } from "@cloudroom/domain";
import { TooltipProvider } from "@cloudroom/shared-ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Provider, createStore } from "jotai";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadListEntry } from "@cloudroom/test-helpers/domain-fixtures";
import {
  harnessIconModeAtom,
  type HarnessIconMode,
} from "@/components/settings/HarnessIconsSetting";
import { RouteNavigationProvider } from "@/components/ui/app-route-anchor";
import {
  resetComputerUseActiveForTest,
  setComputerUseActiveForTest,
} from "@/lib/computer-use-active";
import { splitLayoutAtom } from "@/lib/split/state";
import { SPLIT_LAYOUT_STORAGE_KEY } from "@/lib/split/layout";
import {
  SIDEBAR_ROW_COMPUTER_USE_STATE_CLASS,
  SIDEBAR_ROW_OPEN_IN_SPLIT_STATE_CLASS,
} from "./sidebarRowClasses";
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

// Every row calls this hook once per draw, so the calls count redraws.
const rowDraws = vi.hoisted(() => vi.fn<(threadId: string) => void>());
vi.mock("@/hooks/queries/thread-queries", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/hooks/queries/thread-queries")>();
  return {
    ...actual,
    usePrefetchThreadOnHover: (threadId: string) => {
      rowDraws(threadId);
      return actual.usePrefetchThreadOnHover(threadId);
    },
  };
});

afterEach(() => {
  cleanup();
  resetComputerUseActiveForTest();
  window.localStorage.removeItem(SPLIT_LAYOUT_STORAGE_KEY);
  window.sessionStorage.removeItem(SPLIT_LAYOUT_STORAGE_KEY);
  window.localStorage.removeItem("room.sidebar.harnessIcons");
});

function makeThread(
  overrides: Parameters<typeof makeThreadListEntry>[0] = {},
): ThreadListEntry {
  return makeThreadListEntry({
    id: "thr_cu",
    title: "Book flights",
    titleFallback: "Book flights",
    status: "active",
    runtime: { displayStatus: "active" },
    ...overrides,
  });
}

function renderRow(options: {
  thread?: ThreadListEntry;
  isActive?: boolean;
  harnessIconMode?: HarnessIconMode;
  store?: ReturnType<typeof createStore>;
} = {}) {
  const store = options.store ?? createStore();
  if (options.harnessIconMode) {
    store.set(harnessIconModeAtom, options.harnessIconMode);
  }
  const thread = options.thread ?? makeThread();
  const result = render(
    <Provider store={store}>
      <TooltipProvider>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <ThreadRow
              thread={thread}
              projectId="proj_1"
              crossProjectId={null}
              isActive={options.isActive ?? false}
              hasComposerDraft={false}
              options={{ kind: "default", depth: 0, isCompact: false }}
            />
          </MemoryRouter>
        </QueryClientProvider>
      </TooltipProvider>
    </Provider>,
  );
  const link = screen.getByRole("link");
  const row = link.parentElement as HTMLElement;
  return { ...result, link, row };
}

it("keeps Archive hidden beside the visible menu on phones inside a plugin list", async () => {
  const { container, link } = renderRow();
  container.dataset.roomPlugin = "demo";
  fireEvent.focus(link);
  const archive = screen.getByRole("button", { name: "Archive thread" });
  const menu = screen.getByRole("button", { name: "Thread actions" });

  // jsdom doesn't evaluate media queries. Compile the matching phone variants.
  const tailwind = await compile(
    "@custom-variant max-md (&); @custom-variant pointer-coarse (&); @tailwind utilities;",
    { base: process.cwd(), onDependency() {} },
  );
  const css = tailwind.build([...archive.classList, ...menu.classList]);
  const style = document.createElement("style");
  style.textContent = `${optimize(css).code}
    :where([data-room-plugin="demo"]) .inline-flex { display: inline-flex }`;
  container.append(style);

  expect(getComputedStyle(archive).display).toBe("none");
  expect(getComputedStyle(menu).display).toBe("inline-flex");
});

describe("ThreadRow computer-use indicator", () => {
  it("renders design 1C row glow, lit laptop with app label, and sky-tinted spinner", () => {
    setComputerUseActiveForTest([{ threadId: "thr_cu", appName: "Brave" }]);

    const { link, row } = renderRow();

    expect(row.className).toContain(SIDEBAR_ROW_COMPUTER_USE_STATE_CLASS);
    expect(link.getAttribute("aria-label")).toBe(
      "Open Book flights (Using Brave)",
    );

    const iconWrapper = screen.getByRole("img", { name: "Using Brave" });
    expect(
      iconWrapper.querySelector(".bb-sidebar-computer-use-laptop"),
    ).not.toBeNull();
    expect(row.querySelector(".bb-sidebar-computer-use-spinner")).not.toBeNull();
  });

  it("falls back to generic copy when appName is null", () => {
    setComputerUseActiveForTest([{ threadId: "thr_cu", appName: null }]);

    const { link } = renderRow();

    expect(link.getAttribute("aria-label")).toBe(
      "Open Book flights (Using your computer)",
    );
    expect(
      screen.getByRole("img", { name: "Using your computer" }),
    ).not.toBeNull();
  });

  it("keeps the blue on the open thread, with its glowing laptop and spinner", () => {
    setComputerUseActiveForTest([{ threadId: "thr_cu", appName: "Brave" }]);

    const { row } = renderRow({ isActive: true });

    expect(row.className).toContain("bb-sidebar-selected-row");
    expect(row.className).toContain(SIDEBAR_ROW_COMPUTER_USE_STATE_CLASS);
    expect(row.querySelector(".bb-sidebar-computer-use-laptop")).not.toBeNull();
    expect(row.querySelector(".bb-sidebar-computer-use-spinner")).not.toBeNull();
  });

  it("yields row tint to Needs you state", () => {
    setComputerUseActiveForTest([{ threadId: "thr_cu", appName: "Brave" }]);

    const { row } = renderRow({
      thread: makeThread({ hasPendingInteraction: true }),
    });

    expect(row.className).not.toContain(SIDEBAR_ROW_COMPUTER_USE_STATE_CLASS);
  });

  it("takes priority over open-in-split row tint and harnessIconMode=instead", () => {
    setComputerUseActiveForTest([{ threadId: "thr_cu", appName: "Brave" }]);
    const store = createStore();
    store.set(splitLayoutAtom, {
      focusedPaneId: "pane-other",
      root: {
        type: "split",
        dir: "row",
        sizes: [0.5, 0.5],
        children: [
          {
            type: "pane",
            paneId: "pane-cu",
            content: {
              kind: "thread",
              projectId: "proj_1",
              threadId: "thr_cu",
            },
          },
          {
            type: "pane",
            paneId: "pane-other",
            content: {
              kind: "thread",
              projectId: "proj_1",
              threadId: "thr_other",
            },
          },
        ],
      },
    });

    const { row } = renderRow({ harnessIconMode: "instead", store });

    expect(row.className).toContain(SIDEBAR_ROW_COMPUTER_USE_STATE_CLASS);
    expect(row.className).not.toContain(SIDEBAR_ROW_OPEN_IN_SPLIT_STATE_CLASS);
    expect(row.querySelector(".bb-sidebar-computer-use-laptop")).not.toBeNull();
  });
});

describe("ThreadRow unread dot sender", () => {
  it("marks the unread dot with the thread that sent the latest message", () => {
    const { row } = renderRow({
      thread: makeThread({
        status: "idle",
        runtime: { displayStatus: "idle" },
        lastReadAt: 50,
        latestAttentionAt: 200,
        lastSenderThreadId: "thr_director",
      }),
    });

    const dot = row.querySelector('[aria-label="Unread thread succeeded"]');
    expect(dot?.getAttribute("data-last-sender-thread-id")).toBe(
      "thr_director",
    );
  });

  it("leaves the dot unmarked when a person sent the latest message", () => {
    const { row } = renderRow({
      thread: makeThread({
        status: "idle",
        runtime: { displayStatus: "idle" },
        lastReadAt: 50,
        latestAttentionAt: 200,
        lastSenderThreadId: null,
      }),
    });

    const dot = row.querySelector('[aria-label="Unread thread succeeded"]');
    expect(dot).not.toBeNull();
    expect(dot?.hasAttribute("data-last-sender-thread-id")).toBe(false);
  });
});

describe("ThreadRow parent mark", () => {
  it("marks a child row with its parent, so the Director can draw its mark there", () => {
    setComputerUseActiveForTest([{ threadId: "thr_cu", appName: "Brave" }]);

    const { row } = renderRow({
      thread: makeThread({ parentThreadId: "thr_director" }),
    });

    const marked = row.querySelector('[data-parent-thread-id="thr_director"]');
    expect(marked).not.toBeNull();
    // A click on the mark falls through to the row link, so it still opens the thread.
    expect(marked?.classList.contains("pointer-events-none")).toBe(true);
    // The thread's own icon stays inside the mark, still its own button.
    expect(
      marked?.contains(screen.getByRole("img", { name: "Using Brave" })),
    ).toBe(true);
  });

  it("leaves a top-level row unmarked", () => {
    const { row } = renderRow();

    expect(row.querySelector("[data-parent-thread-id]")).toBeNull();
  });
});

describe("ThreadRow when you switch threads", () => {
  it("redraws only the thread you left and the thread you opened", () => {
    const threads = ["thr_a", "thr_b", "thr_c", "thr_d"].map((id) =>
      makeThread({ id, title: id, titleFallback: id }),
    );
    const options = { kind: "default", depth: 0, isCompact: false } as const;
    function Rows() {
      const activeId = useLocation().pathname.split("/").at(-1);
      return threads.map((thread) => (
        <ThreadRow
          key={thread.id}
          thread={thread}
          projectId="proj_1"
          crossProjectId={null}
          isActive={thread.id === activeId}
          hasComposerDraft={false}
          options={options}
        />
      ));
    }
    render(
      <TooltipProvider>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter initialEntries={["/projects/proj_1/threads/thr_a"]}>
            <RouteNavigationProvider>
              <Rows />
            </RouteNavigationProvider>
          </MemoryRouter>
        </QueryClientProvider>
      </TooltipProvider>,
    );

    rowDraws.mockClear();
    fireEvent.click(screen.getByRole("link", { name: "Open thr_b" }));

    expect(
      screen
        .getByRole("link", { name: "Open thr_b" })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(new Set(rowDraws.mock.calls.flat())).toEqual(
      new Set(["thr_a", "thr_b"]),
    );
  });
});
