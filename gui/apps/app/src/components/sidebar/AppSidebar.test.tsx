// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { CompactViewportOverrideProvider } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { TooltipProvider } from "@cloudroom/shared-ui/tooltip";
import type { PluginThreadListProps } from "@cloudroom/plugin-sdk";
import { makeThreadListEntry } from "@cloudroom/test-helpers/domain-fixtures";
import { AppCommandProvider } from "@/components/commands/AppCommandProvider";
import { resetAllCrashedPluginSlotsForTest } from "@/components/plugin/PluginSlotMount";
import { ProjectActionsProvider } from "@/components/project/ProjectActionsProvider";
import { ThreadActionsProvider } from "@/components/thread/ThreadActionsProvider";
import { RouteNavigationProvider } from "@/components/ui/app-route-anchor";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { updateCachedThreadListPendingInteractionState } from "@/hooks/cache-owners/query-cache";
import {
  sidebarNavigationQueryKey,
  uiPreferencesQueryKey,
} from "@/hooks/queries/query-keys";
import { QuickCreateProjectProvider } from "@/hooks/useQuickCreateProject";
import {
  resetPluginSlotStoreForTest,
  setPluginSlotRegistrations,
} from "@/lib/plugins/slots";
import { makePluginRegistrationSet } from "@/test/fixtures/plugins";
import {
  makeProjectWithThreadsResponse,
  makeSidebarBootstrapResponse,
} from "@/test/fixtures/projects";
import { AppSidebar } from "./AppSidebar";
import { collapsedThreadIdsAtom } from "./sidebarCollapsedAtoms";

const projectId = "proj_work";
const parent = makeThreadListEntry({
  id: "thr_parent",
  projectId,
  title: "Parent task",
});
const child = makeThreadListEntry({
  id: "thr_child",
  projectId,
  title: "Child task",
  parentThreadId: parent.id,
});

function renderSidebar({ compact = false } = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(uiPreferencesQueryKey(), { preferences: {} });
  client.setQueryData(
    sidebarNavigationQueryKey(),
    makeSidebarBootstrapResponse({
      projects: [
        makeProjectWithThreadsResponse({
          id: projectId,
          name: "Workspace",
          threads: [parent, child],
        }),
      ],
    }),
  );
  const store = createStore();
  store.set(collapsedThreadIdsAtom, [parent.id]);
  render(
    <MemoryRouter>
      <RouteNavigationProvider>
        <Provider store={store}>
          <QueryClientProvider client={client}>
            <CompactViewportOverrideProvider isCompactViewport={compact}>
              <AppCommandProvider>
                <ProjectActionsProvider>
                  <ThreadActionsProvider>
                    <QuickCreateProjectProvider>
                      <TooltipProvider>
                        <SidebarProvider>
                          {compact ? <SidebarTrigger /> : null}
                          <AppSidebar
                            isResizing={false}
                            onResizeMouseDown={() => {}}
                            settingsRoutePath="/settings"
                          />
                        </SidebarProvider>
                      </TooltipProvider>
                    </QuickCreateProjectProvider>
                  </ThreadActionsProvider>
                </ProjectActionsProvider>
              </AppCommandProvider>
            </CompactViewportOverrideProvider>
          </QueryClientProvider>
        </Provider>
      </RouteNavigationProvider>
    </MemoryRouter>,
  );
  if (compact) {
    fireEvent.click(screen.getByRole("button", { name: "Toggle Sidebar" }));
  }
  return (id: string, pending: boolean) =>
    act(() =>
      updateCachedThreadListPendingInteractionState(client, id, pending),
    );
}

function getSlot() {
  const slots = document.querySelectorAll<HTMLElement>(
    "[data-sidebar-top-slot]",
  );
  expect(slots).toHaveLength(1);
  return slots[0]!;
}

function populateSlot(slot: HTMLElement) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Plugin shortcut";
  slot.append(button);
  return button;
}

function getThreadList() {
  return document.querySelector<HTMLElement>('[data-sidebar="content"]')!;
}

function registerThreadList(
  component: (props: PluginThreadListProps) => React.ReactNode,
) {
  setPluginSlotRegistrations(
    "sidebar-test",
    makePluginRegistrationSet({
      threadLists: [{ id: "replacement", title: "Replacement", component }],
    }),
  );
}

afterEach(() => {
  cleanup();
  resetAllCrashedPluginSlotsForTest();
  resetPluginSlotStoreForTest();
  vi.restoreAllMocks();
});

it("keeps live pending links above the built-in list, including a folded child", async () => {
  const setPending = renderSidebar();
  expect(getThreadList().contains(getSlot())).toBe(true);
  expect(screen.queryByRole("region", { name: /needs you/i })).toBeNull();
  expect(
    getThreadList().querySelector('[data-sidebar-thread-id="thr_parent"]'),
  ).not.toBeNull();
  expect(
    getThreadList().querySelector('[data-sidebar-thread-id="thr_child"]'),
  ).toBeNull();

  setPending(child.id, true);
  const childLink = await screen.findByRole("link", {
    name: /open child task.*needs you/i,
  });
  const panel = screen.getByRole("region", { name: "Needs you, 1 thread" });
  expect(panel.nextElementSibling).toBe(getThreadList());
  expect(childLink.tabIndex).toBe(0);

  setPending(parent.id, true);
  await screen.findByRole("region", { name: "Needs you, 2 threads" });
  setPending(child.id, false);
  await waitFor(() =>
    expect(
      screen.queryByRole("link", { name: /open child task.*needs you/i }),
    ).toBeNull(),
  );
  setPending(parent.id, false);
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: /needs you/i })).toBeNull(),
  );
});

it("keeps a single populated slot ahead of live pending links through plugin loading and fallback", async () => {
  let resolveList: () => void = () => {};
  let ready = false;
  const loading = new Promise<void>((resolve) => {
    resolveList = resolve;
  });
  registerThreadList(({ Original }) => {
    if (!ready) throw loading;
    return (
      <div data-testid="replacement-thread-list">
        <Original />
      </div>
    );
  });
  const setPending = renderSidebar();
  const slot = getSlot();
  const slotButton = populateSlot(slot);

  expect(
    getThreadList().querySelector("[data-sidebar-sticky-stack]"),
  ).not.toBeNull();
  expect(screen.queryByTestId("replacement-thread-list")).toBeNull();
  setPending(child.id, true);
  const pendingLink = await screen.findByRole("link", {
    name: /open child task.*needs you/i,
  });
  expect(slot.nextElementSibling).toBe(pendingLink.closest("section"));
  expect(pendingLink.closest("section")?.nextElementSibling).toBe(
    getThreadList(),
  );
  expect(
    slotButton.compareDocumentPosition(pendingLink) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  pendingLink.focus();
  expect(document.activeElement).toBe(pendingLink);

  await act(async () => {
    ready = true;
    resolveList();
  });
  await screen.findByTestId("replacement-thread-list");
  expect(getSlot()).toBe(slot);

  vi.spyOn(console, "error").mockImplementation(() => {});
  act(() =>
    registerThreadList(() => {
      throw new Error("Broken test replacement");
    }),
  );
  await waitFor(() =>
    expect(screen.queryByTestId("replacement-thread-list")).toBeNull(),
  );
  expect(
    getThreadList().querySelector("[data-sidebar-sticky-stack]"),
  ).not.toBeNull();
  expect(getSlot()).toBe(slot);
  expect(screen.getByRole("button", { name: "Plugin shortcut" })).toBe(
    slotButton,
  );
  expect(
    screen.getByRole("link", { name: /open child task.*needs you/i }),
  ).toBe(pendingLink);
});

it("hides Needs You, the plugin slot and list during compact Customize and restores them", async () => {
  registerThreadList(() => <p>Plugin list</p>);
  const setPending = renderSidebar({ compact: true });
  setPending(child.id, true);
  await screen.findByRole("region", { name: "Needs you, 1 thread" });
  const slot = getSlot();
  const slotButton = populateSlot(slot);

  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "Toggle Sidebar" })
        .getAttribute("aria-expanded"),
    ).toBe("true"),
  );
  fireEvent.contextMenu(screen.getByRole("button", { name: "New thread" }));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Customize sidebar" }),
  );
  expect(screen.queryByRole("region", { name: /needs you/i })).toBeNull();
  expect(getSlot()).toBe(slot);
  expect(slot.classList.contains("hidden")).toBe(true);
  expect(getThreadList().hasAttribute("inert")).toBe(true);
  setPending(parent.id, true);

  fireEvent.click(screen.getByRole("button", { name: "Back to sidebar" }));
  await screen.findByRole("region", { name: "Needs you, 2 threads" });
  expect(getSlot()).toBe(slot);
  expect(slot.classList.contains("hidden")).toBe(false);
  expect(screen.getByRole("button", { name: "Plugin shortcut" })).toBe(
    slotButton,
  );
  expect(getThreadList().hasAttribute("inert")).toBe(false);
});
