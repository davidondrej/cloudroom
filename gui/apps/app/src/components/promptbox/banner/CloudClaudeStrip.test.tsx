// @vitest-environment jsdom

import { cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import {
  CloudClaudeStrip,
  CloudroomSignInStrip,
  useClaudeSendGate,
} from "./CloudClaudeStrip";

const state = vi.hoisted(() => ({
  authState: undefined as string | undefined,
  localProviders: [] as Array<{ providerId: string; status: string }>,
  cliInstalled: undefined as boolean | undefined,
  account: { ready: true, account: { id: "acct_1" }, selfHosted: false } as
    | { ready: boolean; account: { id: string } | null; selfHosted: boolean }
    | undefined,
  codexCloudState: "missing" as string | undefined,
}));

vi.mock("@/components/ClaudeConnection", () => ({
  useClaudeConnection: () => ({
    data: state.authState ? { state: state.authState } : undefined,
  }),
  ClaudeConnectionButton: ({
    text,
    startInstallOnOpen,
  }: {
    text?: string;
    startInstallOnOpen?: boolean;
  }) => (
    <button
      type="button"
      data-auto-install={startInstallOnOpen ? "true" : "false"}
    >
      {text ?? "Connect"}
    </button>
  ),
}));
vi.mock("@/hooks/queries/cloudroom-queries", () => ({
  useCloudroomAccount: () => ({ data: state.account }),
}));
vi.mock("@/hooks/queries/environment-queries", () => ({
  useEnvironment: () => ({ data: { hostId: "host_1" } }),
}));
vi.mock("@/hooks/queries/system-queries", () => ({
  useSystemConfig: () => ({ data: { primaryHostId: "host_1" } }),
  useSystemProviderStates: () => ({
    data: { providers: state.localProviders },
  }),
  useHostProviderCliStatus: () => ({
    data:
      state.cliInstalled === undefined
        ? undefined
        : { "claude-code": { installed: state.cliInstalled } },
  }),
}));
vi.mock("@/lib/net/sdk", () => ({
  sdk: {
    cloudroom: {
      codexAuth: vi.fn(async () => ({ state: state.codexCloudState })),
      signIn: vi.fn(async () => ({ url: "https://cloudroom.dev/login" })),
    },
  },
}));
vi.mock("@/lib/links/open-url", () => ({
  openUrlInExternalBrowser: vi.fn(),
}));

describe("useClaudeSendGate & strips", () => {
  afterEach(cleanup);
  beforeEach(() => {
    state.authState = undefined;
    state.localProviders = [];
    state.cliInstalled = undefined;
    state.account = { ready: true, account: { id: "acct_1" }, selfHosted: false };
    state.codexCloudState = "missing";
  });

  it("never blocks while local status is unknown/loading", () => {
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () => useClaudeSendGate({ active: true, target: "local", hostId: "host_1" }),
      { wrapper },
    );
    expect(result.current).toEqual({
      blocked: false,
      checking: false,
      needsInstall: false,
      reason: null,
    });
  });

  it("blocks with needsInstall when local Claude CLI is missing", () => {
    state.authState = "unavailable";
    state.cliInstalled = false;
    state.localProviders = [{ providerId: "claude-code", status: "not_installed" }];
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () => useClaudeSendGate({ active: true, target: "local", hostId: "host_1" }),
      { wrapper },
    );
    expect(result.current).toEqual({
      blocked: true,
      checking: false,
      needsInstall: true,
      reason: "Install & Connect Claude Code to send locally",
    });
  });

  it("unblocks immediately once auth reports connected even if health cache is stale", () => {
    state.authState = "connected";
    state.cliInstalled = true;
    state.localProviders = [{ providerId: "claude-code", status: "unauthenticated" }];
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () => useClaudeSendGate({ active: true, target: "local", hostId: "host_1" }),
      { wrapper },
    );
    expect(result.current.blocked).toBe(false);
  });

  it("lets a live connected auth beat a stale cliInstalled=false cache from before setup Connect (#1)", () => {
    state.authState = "connected";
    state.cliInstalled = false;
    state.localProviders = [{ providerId: "claude-code", status: "not_installed" }];
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () => useClaudeSendGate({ active: true, target: "local", hostId: "host_1" }),
      { wrapper },
    );
    expect(result.current).toEqual({
      blocked: false,
      checking: false,
      needsInstall: false,
      reason: null,
    });
  });

  it("never blocks when local auth check fails (unavailable) while CLI install status is still loading (#2)", () => {
    state.authState = "unavailable";
    state.cliInstalled = undefined;
    state.localProviders = [];
    const { wrapper } = createQueryClientTestHarness();
    const { result, rerender } = renderHook(
      () => useClaudeSendGate({ active: true, target: "local", hostId: "host_1" }),
      { wrapper },
    );
    expect(result.current.blocked).toBe(false);
    state.cliInstalled = true;
    rerender();
    expect(result.current.blocked).toBe(false);
  });

  it("shows Install & Connect and Switch to Codex when local Codex is ready, else Cloudroom Agent", () => {
    state.localProviders = [
      { providerId: "codex", status: "ready" },
      { providerId: "cloudroom-agent", status: "ready" },
    ];
    const onSwitchToCodex = vi.fn();
    const onSwitchToCloudroom = vi.fn();
    const { wrapper } = createQueryClientTestHarness();

    const view = render(
      <CloudClaudeStrip
        target="local"
        hostId="host_1"
        needsInstall
        onSwitchToCodex={onSwitchToCodex}
        onSwitchToCloudroom={onSwitchToCloudroom}
      />,
      { wrapper },
    );
    expect(screen.getByRole("button", { name: "Install & Connect" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Switch to Codex" }));
    expect(onSwitchToCodex).toHaveBeenCalledTimes(1);

    state.localProviders = [
      { providerId: "codex", status: "unauthenticated" },
      { providerId: "cloudroom-agent", status: "ready" },
    ];
    view.rerender(
      <CloudClaudeStrip
        target="local"
        hostId="host_1"
        needsInstall={false}
        onSwitchToCodex={onSwitchToCodex}
        onSwitchToCloudroom={onSwitchToCloudroom}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Switch to Cloudroom Agent" }),
    );
    expect(onSwitchToCloudroom).toHaveBeenCalledTimes(1);
  });

  it("shows Sign in and Switch agent for signed-out Cloudroom Agent", () => {
    const onSwitchToClaude = vi.fn();
    render(<CloudroomSignInStrip onSwitchToClaude={onSwitchToClaude} />);
    expect(screen.getByText("Sign in to Cloudroom to use Cloudroom Agent.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Switch to Claude Code" }));
    expect(onSwitchToClaude).toHaveBeenCalledTimes(1);
  });
});
