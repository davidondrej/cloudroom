// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AppSettings, ProviderInfo } from "@cloudroom/domain";
import { defaultAppSettings } from "@cloudroom/domain";
import type {
  ProviderCliInstallEvent,
  ProviderCliStatus,
  ProviderCliStatusResponse,
} from "@cloudroom/host-daemon-contract";
import { makeProviderInfo } from "@cloudroom/test-helpers/domain-fixtures";
import { resetProviderCliInstallStoreForTests } from "@/components/provider-cli/provider-cli-install-store";
import { sdk } from "@/lib/sdk";
import {
  ProviderTurnDisplaySection,
  ProvidersSettingsSection,
} from "./ProvidersSettingsSection";

const mocks = vi.hoisted(() => ({
  providers: [] as ProviderInfo[],
  cliStatus: undefined as ProviderCliStatusResponse | undefined,
  primaryHostId: null as string | null,
}));

vi.mock("@/hooks/queries/system-queries", () => ({
  useHostProviderCliStatus: () => ({ data: mocks.cliStatus }),
  useInstallableProviders: () => ({ data: [] }),
  useSystemConfig: () => ({
    data:
      mocks.primaryHostId === null
        ? undefined
        : { primaryHostId: mocks.primaryHostId },
  }),
  useSystemProviderStates: () => ({ data: undefined, refetch: vi.fn() }),
  useSystemProviders: () => ({ data: mocks.providers, isPending: false }),
}));

vi.mock("@/hooks/queries/cloudroom-queries", () => ({
  useCloudroomAccount: () => ({ data: undefined }),
  useMacAgentWarnings: () => ({ data: {} }),
}));

vi.mock("@/hooks/useHostDaemon", () => ({
  useHostDaemon: () => ({ localDaemonHostId: null }),
}));

function provider(id: string, displayName: string): ProviderInfo {
  return makeProviderInfo({
    id,
    displayName,
    logoUrl: null,
    capabilities: {
      supportsThreadArchive: false,
      supportsThreadRename: false,
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      supportsFork: false,
      supportsSessionRewind: false,
      modelCatalogScope: "workspace",
      permissionModes: ["full"],
    },
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetProviderCliInstallStoreForTests();
  mocks.cliStatus = undefined;
  mocks.primaryHostId = null;
});

function agyStatus(installed: boolean): ProviderCliStatus {
  return {
    displayName: "Antigravity",
    executableName: "agy",
    executablePath: installed ? "/usr/local/bin/agy" : null,
    installed,
    installSource: installed ? "external" : "notInstalled",
    currentVersion: installed ? "1.0.0" : null,
    latestVersion: "1.0.0",
    minimumSupportedVersion: null,
    npmPackageName: null,
    npmGlobalPackageVersion: null,
    installAction: installed
      ? null
      : { kind: "install", label: "Install", command: "agy install" },
    needsUpdate: false,
    versionUnsupported: false,
  };
}

function withQueryClient({ children }: { children: ReactNode }) {
  return (
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
    </MemoryRouter>
  );
}

describe("ProvidersSettingsSection", () => {
  it("shows a slow install's elapsed time through Remove and Add back, then the installed row", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    mocks.primaryHostId = "host_1";
    mocks.providers = [
      provider("alpha", "Alpha"),
      provider("acp-antigravity", "Antigravity"),
    ];
    mocks.cliStatus = { "acp-antigravity": agyStatus(false) };
    let finish: (events: ProviderCliInstallEvent[]) => void = () => {};
    const install = vi
      .spyOn(sdk.hosts, "installProviderCli")
      .mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const section = (settings: AppSettings) => (
      <ProvidersSettingsSection
        disabled={false}
        generalSettings={settings}
        onGeneralSettingsChange={vi.fn()}
      />
    );
    const view = render(section(defaultAppSettings), {
      wrapper: withQueryClient,
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Install Antigravity" }),
    );
    expect(install).toHaveBeenCalledWith(
      expect.objectContaining({
        hostId: "host_1",
        provider: "acp-antigravity",
        actionKind: "install",
      }),
    );
    expect(screen.getByText("Installing… 0:00")).toBeTruthy();
    act(() => vi.advanceTimersByTime(65_000));
    expect(screen.getByText("Installing… 1:05")).toBeTruthy();

    // Remove only hides the harness: its install keeps running and stays visible.
    view.rerender(
      section({
        ...defaultAppSettings,
        hiddenProviderIds: ["acp-antigravity"],
      }),
    );
    expect(
      screen.getByRole("button", { name: "Add Antigravity back" }),
    ).toBeTruthy();
    expect(screen.getByText("Installing… 1:05")).toBeTruthy();

    act(() => vi.advanceTimersByTime(10_000));
    view.rerender(section(defaultAppSettings));
    expect(
      screen.queryByRole("button", { name: "Install Antigravity" }),
    ).toBeNull();
    expect(screen.getByText("Installing… 1:15")).toBeTruthy();

    await act(async () =>
      finish([
        {
          type: "completed",
          provider: "acp-antigravity",
          success: true,
          exitCode: 0,
          signal: null,
        },
      ]),
    );
    // The status refetch the install waits for lands.
    mocks.cliStatus = { "acp-antigravity": agyStatus(true) };
    view.rerender(section(defaultAppSettings));
    expect(screen.queryByText(/Installing…/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Reorder Antigravity" }),
    ).toBeTruthy();
  });

  it("shows reorder handles and writes the default as a user setting", () => {
    mocks.providers = [
      provider("alpha", "Alpha"),
      provider("beta", "Beta"),
      provider("gamma", "Gamma"),
    ];
    const onChange = vi.fn();
    render(
      <ProvidersSettingsSection
        disabled={false}
        generalSettings={defaultAppSettings}
        onGeneralSettingsChange={onChange}
      />,
      { wrapper: withQueryClient },
    );

    const providersSection = screen
      .getByRole("heading", { name: "Harness" })
      .closest("section");
    if (providersSection === null) throw new Error("Providers section missing");
    const rows = within(providersSection).getAllByText(/Alpha|Beta|Gamma/);
    expect(rows.map((row) => row.textContent)).toEqual([
      "Alpha",
      "Beta",
      "Gamma",
    ]);
    expect(screen.getAllByText("Default")).toHaveLength(1);

    expect(
      screen.queryAllByRole("button", { name: /Reorder (Alpha|Beta|Gamma)/ }),
    ).toHaveLength(3);

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Gamma actions" }),
      { button: 0 },
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Make default" }));
    expect(onChange).toHaveBeenLastCalledWith({
      ...defaultAppSettings,
      defaultProviderId: "gamma",
    });
  });

  it("marks an unavailable provider and blocks it as the default", () => {
    mocks.providers = [
      provider("alpha", "Alpha"),
      { ...provider("beta", "Beta"), available: false },
    ];
    render(
      <ProvidersSettingsSection
        disabled={false}
        generalSettings={{ ...defaultAppSettings, defaultProviderId: "alpha" }}
        onGeneralSettingsChange={vi.fn()}
      />,
      { wrapper: withQueryClient },
    );
    expect(screen.getByText("Unavailable")).toBeTruthy();
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Beta actions" }),
      { button: 0 },
    );
    expect(
      screen
        .getByRole("menuitem", { name: "Make default" })
        .hasAttribute("data-disabled"),
    ).toBe(true);
  });

  it("shows each provider's finished turn display and stores only overrides", () => {
    mocks.providers = [
      {
        ...provider("claude-code", "Claude Code"),
        pluginId: "provider-test",
        completedTurnDisplay: "flat",
      },
      { ...provider("codex", "Codex"), pluginId: "provider-test" },
    ];
    const onChange = vi.fn();
    const generalSettings = {
      ...defaultAppSettings,
      providerCompletedTurnDisplay: { codex: "flat" as const },
    };
    const client = new QueryClient();
    client.setQueryData(["cloudroom-account"], { ready: false });
    client.setQueryData(["claude-connection", "local", "primary", null], {
      state: "connected",
      message: null,
      login_id: null,
      verification_url: null,
    });
    render(
      <ProviderTurnDisplaySection
        disabled={false}
        generalSettings={generalSettings}
        onGeneralSettingsChange={onChange}
        pluginId="provider-test"
      />,
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );

    const claudeSwitch = screen.getByRole("switch", {
      name: "Collapse finished Claude Code turns",
    });
    const codexSwitch = screen.getByRole("switch", {
      name: "Collapse finished Codex turns",
    });
    expect(claudeSwitch.getAttribute("aria-checked")).toBe("false");
    expect(codexSwitch.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(claudeSwitch);
    expect(onChange).toHaveBeenLastCalledWith({
      ...defaultAppSettings,
      providerCompletedTurnDisplay: {
        codex: "flat",
        "claude-code": "collapse",
      },
    });

    fireEvent.click(codexSwitch);
    expect(onChange).toHaveBeenLastCalledWith({
      ...defaultAppSettings,
      providerCompletedTurnDisplay: {},
    });
  });
});
