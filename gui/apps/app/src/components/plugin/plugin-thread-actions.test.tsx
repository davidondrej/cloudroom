// @vitest-environment jsdom

import { useEffect, useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { makeThreadListEntry } from "@cloudroom/test-helpers/domain-fixtures";
import { ThreadActionsMenu } from "@/components/thread/ThreadActionsMenu";
import { appToast } from "@/components/ui/app-toast";
import { sidebarNavigationQueryKey } from "@/hooks/queries/query-keys";
import {
  resetPluginSlotStoreForTest,
  setPluginSlotRegistrations,
  type PluginThreadActionSlot,
} from "@/lib/plugins/slots";
import { makePluginRegistrationSet } from "@/test/fixtures/plugins";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { PluginAppOverlays } from "./PluginAppOverlays";
import { PluginThreadActionsContextMenu } from "./PluginThreadActionsMenu";
import {
  toThreadActionTarget,
  usePluginThreadActions,
} from "./plugin-thread-actions";

vi.mock("@/components/thread/ThreadActionsProvider", () => ({
  useThreadActions: () => ({}),
}));

const thread = makeThreadListEntry({
  id: "thr_1",
  environmentId: "env_1",
  environmentPath: "/code/app",
});

function setup(
  actions: readonly Omit<PluginThreadActionSlot, "pluginId" | "generation">[],
  menu: React.ReactNode,
) {
  setPluginSlotRegistrations(
    "demo",
    makePluginRegistrationSet({ threadActions: actions }),
  );
  const { queryClient, wrapper } = createQueryClientTestHarness();
  queryClient.setQueryData(sidebarNavigationQueryKey(), {
    personalProject: { id: "personal", threads: [thread] },
    projects: [],
    sections: [],
  });
  render(
    <MemoryRouter>
      <PluginAppOverlays />
      {menu}
    </MemoryRouter>,
    { wrapper },
  );
}

/** They have a section of their own, between our Rename and Archive. */
function pluginItems() {
  const labels = screen
    .getAllByRole("menuitem")
    .map((item) => item.textContent);
  return labels.slice(labels.indexOf("Rename") + 1, labels.indexOf("Archive"));
}

afterEach(() => {
  cleanup();
  resetPluginSlotStoreForTest();
  vi.restoreAllMocks();
});

it("shows what plugins add to a thread's menu, with data loaded before it opens", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const toast = vi.spyOn(appToast, "error");
  const load = vi.fn();
  const mute = vi.fn();
  const base = { title: "Item", icon: "Bell" };
  setup(
    [
      {
        ...base,
        id: "mute",
        group: "b",
        useData({ threadIds }) {
          const [muted, setMuted] = useState<readonly string[] | null>(null);
          useEffect(() => {
            load(threadIds);
            setMuted(threadIds);
          }, [threadIds]);
          return muted;
        },
        item: ({ data, thread: { environment, id } }) =>
          (data as string[] | null)?.includes(id)
            ? {
                label: "Mute for",
                icon: "Bell",
                choices: {
                  hint: `In ${environment?.path}`,
                  items: [{ id: "1h", label: "1 hour" }],
                },
                run: mute,
              }
            : null,
      },
      {
        ...base,
        id: "broken",
        group: "a",
        order: 2,
        item() {
          throw new Error("no item");
        },
      },
      {
        ...base,
        id: "failing",
        group: "a",
        order: 1,
        item: () => ({
          label: "Fail",
          detail: "Always",
          icon: "Bell",
          run: () => Promise.reject(new Error("no luck")),
        }),
      },
    ],
    <ThreadActionsMenu thread={thread} />,
  );
  await vi.waitFor(() => expect(load).toHaveBeenLastCalledWith(["thr_1"]));

  const open = () =>
    fireEvent.keyDown(screen.getByRole("button", { name: "Thread actions" }), {
      key: "Enter",
    });
  open();
  expect(pluginItems()).toEqual(["FailAlways", "Mute for"]);

  fireEvent.keyDown(screen.getByRole("menuitem", { name: "Mute for" }), {
    key: "ArrowRight",
  });
  expect(await screen.findByText("In /code/app")).toBeDefined();
  fireEvent.click(screen.getByRole("menuitem", { name: "1 hour" }));
  expect(mute).toHaveBeenCalledWith(expect.objectContaining({ value: "1h" }));

  open();
  await act(async () =>
    fireEvent.click(screen.getByRole("menuitem", { name: "FailAlways" })),
  );
  expect(toast).toHaveBeenCalledWith("Plugin action failed", {
    description: "no luck",
  });
});

it("opens the same menu from a thread list that a plugin draws", async () => {
  const rename = vi.fn();
  const load = vi.fn();
  const own = { label: "Snooze", icon: "Bell", run: () => {} } as const;
  function Row() {
    const [dragging, setDragging] = useState(false);
    // Buttons alone load their data too.
    usePluginThreadActions({ ...toThreadActionTarget(thread), id: "thr_2" });
    return (
      <PluginThreadActionsContextMenu
        thread={toThreadActionTarget(thread)}
        requestRename={rename}
        inline={[{ key: "own", group: "z", action: own }]}
        dragging={dragging}
      >
        <p
          onDragStart={() => setDragging(true)}
          onDrop={() => setDragging(false)}
        >
          My row
        </p>
      </PluginThreadActionsContextMenu>
    );
  }
  setup(
    [
      {
        id: "data",
        title: "Data",
        icon: "Bell",
        group: "a",
        useData: ({ threadIds }) => load(threadIds),
        item: () => null,
      },
    ],
    <Row />,
  );
  await vi.waitFor(() =>
    expect(load).toHaveBeenLastCalledWith(["thr_1", "thr_2"]),
  );
  fireEvent.contextMenu(screen.getByText("My row"));
  expect(pluginItems()).toEqual(["Snooze"]);
  fireEvent.dragStart(screen.getByText("My row"));
  await vi.waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  fireEvent.drop(screen.getByText("My row"));
  fireEvent.contextMenu(screen.getByText("My row"));
  expect(pluginItems()).toEqual(["Snooze"]);
  expect(screen.getByRole("menuitem", { name: "Open in split" })).toBeDefined();
  fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
  expect(rename).toHaveBeenCalledWith("thr_1");
});
