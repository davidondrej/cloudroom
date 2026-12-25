// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { TooltipProvider } from "@cloudroom/shared-ui/tooltip";
import type { Host } from "@cloudroom/domain";
import { makeHost } from "@cloudroom/test-helpers/domain-fixtures";
import type { ProviderCliKey } from "@cloudroom/host-daemon-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderCliIssue } from "@/components/provider-cli/provider-cli-install";
import type {
  UpdateInventory,
  UpdateInventoryMachine,
} from "@/hooks/useUpdateInventory";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { SidebarUpdatesBadge } from "./SidebarUpdatesBadge";

const useUpdateInventoryMock = vi.hoisted(() => vi.fn());
const retryHostUpdateMock = vi.hoisted(() => vi.fn());
const providerCliInstallRunnerState = vi.hoisted(() => ({
  runningJobKey: null as string | null,
}));

vi.mock("@/hooks/useUpdateInventory", () => ({
  useUpdateInventory: useUpdateInventoryMock,
}));

vi.mock("@/components/provider-cli/provider-cli-install", () => ({
  hasProviderCliAction: (issue: ProviderCliIssue) => issue.action !== null,
  useProviderCliInstallRunner: () => ({
    failuresByJobKey: new Map(),
    busyJobKeys: new Set(
      providerCliInstallRunnerState.runningJobKey === null
        ? []
        : [providerCliInstallRunnerState.runningJobKey],
    ),
    queuedJobKeys: new Set(),
    runningJobKey: providerCliInstallRunnerState.runningJobKey,
    startInstall: vi.fn(),
  }),
}));

vi.mock("@/lib/net/sdk", async () => {
  const { makeProviderInfo: provider } =
    await import("@cloudroom/test-helpers/domain-fixtures");
  return {
    sdk: {
      hosts: {
        retryUpdate: retryHostUpdateMock,
      },
      providers: {
        list: vi.fn(async () => [
          provider({ id: "claude-code", displayName: "Claude Code" }),
          provider({ id: "codex", displayName: "Codex" }),
        ]),
      },
    },
  };
});

vi.mock("@/lib/net/socket", () => ({
  wsManager: { subscribe: vi.fn(), unsubscribe: vi.fn() },
}));

afterEach(() => {
  cleanup();
  providerCliInstallRunnerState.runningJobKey = null;
  useUpdateInventoryMock.mockReset();
  retryHostUpdateMock.mockReset();
  delete window.roomDesktop;
});

function providerIssue(
  provider: ProviderCliKey,
  displayName: string,
): ProviderCliIssue {
  return {
    provider,
    status: {
      displayName,
      executableName: provider,
      executablePath: `/usr/local/bin/${provider}`,
      installed: true,
      installSource: "npmGlobal",
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      minimumSupportedVersion: "1.0.0",
      npmPackageName: `@example/${provider}`,
      npmGlobalPackageVersion: "1.0.0",
      installAction: null,
      needsUpdate: true,
      versionUnsupported: false,
    },
    action: null,
    title: `${displayName} update available`,
    description: "1.0.0 -> 1.1.0",
    fingerprint: `${provider}:outdated`,
  };
}

function missingInstallIssue(
  provider: ProviderCliKey,
  displayName: string,
): ProviderCliIssue {
  return {
    provider,
    status: {
      displayName,
      executableName: provider,
      executablePath: null,
      installed: false,
      installSource: "notInstalled",
      currentVersion: null,
      latestVersion: "1.1.0",
      minimumSupportedVersion: null,
      npmPackageName: `@example/${provider}`,
      npmGlobalPackageVersion: null,
      installAction: null,
      needsUpdate: false,
      versionUnsupported: false,
    },
    action: null,
    title: `${displayName} CLI not installed`,
    description: `Install ${displayName} so Cloudroom can start ${displayName} sessions.`,
    fingerprint: `${provider}:missing:1.1.0`,
  };
}

function host(id: string): Host {
  return makeHost({
    id,
    name: id,
  });
}

function machine(
  overrides: Partial<UpdateInventoryMachine>,
): UpdateInventoryMachine {
  return {
    host: host("host-1"),
    isPrimary: true,
    providerStatus: null,
    statusPending: false,
    statusFetching: false,
    statusError: false,
    issues: [],
    canRetryDaemonUpdate: false,
    ...overrides,
  };
}

function renderBadge(inventory: Partial<UpdateInventory>) {
  useUpdateInventoryMock.mockReturnValue({
    isLoading: false,
    systemVersion: undefined,
    desktopInfo: null,
    appUpdateAvailable: false,
    desktopUpdateReady: false,
    machines: [],
    actionableCount: 0,
    hasAttention: false,
    ...inventory,
  });
  const { wrapper } = createQueryClientTestHarness();
  return render(<BadgeHarness />, { wrapper });
}

function BadgeHarness() {
  return (
    <MemoryRouter>
      <TooltipProvider>
        <SidebarUpdatesBadge />
      </TooltipProvider>
    </MemoryRouter>
  );
}

describe("SidebarUpdatesBadge", () => {
  it("renders nothing when no update needs attention", () => {
    const result = renderBadge({});
    expect(result.container.innerHTML).toBe("");
  });

  it("shows only the bb chip for a bb-only update", () => {
    renderBadge({ appUpdateAvailable: true });

    expect(screen.getByTestId("sidebar-updates-badge-bb")).toBeTruthy();
    expect(screen.queryByTestId("sidebar-updates-badge-providers")).toBeNull();
  });

  it("counts a daemon stuck on an old protocol as a bb update, not a provider one", () => {
    renderBadge({ machines: [machine({ canRetryDaemonUpdate: true })] });

    expect(screen.getByTestId("sidebar-updates-badge-bb")).toBeTruthy();
    expect(screen.queryByTestId("sidebar-updates-badge-providers")).toBeNull();
  });

  it("shows only the provider chip when bb itself is current", () => {
    renderBadge({
      machines: [
        machine({ issues: [providerIssue("claude-code", "Claude Code")] }),
      ],
    });

    expect(screen.queryByTestId("sidebar-updates-badge-bb")).toBeNull();
    expect(
      screen
        .getByTestId("sidebar-updates-badge-providers")
        .getAttribute("aria-label"),
    ).toBe("Claude Code update available");
  });

  it("shows loading while a provider update runs and restores the download icon when it settles", () => {
    providerCliInstallRunnerState.runningJobKey = "host-1:claude-code";
    const result = renderBadge({
      machines: [
        machine({ issues: [providerIssue("claude-code", "Claude Code")] }),
      ],
    });

    const providerChip = screen.getByTestId("sidebar-updates-badge-providers");
    const loadingIcon = providerChip.querySelector('[data-icon="Loading"]');
    expect(loadingIcon).toBeTruthy();
    expect(loadingIcon?.classList.contains("animate-spin")).toBe(true);
    expect(providerChip.querySelector('[data-icon="Download"]')).toBeNull();

    providerCliInstallRunnerState.runningJobKey = null;
    result.rerender(<BadgeHarness />);

    expect(providerChip.querySelector('[data-icon="Loading"]')).toBeNull();
    expect(providerChip.querySelector('[data-icon="Download"]')).toBeTruthy();
  });

  it("renders no provider chip when a CLI is not installed", () => {
    renderBadge({
      machines: [
        machine({
          issues: [missingInstallIssue("claude-code", "Claude Code")],
        }),
      ],
    });

    expect(screen.queryByTestId("sidebar-updates-badge-providers")).toBeNull();
    expect(screen.queryByTestId("sidebar-updates-badge-bb")).toBeNull();
  });

  it("still shows the bb chip when the only provider issue is a missing CLI", () => {
    renderBadge({
      appUpdateAvailable: true,
      machines: [
        machine({
          issues: [missingInstallIssue("codex", "Codex")],
        }),
      ],
    });

    expect(screen.getByTestId("sidebar-updates-badge-bb")).toBeTruthy();
    expect(screen.queryByTestId("sidebar-updates-badge-providers")).toBeNull();
  });

  it("offers Reinstall for a CLI found on disk that can't run (#3403)", async () => {
    const issue = missingInstallIssue("codex", "Codex");
    issue.status.executablePath = "/usr/local/bin/codex";
    issue.action = { kind: "install", label: "Install", command: "npm i -g x" };
    renderBadge({ machines: [machine({ issues: [issue] })] });

    const chip = screen.getByTestId("sidebar-updates-badge-providers");
    expect(chip.getAttribute("aria-label")).toBe("Codex needs a reinstall");
    fireEvent.click(chip);
    const row = await screen.findByTestId("sidebar-provider-update-row");
    expect(row.textContent).toContain("Install is broken");
    expect(screen.getByRole("button", { name: "Reinstall" })).toBeTruthy();
  });

  it("renders one mark per provider in a stable order when the same CLI is stale on several machines", async () => {
    renderBadge({
      appUpdateAvailable: true,
      machines: [
        machine({
          host: host("host-1"),
          issues: [providerIssue("claude-code", "Claude Code")],
        }),
        machine({
          host: host("host-2"),
          issues: [
            providerIssue("claude-code", "Claude Code"),
            providerIssue("codex", "Codex"),
          ],
        }),
      ],
    });

    const providerChip = screen.getByTestId("sidebar-updates-badge-providers");
    expect(providerChip.getAttribute("aria-label")).toBe(
      "Claude Code and Codex updates available",
    );
    await waitFor(() =>
      expect(
        providerChip.querySelectorAll(
          "[data-provider-icon] [data-provider-logo]",
        ).length,
      ).toBe(2),
    );
    expect(
      [...providerChip.querySelectorAll("[data-provider-icon]")].map((node) =>
        node.getAttribute("data-provider-icon"),
      ),
    ).toEqual(["claude-code", "codex"]);
    expect(
      [...providerChip.querySelectorAll("[data-provider-icon]")].every((node) =>
        node.classList.contains("flex"),
      ),
    ).toBe(true);
    expect(screen.getByTestId("sidebar-updates-badge-bb")).toBeTruthy();
  });

  it("opens a confirmation popover for a ready desktop update and restarts on confirm", async () => {
    const installUpdate = vi.fn().mockResolvedValue(undefined);
    window.roomDesktop = {
      platform: "macos",
      version: "v183",
      latestVersion: "v184",
      pendingVersion: "184.0.0",
      updateAvailable: true,
      updateDownloaded: true,
      downloadState: "downloaded",
      autoUpdateEnabled: true,
      lastCheckedAt: null,
      getInfo: vi.fn(),
      checkForUpdates: vi.fn(),
      installUpdate,
      onChange: vi.fn(() => () => {}),
    } as unknown as NonNullable<typeof window.roomDesktop>;

    renderBadge({
      desktopUpdateReady: true,
      desktopInfo: {
        platform: "macos",
        version: "v183",
        latestVersion: "v184",
        pendingVersion: "184.0.0",
        updateAvailable: true,
        updateDownloaded: true,
        downloadState: "downloaded",
        autoUpdateEnabled: true,
        lastCheckedAt: null,
      },
    });

    const chip = screen.getByTestId("sidebar-updates-badge-bb");
    expect(chip.tagName).toBe("BUTTON");
    fireEvent.click(chip);

    const row = await screen.findByTestId("sidebar-cloudroom-update-row");
    expect(row.textContent).toContain("v183");
    expect(row.textContent).toContain("v184");
    expect(row.textContent).toContain("Running agents resume automatically.");

    fireEvent.click(screen.getByRole("button", { name: "Restart now" }));
    await waitFor(() => expect(installUpdate).toHaveBeenCalledTimes(1));
  });

  it("retries a stuck machine daemon directly from the Cloudroom popover", async () => {
    retryHostUpdateMock.mockResolvedValue({ ok: true });
    renderBadge({
      machines: [
        machine({
          host: makeHost({ id: "host-remote", name: "Mac mini" }),
          canRetryDaemonUpdate: true,
        }),
      ],
    });

    fireEvent.click(screen.getByTestId("sidebar-updates-badge-bb"));
    const row = await screen.findByTestId("sidebar-daemon-update-row");
    expect(row.textContent).toContain("Mac mini");
    expect(row.textContent).toContain("Daemon update failed");

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(retryHostUpdateMock).toHaveBeenCalledWith({
        hostId: "host-remote",
      }),
    );
  });
});
