// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginThreadListProps } from "@cloudroom/plugin-sdk";
import { resetAllCrashedPluginSlotsForTest } from "@/components/plugin/PluginSlotMount";
import { SidebarProvider } from "@/components/ui/sidebar.js";
import { resetDeprecatedAliasWarningsForTests } from "@/lib/plugins/old-names";
import type { ResolvedReplacement } from "@/lib/plugins/resolvers";
import type { PluginThreadListSlot } from "@/lib/plugins/slots";
import { PluginThreadList } from "./PluginThreadList";
import {
  PluginThreadListTopSlot,
  ProjectListShell,
  TopSlotAboveContext,
} from "./project-list/action-buttons";

function pluginReplacement(
  component: (props: PluginThreadListProps) => React.ReactNode,
): ResolvedReplacement<PluginThreadListSlot> {
  return {
    kind: "plugin",
    registration: {
      pluginId: "demo",
      generation: 1,
      id: "list",
      title: "Demo list",
      component,
    },
  };
}

function renderList(
  replacement: ResolvedReplacement<PluginThreadListSlot>,
  searchQuery = "",
) {
  const ui = (query: string) => (
    <MemoryRouter>
      <SidebarProvider>
        <PluginThreadList
          replacement={replacement}
          original={<div data-testid="bb-thread-list">bb thread list</div>}
          searchQuery={query}
          onNavigate={() => {}}
        />
      </SidebarProvider>
    </MemoryRouter>
  );
  const result = render(ui(searchQuery));
  return {
    ...result,
    rerenderWith: (query: string) => result.rerender(ui(query)),
  };
}

beforeEach(() => {
  resetDeprecatedAliasWarningsForTests();
});

afterEach(() => {
  cleanup();
  resetAllCrashedPluginSlotsForTest();
  vi.restoreAllMocks();
});

describe("PluginThreadList experimental_Original alias", () => {
  it("delegates to BB's list through the alias and warns once across renders", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const seen: string[] = [];
    const { rerenderWith } = renderList(
      pluginReplacement(
        ({ experimental_Original: LegacyOriginal, searchQuery }) => {
          seen.push(searchQuery);
          return LegacyOriginal === undefined ? (
            <div>alias missing</div>
          ) : (
            <LegacyOriginal />
          );
        },
      ),
    );

    expect(screen.getByTestId("bb-thread-list")).toBeDefined();
    rerenderWith("needle");
    expect(screen.getByTestId("bb-thread-list")).toBeDefined();
    expect(seen).toEqual(["", "needle"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "experimental_Original is deprecated; use Original. Removed in bb 0.42",
    );
  });

  it("never warns for a list that reads Original", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    renderList(pluginReplacement(({ Original }) => <Original />));

    expect(screen.getByTestId("bb-thread-list")).toBeDefined();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("PluginThreadList plugin-row slot (#4955)", () => {
  it("keeps exactly one slot above the plugin list, also when it embeds or falls back to the built-in list", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const lists: Array<(props: PluginThreadListProps) => React.ReactNode> = [
      () => <div>own list</div>,
      ({ Original }) => <Original />,
      () => {
        throw new Error("crash");
      },
    ];
    for (const list of lists) {
      const { container, unmount } = render(
        <MemoryRouter>
          <SidebarProvider>
            <PluginThreadListTopSlot hidden={false} />
            <TopSlotAboveContext.Provider value>
              <PluginThreadList
                replacement={pluginReplacement(list)}
                original={<ProjectListShell>bb thread list</ProjectListShell>}
                searchQuery=""
                onNavigate={() => {}}
              />
            </TopSlotAboveContext.Provider>
          </SidebarProvider>
        </MemoryRouter>,
      );
      const slots = container.querySelectorAll("[data-sidebar-top-slot]");
      expect(slots).toHaveLength(1);
      expect(slots[0]?.closest("[data-sidebar-sticky-stack]")).toBeNull();
      unmount();
      resetAllCrashedPluginSlotsForTest();
    }
  });
});
