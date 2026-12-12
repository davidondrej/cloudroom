// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ providerId: "uncensored" }));
const thread = () => ({ providerId: h.providerId, status: "error", executionTarget: "local" });
vi.mock("./plan-limit-agents", () => ({ CLOUDROOM_AGENT_ID: "cloudroom-agent", usePlanLimitAgents: () => ({ thread: thread(), self: { name: "Uncensored" }, selfLimit: "plan limit", agents: [], agentsLoaded: true, primary: null, cloudroomAgent: null }) }));
vi.mock("./plan-limit-accounts", () => ({ usePlanLimitAccounts: () => ({ inUse: null, others: [], loaded: true }), reportLimitCardViewed: vi.fn(), switchAccount: vi.fn() }));
vi.mock("@/hooks/queries/thread-queries", () => ({ useThread: () => ({ data: thread() }) }));
vi.mock("@/hooks/queries/environment-queries", () => ({ useEnvironment: () => ({ data: undefined }) }));
vi.mock("@/hooks/queries/system-queries", () => ({ useSystemConfig: () => ({}), useSystemProviders: () => ({ data: [] }) }));
vi.mock("@/hooks/mutations/thread-state-mutations", () => ({ useUpdateThread: () => ({ mutate: vi.fn() }) }));
vi.mock("@/components/pickers/ModelUnavailable", () => ({ useProviderCliFix: () => null, restartProviderModels: vi.fn() }));
vi.mock("@/lib/plugin-sdk-hooks", () => ({ callPluginRpc: vi.fn() }));
vi.mock("react-router", () => ({ useNavigate: () => vi.fn() }));

import { PlanLimitRow } from "./PlanLimitRow";

afterEach(cleanup);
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
