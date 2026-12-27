// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { HostPlatform } from "@cloudroom/domain";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ProviderCliProblemRow,
  canAutoInstallProviderCli,
  providerCliProblem,
} from "./ProviderCliProblemRow.js";

const state = vi.hoisted(() => ({
  threadStatus: "error",
  hostPlatform: "darwin" as HostPlatform | null | undefined,
  hostsLoading: false,
  claudeAuthState: "missing" as string | undefined,
  cli: {
    isLoading: false,
    data: undefined as Record<string, unknown> | undefined,
  },
  busyJobKeys: new Set<string>(),
}));
const mocks = vi.hoisted(() => ({
  autoStart: vi.fn(),
  startInstall: vi.fn(),
  invalidate: vi.fn(() => Promise.resolve()),
  retry: vi.fn(() => Promise.resolve({})),
}));

vi.mock("@/hooks/queries/thread-queries", () => ({
  useThread: () => ({
    data: { status: state.threadStatus, environmentId: "env_1" },
  }),
}));
vi.mock("@/hooks/queries/environment-queries", () => ({
  useEnvironment: () => ({ data: { hostId: "host_1" }, isLoading: false }),
}));
vi.mock("@/hooks/queries/host-queries", () => ({
  useHosts: () => ({
    isLoading: state.hostsLoading,
    data:
      state.hostPlatform === undefined
        ? undefined
        : [{ id: "host_1", platform: state.hostPlatform }],
  }),
}));
vi.mock("@/hooks/queries/system-queries", () => ({
  useHostProviderCliStatus: () => state.cli,
}));
vi.mock("./ErrorRecoveryRow", () => ({
  useFallbackSwitch: () => ({
    busy: false,
    switchingChecklist: null,
    agentOf: () => ({ name: "Claude Code", icon: () => null, tint: undefined }),
  }),
  FallbackAgentActions: () => null,
}));
vi.mock("@/hooks/useHostDaemon", () => ({ useThisComputer: () => "this Mac" }));
vi.mock("@/hooks/cache-owners/provider-cli-status-cache-owner", () => ({
  invalidateHostProviderCliStatus: mocks.invalidate,
}));
vi.mock("@/components/ClaudeConnection", () => ({
  ClaudeInlineSignIn: ({ onContinue }: { onContinue?: () => void }) => (
    <button type="button" onClick={onContinue}>
      Sign in with Claude
    </button>
  ),
  InstallProgress: () => null,
  useClaudeConnection: () => ({
    data: state.claudeAuthState ? { state: state.claudeAuthState } : undefined,
  }),
  useTicking: () => 0,
}));
vi.mock("@/components/provider-cli/provider-cli-install-store", () => ({
  autoStartProviderCliInstall: mocks.autoStart,
  providerCliJobKey: (hostId: string, provider: string) =>
    `${hostId}:${provider}`,
}));
vi.mock("@/components/provider-cli/provider-cli-install", async (load) => ({
  ...(await load<object>()),
  useProviderCliInstallRunner: () => ({
    busyJobKeys: state.busyJobKeys,
    queuedJobKeys: new Set(),
    failuresByJobKey: new Map(),
    runningJob: null,
    runningJobKey: null,
    startInstall: mocks.startInstall,
  }),
}));
vi.mock("@/lib/net/sdk", () => ({ sdk: { threads: { retry: mocks.retry } } }));

const OUTDATED =
  'Provider "claude-code" 2.1.90 at ~/Library/Application Support/claude is too old for this operation. Update it to 2.1.280 or newer.';

const INCOMPLETE =
  "Codex can't run commands on this machine: its helper program is missing. Update Codex, then retry.";

function codexStatus(needsUpdate: boolean) {
  return {
    codex: {
      ...claudeStatus(false)["claude-code"],
      displayName: "Codex",
      executableName: "codex",
      needsUpdate,
      installAction: needsUpdate ? { kind: "update", label: "Update", command: "codex update" } : null,
    },
  };
}

function claudeStatus(versionUnsupported: boolean, canUpdate = true) {
  return {
    "claude-code": {
      displayName: "Claude Code",
      executableName: "claude",
      executablePath: "/Users/me/.local/bin/claude",
      installed: true,
      installSource: "external",
      currentVersion: versionUnsupported ? "2.1.90" : "2.1.317",
      latestVersion: "2.1.317",
      minimumSupportedVersion: "2.1.280",
      needsUpdate: versionUnsupported,
      versionUnsupported,
      installAction:
        versionUnsupported && canUpdate
          ? { kind: "update", label: "Update", command: "claude update" }
          : null,
    },
  };
}

const queryClient = new QueryClient();
function Wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

function row() {
  return (
    <ProviderCliProblemRow
      threadId="thr_1"
      problem={providerCliProblem(OUTDATED)!}
      detail={OUTDATED}
    />
  );
}

async function renderRow() {
  const view = render(row(), { wrapper: Wrapper });
  await act(async () => {});
  return view;
}

describe("providerCliProblem", () => {
  it("detects a missing CLI and its install page", () => {
    expect(
      providerCliProblem(
        "Cloudroom could not find the Claude Code CLI on this machine. Install Claude Code (https://claude.com/claude-code), then restart Cloudroom.",
      ),
    ).toEqual({
      kind: "missing",
      name: "Claude Code",
      provider: "claude-code",
      installUrl: "https://claude.com/claude-code",
    });
  });

  it("detects a CLI that is too old, with its file path", () => {
    expect(providerCliProblem(OUTDATED)).toEqual({
      kind: "outdated",
      name: "Claude Code",
      provider: "claude-code",
    });
  });

  it("detects a too-old CLI with an unknown version", () => {
    expect(
      providerCliProblem(
        'Provider "pi" is too old for this operation. Update it to a newer version or newer.',
      ),
    ).toEqual({ kind: "outdated", name: "pi", provider: "pi" });
  });

  it("detects a Codex without its helper only when an update brings it", () => {
    expect(providerCliProblem(INCOMPLETE)).toEqual({
      kind: "incomplete",
      name: "Codex",
      provider: "codex",
    });
    expect(providerCliProblem(INCOMPLETE.replace("Update", "Reinstall"))).toBeNull();
  });

  it("ignores other errors", () => {
    expect(providerCliProblem("Input exceeds the maximum length.")).toBeNull();
    expect(providerCliProblem(null)).toBeNull();
  });
});

describe("ProviderCliProblemRow for a too-old CLI", () => {
  afterEach(cleanup);
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.invalidate.mockImplementation(() => Promise.resolve());
    state.threadStatus = "error";
    state.hostPlatform = "darwin";
    state.hostsLoading = false;
    state.claudeAuthState = "missing";
    state.cli = { isLoading: false, data: claudeStatus(true) };
    state.busyJobKeys = new Set();
  });

  it("refreshes the cached CLI status of a failed thread", async () => {
    await renderRow();
    expect(mocks.invalidate).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: "host_1" }),
    );
  });

  it("does not trust the cached status before the refresh lands", async () => {
    mocks.invalidate.mockImplementation(() => new Promise(() => {}));
    state.cli = { isLoading: false, data: claudeStatus(false) };
    await renderRow();
    expect(screen.getByText("Checking Claude Code on this Mac…")).toBeTruthy();
    expect(mocks.autoStart).not.toHaveBeenCalled();
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it("updates by itself, then retries the failed thread", async () => {
    const view = await renderRow();
    expect(mocks.autoStart).toHaveBeenCalledTimes(1);
    state.cli = { isLoading: false, data: claudeStatus(false) };
    view.rerender(row());
    expect(screen.getByText("Claude Code is ready")).toBeTruthy();
    await waitFor(() => expect(mocks.retry).toHaveBeenCalledTimes(1));
  });

  it("updates a Codex without its helper, then retries the failed thread", async () => {
    state.cli = { isLoading: false, data: codexStatus(true) };
    const incomplete = () => (
      <ProviderCliProblemRow threadId="thr_1" problem={providerCliProblem(INCOMPLETE)!} detail={INCOMPLETE} />
    );
    const view = render(incomplete(), { wrapper: Wrapper });
    await act(async () => {});
    expect(mocks.autoStart).toHaveBeenCalledTimes(1);
    expect(mocks.retry).not.toHaveBeenCalled();
    state.cli = { isLoading: false, data: codexStatus(false) };
    view.rerender(incomplete());
    expect(screen.getByText("Codex is ready")).toBeTruthy();
    await waitFor(() => expect(mocks.retry).toHaveBeenCalledTimes(1));

    // Later, a normal Codex update is out: the old row in this chat starts nothing.
    state.threadStatus = "idle";
    state.cli = { isLoading: false, data: codexStatus(true) };
    view.rerender(incomplete());
    expect(screen.getByText("Codex is ready")).toBeTruthy();
    expect(mocks.autoStart).toHaveBeenCalledTimes(1);
  });

  it("says it is updating while the update runs", async () => {
    state.busyJobKeys = new Set(["host_1:claude-code"]);
    await renderRow();
    expect(screen.getByText("Updating Claude Code on this Mac…")).toBeTruthy();
  });

  it("does not retry after the thread leaves error during the update", async () => {
    const view = await renderRow();
    state.threadStatus = "idle";
    view.rerender(row());
    state.cli = { isLoading: false, data: claudeStatus(false) };
    view.rerender(row());
    await act(async () => {});
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it("shows the error text when there is no update command", async () => {
    state.cli = { isLoading: false, data: claudeStatus(true, false) };
    await renderRow();
    expect(mocks.autoStart).not.toHaveBeenCalled();
    expect(
      screen.getByText("Claude Code couldn't be updated automatically"),
    ).toBeTruthy();
    expect(screen.getByText(`${OUTDATED} Then click Retry.`)).toBeTruthy();
  });
});

const MISSING_CLAUDE =
  "Cloudroom could not find the Claude Code CLI on this machine. Install Claude Code (https://claude.com/claude-code), then restart Cloudroom.";

function missingClaudeStatus() {
  return {
    "claude-code": {
      displayName: "Claude Code",
      executableName: "claude",
      executablePath: null,
      installed: false,
      installSource: null,
      currentVersion: null,
      latestVersion: "2.1.317",
      minimumSupportedVersion: "2.1.280",
      needsUpdate: false,
      versionUnsupported: false,
      installAction: { kind: "install", label: "Install", command: "irm https://claude.ai/install.ps1 | iex" },
    },
  };
}

describe("ProviderCliProblemRow Windows fail-closed Claude install guard", () => {
  afterEach(cleanup);
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.invalidate.mockImplementation(() => Promise.resolve());
    state.threadStatus = "error";
    state.hostsLoading = false;
    state.claudeAuthState = "missing";
    state.cli = { isLoading: false, data: missingClaudeStatus() };
    state.busyJobKeys = new Set();
  });

  it("only allows auto-install for missing Claude on confirmed non-Windows platforms", () => {
    expect(canAutoInstallProviderCli("claude-code", "install", "win32")).toBe(false);
    expect(canAutoInstallProviderCli("claude-code", "install", "unknown")).toBe(false);
    expect(canAutoInstallProviderCli("claude-code", "install", undefined)).toBe(false);
    expect(canAutoInstallProviderCli("claude-code", "install", "darwin")).toBe(true);
    expect(canAutoInstallProviderCli("claude-code", "install", "linux")).toBe(true);
    expect(canAutoInstallProviderCli("claude-code", "install", "wsl")).toBe(true);
    expect(canAutoInstallProviderCli("claude-code", "update", "win32")).toBe(true);
  });

  it("never auto-installs Claude on Windows and requires clicking Install & Connect", async () => {
    state.hostPlatform = "win32";
    const missingRow = () => (
      <ProviderCliProblemRow
        threadId="thr_1"
        problem={providerCliProblem(MISSING_CLAUDE)!}
        detail={MISSING_CLAUDE}
      />
    );
    const view = render(missingRow(), { wrapper: Wrapper });
    await act(async () => {});

    expect(mocks.autoStart).not.toHaveBeenCalled();
    const button = screen.getByRole("button", { name: "Install & Connect" });
    fireEvent.click(button);
    expect(mocks.startInstall).toHaveBeenCalledTimes(1);

    // After install finishes while still signed out, show inline sign-in instead of retrying into auth error.
    state.cli = { isLoading: false, data: claudeStatus(false) };
    view.rerender(missingRow());
    await act(async () => {});
    expect(mocks.retry).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Sign in with Claude" })).toBeTruthy();
  });

  it("fails closed when host platform is unknown or still loading", async () => {
    state.hostPlatform = "unknown";
    render(
      <ProviderCliProblemRow
        threadId="thr_1"
        problem={providerCliProblem(MISSING_CLAUDE)!}
        detail={MISSING_CLAUDE}
      />,
      { wrapper: Wrapper },
    );
    await act(async () => {});
    expect(mocks.autoStart).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Install & Connect" })).toBeTruthy();
  });

  it("keeps auto-installing missing Claude on confirmed macOS hosts", async () => {
    state.hostPlatform = "darwin";
    render(
      <ProviderCliProblemRow
        threadId="thr_1"
        problem={providerCliProblem(MISSING_CLAUDE)!}
        detail={MISSING_CLAUDE}
      />,
      { wrapper: Wrapper },
    );
    await act(async () => {});
    expect(mocks.autoStart).toHaveBeenCalledTimes(1);
  });
});
