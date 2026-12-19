// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import type { InstalledPlugin } from "@cloudroom/server-contract";
import {
  pluginCatalogSearchQueryKey,
  pluginListQueryKey,
} from "@/hooks/queries/query-keys";
import { appToast } from "@/components/ui/app-toast.js";
import { AddPluginDialog, type AddPluginInitial } from "./AddPluginDialog";

/** A plugin that ships with Cloudroom. */
const BUNDLED: AddPluginInitial = {
  entryId: "linear",
  pluginId: "linear",
  marketplace: "room-official",
  displayName: "Linear",
  description: "Shows your Linear issues. Then a lot more about it.",
  author: { name: "Cloudroom", github: null, url: null },
  icon: "Github",
  iconUrl: null,
  iconTinted: false,
  source: "builtin:linear",
};
/** A plugin somebody listed in the open catalog. */
const LISTED: AddPluginInitial = {
  ...BUNDLED,
  entryId: "notes",
  pluginId: "notes",
  marketplace: "bb-community",
  displayName: "Community Notes",
  author: { name: "Acme", github: "acme", url: "https://github.com/acme" },
  icon: "Zap",
  source: "git:https://github.com/acme/plugins.git@>=0.1.0 (tags vX.Y.Z)",
};
const COMMIT = "a".repeat(40);

const installButton = () =>
  screen.getByRole("button", { name: "Install" }) as HTMLButtonElement;
/** Opens the full account behind the popup's top line, once the version is known. */
const openDetails = async (line: string) =>
  fireEvent.click(
    await screen.findByRole("button", { name: `${line}. Details` }),
  );

interface RecordedRequest {
  url: string;
  init: RequestInit | undefined;
}

function installPlanFor(url: string): unknown {
  const params = new URL(url, "https://bb.test").searchParams;
  const entryId = params.get("entryId") ?? "";
  const marketplace = params.get("marketplace") ?? "bb-community";
  return {
    kind: "marketplace",
    entryId,
    pluginId: entryId,
    displayName: entryId,
    marketplace,
    marketplaceDisplayName:
      marketplace === "room-official"
        ? "Cloudroom Official"
        : marketplace === "bb-community"
          ? "BB Community"
          : "Acme Plugins",
    publisherLabel:
      marketplace === "room-official"
        ? "Cloudroom Official"
        : marketplace === "bb-community"
          ? "BB Community"
          : "Acme Plugins",
    // The server reviews no listing, its own catalog included.
    official: false,
    author: { name: "Acme", url: "https://github.com/acme" },
    source: "git:https://github.com/acme/plugins.git@semver:^1.0.0",
    resolvedSource: {
      kind: "git",
      url: "https://github.com/acme/plugins.git",
      range: "^1.0.0",
      resolvedTag: "v1.2.3",
      resolvedCommit: COMMIT,
    },
    compatible: true,
    incompatibleReason: null,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const INSTALLED_PLUGIN_RESPONSE = {
  ok: true,
  plugin: {
    id: "linear",
    source: "npm:@bb-plugins/linear",
    rootDir: "/plugins/linear",
    version: "1.6.2",
    provenance: "direct",
    publisherLabel: null,
    isOrphanedBuiltin: false,
    sourceDisplay: "npm · @bb-plugins/linear · pinned",
    updateState: {},
    enabled: true,
    alwaysEnabled: false,
    description: "Linear integration",
    name: "Linear",
    screenshots: [],
    collections: [],
    icon: null,
    iconUrl: null,
    status: "running",
    statusDetail: null,
    handlerStats: { count: 0, totalMs: 0, maxMs: 0, errorCount: 0 },
    services: [],
    schedules: [],
    cliCommand: null,
    capabilities: [],
    hasSettings: false,
    app: { hasApp: false, bundle: null },
    logoUrl: null,
    logoDarkUrl: null,
    providerIds: [],
    icons: {},
  },
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubFetch(
  installBody: unknown = INSTALLED_PLUGIN_RESPONSE,
  installStatus = 200,
  resolvedSource?: Record<string, unknown>,
): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      if (
        url === "/api/v1/plugins/install" ||
        url === "/api/v1/plugin-catalog/install"
      ) {
        return jsonResponse(installBody, installStatus);
      }
      if (url.startsWith("/api/v1/plugin-catalog/install-plan")) {
        const plan = installPlanFor(url) as Record<string, unknown>;
        return jsonResponse({
          plan:
            resolvedSource === undefined ? plan : { ...plan, resolvedSource },
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    }),
  );
  return requests;
}

function renderDialog(
  initial?: AddPluginInitial,
  onInstalled?: Parameters<typeof AddPluginDialog>[0]["onInstalled"],
) {
  const { wrapper } = createQueryClientTestHarness();
  return render(
    <AddPluginDialog
      open
      onOpenChange={() => {}}
      initial={initial}
      onInstalled={onInstalled}
    />,
    { wrapper },
  );
}

describe("AddPluginDialog", () => {
  it("leads with and submits a pasted GitHub repository URL", async () => {
    const requests = stubFetch();
    renderDialog();
    const source = "https://github.com/acme/bb-plugin-usage";
    const input = screen.getByLabelText("Plugin source") as HTMLInputElement;

    expect(input.placeholder).toBe("https://github.com/owner/room-plugin-name");
    expect(screen.getByText(/GitHub repository URL/)).toBeTruthy();
    fireEvent.change(input, { target: { value: source } });
    fireEvent.click(screen.getByRole("button", { name: /install plugin/i }));

    await vi.waitFor(() => {
      const post = requests.find(
        (request) => request.url === "/api/v1/plugins/install",
      );
      expect(JSON.parse(String(post?.init?.body))).toEqual({
        source,
      });
    });
  });

  it("installs a direct local path in one step behind the full-trust warning", async () => {
    const requests = stubFetch();
    renderDialog();

    expect(screen.getByTestId("full-trust-warning")).toBeTruthy();
    const install = screen.getByRole("button", {
      name: /install plugin/i,
    }) as HTMLButtonElement;
    expect(install.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("Plugin source"), {
      target: { value: "./plugins/linear" },
    });
    expect(install.disabled).toBe(false);
    fireEvent.click(install);

    await vi.waitFor(() => {
      const post = requests.find(
        (request) => request.url === "/api/v1/plugins/install",
      );
      expect(post).toBeDefined();
      expect(JSON.parse(String(post?.init?.body))).toEqual({
        source: "./plugins/linear",
      });
    });
  });

  it("reports progress while an install is in flight", async () => {
    let release: (() => void) | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(jsonResponse(INSTALLED_PLUGIN_RESPONSE));
        }),
    );
    renderDialog();

    fireEvent.change(screen.getByLabelText("Plugin source"), {
      target: { value: "./plugins/linear" },
    });
    fireEvent.click(screen.getByRole("button", { name: /install plugin/i }));

    await vi.waitFor(() => {
      expect(
        screen.getByRole("button", { name: /installing plugin/i }),
      ).toBeTruthy();
    });
    expect(screen.getByRole("progressbar")).toBeTruthy();
    expect(screen.queryByTestId("full-trust-warning")).toBeNull();

    release?.();
    await vi.waitFor(() => {
      expect(screen.queryByRole("progressbar")).toBeNull();
    });
  });

  it("prints a bundled plugin: what it does in one sentence, and that it is ours", async () => {
    const requests = stubFetch();
    renderDialog(BUNDLED);

    expect(
      screen.getByRole("heading", { name: "Install plugin Linear" }),
    ).toBeTruthy();
    expect(screen.getByText("Shows your Linear issues.")).toBeTruthy();
    expect(screen.getByText("Full access to your computer.")).toBeTruthy();
    expect(screen.queryByText("Not reviewed.")).toBeNull();
    expect(document.querySelector('[data-icon="Github"]')).not.toBeNull();
    // The technical part waits behind the top line.
    expect(screen.queryByText("builtin:linear")).toBeNull();
    await openDetails("by Cloudroom");
    expect(screen.getByText("builtin:linear")).toBeTruthy();

    fireEvent.click(installButton());
    await vi.waitFor(() => {
      const post = requests.find(
        (request) => request.url === "/api/v1/plugin-catalog/install",
      );
      expect(JSON.parse(String(post?.init?.body))).toEqual({
        entryId: "linear",
        marketplace: "room-official",
      });
    });
    expect(
      requests.some((request) =>
        request.url.startsWith("/api/v1/plugin-catalog/install-plan"),
      ),
    ).toBe(false);
  });

  it("gives only our own plugins the drawing of their card", () => {
    stubFetch();
    const own = renderDialog({ ...BUNDLED, pluginId: "streamer-mode" });
    expect(screen.getByText("REC")).toBeTruthy();
    own.unmount();

    renderDialog({ ...LISTED, pluginId: "streamer-mode" });
    expect(screen.queryByText("REC")).toBeNull();
    expect(document.querySelector('[data-icon="Zap"]')).not.toBeNull();
  });

  it("prints a listing's icon only when it has one color", () => {
    stubFetch();
    const iconUrl =
      "/api/v1/plugin-catalog/icons/bb-community/widgets?h=icon-hash";
    const printed = () =>
      document.querySelector(`[data-plugin-icon-asset="${iconUrl}"]`);
    const svg = renderDialog({
      ...LISTED,
      icon: null,
      iconUrl,
      iconTinted: true,
    });
    expect(printed()).not.toBeNull();
    svg.unmount();

    renderDialog({ ...LISTED, icon: null, iconUrl, iconTinted: false });
    expect(printed()).toBeNull();
    expect(document.querySelector('[data-icon="Plug02"]')).not.toBeNull();
  });

  it("returns the installed plugin so the caller can open canonical details", async () => {
    stubFetch();
    const onInstalled = vi.fn();
    const { wrapper, queryClient } = createQueryClientTestHarness();
    queryClient.setQueryData<InstalledPlugin[]>(pluginListQueryKey(true), []);
    render(
      <AddPluginDialog
        open
        onOpenChange={() => {}}
        initial={BUNDLED}
        onInstalled={(plugin) => {
          onInstalled(plugin);
          expect(
            queryClient
              .getQueryData<InstalledPlugin[]>(pluginListQueryKey(true))
              ?.some((candidate) => candidate.id === plugin.id),
          ).toBe(true);
        }}
      />,
      { wrapper },
    );

    fireEvent.click(installButton());

    await vi.waitFor(() => {
      expect(onInstalled).toHaveBeenCalledWith(
        INSTALLED_PLUGIN_RESPONSE.plugin,
      );
    });
  });

  it("names and links a catalog plugin when installation fails", async () => {
    const errorToast = vi.spyOn(appToast, "error").mockReturnValue("toast");
    stubFetch(
      { ok: false, error: "requires Cloudroom >= 0.15 — you have 0.14.1" },
      422,
    );
    renderDialog(BUNDLED);
    fireEvent.click(installButton());

    await vi.waitFor(() => {
      expect(errorToast).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole("alert").textContent).toBe(
      "requires Cloudroom >= 0.15 — you have 0.14.1",
    );
    expect(errorToast.mock.calls[0]?.[0]).toBe("Plugin installation failed");
    render(
      <MemoryRouter>{errorToast.mock.calls[0]?.[1]?.description}</MemoryRouter>,
    );
    const pluginLink = screen.getByRole("link", { name: "Linear" });
    expect(pluginLink.getAttribute("href")).toBe("/plugins/linear");
    expect(pluginLink.parentElement?.textContent).toBe(
      "Linear — requires Cloudroom >= 0.15 — you have 0.14.1",
    );
  });

  it("shows a community listing's author and exact commit, and installs only that commit", async () => {
    const requests = stubFetch();
    renderDialog(LISTED);

    // No click before the exact version is known.
    expect(screen.getByText("by Acme · checking the version…")).toBeTruthy();
    expect(installButton().disabled).toBe(true);
    expect(screen.getByText("Not reviewed.")).toBeTruthy();
    expect(screen.getByText("Full access to your computer.")).toBeTruthy();

    await openDetails("by Acme · aaaaaaa");
    expect(screen.getByText(COMMIT)).toBeTruthy();
    expect(screen.getByText("v1.2.3")).toBeTruthy();
    expect(
      screen.getByText("no: anyone can list a plugin in this catalog"),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "https://github.com/acme/plugins.git" })
        .getAttribute("href"),
    ).toBe("https://github.com/acme/plugins.git");

    fireEvent.click(installButton());
    await vi.waitFor(() => {
      const post = requests.find(
        (request) => request.url === "/api/v1/plugin-catalog/install",
      );
      expect(JSON.parse(String(post?.init?.body))).toEqual({
        entryId: "notes",
        marketplace: "bb-community",
        confirmedSource: {
          kind: "git",
          url: "https://github.com/acme/plugins.git",
          range: "^1.0.0",
          resolvedTag: "v1.2.3",
          resolvedCommit: COMMIT,
        },
      });
    });
  });

  it("names a third-party marketplace on the top line", async () => {
    stubFetch();
    renderDialog({ ...LISTED, marketplace: "acme-plugins" });

    await openDetails("by Acme · aaaaaaa · Acme Plugins");
    expect(screen.getByText("no: a third-party marketplace")).toBeTruthy();
  });

  it("shows the npm version and registry an install is pinned to", async () => {
    stubFetch(undefined, undefined, {
      kind: "npm",
      package: "bb-plugin-widgets",
      range: "^1.0.0",
      registry: "https://npm.acme.test",
      resolvedVersion: "1.4.2",
      resolvedIntegrity: "sha512-listed",
    });
    renderDialog({ ...LISTED, source: "npm:bb-plugin-widgets@^1.0.0" });

    await openDetails("by Acme · 1.4.2");
    expect(screen.getByText("1.4.2")).toBeTruthy();
    expect(screen.getByText("https://npm.acme.test")).toBeTruthy();
  });

  it("says why a listing has no version to install", async () => {
    stubFetch(undefined, undefined, {
      kind: "git",
      url: "https://github.com/acme/plugins.git",
      range: "^9.0.0",
      unresolvedReason: "no tag matches ^9.0.0",
    });
    renderDialog(LISTED);

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not find the version to install: no tag matches ^9.0.0",
    );
  });

  it("resolves the source again after a refused install, before another click", async () => {
    const requests = stubFetch(
      {
        error:
          "install refused: the marketplace source changed after confirmation; review it again",
      },
      422,
    );
    vi.spyOn(appToast, "error").mockReturnValue("toast");
    renderDialog(LISTED);
    const plans = () =>
      requests.filter((request) =>
        request.url.startsWith("/api/v1/plugin-catalog/install-plan"),
      ).length;
    await vi.waitFor(() => expect(installButton().disabled).toBe(false));
    expect(plans()).toBe(1);

    fireEvent.click(installButton());
    await vi.waitFor(() => expect(plans()).toBe(2));
    await vi.waitFor(() => expect(installButton().disabled).toBe(false));
    expect(
      requests.filter(
        (request) => request.url === "/api/v1/plugin-catalog/install",
      ),
    ).toHaveLength(1);
  });

  it("invalidates catalog-search queries after a successful install", async () => {
    stubFetch();
    const { wrapper, queryClient } = createQueryClientTestHarness();
    queryClient.setQueryData(pluginCatalogSearchQueryKey(""), []);
    render(<AddPluginDialog open onOpenChange={() => {}} />, { wrapper });

    fireEvent.change(screen.getByLabelText("Plugin source"), {
      target: { value: "npm:@bb-plugins/linear" },
    });
    fireEvent.click(screen.getByRole("button", { name: /install plugin/i }));

    await vi.waitFor(() => {
      expect(
        queryClient.getQueryState(pluginCatalogSearchQueryKey(""))
          ?.isInvalidated,
      ).toBe(true);
    });
  });
});
