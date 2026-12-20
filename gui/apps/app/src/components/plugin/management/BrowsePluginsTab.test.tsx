// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { MemoryRouter, useLocation } from "react-router";
import type {
  PluginCatalogSearchData,
  PluginCatalogSearchEntry,
} from "@/hooks/queries/plugin-catalog-queries";
import type { InstalledPlugin } from "@cloudroom/server-contract";
import { makeInstalledPlugin } from "@/test/fixtures/plugins";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import type { AddPluginInitial } from "./AddPluginDialog";
import { BrowsePluginsTab } from "./BrowsePluginsTab";

const MEMORY_ENTRY: PluginCatalogSearchEntry = {
  entryId: "memory",
  pluginId: "memory",
  displayName: "Memory",
  description: "Durable memory for agents.",
  icon: "Brain",
  iconUrl: null,
  iconTinted: false,
  categoryId: "memory-and-context",
  category: "Memory & Context",
  screenshots: [],
  collections: [],
  publishedAt: "2026-08-20T00:00:00Z",
  source: "builtin:memory",
  repositoryUrl: null,
  marketplace: "room-official",
  marketplaceDisplayName: "Cloudroom Official",
  publisherKey: "room-official",
  publisherLabel: "Cloudroom Official",
  official: true,
  author: {
    name: "BB",
    github: "get-bb",
    url: "https://github.com/get-bb",
  },
  installed: false,
  installs: 4_210,
  compatible: true,
  incompatibleReason: null,
};

const SECURITY_ENTRY: PluginCatalogSearchEntry = {
  ...MEMORY_ENTRY,
  entryId: "security",
  pluginId: "security",
  displayName: "Security",
  description: "Protect agent work.",
  categoryId: "security",
  category: "Security",
  publishedAt: undefined,
  installs: 900,
};

const TASKS_ENTRY: PluginCatalogSearchEntry = {
  ...MEMORY_ENTRY,
  entryId: "tasks",
  pluginId: "tasks",
  displayName: "Tasks",
  description: "Track work.",
  categoryId: "tasks-and-workflows",
  category: "Tasks & Workflows",
  publishedAt: "2026-08-25T00:00:00Z",
  installs: null,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubApi(
  data: PluginCatalogSearchData,
  plugins: InstalledPlugin[] = [],
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/v1/plugin-catalog/search")) {
        return jsonResponse({
          results: data.entries,
          collections: data.collections,
        });
      }
      if (url === "/api/v1/plugins") {
        return jsonResponse({ enabled: true, plugins });
      }
      return jsonResponse({ error: "not found" }, 404);
    }),
  );
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location-search">{location.search}</output>;
}

function renderBrowse({
  data,
  plugins = [],
  initialEntry = "/plugins",
  onInstall = vi.fn(),
  onOpenPlugin = vi.fn(),
}: {
  data: PluginCatalogSearchData;
  plugins?: InstalledPlugin[];
  initialEntry?: string;
  onInstall?: Mock<(initial: AddPluginInitial) => void>;
  onOpenPlugin?: Mock<(pluginId: string, trigger: HTMLButtonElement) => void>;
}) {
  stubApi(data, plugins);
  const { wrapper } = createQueryClientTestHarness();
  render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <BrowsePluginsTab
        actions={null}
        onInstall={onInstall}
        onOpenPlugin={onOpenPlugin}
      />
      <LocationProbe />
    </MemoryRouter>,
    { wrapper },
  );
  return { onInstall, onOpenPlugin };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("BrowsePluginsTab", () => {
  it("shows official and community plugins separately and folds third-party plugins by install count", async () => {
    const thirdParty = (
      entry: PluginCatalogSearchEntry,
    ): PluginCatalogSearchEntry => ({
      ...entry,
      marketplace: "bb-community",
      official: false,
    });
    renderBrowse({
      data: {
        entries: [
          {
            ...thirdParty(MEMORY_ENTRY),
            entryId: "dispatch",
            pluginId: "dispatch",
            displayName: "Dispatch",
            publisherLabel: "Cloudroom Community",
          },
          TASKS_ENTRY,
          thirdParty({ ...SECURITY_ENTRY, installed: true }),
          thirdParty(MEMORY_ENTRY),
        ],
        collections: [],
      },
      plugins: [
        makeInstalledPlugin({ id: "security", name: "Security" }),
        makeInstalledPlugin({ id: "my-local", name: "My local plugin" }),
      ],
    });

    const titles = () =>
      screen
        .getAllByRole("button", { name: /^Open .* details$/u })
        .map((button) => button.textContent);
    await screen.findByRole("button", { name: "Open Tasks details" });
    expect(
      screen
        .getByRole("button", { name: /^Cloudroom Official, 1 plugin/u })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      screen
        .getByRole("button", { name: /^Your plugins, 1 plugin/u })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(titles()).toEqual(["Tasks", "Dispatch", "My local plugin"]);
    const community = screen.getByRole("button", {
      name: /^Cloudroom Community, 1 plugin/u,
    });
    fireEvent.click(community);
    expect(titles()).toEqual(["Tasks", "My local plugin"]);
    fireEvent.click(community);

    const fold = screen.getByRole("button", {
      name: /^Third-party compatible, 2 plugins/u,
    });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(fold);
    expect(screen.getByTestId("location-search").textContent).toBe(
      "?section=third-party",
    );
    expect(titles()).toEqual([
      "Tasks",
      "Dispatch",
      "My local plugin",
      "Memory",
      "Security",
    ]);
    expect(screen.getByRole("button", { name: "Install Memory" })).toBeTruthy();
    expect(
      screen.getByRole("switch", { name: "Disable Security" }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Security, 1 plugin" }));
    expect(screen.getByTestId("location-search").textContent).toBe(
      "?section=third-party&category=security",
    );
    expect(titles()).toEqual([
      "Tasks",
      "Dispatch",
      "My local plugin",
      "Security",
    ]);
  });

  it("filters by search, Installed, and Updates through the URL", async () => {
    renderBrowse({
      data: {
        entries: [
          MEMORY_ENTRY,
          { ...SECURITY_ENTRY, installed: true },
          { ...TASKS_ENTRY, installed: true },
        ],
        collections: [],
      },
      plugins: [
        makeInstalledPlugin({
          id: "security",
          name: "Security",
          provenance: "catalog",
          changedAt: 100,
          updateState: { availableVersion: "2.0.0" },
        }),
        makeInstalledPlugin({
          id: "tasks",
          name: "Tasks",
          provenance: "builtin",
          enabled: true,
          defaultEnabled: true,
          changedAt: 900,
        }),
        makeInstalledPlugin({
          id: "backup-login",
          name: "Backup Login",
          provenance: "builtin",
          enabled: false,
          defaultEnabled: false,
          changedAt: 800,
        }),
        makeInstalledPlugin({
          id: "my-tool",
          name: "My tool",
          provenance: "direct",
          changedAt: 500,
        }),
      ],
    });

    await screen.findByRole("switch", { name: "Disable Security" });
    expect(screen.getByRole("radio", { name: "Updates 1" })).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: "Installed" }));
    expect(screen.getByTestId("location-search").textContent).toBe(
      "?view=installed",
    );
    expect(screen.queryByText("Memory")).toBeNull();
    expect(
      screen.getByRole("button", { name: /^Your plugins, 2 plugins/u }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /^Preinstalled, 2 plugins/u }),
    ).toBeTruthy();
    // User-added/enabled plugins appear first (most recent to least recent), followed by Preinstalled.
    expect(
      screen
        .getAllByRole("button", { name: /^Open .* details$/u })
        .map((button) => button.textContent),
    ).toEqual(["My tool", "Security", "Tasks", "Backup Login"]);

    fireEvent.click(screen.getByRole("radio", { name: "Updates 1" }));
    expect(screen.queryByText("My tool")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Update to 2.0.0" }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: "All" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Search plugins" }), {
      target: { value: "durable" },
    });
    expect(screen.getByText("Memory")).toBeTruthy();
    expect(screen.queryByText("Security")).toBeNull();
    await waitFor(() => {
      expect(screen.getByTestId("location-search").textContent).toBe(
        "?query=durable",
      );
    });

    // A filter click before the search reaches the URL keeps both.
    fireEvent.change(screen.getByRole("textbox", { name: "Search plugins" }), {
      target: { value: "secur" },
    });
    fireEvent.click(screen.getByRole("radio", { name: "Installed" }));
    expect(screen.getByTestId("location-search").textContent).toBe(
      "?query=secur&view=installed",
    );
  });

  it("uses the shared error state and retries the catalog", async () => {
    let searchAttempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/v1/plugin-catalog/search")) {
          searchAttempts += 1;
          return searchAttempts === 1
            ? jsonResponse({ error: "unavailable" }, 503)
            : jsonResponse({ results: [MEMORY_ENTRY], collections: [] });
        }
        if (url === "/api/v1/plugins") {
          return jsonResponse({ enabled: true, plugins: [] });
        }
        return jsonResponse({ error: "not found" }, 404);
      }),
    );
    const { wrapper } = createQueryClientTestHarness();
    render(
      <MemoryRouter>
        <BrowsePluginsTab
          actions={null}
          onInstall={() => undefined}
          onOpenPlugin={() => undefined}
        />
      </MemoryRouter>,
      { wrapper },
    );

    expect((await screen.findByRole("alert")).textContent).toContain(
      "The plugin catalog is not available.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Memory")).toBeTruthy();
    expect(searchAttempts).toBe(2);
  });

  it("installs from the row and opens details from anywhere on it", async () => {
    const { onInstall, onOpenPlugin } = renderBrowse({
      data: { entries: [MEMORY_ENTRY], collections: [] },
    });

    fireEvent.click(
      await screen.findByRole("button", { name: "Install Memory" }),
    );
    expect(onInstall).toHaveBeenCalledWith(
      expect.objectContaining(MEMORY_ENTRY),
    );
    expect(onOpenPlugin).not.toHaveBeenCalled();

    const open = screen.getByRole("button", { name: "Open Memory details" });
    fireEvent.click(screen.getByText("Durable memory for agents."));
    expect(onOpenPlugin).toHaveBeenCalledWith(
      "memory",
      open,
      "room-official",
      "",
    );
  });

  it("ranks Cloudroom at the top during search, hides always-on built-ins, and folds third-party on strong matches", async () => {
    const repoSync: PluginCatalogSearchEntry = {
      ...MEMORY_ENTRY,
      entryId: "repo-sync",
      pluginId: "repo-sync",
      displayName: "RepoSync",
      description: "Sync repositories.",
      categoryId: "cloud-and-remote",
      category: "Cloud & Remote",
    };
    const builtInGpu: PluginCatalogSearchEntry = {
      ...MEMORY_ENTRY,
      entryId: "gpu",
      pluginId: "gpu",
      displayName: "GPU",
      description: "Rent GPU boxes for repo training.",
      installed: true,
    };
    const bbReports: PluginCatalogSearchEntry = {
      ...MEMORY_ENTRY,
      entryId: "notify-feed",
      pluginId: "notify-feed",
      displayName: "Notify Feed",
      description: "Daily reports for agents.",
      marketplace: "bb-community",
      marketplaceDisplayName: "BB Community",
      publisherLabel: "BB Community",
      official: false,
    };
    const bbOnly: PluginCatalogSearchEntry = {
      ...bbReports,
      entryId: "zebra-widget",
      pluginId: "zebra-widget",
      displayName: "Zebra Widget",
      description: "Unique third-party widget.",
    };
    renderBrowse({
      data: {
        entries: [bbReports, bbOnly, repoSync, builtInGpu],
        collections: [],
      },
      plugins: [
        makeInstalledPlugin({
          id: "gpu",
          name: "GPU",
          alwaysEnabled: true,
          provenance: "builtin",
        }),
      ],
    });

    await screen.findByRole("button", { name: "Open RepoSync details" });
    expect(screen.queryByText("Built into Cloudroom")).toBeNull();
    expect(screen.queryByText("GPU")).toBeNull();

    // Strong Cloudroom match: RepoSync on top, always-on GPU hidden, third-party folded shut.
    const input = screen.getByRole("textbox", { name: "Search plugins" });
    fireEvent.change(input, { target: { value: "repo" } });
    expect(
      screen
        .getAllByRole("button", { name: /^Open .* details$/u })
        .map((button) => button.textContent),
    ).toEqual(["RepoSync"]);
    expect(screen.queryByText("GPU")).toBeNull();
    expect(screen.queryByText("Built in")).toBeNull();
    expect(screen.queryByText("Built into Cloudroom")).toBeNull();
    const fold = screen.getByRole("button", {
      name: /^Third-party compatible/u,
    });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(fold);
    expect(screen.getByText("Notify Feed")).toBeTruthy();

    // Third-party-only match auto-expands Third-party compatible.
    fireEvent.change(input, { target: { value: "zebra" } });
    expect(screen.getByText("Zebra Widget")).toBeTruthy();
  });
});
