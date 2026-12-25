// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The accounts plugin's answers, and the machine the thread runs on (null: this computer).
const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  retry: vi.fn(async () => null),
  accounts: [] as unknown[],
  polls: [] as unknown[],
  hostId: null as string | null,
}));
vi.mock("@/hooks/queries/thread-queries", () => ({
  useThread: () => ({ data: { providerId: "claude-code", status: "error", environmentId: h.hostId && "env" } }),
}));
vi.mock("@/hooks/queries/environment-queries", () => ({
  useEnvironment: () => ({ data: h.hostId ? { hostId: h.hostId } : undefined, isPending: false }),
}));
vi.mock("@/hooks/queries/system-queries", () => ({
  useSystemProviders: () => ({ data: [] }),
  useSystemConfig: () => ({ data: { primaryHostId: "this" }, isPending: false }),
}));
vi.mock("./ErrorRecoveryRow", () => ({
  useFallbackSwitch: () => ({ busy: false, switchingChecklist: null }),
  FallbackAgentActions: () => null,
}));
vi.mock("@/hooks/queries/cloudroom-queries", () => ({
  useCloudroomThread: () => ({ data: undefined }),
  useRetryCloudStart: () => ({ mutate: vi.fn(), isPending: false, error: null }),
}));
vi.mock("@/lib/plugins/sdk-hooks", () => ({ callPluginRpc: h.rpc }));
vi.mock("@/lib/net/sdk", () => ({ sdk: { threads: { retry: h.retry } } }));
vi.mock("@/lib/links/open-url", () => ({ openUrlInExternalBrowser: vi.fn() }));
vi.mock("@/lib/net/socket", () => ({ wsManager: { onPluginSignal: () => () => {} } }));
vi.mock("@/components/ClaudeConnection", () => ({
  ClaudeInlineSignIn: () => <div>THIS-MAC-SIGN-IN</div>,
  useClaudeConnection: () => ({ data: { state: "connected" } }),
  useInstallPercent: () => null,
}));

import { AuthFailureRow } from "./AuthFailureRow";

const account = (id: string, extra: object = {}) => ({ id, name: id, inUse: false, windows: [], ...extra });
const expired = { inUse: true, localSignedOut: true };
function show(accounts: unknown[]) {
  h.accounts = accounts;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AuthFailureRow row={{ id: "r", threadId: "thr", kind: "system", detail: "x" } as never} latest />
    </QueryClientProvider>,
  );
}
const called = (method: string, input: unknown) =>
  waitFor(() => expect(h.rpc).toHaveBeenCalledWith(expect.anything(), "accounts", method, input));

beforeEach(() => {
  h.polls = [{ status: "complete", message: null }];
  h.rpc.mockImplementation(async (_fetch: unknown, _plugin: string, method: string) => {
    if (method === "accounts.list") return h.accounts;
    if (method === "claude.start") return { sessionId: "s", authorizeUrl: "https://a" };
    if (method !== "claude.poll") return null;
    const next = h.polls.shift();
    if (next instanceof Error) throw next;
    return next;
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  h.rpc.mockReset();
  h.retry.mockClear();
  h.hostId = null;
});

it("signs the expired account in, not this Mac, then continues the thread", async () => {
  // The first poll fails (a network blip): the sign-in keeps going.
  h.polls.unshift(new Error("fetch failed"));
  show([account("local"), account("chris", expired), account("bob")]);
  const signIn = await screen.findByRole("button", { name: "Sign in again" });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  fireEvent.click(signIn);
  expect(screen.queryByText("Connected")).toBeNull();
  expect(screen.queryByText("THIS-MAC-SIGN-IN")).toBeNull();
  expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.retry).toHaveBeenCalledTimes(1);
  });
  expect(h.rpc).toHaveBeenCalledWith(expect.anything(), "accounts", "claude.start", { id: "chris" });
  expect(h.polls).toEqual([]);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("switches to another signed-in account in one click", async () => {
  show([account("chris", expired), account("bob")]);
  fireEvent.click(await screen.findByRole("button", { name: "Switch account" }));
  await called("accounts.use", { provider: "claude-code", id: "bob", cloud: false, threadId: "thr" });
});

it("offers Continue on an account whose login still works", async () => {
  show([account("chris", { inUse: true })]);
  expect(await screen.findByRole("button", { name: "Continue" })).toBeTruthy();
  expect(screen.getByText("Connected")).toBeTruthy();
});

it("keeps this Mac's own sign-in when no added account is in use", async () => {
  show([account("local", { inUse: true, email: "me@x.com" }), account("bob")]);
  expect(await screen.findByText("THIS-MAC-SIGN-IN")).toBeTruthy();
});

it("points a thread on another machine to Settings instead of signing in here", async () => {
  h.hostId = "other";
  show([account("chris", { ...expired, limitedLogin: true }), account("bob")]);
  expect(await screen.findByText(/If Continue fails, sign in again in Settings/)).toBeTruthy();
  expect(screen.getByText("chris")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Sign in again" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Switch account" })).toBeNull();
  expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
});
