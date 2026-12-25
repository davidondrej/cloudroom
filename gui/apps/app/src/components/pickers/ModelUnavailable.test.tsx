// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ProviderCliStatus } from "@cloudroom/host-daemon-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetProviderCliInstallStoreForTests } from "@/components/provider-cli/provider-cli-install-store";
import { sdk } from "@/lib/net/sdk";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { MissingModelsNote, ModelUnavailable } from "./ModelUnavailable";

vi.mock("@/lib/net/sdk", () => ({
  sdk: {
    system: { config: vi.fn(), usageLimits: vi.fn() },
    hosts: { providerCliStatus: vi.fn(), installProviderCli: vi.fn() },
    providers: { restartModelDiscovery: vi.fn() },
  },
}));

vi.mock("@/components/commands/AppCommandProvider", () => ({
  useAppCommandRunner: () => ({ dispatch: () => false }),
}));

function codexStatus(patch: Partial<ProviderCliStatus>): ProviderCliStatus {
  return {
    displayName: "Codex",
    executableName: "codex",
    executablePath: "/Users/me/.local/bin/codex",
    installed: false,
    installSource: "notInstalled",
    currentVersion: null,
    latestVersion: "0.167.0",
    minimumSupportedVersion: "0.136.0",
    npmPackageName: "@openai/codex",
    npmGlobalPackageVersion: null,
    installAction: {
      kind: "install",
      label: "Install",
      command: "npm install -g @openai/codex@latest",
    },
    needsUpdate: false,
    versionUnsupported: false,
    ...patch,
  };
}

function renderMissingCodex() {
  const { wrapper: Wrapper } = createQueryClientTestHarness();
  render(
    <Wrapper>
      <ModelUnavailable
        providerId="codex"
        providerLabel="Codex"
        routing={{ hostId: "host_mac" }}
        error={{ providerId: "codex", code: "missing_executable" }}
        failed
        installUrl="https://developers.openai.com/codex/cli"
      />
    </Wrapper>,
  );
}

describe("ModelUnavailable", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    resetProviderCliInstallStoreForTests();
  });

  it("reinstalls a broken CLI on the routed machine from the picker", async () => {
    vi.mocked(sdk.system.config).mockResolvedValue({
      primaryHostId: "host_mac",
    } as Awaited<ReturnType<typeof sdk.system.config>>);
    vi.mocked(sdk.hosts.providerCliStatus).mockResolvedValue({
      codex: codexStatus({}),
    });
    vi.mocked(sdk.hosts.installProviderCli).mockResolvedValue([]);
    renderMissingCodex();

    expect(await screen.findByText("Codex install is broken")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reinstall" }));

    expect(sdk.hosts.installProviderCli).toHaveBeenCalledWith({
      hostId: "host_mac",
      provider: "codex",
      actionKind: "install",
    });
  });

  it("shows a broken CLI's own error, not the sign-in steps (#3519)", () => {
    const { wrapper: Wrapper } = createQueryClientTestHarness();
    render(
      <Wrapper>
        <ModelUnavailable
          providerId="codex"
          providerLabel="Codex"
          error={{
            providerId: "codex",
            code: "failed",
            canRestart: true,
            detail: "mise ERROR No version is set for shim: codex",
          }}
          failed
          signInCommand="codex login"
        />
      </Wrapper>,
    );

    expect(
      screen.getByText(
        "Could not load models for Codex. Its error: mise ERROR No version is set for shim: codex",
      ),
    ).toBeTruthy();
    // A raw error stays in the tooltip.
    expect(
      screen.queryByText("mise ERROR No version is set for shim: codex"),
    ).toBeNull();
    expect(screen.queryByText("Sign in")).toBeNull();
  });

  it("unchecks Sign in when Reload finds the provider still signed out (#3475)", async () => {
    vi.mocked(sdk.providers.restartModelDiscovery).mockResolvedValue({
      providers: [],
      models: [],
      selectedOnlyModels: [],
      permissionCeiling: "full",
      modelLoadError: { providerId: "acp-antigravity", code: "auth_required" },
    });
    const { wrapper: Wrapper } = createQueryClientTestHarness();
    render(
      <Wrapper>
        <ModelUnavailable
          providerId="acp-antigravity"
          providerLabel="Antigravity"
          routing={{ hostId: "host_3475" }}
          error={{ providerId: "acp-antigravity", code: "auth_required" }}
          failed
          signInCommand="agy acp --login"
          onSignIn={vi.fn()}
        />
      </Wrapper>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Sign in to Antigravity" }),
    );
    expect(screen.getByText("Login opened")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));

    expect(
      await screen.findByText("Still signed out of Antigravity."),
    ).toBeTruthy();
    expect(screen.queryByText("Login opened")).toBeNull();
  });

  it("says an offline or suspended machine needs reconnecting or resuming, not that the CLI failed (#3519)", () => {
    const { wrapper: Wrapper } = createQueryClientTestHarness();
    for (const [hostUnavailable, text] of [
      [
        "disconnected",
        "the machine is offline. Check that it is awake, online and running Cloudroom, then try again.",
      ],
      [
        "suspended",
        "the machine is suspended. Resume it in Settings → Machines, then try again.",
      ],
    ] as const) {
      render(
        <Wrapper>
          <ModelUnavailable
            providerId="codex"
            providerLabel="Codex"
            error={{ providerId: "codex", code: "failed", hostUnavailable }}
            failed
          />
        </Wrapper>,
      );
      expect(
        screen.getByText(`Could not load models for Codex: ${text}`),
      ).toBeTruthy();
      cleanup();
    }
  });

  it("shows the agent's own hint under Timed out (#3605)", () => {
    const { wrapper: Wrapper } = createQueryClientTestHarness();
    render(
      <Wrapper>
        <ModelUnavailable
          providerId="acp-hermes-agent"
          providerLabel="Hermes Agent"
          error={{
            providerId: "acp-hermes-agent",
            code: "timeout",
            detail:
              "Hermes's gateway may still be starting. Retry in a moment, or run `hermes gateway install` to keep it running.",
          }}
          failed
        />
      </Wrapper>,
    );

    expect(screen.getByText("Timed out")).toBeTruthy();
    expect(screen.getByText("hermes gateway install").tagName).toBe("CODE");
  });

  it("shows the agent's update steps and its known update when the CLI looks out of date (#3177)", async () => {
    vi.mocked(sdk.system.config).mockResolvedValue({
      primaryHostId: "host_mac",
    } as Awaited<ReturnType<typeof sdk.system.config>>);
    vi.mocked(sdk.hosts.providerCliStatus).mockResolvedValue({
      "acp-cursor": codexStatus({
        displayName: "Cursor",
        installed: true,
        needsUpdate: true,
        installAction: {
          kind: "update",
          label: "Update",
          command: "cursor-agent update",
        },
      }),
    });
    vi.mocked(sdk.hosts.installProviderCli).mockResolvedValue([]);
    const { wrapper: Wrapper } = createQueryClientTestHarness();
    render(
      <Wrapper>
        <ModelUnavailable
          providerId="acp-cursor"
          providerLabel="Cursor"
          routing={{ hostId: "host_mac" }}
          error={{
            providerId: "acp-cursor",
            code: "failed",
            canRestart: true,
            updateHint:
              "Your Cursor CLI may be out of date. Run `cursor-agent update`, then restart Cloudroom.",
          }}
          failed
          signInCommand="cursor-agent login"
        />
      </Wrapper>,
    );

    expect(screen.getByText("cursor-agent update").tagName).toBe("CODE");
    fireEvent.click(await screen.findByRole("button", { name: "Update" }));
    expect(sdk.hosts.installProviderCli).toHaveBeenCalledWith({
      hostId: "host_mac",
      provider: "acp-cursor",
      actionKind: "update",
    });
  });

  it("offers a plain install when the CLI is not on disk", async () => {
    vi.mocked(sdk.system.config).mockResolvedValue({
      primaryHostId: "host_mac",
    } as Awaited<ReturnType<typeof sdk.system.config>>);
    vi.mocked(sdk.hosts.providerCliStatus).mockResolvedValue({
      codex: codexStatus({ executablePath: null }),
    });
    renderMissingCodex();

    expect(await screen.findByRole("button", { name: "Install" })).toBeTruthy();
    expect(screen.getByText("Get Codex")).toBeTruthy();
    // Models reload by themselves after an install, so there is no Reload.
    expect(
      screen.queryByRole("button", { name: "Retry loading Codex models" }),
    ).toBeNull();
  });

  it("ignores empty and acp-default entries in MissingModelsNote", () => {
    const { wrapper: Wrapper } = createQueryClientTestHarness();
    const { container, rerender } = render(
      <Wrapper>
        <MissingModelsNote
          providerId="acp-antigravity"
          providerLabel="Antigravity"
          modelIds={["", "acp-default"]}
        />
      </Wrapper>,
    );
    expect(container.textContent).toBe("");

    rerender(
      <Wrapper>
        <MissingModelsNote
          providerId="acp-antigravity"
          providerLabel="Antigravity"
          modelIds={["", "gemini-3.5-pro"]}
        />
      </Wrapper>,
    );
    expect(
      screen.getByText("Your Google plan has no Gemini 4 models."),
    ).toBeTruthy();
  });
});
