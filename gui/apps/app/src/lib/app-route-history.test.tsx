// @vitest-environment jsdom

import { useState } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createStore, Provider as JotaiProvider } from "jotai";
import { PluginContext } from "@/components/plugin/plugin-context";
import { getThreadConversationCollapsedAtom } from "@/components/right-panel/store/panel-prefs";
import { threadQueryKey } from "@/hooks/queries/query-keys";
import { countPanes, findPaneByThread } from "@/lib/split-layout";
import { splitLayoutAtom } from "@/lib/split-layout/atoms";
import { SidebarHistoryNavigationControls } from "@/components/sidebar/SidebarHistoryNavigationControls";
import { useRoomNavigate } from "./plugin-sdk-hooks";
import {
  AUTOMATIONS_PLUGIN_ID,
  AUTOMATIONS_PLUGIN_PANEL_PATH,
  getPluginPanelRoutePath,
  getAutomationDetailRoutePath,
  getAutomationEditRoutePath,
  getAutomationsRoutePath,
  getSkillDetailRoutePath,
} from "./route-paths";
import {
  resetAppRouteHistoryForTest,
  useRouteStateHistoryNavigation,
} from "./app-route-history";

const TOOL_SKILL_DETAIL_ROUTE = getSkillDetailRoutePath({
  skillId: "skill_review_loop",
});

const TOOL_ROUTE_SEQUENCE = [
  "/skills",
  "/skills/registry",
  TOOL_SKILL_DETAIL_ROUTE,
  "/skills/registry/moss-skills%2Fmoss-notes",
  "/plugins",
  "/plugins/github",
] as const;

function HistoryHarness() {
  const location = useLocation();
  const navigate = useNavigate();
  const { canGoBack, canGoForward, goBack, goForward } =
    useRouteStateHistoryNavigation();

  return (
    <div>
      <div data-testid="path">{location.pathname}</div>
      <div data-testid="can-go-back">{String(canGoBack)}</div>
      <div data-testid="can-go-forward">{String(canGoForward)}</div>
      <button type="button" onClick={goBack}>
        Back
      </button>
      <button type="button" onClick={goForward}>
        Forward
      </button>
      {TOOL_ROUTE_SEQUENCE.map((path) => (
        <button key={path} type="button" onClick={() => navigate(path)}>
          {path}
        </button>
      ))}
    </div>
  );
}

function RemountableHistoryHarness() {
  const [mounted, setMounted] = useState(true);
  const navigate = useNavigate();
  return (
    <div>
      <button type="button" onClick={() => setMounted((value) => !value)}>
        toggle-harness
      </button>
      <button type="button" onClick={() => navigate("/")}>
        go-home
      </button>
      {mounted ? <HistoryHarness /> : null}
    </div>
  );
}

function SidebarControlsHarness() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <div>
      <div data-testid="path">{location.pathname}</div>
      <SidebarHistoryNavigationControls />
      {TOOL_ROUTE_SEQUENCE.map((path) => (
        <button key={path} type="button" onClick={() => navigate(path)}>
          {path}
        </button>
      ))}
    </div>
  );
}

const AUTOMATION_ROUTE = {
  projectId: "proj_standard",
  automationId: "auto_standard",
} as const;

function PluginNavigationHarness() {
  const location = useLocation();
  const navigate = useNavigate();
  const pluginNavigate = useRoomNavigate();
  const detailPath = getAutomationDetailRoutePath(AUTOMATION_ROUTE);
  const editSubPath = `${AUTOMATION_ROUTE.projectId}/${AUTOMATION_ROUTE.automationId}/edit`;
  const detailSubPath = `${AUTOMATION_ROUTE.projectId}/${AUTOMATION_ROUTE.automationId}`;

  return (
    <div>
      <div data-testid="path">{location.pathname}</div>
      <button type="button" onClick={() => navigate(detailPath)}>
        Open detail
      </button>
      <button
        type="button"
        onClick={() =>
          pluginNavigate.toPluginPanel(AUTOMATIONS_PLUGIN_PANEL_PATH, {
            subPath: editSubPath,
          })
        }
      >
        Edit from detail
      </button>
      <button
        type="button"
        onClick={() =>
          pluginNavigate.toPluginPanel(AUTOMATIONS_PLUGIN_PANEL_PATH, {
            subPath: editSubPath,
          })
        }
      >
        Open direct edit
      </button>
      <button
        type="button"
        onClick={() =>
          pluginNavigate.toCompose({
            initialPrompt: "Edit this automation",
          })
        }
      >
        Redirect edit to compose
      </button>
      <button
        type="button"
        onClick={() =>
          pluginNavigate.toPluginPanel(AUTOMATIONS_PLUGIN_PANEL_PATH, {
            subPath: detailSubPath,
            replace: true,
          })
        }
      >
        Exit edit
      </button>
      <button type="button" onClick={() => navigate(-1)}>
        Native back
      </button>
    </div>
  );
}

function RemountablePluginNavigationHarness() {
  const [mountKey, setMountKey] = useState(0);
  return (
    <>
      <button type="button" onClick={() => setMountKey((value) => value + 1)}>
        Remount plugin
      </button>
      <PluginContext.Provider value={AUTOMATIONS_PLUGIN_ID}>
        <PluginNavigationHarness key={mountKey} />
      </PluginContext.Provider>
    </>
  );
}

async function clickAndExpectPath(label: string, path: string) {
  fireEvent.click(screen.getByRole("button", { name: label }));
  await waitFor(() => {
    expect(screen.getByTestId("path").textContent).toBe(path);
  });
}

async function expectSidebarButtonState(
  label: "Go back" | "Go forward",
  disabled: boolean,
) {
  await waitFor(() => {
    expect(
      (screen.getByRole("button", { name: label }) as HTMLButtonElement)
        .disabled,
    ).toBe(disabled);
  });
}

describe("useRouteStateHistoryNavigation", () => {
  afterEach(() => {
    cleanup();
    resetAppRouteHistoryForTest();
  });

  it("keeps the stack when the controls remount across sidebar layouts", async () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <RemountableHistoryHarness />
      </MemoryRouter>,
    );
    await clickAndExpectPath("/skills", "/skills");
    expect(screen.getByTestId("can-go-back").textContent).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "toggle-harness" }));
    expect(screen.queryByTestId("can-go-back")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "go-home" }));
    fireEvent.click(screen.getByRole("button", { name: "toggle-harness" }));

    expect(screen.getByTestId("path").textContent).toBe("/");
    expect(screen.getByTestId("can-go-back").textContent).toBe("true");
    await clickAndExpectPath("Back", "/skills");
  });

  it("tracks every Tools route for sidebar back and forward controls", async () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <HistoryHarness />
      </MemoryRouter>,
    );

    for (const path of TOOL_ROUTE_SEQUENCE) {
      await clickAndExpectPath(path, path);
    }

    expect(screen.getByTestId("can-go-back").textContent).toBe("true");
    expect(screen.getByTestId("can-go-forward").textContent).toBe("false");

    await clickAndExpectPath("Back", "/plugins");
    await clickAndExpectPath(
      "Back",
      "/skills/registry/moss-skills%2Fmoss-notes",
    );
    await clickAndExpectPath("Back", TOOL_SKILL_DETAIL_ROUTE);
    await clickAndExpectPath("Back", "/skills/registry");
    await clickAndExpectPath("Back", "/skills");
    await clickAndExpectPath("Back", "/");

    expect(screen.getByTestId("can-go-back").textContent).toBe("false");
    expect(screen.getByTestId("can-go-forward").textContent).toBe("true");

    await clickAndExpectPath("Forward", "/skills");
    await clickAndExpectPath("Forward", "/skills/registry");
    await clickAndExpectPath("Forward", TOOL_SKILL_DETAIL_ROUTE);
    await clickAndExpectPath(
      "Forward",
      "/skills/registry/moss-skills%2Fmoss-notes",
    );
    await clickAndExpectPath("Forward", "/plugins");
    await clickAndExpectPath("Forward", "/plugins/github");
  });

  it("updates the actual sidebar arrow buttons after Tools route clicks", async () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <SidebarControlsHarness />
      </MemoryRouter>,
    );

    await expectSidebarButtonState("Go back", true);
    await expectSidebarButtonState("Go forward", true);

    await clickAndExpectPath("/skills", "/skills");

    await expectSidebarButtonState("Go back", false);
    await expectSidebarButtonState("Go forward", true);

    await clickAndExpectPath(TOOL_SKILL_DETAIL_ROUTE, TOOL_SKILL_DETAIL_ROUTE);
    await clickAndExpectPath("Go back", "/skills");

    await expectSidebarButtonState("Go forward", false);
  });

  it("redirects remounted automation edit routes without duplicate history entries", async () => {
    render(
      <MemoryRouter initialEntries={[getAutomationsRoutePath()]}>
        <RemountablePluginNavigationHarness />
      </MemoryRouter>,
    );

    const detailPath = getAutomationDetailRoutePath(AUTOMATION_ROUTE);
    const editPath = getAutomationEditRoutePath(AUTOMATION_ROUTE);

    await clickAndExpectPath("Open detail", detailPath);
    await clickAndExpectPath("Edit from detail", editPath);
    await clickAndExpectPath("Remount plugin", editPath);
    await clickAndExpectPath("Redirect edit to compose", "/");
    await clickAndExpectPath("Native back", detailPath);
    await clickAndExpectPath("Native back", getAutomationsRoutePath());

    await clickAndExpectPath("Open direct edit", editPath);
    await clickAndExpectPath("Remount plugin", editPath);
    await clickAndExpectPath("Redirect edit to compose", "/");
    await clickAndExpectPath("Native back", getAutomationsRoutePath());
  });

  it("opens toThread({ split: true }) in a split pane and honors replace", async () => {
    const store = createStore();
    store.set(splitLayoutAtom, {
      root: {
        type: "pane",
        paneId: "pane-1",
        content: { kind: "thread", projectId: "p1", threadId: "t1" },
      },
      focusedPaneId: "pane-1",
    });
    const queryClient = new QueryClient();
    for (const id of ["t2", "t3"]) {
      queryClient.setQueryData(threadQueryKey(id), { id, projectId: "p1" });
    }
    function SplitHarness() {
      const location = useLocation();
      const navigate = useNavigate();
      const pluginNavigate = useRoomNavigate();
      return (
        <div>
          <div data-testid="path">{location.pathname}</div>
          <button
            type="button"
            onClick={() => pluginNavigate.toThread("t2", { split: true })}
          >
            Split t2
          </button>
          <button
            type="button"
            onClick={() =>
              pluginNavigate.toThread("t3", { split: true, replace: true })
            }
          >
            Split t3 in place
          </button>
          <button type="button" onClick={() => navigate(-1)}>
            Native back
          </button>
        </div>
      );
    }
    render(
      <QueryClientProvider client={queryClient}>
        <JotaiProvider store={store}>
          <MemoryRouter initialEntries={["/projects/p1/threads/t1"]}>
            <PluginContext.Provider value="demo">
              <SplitHarness />
            </PluginContext.Provider>
          </MemoryRouter>
        </JotaiProvider>
      </QueryClientProvider>,
    );

    await clickAndExpectPath("Split t2", "/projects/p1/threads/t2");
    await clickAndExpectPath("Split t3 in place", "/projects/p1/threads/t3");
    const layout = store.get(splitLayoutAtom);
    expect(countPanes(layout!.root)).toBe(3);
    expect(layout!.focusedPaneId).toBe(
      findPaneByThread(layout!.root, "t3")?.paneId,
    );
    await clickAndExpectPath("Native back", "/projects/p1/threads/t1");
  });

  it("expands a collapsed conversation when toThread opens it, plain or split", async () => {
    const store = createStore();
    const queryClient = new QueryClient();
    for (const id of ["t2", "t3"]) {
      queryClient.setQueryData(threadQueryKey(id), { id, projectId: "p1" });
      store.set(getThreadConversationCollapsedAtom(id), true);
    }
    function ExpandHarness() {
      const location = useLocation();
      const pluginNavigate = useRoomNavigate();
      return (
        <div>
          <div data-testid="path">{location.pathname}</div>
          <button type="button" onClick={() => pluginNavigate.toThread("t2")}>
            Open t2
          </button>
          <button
            type="button"
            onClick={() => pluginNavigate.toThread("t3", { split: true })}
          >
            Split t3
          </button>
        </div>
      );
    }
    render(
      <QueryClientProvider client={queryClient}>
        <JotaiProvider store={store}>
          <MemoryRouter initialEntries={["/projects/p1/threads/t1"]}>
            <PluginContext.Provider value="demo">
              <ExpandHarness />
            </PluginContext.Provider>
          </MemoryRouter>
        </JotaiProvider>
      </QueryClientProvider>,
    );

    await clickAndExpectPath("Open t2", "/projects/p1/threads/t2");
    await clickAndExpectPath("Split t3", "/projects/p1/threads/t3");
    expect(store.get(getThreadConversationCollapsedAtom("t2"))).toBe(false);
    expect(store.get(getThreadConversationCollapsedAtom("t3"))).toBe(false);
  });

  it("keeps Automations on its plugin panel route", async () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <RemountablePluginNavigationHarness />
      </MemoryRouter>,
    );

    const editSubPath = `${AUTOMATION_ROUTE.projectId}/${AUTOMATION_ROUTE.automationId}/edit`;
    await clickAndExpectPath(
      "Open direct edit",
      getPluginPanelRoutePath({
        pluginId: AUTOMATIONS_PLUGIN_ID,
        path: AUTOMATIONS_PLUGIN_PANEL_PATH,
        subPath: editSubPath,
      }),
    );
  });
});
