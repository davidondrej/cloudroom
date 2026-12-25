// @vitest-environment jsdom

import {
  buildSectionThreadList,
  CHRONOLOGICAL_CONTAINER_ID,
  type ProjectThreadItem,
} from "@cloudroom/client-core";
import type { ThreadListEntry } from "@cloudroom/domain";
import { CompactViewportOverrideProvider } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { TooltipProvider } from "@cloudroom/shared-ui/tooltip";
import { makeThreadListEntry } from "@cloudroom/test-helpers/domain-fixtures";
import type {
  CollisionDetection,
  DragCancelEvent,
  DragEndEvent,
  DragMoveEvent,
  DragOverEvent,
  DragStartEvent,
} from "@dnd-kit/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { createStore, Provider as JotaiProvider } from "jotai";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sdk } from "@/lib/net/sdk";
import { ThreadActionsProvider } from "@/components/thread/ThreadActionsProvider";
import { ChronologicalSectionThreadSections } from "./ProjectRow";
import { getSelectedThreadSidebarExpansion } from "./ProjectList";
import { getSidebarThreadRowDroppableId } from "./sidebarThreadRowDroppable";
import { ThreadRow } from "./ThreadRow";
import {
  NEST_HOVER_DELAY_MS,
  PINNED_THREAD_PARENT_KEY,
  useSectionThreadDnd,
} from "./useSectionThreadDnd";

interface Deferred<T = unknown> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

const pendingUpdates: Array<{ args: unknown; deferred: Deferred }> = [];
const pendingUnpins: Array<{ args: unknown; deferred: Deferred }> = [];

function createDeferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

vi.mock("@/lib/net/sdk", () => ({
  sdk: {
    threads: {
      move: vi.fn(() => new Promise(() => {})),
      pin: vi.fn(async ({ threadId }) => ({ id: threadId, pinSortKey: "a0" })),
      reorderPinned: vi.fn(),
      unpin: vi.fn((args: unknown) => {
        const deferred = createDeferred();
        pendingUnpins.push({ args, deferred });
        return deferred.promise;
      }),
      update: vi.fn((args: unknown) => {
        const deferred = createDeferred();
        pendingUpdates.push({ args, deferred });
        return deferred.promise;
      }),
    },
  },
}));

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function makeThread(overrides: Partial<ThreadListEntry>): ThreadListEntry {
  return makeThreadListEntry({
    id: "thread",
    projectId: "proj-1",
    title: "Thread",
    titleFallback: "Thread",
    lastReadAt: 0,
    latestAttentionAt: 2,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  });
}

const SECTIONS = [
  { id: "sec-a", name: "Alpha" },
  { id: "sec-b", name: "Beta" },
];

const THREAD_A = makeThread({ id: "thr-a", sectionId: "sec-a", createdAt: 1 });
const THREAD_B = makeThread({ id: "thr-b", sectionId: "sec-a", createdAt: 2 });
const THREAD_C = makeThread({ id: "thr-c", sectionId: "sec-b", createdAt: 3 });
const THREAD_D = makeThread({ id: "thr-d", sectionId: "sec-b", createdAt: 4 });
const PINNED_1 = makeThread({
  id: "pin-1",
  pinnedAt: 10,
  createdAt: 5,
});
const PINNED_2 = makeThread({
  id: "pin-2",
  pinnedAt: 20,
  createdAt: 6,
});

const BASE_ROOT_ITEMS = buildSectionThreadList(
  [THREAD_A, THREAD_B, THREAD_C, THREAD_D],
  undefined,
  SECTIONS,
);

function mountDndHook(options?: {
  rootItems?: readonly ProjectThreadItem[];
  pinnedThreads?: readonly ThreadListEntry[];
  pinnedReorderPending?: boolean;
}) {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return renderHook(
    ({
      rootItems,
      pinnedThreads,
      pinnedReorderPending,
    }: {
      rootItems: readonly ProjectThreadItem[];
      pinnedThreads: readonly ThreadListEntry[];
      pinnedReorderPending: boolean;
    }) =>
      useSectionThreadDnd({
        containerId: CHRONOLOGICAL_CONTAINER_ID,
        enabled: true,
        rootItems,
        topLevelSectionOrder: [
          "pinned",
          "section:sec-a",
          "section:sec-b",
          "threads",
        ],
        onTopLevelSectionOrderChange: vi.fn(),
        pinnedReorderPending,
        pinnedThreads,
        onReorderPinnedThread: vi.fn(),
      }),
    {
      initialProps: {
        rootItems: options?.rootItems ?? BASE_ROOT_ITEMS,
        pinnedThreads: options?.pinnedThreads ?? [],
        pinnedReorderPending: options?.pinnedReorderPending ?? false,
      },
      wrapper,
    },
  );
}

function dragStart(id: string, activatorEvent?: Event): DragStartEvent {
  return {
    active: { id },
    activatorEvent,
  } as unknown as DragStartEvent;
}

function dragOver(activeId: string, overId: string): DragOverEvent {
  return { active: { id: activeId }, over: { id: overId } } as DragOverEvent;
}

function dragMove(activeId: string): DragMoveEvent {
  return { active: { id: activeId } } as DragMoveEvent;
}

function dragEnd(activeId: string, overId: string): DragEndEvent {
  return { active: { id: activeId }, over: { id: overId } } as DragEndEvent;
}

function dragCancel(activeId: string): DragCancelEvent {
  return { active: { id: activeId } } as DragCancelEvent;
}

function notePointerInput() {
  document.dispatchEvent(
    new MouseEvent("pointermove", { bubbles: true, clientX: 20, clientY: 20 }),
  );
}

function mountScrollableSidebarRows(count: number): {
  sidebar: HTMLElement;
  scroller: HTMLElement;
  rows: HTMLAnchorElement[];
  rectByThreadId: Map<string, DOMRect>;
} {
  const sidebar = document.createElement("aside");
  sidebar.dataset.sidebar = "sidebar";
  const scroller = document.createElement("div");
  scroller.dataset.sidebar = "content";
  const dndRoot = document.createElement("div");
  dndRoot.dataset.sidebarDndRoot = "";
  scroller.append(dndRoot);
  sidebar.append(scroller);

  const rows: HTMLAnchorElement[] = [];
  const rectByThreadId = new Map<string, DOMRect>();
  for (let i = 0; i < count; i += 1) {
    const id = `row-${i}`;
    const anchor = document.createElement("a");
    anchor.dataset.sidebarThreadId = id;
    anchor.textContent = `Thread ${i}`;
    const top = i * 28;
    const rect = {
      top,
      left: 0,
      right: 220,
      bottom: top + 28,
      width: 220,
      height: 28,
      x: 0,
      y: top,
      toJSON: () => ({}),
    } as DOMRect;
    rectByThreadId.set(id, rect);
    dndRoot.append(anchor);
    rows.push(anchor);
  }
  document.body.append(sidebar);
  return { sidebar, scroller, rows, rectByThreadId };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  pendingUpdates.length = 0;
  pendingUnpins.length = 0;
  vi.clearAllMocks();
  document.body.innerHTML = "";
});

describe("Goal 1: drag generation ownership and independent async drop cleanup", () => {
  it("preserves drag B preview, nesting target, and destination when delayed drop A resolves, then completes B normally", async () => {
    const { result } = mountDndHook();
    const dnd = () => result.current!.dndContextProps;

    act(() => dnd().onDragStart?.(dragStart("thr-a")));
    act(() => dnd().onDragOver?.(dragOver("thr-a", "section:sec-b")));
    act(() => dnd().onDragEnd?.(dragEnd("thr-a", "section:sec-b")));
    await flushMicrotasks();
    expect(pendingUpdates).toHaveLength(1);
    const dropADeferred = pendingUpdates[0]!.deferred;

    act(() => dnd().onDragStart?.(dragStart("thr-b")));
    act(() => notePointerInput());
    act(() => dnd().onDragOver?.(dragOver("thr-b", "section:sec-b")));
    expect(result.current?.activeThread?.id).toBe("thr-b");
    expect(result.current?.dragOverParentKey).toBe(
      `${CHRONOLOGICAL_CONTAINER_ID}::sec-b`,
    );

    act(() => notePointerInput());
    act(() =>
      dnd().onDragOver?.(
        dragOver("thr-b", getSidebarThreadRowDroppableId("thr-c")),
      ),
    );
    expect(result.current?.nestTarget).toEqual({
      threadId: "thr-c",
      state: "valid",
    });

    dropADeferred.resolve(makeThread({ id: "thr-a", sectionId: "sec-b" }));
    await flushMicrotasks();

    expect(result.current?.activeThread?.id).toBe("thr-b");
    expect(result.current?.nestTarget).toEqual({
      threadId: "thr-c",
      state: "valid",
    });

    act(() => notePointerInput());
    act(() => dnd().onDragOver?.(dragOver("thr-b", "section:sec-b")));
    act(() => dnd().onDragEnd?.(dragEnd("thr-b", "section:sec-b")));
    await flushMicrotasks();
    expect(pendingUpdates).toHaveLength(2);
    pendingUpdates[1]!.deferred.resolve(
      makeThread({ id: "thr-b", sectionId: "sec-b" }),
    );
    await flushMicrotasks();

    expect(result.current?.activeThread).toBeNull();
    expect(result.current?.dragOverParentKey).toBeNull();
    expect(result.current?.nestTarget).toBeNull();
  });

  it("preserves drag B state when delayed drop A rejects, then cancels B normally", async () => {
    const { result } = mountDndHook();
    const dnd = () => result.current!.dndContextProps;

    act(() => dnd().onDragStart?.(dragStart("thr-a")));
    act(() =>
      dnd().onDragOver?.(
        dragOver("thr-a", getSidebarThreadRowDroppableId("thr-c")),
      ),
    );
    act(() =>
      dnd().onDragEnd?.(
        dragEnd("thr-a", getSidebarThreadRowDroppableId("thr-c")),
      ),
    );
    await flushMicrotasks();
    expect(pendingUpdates).toHaveLength(1);
    const dropADeferred = pendingUpdates[0]!.deferred;

    act(() => dnd().onDragStart?.(dragStart("thr-b")));
    act(() => notePointerInput());
    act(() =>
      dnd().onDragOver?.(
        dragOver("thr-b", getSidebarThreadRowDroppableId("thr-d")),
      ),
    );
    expect(result.current?.activeThread?.id).toBe("thr-b");
    expect(result.current?.nestTarget).toEqual({
      threadId: "thr-d",
      state: "valid",
    });

    dropADeferred.reject(new Error("network failure"));
    await flushMicrotasks();

    expect(result.current?.activeThread?.id).toBe("thr-b");
    expect(result.current?.nestTarget).toEqual({
      threadId: "thr-d",
      state: "valid",
    });

    act(() => dnd().onDragCancel?.(dragCancel("thr-b")));
    expect(result.current?.activeThread).toBeNull();
    expect(result.current?.nestTarget).toBeNull();
    expect(result.current?.dragOverParentKey).toBeNull();
  });

  it("clears drop B even when drop A's delayed unpin+nest starts update after B (no TanStack observer clobbering)", async () => {
    const { result } = mountDndHook({ pinnedThreads: [PINNED_1] });
    const dnd = () => result.current!.dndContextProps;

    // 1. Drop A (pinned) nests onto thr-c -> begins async unpin first.
    act(() => dnd().onDragStart?.(dragStart("pin-1")));
    act(() =>
      dnd().onDragOver?.(
        dragOver("pin-1", getSidebarThreadRowDroppableId("thr-c")),
      ),
    );
    act(() =>
      dnd().onDragEnd?.(
        dragEnd("pin-1", getSidebarThreadRowDroppableId("thr-c")),
      ),
    );
    await flushMicrotasks();
    expect(pendingUnpins).toHaveLength(1);
    expect(pendingUpdates).toHaveLength(0);

    // 2. Drop B (thr-b) moves to section B -> calls updateThread first.
    act(() => dnd().onDragStart?.(dragStart("thr-b")));
    act(() => notePointerInput());
    act(() => dnd().onDragOver?.(dragOver("thr-b", "section:sec-b")));
    act(() => dnd().onDragEnd?.(dragEnd("thr-b", "section:sec-b")));
    await flushMicrotasks();
    expect(pendingUpdates).toHaveLength(1);
    const updateB = pendingUpdates[0]!.deferred;

    // 3. Drop A's unpin resolves -> calls updateThread second (would overwrite B's mutate() callback!).
    pendingUnpins[0]!.deferred.resolve({});
    await flushMicrotasks();
    expect(pendingUpdates).toHaveLength(2);
    const updateA = pendingUpdates[1]!.deferred;

    // 4. Drop B's update rejects while drop A's update is still pending -> B MUST clear cleanly!
    updateB.reject(new Error("boom"));
    await flushMicrotasks();
    expect(result.current?.activeThread).toBeNull();
    expect(result.current?.dragOverParentKey).toBeNull();
    expect(result.current?.nestTarget).toBeNull();

    // 5. Start drag C; drop A's late settlement must NOT clear drag C.
    act(() => dnd().onDragStart?.(dragStart("thr-a")));
    act(() => notePointerInput());
    act(() => dnd().onDragOver?.(dragOver("thr-a", "section:sec-b")));
    updateA.resolve(makeThread({ id: "pin-1", parentThreadId: "thr-c" }));
    await flushMicrotasks();

    expect(result.current?.activeThread?.id).toBe("thr-a");
    expect(result.current?.dragOverParentKey).toBe(
      `${CHRONOLOGICAL_CONTAINER_ID}::sec-b`,
    );
  });
});

describe("Goal 2: real sidebar component ordinary clicks and scroll-safe drag geometry", () => {
  it.each([10, 100, 500])(
    "performs 0 drag row geometry scans on ordinary clicks through rendered ChronologicalSectionThreadSections with %i rows",
    (rowCount) => {
      const threads = Array.from({ length: rowCount }, (_, i) =>
        makeThread({ id: `row-${i}`, title: `Row ${i}`, createdAt: i + 1 }),
      );
      const queryClient = new QueryClient();
      const store = createStore();

      const { container } = render(
        <JotaiProvider store={store}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <TooltipProvider>
                <ThreadActionsProvider>
                  <aside data-sidebar="sidebar">
                    <div data-sidebar="content">
                      <ChronologicalSectionThreadSections
                        threadListState={{ status: "ready", threads }}
                        compareThreadsForSection={() => () => 0}
                        sections={SECTIONS}
                        collapsedThreadIds={new Set()}
                        onToggleThreadCollapsed={vi.fn()}
                        topLevelSectionOrder={[
                          "section:sec-a",
                          "section:sec-b",
                          "threads",
                        ]}
                        onTopLevelSectionOrderChange={vi.fn()}
                        pinnedReorderPending={false}
                        pinnedThreads={[]}
                        onReorderPinnedThread={vi.fn()}
                        builtInSections={{
                          pinned: { label: "Pinned", content: null },
                          threads: { label: "Threads" },
                          collapsedSectionIds: new Set(),
                          onToggleCollapsed: vi.fn(),
                        }}
                      />
                    </div>
                  </aside>
                </ThreadActionsProvider>
              </TooltipProvider>
            </MemoryRouter>
          </QueryClientProvider>
        </JotaiProvider>,
      );

      const anchors = [
        ...container.querySelectorAll<HTMLElement>("[data-sidebar-thread-id]"),
      ];
      expect(anchors.length).toBe(rowCount);

      let measuredRowCalls = 0;
      vi.spyOn(
        HTMLElement.prototype,
        "getBoundingClientRect",
      ).mockImplementation(function (this: HTMLElement) {
        if (this.dataset?.sidebarThreadId) {
          measuredRowCalls += 1;
          return new DOMRect(0, 0, 220, 28);
        }
        return new DOMRect(0, 0, 220, rowCount * 28);
      });

      // Fire real pointer/mouse/click events through actual rendered sidebar components.
      for (const idx of [0, Math.floor(rowCount / 2), rowCount - 1]) {
        const target = anchors[idx]!;
        fireEvent.pointerDown(target, { button: 0, clientX: 20, clientY: 14 });
        fireEvent.mouseDown(target, { button: 0, clientX: 20, clientY: 14 });
        fireEvent.click(target);
      }

      expect(measuredRowCalls).toBe(0);
    },
  );

  it("captures once on drag start, adjusts fallback geometry for scrolling, ignores unmounted rows, and clears nest timer on sidebar exit", () => {
    vi.useFakeTimers();
    const threads = [
      makeThread({ id: "row-0", createdAt: 1 }),
      makeThread({ id: "row-1", createdAt: 2 }),
      makeThread({ id: "row-2", createdAt: 3 }),
    ];
    const rootItems = buildSectionThreadList(threads, undefined, []);
    const { sidebar, scroller, rows, rectByThreadId } =
      mountScrollableSidebarRows(3);

    let measuredRowCalls = 0;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        const id = this.dataset?.sidebarThreadId;
        if (id) {
          measuredRowCalls += 1;
          return rectByThreadId.get(id) ?? new DOMRect();
        }
        return new DOMRect(0, 0, 220, 300);
      },
    );

    const { result } = mountDndHook({
      rootItems,
      pinnedThreads: [PINNED_1, PINNED_2],
    });
    const dnd = () => result.current!.dndContextProps;

    const pointerEvent = new MouseEvent("pointerdown", { bubbles: true });
    Object.defineProperty(pointerEvent, "target", { value: rows[0] });
    act(() => dnd().onDragStart?.(dragStart("row-0", pointerEvent)));
    expect(measuredRowCalls).toBe(3);

    const row2DroppableId = getSidebarThreadRowDroppableId("row-2");
    const shiftedRow2Rect = {
      top: 28,
      left: 0,
      right: 220,
      bottom: 56,
      width: 220,
      height: 28,
    };

    const probeFallback = (
      y: number,
      droppableRects: Map<string, typeof shiftedRow2Rect>,
    ) =>
      dnd().collisionDetection!({
        active: { id: "row-0" },
        collisionRect: { ...shiftedRow2Rect, left: 48, right: 268 },
        droppableRects,
        droppableContainers: [...droppableRects.keys()].map((id) => ({ id })),
        pointerCoordinates: { x: 40, y },
      } as unknown as Parameters<CollisionDetection>[0]).map(({ id }) => id);

    // 1. Subtree collapse without scroll: row-2 original Y=70 resolves after dwell.
    const registeredMap = new Map([[row2DroppableId, shiftedRow2Rect]]);
    expect(probeFallback(70, registeredMap)).toEqual([]);
    act(() => vi.advanceTimersByTime(NEST_HOVER_DELAY_MS));
    expect(probeFallback(70, registeredMap)).toEqual([row2DroppableId]);
    expect(measuredRowCalls).toBe(3);

    // 2. Scroll container down by 40px: live row-2 shifts up too (-12..16),
    //    and old viewport Y=70 must NOT match row-2 (now translated to 16..44)!
    scroller.scrollTop = 40;
    const scrolledRow2Rect = {
      ...shiftedRow2Rect,
      top: -12,
      bottom: 16,
    };
    const scrolledRegisteredMap = new Map([
      [row2DroppableId, scrolledRow2Rect],
    ]);
    expect(probeFallback(70, scrolledRegisteredMap)).toEqual([]);
    // Translated Y=30 (70 - 40) DOES match row-2 after dwell.
    expect(probeFallback(30, scrolledRegisteredMap)).toEqual([]);
    act(() => vi.advanceTimersByTime(NEST_HOVER_DELAY_MS));
    expect(probeFallback(30, scrolledRegisteredMap)).toEqual([row2DroppableId]);

    // 3. Windowed unmount (droppable no longer registered): fallback MUST NOT return row-2.
    expect(probeFallback(30, new Map())).toEqual([]);

    // 4. Leaving sidebar cancels pending nest timer so returning requires a fresh dwell.
    scroller.scrollTop = 0;
    const originalElementsFromPoint = document.elementsFromPoint;
    const outsideMain = document.createElement("main");
    document.body.append(outsideMain);
    document.elementsFromPoint = vi.fn(() => [sidebar]);
    try {
      expect(probeFallback(70, registeredMap)).toEqual([]);
      // Leave sidebar before timer finishes
      document.elementsFromPoint = vi.fn(() => [outsideMain]);
      expect(probeFallback(70, registeredMap)).toEqual([]);
      act(() => vi.advanceTimersByTime(NEST_HOVER_DELAY_MS));
      // Re-enter sidebar -> timer was cancelled, so must NOT immediately approve
      document.elementsFromPoint = vi.fn(() => [sidebar]);
      expect(probeFallback(70, registeredMap)).toEqual([]);
    } finally {
      document.elementsFromPoint = originalElementsFromPoint;
    }
  });

  it("suppresses pinned insertion markers when pinned order is locked, and persists position when manual", async () => {
    const { result, rerender } = mountDndHook({
      pinnedThreads: [PINNED_1, PINNED_2],
      pinnedReorderPending: true,
    });
    const dnd = () => result.current!.dndContextProps;

    const pin1Id = getSidebarThreadRowDroppableId("pin-1");
    const pinRect = {
      top: 100,
      left: 0,
      right: 220,
      bottom: 128,
      width: 220,
      height: 28,
    };

    // Locked (non-manual sort): hovering near pinned edge produces no reorderTarget.
    act(() => dnd().onDragStart?.(dragStart("thr-a")));
    dnd().collisionDetection!({
      active: { id: "thr-a" },
      collisionRect: pinRect,
      droppableRects: new Map([
        [pin1Id, pinRect],
        [PINNED_THREAD_PARENT_KEY, pinRect],
      ]),
      droppableContainers: [{ id: pin1Id }, { id: PINNED_THREAD_PARENT_KEY }],
      pointerCoordinates: { x: 40, y: pinRect.bottom - 2 },
    } as unknown as Parameters<CollisionDetection>[0]);
    act(() => dnd().onDragMove?.(dragMove("thr-a")));
    expect(result.current?.reorderTarget).toBeNull();

    // Unlocked (manual sort): sets reorderTarget and persists position on drop.
    rerender({
      rootItems: BASE_ROOT_ITEMS,
      pinnedThreads: [PINNED_1, PINNED_2],
      pinnedReorderPending: false,
    });
    act(() => dnd().onDragStart?.(dragStart("thr-a")));
    dnd().collisionDetection!({
      active: { id: "thr-a" },
      collisionRect: pinRect,
      droppableRects: new Map([
        [pin1Id, pinRect],
        [PINNED_THREAD_PARENT_KEY, pinRect],
      ]),
      droppableContainers: [{ id: pin1Id }, { id: PINNED_THREAD_PARENT_KEY }],
      pointerCoordinates: { x: 40, y: pinRect.bottom - 2 },
    } as unknown as Parameters<CollisionDetection>[0]);
    act(() => dnd().onDragMove?.(dragMove("thr-a")));
    expect(result.current?.reorderTarget).toEqual({
      threadId: "pin-1",
      placement: "after",
    });

    act(() => dnd().onDragOver?.(dragOver("thr-a", PINNED_THREAD_PARENT_KEY)));
    act(() => dnd().onDragEnd?.(dragEnd("thr-a", PINNED_THREAD_PARENT_KEY)));
    await flushMicrotasks();

    expect(sdk.threads.pin).toHaveBeenCalledExactlyOnceWith({
      threadId: "thr-a",
      position: { previousThreadId: "pin-1", nextThreadId: "pin-2" },
    });
    expect(sdk.threads.reorderPinned).not.toHaveBeenCalled();
  });
});

describe("ThreadRow context menu and compact long-press regression guards", () => {
  function renderThreadRow(isCompactViewport: boolean) {
    const queryClient = new QueryClient();
    const store = createStore();
    return render(
      <CompactViewportOverrideProvider isCompactViewport={isCompactViewport}>
        <JotaiProvider store={store}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <TooltipProvider>
                <ThreadActionsProvider>
                  <ThreadRow
                    projectId="proj-1"
                    thread={THREAD_A}
                    crossProjectId={null}
                    isActive={false}
                    hasComposerDraft={false}
                    options={{ kind: "default", depth: 0, isCompact: false }}
                  />
                </ThreadActionsProvider>
              </TooltipProvider>
            </MemoryRouter>
          </QueryClientProvider>
        </JotaiProvider>
      </CompactViewportOverrideProvider>,
    );
  }

  it("opens the desktop thread context menu on right-click", () => {
    renderThreadRow(false);
    const link = screen.getByRole("link", { name: "Open Thread" });
    const row = link.parentElement!;

    fireEvent.contextMenu(row);

    expect(screen.getByRole("menu", { name: "Thread actions" })).toBeTruthy();
  });

  it("cancels compact long-press when pointer lifts or moves before 700ms, and opens when held", () => {
    vi.useFakeTimers();
    renderThreadRow(true);
    const link = screen.getByRole("link", { name: "Open Thread" });
    const row = link.parentElement!;

    // Normal touch tap (pointerDown -> pointerUp) must cancel timer.
    fireEvent.pointerDown(row, {
      pointerType: "touch",
      isPrimary: true,
      pointerId: 1,
      clientX: 20,
      clientY: 20,
    });
    fireEvent.pointerUp(row, {
      pointerType: "touch",
      isPrimary: true,
      pointerId: 1,
      clientX: 20,
      clientY: 20,
    });
    act(() => vi.advanceTimersByTime(800));
    expect(screen.queryByRole("dialog", { name: "Thread actions" })).toBeNull();

    // Touch swipe (pointerDown -> pointerMove > slop) must cancel timer.
    fireEvent.pointerDown(row, {
      pointerType: "touch",
      isPrimary: true,
      pointerId: 2,
      clientX: 20,
      clientY: 20,
    });
    fireEvent.pointerMove(row, {
      pointerType: "touch",
      isPrimary: true,
      pointerId: 2,
      clientX: 20,
      clientY: 60,
    });
    act(() => vi.advanceTimersByTime(800));
    expect(screen.queryByRole("dialog", { name: "Thread actions" })).toBeNull();

    // Continuous touch hold >= 700ms opens the compact action sheet.
    fireEvent.pointerDown(row, {
      pointerType: "touch",
      isPrimary: true,
      pointerId: 3,
      clientX: 20,
      clientY: 20,
    });
    act(() => vi.advanceTimersByTime(750));
    expect(screen.getByRole("dialog", { name: "Thread actions" })).toBeTruthy();
  });

  it("pins and detaches in one request and clears drag state on failure", async () => {
    const parent = makeThread({ id: "parent-1", sectionId: "sec-a" });
    const child = makeThread({
      id: "child-1",
      parentThreadId: "parent-1",
      sectionId: "sec-a",
      createdAt: 2,
    });
    const rootItems = buildSectionThreadList(
      [parent, child],
      undefined,
      SECTIONS,
    );
    const { result } = mountDndHook({
      rootItems,
      pinnedThreads: [PINNED_1],
    });
    const dnd = () => result.current!.dndContextProps;

    vi.mocked(sdk.threads.pin).mockRejectedValueOnce(new Error("pin failed"));
    act(() => dnd().onDragStart?.(dragStart("child-1")));
    act(() => dnd().onDragOver?.(dragOver("child-1", "pinned")));
    act(() => dnd().onDragEnd?.(dragEnd("child-1", "pinned")));
    await flushMicrotasks();

    expect(sdk.threads.pin).toHaveBeenCalledExactlyOnceWith({
      threadId: "child-1",
      detachFromParentId: "parent-1",
    });
    expect(pendingUpdates).toEqual([]);
    expect(result.current?.activeThread).toBeNull();
  });

  it("expands the root ancestor section in chronological mode when a child's stored section differs", () => {
    expect(
      getSelectedThreadSidebarExpansion({
        organizationMode: "chronological",
        isPinned: false,
        sidebarProjectId: "proj-1",
        sidebarSectionId: "sec-b",
        selectedThread: makeThread({
          id: "child-1",
          parentThreadId: "parent-1",
          sectionId: "sec-a",
        }),
      }),
    ).toEqual({
      sectionKey: `${CHRONOLOGICAL_CONTAINER_ID}::sec-b`,
    });
  });
});
