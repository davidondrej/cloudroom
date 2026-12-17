// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  providerId: "uncensored",
  executionTarget: "local" as "local" | "cloud",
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
    models: [];
  },
  updateMutate: vi.fn(),
}));
const thread = () => ({
  providerId: h.providerId,
  status: "error",
  executionTarget: h.executionTarget,
});
vi.mock("./plan-limit-agents", () => ({
  CLOUDROOM_AGENT_ID: "cloudroom-agent",
  GEMINI_AGENT_ID: "acp-antigravity",
  UNCENSORED_AGENT_ID: "uncensored",
  usePlanLimitAgents: () => ({
    thread: thread(),
    self: { name: "Uncensored" },
    selfLimit: "plan limit",
    agents: [],
    agentsLoaded: true,
    primary: null,
    cloudroomAgent: h.cloudroomAgent,
    uncensoredAgent: null,
  }),
}));
vi.mock("./plan-limit-accounts", () => ({ usePlanLimitAccounts: () => ({ inUse: null, others: [], loaded: true }), reportLimitCardViewed: vi.fn(), switchAccount: vi.fn() }));
vi.mock("@/hooks/queries/thread-queries", () => ({ useThread: () => ({ data: thread() }) }));
vi.mock("@/hooks/queries/environment-queries", () => ({ useEnvironment: () => ({ data: undefined }) }));
vi.mock("@/hooks/queries/system-queries", () => ({ useSystemConfig: () => ({}), useSystemProviders: () => ({ data: [] }) }));
vi.mock("@/hooks/mutations/thread-state-mutations", () => ({ useUpdateThread: () => ({ mutate: h.updateMutate }) }));
vi.mock("@/components/pickers/ModelUnavailable", () => ({ useProviderCliFix: () => null, restartProviderModels: vi.fn() }));
vi.mock("@/lib/plugin-sdk-hooks", () => ({ callPluginRpc: vi.fn() }));
vi.mock("react-router", () => ({ useNavigate: () => vi.fn(), useInRouterContext: () => false }));

import { PlanLimitRow } from "./PlanLimitRow";

afterEach(() => {
  cleanup();
  h.providerId = "uncensored";
  h.executionTarget = "local";
  h.cloudroomAgent = null;
  h.updateMutate.mockClear();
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
  fireEvent.click(screen.getByRole("button", { name: "Continue with Cloudroom" }));
  const localPayload = h.updateMutate.mock.calls[0]?.[0] as Record<string, unknown>;
  expect(localPayload).toEqual({
    id: "thr",
    providerId: "cloudroom-agent",
    model: "llamacpp/qwen",
    resend: true,
  });
  expect("reasoningLevel" in localPayload).toBe(false);

  cleanup();
  h.updateMutate.mockClear();
  h.executionTarget = "cloud";
  show();
  fireEvent.click(screen.getByRole("button", { name: "Continue with Cloudroom" }));
  expect(h.updateMutate.mock.calls[0]?.[0]).toEqual({
    id: "thr",
    providerId: "cloudroom-agent",
    model: "llamacpp/qwen",
    reasoningLevel: "high",
    resend: true,
  });
});
