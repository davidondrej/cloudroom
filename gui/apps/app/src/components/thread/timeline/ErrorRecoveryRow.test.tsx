// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSettingsRoutePath } from "@cloudroom/client-core";
import { systemRow } from "@/test/fixtures/thread-timeline-rows";

const h = vi.hoisted(() => ({
  nativeApp: false,
  thread: {
    providerId: "cloudroom-agent",
    model: "cloudroom/claude-opus-5.5",
    executionTarget: "local" as "local" | "cloud",
    status: "error" as const,
  },
  agents: [] as Array<{
    providerId: string;
    name: string;
    icon: () => null;
    tint: undefined;
    model: string;
    modelLabel: string;
    reasoningLevel: "high";
    reasoningLabel: string;
    resetsAt: string | null;
    models: never[];
  }>,
  navigate: vi.fn(),
  retry: vi.fn(async () => ({})),
  send: vi.fn(async () => ({})),
  openUrl: vi.fn(),
  fetchWithAppSurface: vi.fn(async () => new Response()),
}));

const agentStub = (providerId: string, name: string) => ({
  providerId,
  name,
  icon: () => null,
  tint: undefined,
  model: `${providerId}/default`,
  modelLabel: name,
  reasoningLevel: "high" as const,
  reasoningLabel: "High",
  resetsAt: null,
  models: [],
});

vi.mock("react-router", () => ({
  useNavigate: () => h.navigate,
}));
vi.mock("@/lib/native-app", () => ({
  inNativeApp: () => h.nativeApp,
}));
vi.mock("@/lib/links/open-url", () => ({
  openUrlInExternalBrowser: h.openUrl,
}));
vi.mock("@/lib/shell/surface", () => ({
  fetchWithAppSurface: h.fetchWithAppSurface,
}));
vi.mock("@/lib/net/sdk", () => ({
  sdk: { threads: { retry: h.retry, send: h.send } },
}));
vi.mock("@/components/commands/AppCommandProvider", () => ({
  useAppCommandRunner: () => ({ dispatch: vi.fn() }),
}));
vi.mock("@/hooks/queries/cloudroom-queries", () => ({
  useCloudroomAccount: () => ({
    isFetched: true,
    data: { account: { id: "acc_1" }, plan: "free" },
  }),
  useCloudroomThread: () => ({ data: undefined }),
  useRetryCloudStart: () => ({ mutate: vi.fn(), isPending: false, error: null }),
}));
vi.mock("@/components/pickers/ModelUnavailable", () => ({
  useProviderCliFix: () => null,
  restartProviderModels: vi.fn(),
}));
vi.mock("@/hooks/mutations/thread-state-mutations", () => ({
  useUpdateThread: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/components/pickers/UncensoredGateDialog", () => ({
  checkUncensoredGate: vi.fn(),
  UncensoredGateDialog: () => null,
}));
vi.mock("./plan-limit-agents", () => ({
  CLOUDROOM_AGENT_ID: "cloudroom-agent",
  lastRowBeforeWarnings: (rows: readonly unknown[]) => rows.at(-1),
  usePlanLimitAgents: () => ({
    thread: h.thread,
    model: h.thread.model,
    self: { name: "Cloudroom", icon: () => null, tint: undefined },
    cloudroomAgent: null,
    cloudroomAgentMissing: false,
    uncensoredAgent: null,
    primary: h.agents[0] ?? null,
    agents: h.agents,
    environmentId: null,
  }),
}));
vi.mock("./PlanLimitRow", () => ({
  ContinuePicker: ({ primary }: { primary: { name: string } }) => (
    <button type="button">Continue with {primary.name}</button>
  ),
  SplitButton: () => null,
  LogoIcon: () => null,
  MenuRow: () => null,
  SwitchChecklist: () => null,
  useAgentOf: () => () => ({ name: "Cloudroom", icon: () => null, tint: undefined }),
}));

import { ErrorRecoveryRow, matchErrorRecovery } from "./ErrorRecoveryRow";
import { hasThreadAuthFailure } from "@/lib/thread-auth-failure";

const RAW_FREE_CAP_JSON =
  '402 {"type":"error","error":{"type":"billing_error","message":"Cloudroom\'s free usage for today is used up. It is back at midnight UTC. Extra credits or a paid plan skip the wait: cloudroom.dev/billing."}}';

afterEach(() => {
  cleanup();
  h.nativeApp = false;
  h.thread = {
    providerId: "cloudroom-agent",
    model: "cloudroom/claude-opus-5.5",
    executionTarget: "local",
    status: "error",
  };
  h.agents = [];
  h.navigate.mockReset();
  h.retry.mockClear();
  h.send.mockClear();
  h.openUrl.mockClear();
  h.fetchWithAppSurface.mockClear();
});

describe("free-cap recovery card", () => {
  it("matches raw 402 free-cap JSON payloads and marks thread auth failure", () => {
    const row = systemRow({
      id: "err-match-1",
      threadId: "thr_1",
      systemKind: "error",
      title: "Provider error",
      detail: RAW_FREE_CAP_JSON,
    });
    const match = matchErrorRecovery(row);
    expect(match).toEqual({
      kind: "free-cap",
      title: "Cloudroom's free usage for today is used up",
      subtitle: "Back at midnight UTC",
      pinnedProvider: "cloudroom-agent",
      retryable: true,
      hideCloudroom: true,
      hideUncensored: true,
    });
    expect(hasThreadAuthFailure([row])).toBe(true);

    const curly = systemRow({
      id: "err-match-2",
      threadId: "thr_1",
      systemKind: "error",
      title: "Provider error",
      detail:
        "Cloudroom’s free usage for today is used up. It is back at midnight UTC. Connect Claude Code, Codex, or Antigravity in Settings to keep going free.",
    });
    expect(matchErrorRecovery(curly)?.kind).toBe("free-cap");
  });

  it("renders a clean recovery card on Local desktop with evergreen /billing links and Connect an agent", () => {
    const row = systemRow({
      id: "err-local-1",
      threadId: "thr_1",
      systemKind: "error",
      title: "Provider error",
      detail: RAW_FREE_CAP_JSON,
    });
    const match = matchErrorRecovery(row)!;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ErrorRecoveryRow row={row} match={match} latest />
      </QueryClientProvider>,
    );

    expect(screen.getByText("Cloudroom's free usage for today is used up")).toBeTruthy();
    expect(screen.queryByText(/billing_error/)).toBeNull();
    expect(screen.queryByText(/christmas/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Connect an agent" }));
    expect(h.navigate).toHaveBeenCalledWith(getSettingsRoutePath("providers"));

    fireEvent.click(screen.getByRole("button", { name: "Add $20" }));
    expect(h.openUrl).toHaveBeenCalledWith(
      "https://www.cloudroom.dev/billing?buy=20000&from=free_cap",
    );
    expect(h.fetchWithAppSurface).toHaveBeenCalledWith(
      "/api/v1/cloudroom/upgrade-prompt",
      expect.objectContaining({
        body: JSON.stringify({ where: "free_cap", action: "viewed" }),
      }),
    );
  });

  it("renders fallback agent picker and Cloud continue retry on Cloud threads", async () => {
    h.thread = { ...h.thread, executionTarget: "cloud" };
    h.agents = [agentStub("claude-code", "Claude Code")];
    const row = systemRow({
      id: "err-cloud-1",
      threadId: "thr_cloud",
      systemKind: "error",
      title: "Provider error",
      detail: RAW_FREE_CAP_JSON,
    });
    const match = matchErrorRecovery(row)!;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ErrorRecoveryRow row={row} match={match} latest />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("button", { name: "Continue with Claude Code" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect an agent" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Upgrade to Pro/ }));
    expect(h.openUrl).toHaveBeenCalledWith(
      "https://www.cloudroom.dev/billing?from=free_cap",
    );

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    expect(h.retry).not.toHaveBeenCalled();
  });

  it("hides all billing CTAs, prices, and raw billing URLs in the native app", () => {
    h.nativeApp = true;
    const row = systemRow({
      id: "err-native-1",
      threadId: "thr_native",
      systemKind: "error",
      title: "Provider error",
      detail: RAW_FREE_CAP_JSON,
    });
    const match = matchErrorRecovery(row)!;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ErrorRecoveryRow row={row} match={match} latest />
      </QueryClientProvider>,
    );

    expect(screen.getByText("Cloudroom's free usage for today is used up")).toBeTruthy();
    expect(screen.getByText("Back at midnight UTC")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect an agent" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Add \$20|Upgrade|Add credits/i })).toBeNull();
    expect(screen.queryByText(/cloudroom\.dev\/billing/i)).toBeNull();
    expect(screen.queryByText(/Error details/i)).toBeNull();
    expect(h.fetchWithAppSurface).not.toHaveBeenCalled();
  });

  it("collapses non-latest free-cap rows to a single quiet line", () => {
    const row = systemRow({
      id: "err-old-1",
      threadId: "thr_old",
      systemKind: "error",
      title: "Provider error",
      detail: RAW_FREE_CAP_JSON,
    });
    const match = matchErrorRecovery(row)!;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ErrorRecoveryRow row={row} match={match} latest={false} />
      </QueryClientProvider>,
    );

    expect(
      screen.getByText("Cloudroom's free usage for today is used up · Back at midnight UTC"),
    ).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
