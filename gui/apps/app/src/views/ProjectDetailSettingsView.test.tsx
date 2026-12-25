// @vitest-environment jsdom

import { startTransition, useEffect, useLayoutEffect, useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { Host, ProjectExecutionDefaults } from "@cloudroom/domain";
import { makeHost } from "@cloudroom/test-helpers/domain-fixtures";
import { MemoryRouter, Route, Router, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sdk } from "@/lib/net/sdk";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { makeSystemConfig } from "@/test/fixtures/system-config";
import { SETTINGS_PROJECT_ROUTE_PATH } from "@cloudroom/client-core";
import { ProjectDetailSettingsView } from "./ProjectDetailSettingsView";

vi.mock("@/lib/net/sdk", () => ({
  sdk: {
    hosts: {
      cloneDefaultPath: vi.fn(),
      directory: vi.fn(),
      list: vi.fn(),
      pathsExist: vi.fn(),
      pickFolder: vi.fn(),
    },
    projects: {
      defaultExecutionOptions: vi.fn(),
      delete: vi.fn(),
      sources: { add: vi.fn(), delete: vi.fn(), update: vi.fn() },
      update: vi.fn(),
    },
    system: { config: vi.fn() },
  },
}));

vi.mock("@/lib/net/socket", () => ({
  wsManager: { subscribe: vi.fn(), unsubscribe: vi.fn() },
}));

const hostDaemonState = vi.hoisted(() => ({
  supportsNativeFolderPicker: false,
}));

vi.mock("@/hooks/useHostDaemon", () => ({
  useHostDaemon: () => ({
    localDaemonHostId: "host_primary",
    localHostId: "host_primary",
    hasDaemon: true,
    supportsNativeFolderPicker: hostDaemonState.supportsNativeFolderPicker,
    platform: "darwin",
    isLocalDaemonHost: (hostId: string | null) => hostId === "host_primary",
  }),
}));

const NOW = Date.now();

function host(overrides: Partial<Host> & Pick<Host, "id" | "name">): Host {
  return makeHost({ lastSeenAt: NOW, ...overrides });
}

const primaryHost = host({ id: "host_primary", name: "MacBook Pro" });
const remoteHost = host({ id: "host_remote", name: "dev-vm" });
const offlineHost = host({
  id: "host_offline",
  name: "old-laptop",
  status: "disconnected",
});

interface SourceFixture {
  hostId: string;
  path: string;
}

function stubSidebarBootstrapFetch(
  sources: SourceFixture[],
  options: { status?: number; projectId?: string } = {},
): void {
  const projectId = options.projectId ?? "proj_bb";
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          sections: [],
          projects: [
            {
              id: projectId,
              kind: "standard",
              name: "bb",
              gitRemoteUrl: "git@github.com:get-bb/bb.git",
              createdAt: NOW - 86_400_000,
              updatedAt: NOW,
              sources: sources.map((source, index) => ({
                id: `src_${index}`,
                projectId,
                type: "local_path",
                hostId: source.hostId,
                path: source.path,
                isDefault: index === 0,
                createdAt: NOW,
                updatedAt: NOW,
              })),
              defaultExecutionOptions: null,
              threads: [{ id: "thr_1", projectId }],
            },
          ],
          personalProject: {
            id: "proj_personal",
            kind: "personal",
            name: "Personal",
            gitRemoteUrl: null,
            createdAt: NOW,
            updatedAt: NOW,
            sources: [],
            defaultExecutionOptions: null,
            threads: [],
          },
        }),
        {
          status: options.status ?? 200,
          headers: { "content-type": "application/json" },
        },
      ),
    ),
  );
}

function renderView(projectId = "proj_bb") {
  const { wrapper } = createQueryClientTestHarness();
  return render(
    <MemoryRouter initialEntries={[`/settings/projects/${projectId}`]}>
      <Routes>
        <Route
          path={SETTINGS_PROJECT_ROUTE_PATH}
          element={<ProjectDetailSettingsView />}
        />
        <Route path="/settings/projects" element={<p>Projects list</p>} />
      </Routes>
    </MemoryRouter>,
    { wrapper },
  );
}

beforeEach(() => {
  vi.mocked(sdk.system.config).mockResolvedValue(
    makeSystemConfig({
      primaryHostId: "host_primary",
      primaryHostPlatform: "darwin",
    }),
  );
  vi.mocked(sdk.hosts.list).mockResolvedValue([
    primaryHost,
    remoteHost,
    offlineHost,
  ]);
  vi.mocked(sdk.hosts.pathsExist).mockResolvedValue({ existence: {} });
  vi.mocked(sdk.hosts.cloneDefaultPath).mockResolvedValue({
    path: "/home/me/bb",
  });
  vi.mocked(sdk.projects.defaultExecutionOptions).mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  hostDaemonState.supportsNativeFolderPicker = false;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("ProjectDetailSettingsView", () => {
  it("keeps checkout counts in sync with the show-all machine toggle", async () => {
    const sandbox = host({
      id: "host_sandbox",
      name: "Sandbox",
      type: "ephemeral",
    });
    vi.mocked(sdk.hosts.list).mockResolvedValue([
      primaryHost,
      remoteHost,
      sandbox,
    ]);
    stubSidebarBootstrapFetch(
      [primaryHost, remoteHost, sandbox].map((machine) => ({
        hostId: machine.id,
        path: `/repos/${machine.id}`,
      })),
    );
    renderView();
    await screen.findByRole("heading", { name: "bb" });
    expect(screen.getByText(/2 of 2 machines/)).toBeDefined();
    expect(screen.queryByRole("link", { name: sandbox.name })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show all machines" }));
    expect(screen.getByText(/3 of 3 machines/)).toBeDefined();
    expect(screen.getByRole("link", { name: sandbox.name })).toBeDefined();
    fireEvent.click(
      screen.getByRole("button", { name: "Show fewer machines" }),
    );
    expect(screen.getByText(/2 of 2 machines/)).toBeDefined();
    expect(screen.queryByRole("link", { name: sandbox.name })).toBeNull();
  });

  it("lists every paired machine with its checkout or a set-up action", async () => {
    stubSidebarBootstrapFetch([
      { hostId: "host_primary", path: "/Users/me/bb" },
    ]);

    renderView();

    expect(await screen.findByRole("heading", { name: "bb" })).toBeDefined();
    expect(screen.getByText("/Users/me/bb")).toBeDefined();
    expect(
      screen.getByText("github.com/get-bb/bb · 1 of 3 machines · 1 thread"),
    ).toBeDefined();
    expect(screen.getAllByText("Not set up on this machine")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Set up" })).toBeDefined();
    expect(
      screen.getByRole("button", { name: "Offline" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(
      screen.getByRole("link", { name: "dev-vm" }).getAttribute("href"),
    ).toBe("/settings/machines/host_remote");
  });

  it("opens the machine setup dialog for a remote machine", async () => {
    stubSidebarBootstrapFetch([
      { hostId: "host_primary", path: "/Users/me/bb" },
    ]);

    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "Set up" }));

    expect(await screen.findByText("Set up bb on dev-vm")).toBeDefined();
  });

  it("opens the path dialog when the local machine has no checkout", async () => {
    stubSidebarBootstrapFetch([{ hostId: "host_remote", path: "/home/me/bb" }]);

    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "Set up" }));

    expect(await screen.findByText("Add project source")).toBeDefined();
  });

  it("refuses to remove the last checkout but removes an extra one", async () => {
    stubSidebarBootstrapFetch([
      { hostId: "host_primary", path: "/Users/me/bb" },
      { hostId: "host_remote", path: "/home/me/bb" },
    ]);
    vi.mocked(sdk.projects.sources.delete).mockResolvedValue({ ok: true });

    renderView();
    fireEvent.pointerDown(
      await screen.findByRole("button", { name: "dev-vm checkout actions" }),
      { button: 0 },
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Remove checkout" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: /^Remove/ }));

    await waitFor(() =>
      expect(sdk.projects.sources.delete).toHaveBeenCalledWith({
        projectId: "proj_bb",
        sourceId: "src_1",
      }),
    );
  });

  it("disables removal when the project has a single checkout", async () => {
    stubSidebarBootstrapFetch([
      { hostId: "host_primary", path: "/Users/me/bb" },
    ]);

    renderView();
    fireEvent.pointerDown(
      await screen.findByRole("button", {
        name: "MacBook Pro checkout actions",
      }),
      { button: 0 },
    );

    const remove = await screen.findByRole("menuitem", {
      name: "Remove checkout",
    });
    expect(remove.getAttribute("aria-disabled")).toBe("true");
  });

  it("shows derived thread defaults when the project has run threads", async () => {
    stubSidebarBootstrapFetch([
      { hostId: "host_primary", path: "/Users/me/bb" },
    ]);
    const defaults: ProjectExecutionDefaults = {
      providerId: "codex",
      model: "gpt-6-astra",
      serviceTier: "default",
      reasoningLevel: "medium",
      permissionMode: "auto",
    };
    vi.mocked(sdk.projects.defaultExecutionOptions).mockResolvedValue(defaults);

    renderView();

    expect(await screen.findByText("gpt-6-astra")).toBeDefined();
    expect(screen.getByText("codex")).toBeDefined();
    expect(screen.queryByText(/^No threads have run here yet/u)).toBeNull();
  });

  it("distinguishes a failed defaults load from an empty one", async () => {
    stubSidebarBootstrapFetch([
      { hostId: "host_primary", path: "/Users/me/bb" },
    ]);
    vi.mocked(sdk.projects.defaultExecutionOptions).mockRejectedValue(
      new Error("boom"),
    );

    renderView();

    expect(
      await screen.findByText("Couldn't load thread defaults."),
    ).toBeDefined();
    expect(screen.queryByText(/^No threads have run here yet/u)).toBeNull();
  });

  it("deletes the project and returns to the list", async () => {
    stubSidebarBootstrapFetch([
      { hostId: "host_primary", path: "/Users/me/bb" },
    ]);
    vi.mocked(sdk.projects.delete).mockResolvedValue({ ok: true });

    renderView();
    fireEvent.click(
      await screen.findByRole("button", { name: "Delete project" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Delete project" }),
    );

    await waitFor(() =>
      expect(sdk.projects.delete).toHaveBeenCalledWith({
        projectId: "proj_bb",
      }),
    );
    expect(await screen.findByText("Projects list")).toBeDefined();
  });

  it("explains a project that no longer exists", async () => {
    stubSidebarBootstrapFetch([], { projectId: "proj_other" });

    renderView("proj_missing");

    expect(
      await screen.findByText("This project no longer exists."),
    ).toBeDefined();
  });

  it("updates the local checkout folder through the path dialog", async () => {
    stubSidebarBootstrapFetch([
      { hostId: "host_primary", path: "/Users/me/bb" },
    ]);
    vi.mocked(sdk.hosts.directory).mockResolvedValue({
      directory: "/Users/me/bb-next",
      parent: "/Users/me",
      entries: [],
      roots: ["/"],
    });
    vi.mocked(sdk.projects.sources.update).mockResolvedValue({
      id: "src_0",
      projectId: "proj_bb",
      type: "local_path",
      hostId: "host_primary",
      path: "/Users/me/bb-next",
      isDefault: true,
      createdAt: NOW,
      updatedAt: NOW,
    });

    renderView();
    fireEvent.pointerDown(
      await screen.findByRole("button", {
        name: "MacBook Pro checkout actions",
      }),
      { button: 0 },
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Change folder" }),
    );
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Save path" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save path" }));

    await waitFor(() =>
      expect(sdk.projects.sources.update).toHaveBeenCalledWith({
        projectId: "proj_bb",
        sourceId: "src_0",
        type: "local_path",
        path: "/Users/me/bb-next",
      }),
    );
  });

  it("resets open checkout and action dialogs when switching projects", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              sections: [],
              projects: [
                {
                  id: "proj_a",
                  kind: "standard",
                  name: "alpha",
                  gitRemoteUrl: "git@github.com:org/alpha.git",
                  createdAt: NOW - 86_400_000,
                  updatedAt: NOW,
                  sources: [
                    {
                      id: "src_a",
                      projectId: "proj_a",
                      type: "local_path",
                      hostId: "host_primary",
                      path: "/Users/me/alpha",
                      isDefault: true,
                      createdAt: NOW,
                      updatedAt: NOW,
                    },
                  ],
                  defaultExecutionOptions: null,
                  threads: [],
                },
                {
                  id: "proj_b",
                  kind: "standard",
                  name: "beta",
                  gitRemoteUrl: "git@github.com:org/beta.git",
                  createdAt: NOW - 86_400_000,
                  updatedAt: NOW,
                  sources: [
                    {
                      id: "src_b",
                      projectId: "proj_b",
                      type: "local_path",
                      hostId: "host_primary",
                      path: "/Users/me/beta",
                      isDefault: true,
                      createdAt: NOW,
                      updatedAt: NOW,
                    },
                  ],
                  defaultExecutionOptions: null,
                  threads: [],
                },
              ],
              personalProject: {
                id: "proj_personal",
                kind: "personal",
                name: "Personal",
                gitRemoteUrl: null,
                createdAt: NOW,
                updatedAt: NOW,
                sources: [],
                defaultExecutionOptions: null,
                threads: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
      ),
    );
    hostDaemonState.supportsNativeFolderPicker = true;
    const leaveCommitHook: { current: (() => void) | null } = {
      current: null,
    };
    function ProjectRouteHarness() {
      const [pathname, setPathname] = useState("/settings/projects/proj_a");
      useEffect(() => {
        const handleLeave = () =>
          startTransition(() => setPathname("/settings/projects"));
        window.addEventListener("test:leave-project", handleLeave);
        return () =>
          window.removeEventListener("test:leave-project", handleLeave);
      }, []);
      useLayoutEffect(() => {
        if (pathname === "/settings/projects") {
          leaveCommitHook.current?.();
        }
      }, [pathname]);
      const navigator = {
        createHref: (to: string | { pathname?: string }) =>
          typeof to === "string" ? to : (to.pathname ?? "/"),
        go: () => {},
        push: (to: string | { pathname?: string }) =>
          setPathname(typeof to === "string" ? to : (to.pathname ?? "/")),
        replace: (to: string | { pathname?: string }) =>
          setPathname(typeof to === "string" ? to : (to.pathname ?? "/")),
      };
      return (
        <Router location={pathname} navigator={navigator}>
          <div>
            <button
              type="button"
              onClick={() => setPathname("/settings/projects/proj_a")}
            >
              Go A
            </button>
            <button
              type="button"
              onClick={() => setPathname("/settings/projects/proj_b")}
            >
              Go B
            </button>
          </div>
          <Routes>
            <Route path="/settings/projects" element={<h1>Projects list</h1>} />
            <Route
              path={SETTINGS_PROJECT_ROUTE_PATH}
              element={<ProjectDetailSettingsView />}
            />
          </Routes>
        </Router>
      );
    }
    const { wrapper } = createQueryClientTestHarness();
    render(<ProjectRouteHarness />, { wrapper });

    await screen.findByRole("heading", { name: "alpha" });
    fireEvent.click(screen.getByRole("button", { name: "Set up" }));
    expect(await screen.findByText("Set up alpha on dev-vm")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Go B", hidden: true }));
    expect(await screen.findByRole("heading", { name: "beta" })).toBeDefined();
    expect(screen.queryByText("Set up alpha on dev-vm")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Go A", hidden: true }));
    expect(await screen.findByRole("heading", { name: "alpha" })).toBeDefined();
    expect(screen.queryByText("Set up alpha on dev-vm")).toBeNull();

    // A delayed native folder pick from project A must not mutate project A even if it
    // resolves as soon as the user navigates away (after layout commit, before passive
    // useEffect cleanups flush on the next task).
    const pendingPick = Promise.withResolvers<{ path: string | null }>();
    vi.mocked(sdk.hosts.pickFolder).mockImplementation(
      () => pendingPick.promise,
    );
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "MacBook Pro checkout actions" }),
      { button: 0 },
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Change folder" }),
    );
    expect(sdk.hosts.pickFolder).toHaveBeenCalledTimes(1);

    const leftCommitted = Promise.withResolvers<void>();
    leaveCommitHook.current = () => {
      leaveCommitHook.current = null;
      const until = Date.now() + 10;
      while (Date.now() < until) {
        // Exceed React scheduler's 5ms frame interval so passive effects yield to the next task.
      }
      pendingPick.resolve({ path: "/Users/me/alpha-moved" });
      leftCommitted.resolve();
    };
    window.dispatchEvent(new Event("test:leave-project"));
    await leftCommitted.promise;
    expect(
      screen.getByRole("heading", { name: "Projects list" }),
    ).toBeDefined();
    await Promise.resolve();
    await Promise.resolve();
    await act(async () => {
      await Promise.resolve();
    });
    expect(sdk.projects.sources.update).not.toHaveBeenCalled();
  });

  it("refreshes the project creation relative time as minutes pass", async () => {
    vi.useFakeTimers();
    try {
      const createdAt = Date.now();
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              sections: [],
              projects: [
                {
                  id: "proj_bb",
                  kind: "standard",
                  name: "bb",
                  gitRemoteUrl: null,
                  createdAt,
                  updatedAt: createdAt,
                  sources: [],
                  defaultExecutionOptions: null,
                  threads: [],
                },
              ],
              personalProject: {
                id: "proj_personal",
                kind: "personal",
                name: "Personal",
                gitRemoteUrl: null,
                createdAt,
                updatedAt: createdAt,
                sources: [],
                defaultExecutionOptions: null,
                threads: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
      );

      renderView();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("just now")).toBeDefined();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3 * 60_000);
      });
      expect(screen.getByText("3m ago")).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces a failed load instead of staying on the loader", async () => {
    stubSidebarBootstrapFetch([], { status: 500 });

    renderView();

    expect(await screen.findByRole("alert")).toBeDefined();
    expect(screen.queryByText("Loading…")).toBeNull();
  });
});
