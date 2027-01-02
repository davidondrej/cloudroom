// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  providerId: "uncensored",
  status: "error" as "error" | "active" | "idle",
  executionTarget: "local" as "local" | "cloud",
  generalSettings: {
    neverStopEnabled: false,
    neverStopModel: "cloudroom/deepseek-v4.1-flash-1214",
    neverStopAutoReturn: true,
  } as Record<string, unknown>,
  projectId: undefined as string | undefined,
  cloudroomAgent: null as null | {
    providerId: string;
    name: string;
    icon: () => null;
    tint: undefined;
    model: string;
    modelLabel: string;
    reasoningLevel: "high";
    reasoningLabel: string;
    resetsAt: null;
    models: Array<{
      model: string;
      modelLabel: string;
      reasoningLevel: "high";
      reasoningLabel: string;
      detail?: string | null;
      tier?: "default" | "frontier";
    }>;
  },
  updateMutate: vi.fn(),
  updateSettingsMutate: vi.fn(),
}));
const thread = () => ({
  providerId: h.providerId,
  status: h.status,
  executionTarget: h.executionTarget,
  projectId: h.projectId,
});
vi.mock("./plan-limit-agents", () => ({
  CLOUDROOM_AGENT_ID: "cloudroom-agent",
  CLOUDROOM_DEFAULT_MODEL: "cloudroom/deepseek-v4.1-flash-1214",
  cloudroomModelLabel: (model: string) =>
    model.includes("deepseek-v4.1-flash-1214") ? "DeepSeek 1214" : model,
  GEMINI_AGENT_ID: "acp-antigravity",
  UNCENSORED_AGENT_ID: "uncensored",
  usePlanLimitAgents: () => ({
    thread: thread(),
    self: { name: "Uncensored", icon: () => null },
    selfLimit: "plan limit",
    agents: [],
    agentsLoaded: true,
    primary: null,
    cloudroomAgent: h.cloudroomAgent,
    uncensoredAgent: null,
  }),
}));
vi.mock("./plan-limit-accounts", () => ({ nextAccount: () => null, usePlanLimitAccounts: () => ({ inUse: null, others: [], loaded: true }), reportLimitCardViewed: vi.fn(), switchAccount: vi.fn() }));
vi.mock("@/hooks/queries/thread-queries", () => ({ useThread: () => ({ data: thread() }) }));
vi.mock("@/hooks/queries/environment-queries", () => ({ useEnvironment: () => ({ data: undefined }) }));
vi.mock("@/hooks/queries/system-queries", () => ({
  useSystemConfig: () => ({ data: { generalSettings: h.generalSettings } }),
  useSystemProviders: () => ({ data: [] }),
}));
vi.mock("@/hooks/mutations/thread-state-mutations", () => ({ useUpdateThread: () => ({ mutate: h.updateMutate }) }));
vi.mock("@/hooks/mutations/settings-mutations", () => ({
  useUpdateGeneralSettings: () => ({
    mutate: h.updateSettingsMutate,
    isPending: false,
  }),
}));
vi.mock("@/components/pickers/ModelUnavailable", () => ({ useProviderCliFix: () => null, restartProviderModels: vi.fn() }));
vi.mock("@/lib/plugins/sdk-hooks", () => ({ callPluginRpc: vi.fn() }));
vi.mock("@/hooks/queries/cloudroom-queries", () => ({ useCloudroomAccount: () => ({ data: { account: { id: "test" } } }) }));
vi.mock("@/lib/links/open-url", () => ({ openUrlInExternalBrowser: vi.fn() }));
vi.mock("@/lib/antigravity-cloud", () => ({
  useAntigravityCloud: () => ({ data: { connected: true } }),
  agyLoginQueryKey: () => ["test-login"],
  antigravityLogin: async ({ action }: { action: string }) =>
    action === "begin" ? { ticket: "test", url: "https://example.invalid" } : { connected: action === "complete" },
}));
vi.mock("@/lib/net/sdk", () => ({ sdk: { threads: { retry: vi.fn().mockRejectedValue(new Error("thread retry is for Local threads")) } } }));
vi.mock("react-router", () => ({ useNavigate: () => vi.fn(), useInRouterContext: () => false }));

import { callPluginRpc } from "@/lib/plugins/sdk-hooks";
import { sdk } from "@/lib/net/sdk";
import { PlanLimitRow } from "./PlanLimitRow";
import { WaitingWakes } from "./WaitingWakes";

afterEach(() => {
  cleanup();
  h.providerId = "uncensored";
  h.status = "error";
  h.executionTarget = "local";
  h.generalSettings = {
    neverStopEnabled: false,
    neverStopModel: "cloudroom/deepseek-v4.1-flash-1214",
    neverStopAutoReturn: true,
  };
  h.cloudroomAgent = null;
  h.projectId = undefined;
  h.updateMutate.mockClear();
  h.updateSettingsMutate.mockClear();
});
const hint = "429 Uncensored is getting too many requests. Try again in a moment, or pick another model.";
const show = () => render(<QueryClientProvider client={new QueryClient()}><PlanLimitRow rowId="r" rowAt={Date.now()} threadId="thr" detail={hint} /></QueryClientProvider>);

it("shows Uncensored's own rate-limit guidance on the card, and only for Uncensored (#3960)", () => {
  show();
  expect(screen.getByText(hint)).toBeTruthy();
  cleanup();
  h.providerId = "claude-code";
  show();
  expect(screen.queryByText(hint)).toBeNull();
});

it("leaves Cloud Antigravity continuation to Core after switching accounts (#3586)", async () => {
  h.providerId = "acp-antigravity";
  h.executionTarget = "cloud";
  show();
  fireEvent.click(screen.getByRole("button", { name: "Switch account" }));
  await screen.findByLabelText("Google sign-in code");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(sdk.threads.retry).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Switch account" }));
  fireEvent.change(await screen.findByLabelText("Google sign-in code"), { target: { value: "test" } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  await waitFor(() => expect(screen.queryByText("Switch Google account")).toBeNull());
  expect(sdk.threads.retry).not.toHaveBeenCalled();
});

it("omits inherited reasoningLevel on Local plan-limit switches and keeps it on Cloud", () => {
  h.providerId = "claude-code";
  h.cloudroomAgent = {
    providerId: "cloudroom-agent",
    name: "Cloudroom",
    icon: () => null,
    tint: undefined,
    model: "llamacpp/qwen",
    modelLabel: "Qwen",
    reasoningLevel: "high",
    reasoningLabel: "High",
    resetsAt: null,
    models: [],
  };

  h.executionTarget = "local";
  show();
  fireEvent.click(screen.getByRole("button", { name: "Continue with Qwen" }));
  const localPayload = h.updateMutate.mock.calls[0]?.[0] as Record<string, unknown>;
  expect(localPayload).toEqual({
    id: "thr",
    providerId: "cloudroom-agent",
    model: "llamacpp/qwen",
    resend: true,
    neverStop: {
      kind: "bridge",
      auto: false,
      resetsAtMs: null,
      limitLabel: "plan limit",
    },
  });
  expect("reasoningLevel" in localPayload).toBe(false);

  cleanup();
  h.updateMutate.mockClear();
  h.executionTarget = "cloud";
  show();
  fireEvent.click(screen.getByRole("button", { name: "Continue with Qwen" }));
  expect(h.updateMutate.mock.calls[0]?.[0]).toEqual({
    id: "thr",
    providerId: "cloudroom-agent",
    model: "llamacpp/qwen",
    reasoningLevel: "high",
    resend: true,
    neverStop: {
      kind: "bridge",
      auto: false,
      resetsAtMs: null,
      limitLabel: "plan limit",
    },
  });
});

it("Design 1: offers DeepSeek 1214 primary button, zero per-turn credit copy, and inline Never Stop toggle", () => {
  h.providerId = "claude-code";
  h.cloudroomAgent = {
    providerId: "cloudroom-agent",
    name: "Cloudroom",
    icon: () => null,
    tint: undefined,
    model: "cloudroom/deepseek-v4.1-flash-1214",
    modelLabel: "DeepSeek 1214",
    reasoningLevel: "high",
    reasoningLabel: "High",
    resetsAt: null,
    models: [
      {
        model: "cloudroom/deepseek-v4.1-flash-1214",
        modelLabel: "DeepSeek 1214",
        reasoningLevel: "high",
        reasoningLabel: "High",
        detail: "Default",
        tier: "default",
      },
      {
        model: "cloudroom/claude-opus-5.5",
        modelLabel: "Opus 5.5",
        reasoningLevel: "high",
        reasoningLabel: "High",
        tier: "frontier",
      },
    ],
  };

  show();
  expect(screen.getByRole("button", { name: "Continue with DeepSeek 1214" })).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/~\d+\s*cr\b/i);

  fireEvent.click(screen.getByRole("switch", { name: "Auto-continue on plan limits" }));
  expect(h.updateSettingsMutate).toHaveBeenCalledWith(
    expect.objectContaining({
      neverStopEnabled: true,
      neverStopModel: "cloudroom/deepseek-v4.1-flash-1214",
    }),
  );
  expect(h.updateMutate).toHaveBeenCalledWith(
    expect.objectContaining({
      id: "thr",
      providerId: "cloudroom-agent",
      model: "cloudroom/deepseek-v4.1-flash-1214",
      resend: true,
      neverStop: expect.objectContaining({ kind: "bridge", auto: true }),
    }),
    expect.anything(),
  );
});

it("Design 4: renders the hairline relay seam when Never Stop auto-bridged the turn, hides Returns when auto-return is off, and keeps recovery buttons on a failed switch", () => {
  h.providerId = "cloudroom-agent";
  h.status = "active";
  h.generalSettings = {
    neverStopEnabled: true,
    neverStopModel: "cloudroom/deepseek-v4.1-flash-1214",
    neverStopAutoReturn: false,
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PlanLimitRow
        rowId="r"
        rowAt={Date.now()}
        threadId="thr"
        switched={{
          from: "claude-code",
          to: "cloudroom-agent",
          resend: true,
          at: Date.now(),
          auto: true,
          model: "cloudroom/deepseek-v4.1-flash-1214",
          limitLabel: "5-hour limit",
          resetsAtMs: Date.now() + 3_600_000,
        }}
      />
    </QueryClientProvider>,
  );
  expect(document.body.textContent).toContain("5h limit");
  expect(document.body.textContent).toContain("Bridged to DeepSeek 1214 (Cloudroom)");
  expect(document.body.textContent).not.toContain("Returns");
  expect(screen.queryByRole("button", { name: /Continue with/i })).toBeNull();

  // If the auto-switch failed and left the thread in error, keep recovery buttons accessible.
  cleanup();
  h.status = "error";
  h.providerId = "claude-code";
  h.cloudroomAgent = {
    providerId: "cloudroom-agent",
    name: "Cloudroom",
    icon: () => null,
    tint: undefined,
    model: "cloudroom/deepseek-v4.1-flash-1214",
    modelLabel: "DeepSeek 1214",
    reasoningLevel: "high",
    reasoningLabel: "High",
    resetsAt: null,
    models: [],
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PlanLimitRow
        rowId="r"
        rowAt={Date.now()}
        threadId="thr"
        switched={{
          from: "claude-code",
          to: "cloudroom-agent",
          resend: true,
          at: Date.now(),
          auto: true,
          model: "cloudroom/deepseek-v4.1-flash-1214",
          limitLabel: "5-hour limit",
          resetsAtMs: null,
        }}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByRole("button", { name: "Continue with DeepSeek 1214" })).toBeTruthy();
});

it("a scheduled retry shows as the thread's wake event, and cancelling that offers the retry again", async () => {
  h.projectId = "proj";
  let wake: object | null = null;
  vi.mocked(callPluginRpc).mockImplementation(async (_fetch, _plugin, method, input) => {
    if (method === "automations_create") return (wake = input as object);
    if (method === "automations_delete") wake = null;
    if (method === "wake_events") return wake ? [{ id: "auto_1", projectId: "proj", at: Date.now(), text: "retry" }] : [];
    return wake ? [{ ...wake, enabled: true }] : [];
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PlanLimitRow rowId="r" rowAt={Date.now()} threadId="thr" detail="Plan limit reached. Resets in 2h" />
      <WaitingWakes threadId="thr" />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /^Retry at/ }));
  await screen.findByRole("button", { name: /^Retries at/ });
  fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  await screen.findByRole("button", { name: /^Retry at/ });
  expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
});
