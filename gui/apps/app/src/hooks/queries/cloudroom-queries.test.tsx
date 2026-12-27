// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { isCloudGithubLoginError } from "@cloudroom/domain";
import { sdk } from "@/lib/net/sdk";
import { isCloudGithubLoginMissing } from "@/components/thread/timeline/CloudLoginRow";
import { createRoomDesktopApi } from "@/test/room-desktop-test-utils";
import { canCloudChangeModelInSession, clearCloudroomRequestId, cloudReasoningLevels, cloudroomStatusSchema, createCloudroomRequestId, resolveCloudFollowUpReasoningOptions, useCloudroomThreadWorkspace, useSignInLinkOpener } from "./cloudroom-queries";

vi.mock("@/lib/net/sdk", () => ({ sdk: { cloudroom: { threadWorkspace: vi.fn() } } }));
const clients: QueryClient[] = [];
afterEach(() => { cleanup(); clients.forEach(client => client.clear()); clients.length = 0; vi.resetAllMocks(); });
function mount(enabled = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } }); clients.push(client);
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return renderHook(({ enabled }) => useCloudroomThreadWorkspace("thread", enabled), { wrapper, initialProps: { enabled } });
}

it("uses the cloud model's reasoning levels rather than the local model catalog", () => {
  const status = cloudroomStatusSchema.parse({ ready: true, projectId: null, repository: "/code/test", model: "sol", error: null, harnesses: [
    { id: "codex", reasoning_levels: ["high"], models: [{ model: "sol", reasoning_levels: ["high", "xhigh", "max"] }, { model: "basic", reasoning_levels: ["high"] }] },
    { id: "pi", provider: "openrouter", reasoning_levels: ["none", "high"] },
  ] });
  expect(cloudReasoningLevels(status, "codex", "sol")).toEqual(["high", "xhigh", "max"]);
  expect(cloudReasoningLevels(status, "codex", "basic")).toEqual(["high"]);
  expect(cloudReasoningLevels(status, "codex", "unknown")).toEqual([]);
  expect(cloudReasoningLevels(status, "pi", "openrouter/model")).toEqual(["none", "high"]);
  expect(cloudReasoningLevels(undefined, "codex", "sol")).toEqual([]);
});

it("keeps multiple reasoning levels for Codex, Claude Code, and Antigravity even when Cloud capabilities are missing or degraded", () => {
  const local = [{ value: "low" as const }, { value: "medium" as const }, { value: "high" as const }, { value: "xhigh" as const }];
  const base = { ready: true, projectId: null, repository: "/code/test", model: "gpt-6-astra", error: null };
  const healthy = cloudroomStatusSchema.parse({ ...base, harnesses: [
    { id: "codex", reasoning_levels: ["low", "medium", "high", "xhigh"], models: [{ model: "gpt-6-astra", reasoning_levels: ["low", "medium", "high", "xhigh"] }] },
    { id: "claude-code", reasoning_levels: ["low", "medium", "high", "xhigh"], models: [{ model: "claude-opus-5-5", reasoning_levels: ["low", "medium", "high", "xhigh"] }] },
    { id: "antigravity", prompt_reasoning: true, reasoning_levels: ["none", "low", "medium", "high", "xhigh", "max"], models: [{ model: "gemini-4-neon", reasoning_levels: ["low", "medium", "high", "xhigh"] }, { model: "gemini-pro-orchestrator", reasoning_levels: ["none"] }] },
  ] });
  const degraded = cloudroomStatusSchema.parse({ ...base, harnesses: [
    { id: "codex", reasoning_levels: ["low", "medium", "high", "xhigh"], models: null },
    { id: "claude-code", reasoning_levels: ["low", "medium", "high", "xhigh"], models: null },
    { id: "antigravity", prompt_reasoning: true, reasoning_levels: ["none", "low", "medium", "high", "xhigh", "max"], models: null },
  ] });
  for (const [harness, model] of [["codex", "gpt-6-astra"], ["claude-code", "claude-opus-5-5"], ["acp-antigravity", "gemini-4-neon"]] as const) {
    expect(resolveCloudFollowUpReasoningOptions({ status: healthy, harness, model, current: "xhigh", localOptions: local }).length).toBeGreaterThan(1);
    expect(resolveCloudFollowUpReasoningOptions({ status: degraded, harness, model, current: "xhigh", localOptions: local }).map((o) => o.value)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(resolveCloudFollowUpReasoningOptions({ status: degraded, harness, model, current: "xhigh" }).length).toBeGreaterThan(1);
    expect(resolveCloudFollowUpReasoningOptions({ status: healthy, harness, model: `${model}-new`, current: "xhigh", localOptions: local }).length).toBeGreaterThan(1);
    expect(resolveCloudFollowUpReasoningOptions({ status: undefined, harness, model, current: "xhigh", localOptions: local }).length).toBeGreaterThan(1);
  }
  // A genuine single-effort model still resolves to one level so the picker hides effort.
  expect(resolveCloudFollowUpReasoningOptions({ status: healthy, harness: "acp-antigravity", model: "gemini-pro-orchestrator", current: "none", localOptions: local })).toEqual([{ value: "none", label: "None" }]);
});

it("reads an empty cloud folder and later Git metadata without preparing or copying it", async () => {
  const empty = { path: "/code/project", branch: null, head: null };
  vi.mocked(sdk.cloudroom.threadWorkspace).mockResolvedValue(empty);
  const hook = mount();
  expect(sdk.cloudroom.threadWorkspace).not.toHaveBeenCalled();
  hook.rerender({ enabled: true });
  await waitFor(() => expect(hook.result.current.data).toEqual(empty));
  expect(sdk.cloudroom.threadWorkspace).toHaveBeenCalledWith("thread", expect.any(AbortSignal));
  const cloned = { ...empty, branch: "main", head: "a".repeat(40) };
  vi.mocked(sdk.cloudroom.threadWorkspace).mockResolvedValue(cloned);
  await act(() => hook.result.current.refetch());
  await waitFor(() => expect(hook.result.current.data).toEqual(cloned));
});

it("keeps an unavailable core distinct from an empty folder", async () => {
  vi.mocked(sdk.cloudroom.threadWorkspace).mockRejectedValue(new Error("Core offline"));
  const hook = mount(true);
  await waitFor(() => expect(hook.result.current.isError).toBe(true));
  expect(hook.result.current.data).toBeUndefined();
  vi.mocked(sdk.cloudroom.threadWorkspace).mockResolvedValue({ path: "/code/project", branch: null, head: null });
  await act(() => hook.result.current.refetch());
  await waitFor(() => expect(hook.result.current.isError).toBe(false));
});

it("detects missing or rejected Cloud GitHub logins without matching GitLab or non-login errors", () => {
  expect(isCloudGithubLoginError("The GitHub clone failed. Cloud sandboxes have no working GitHub login.")).toBe(true);
  expect(isCloudGithubLoginError("GitHub rejected the cloud's GitHub login, which may have expired.")).toBe(true);
  expect(isCloudGithubLoginError("Cloud sandboxes use GitHub account @alice, which can't see this repository.")).toBe(false);
  expect(isCloudGithubLoginMissing({ phase: "error", completed: 0, total: 0, error: "Cloud sandboxes have no working GitHub login." })).toBe(true);
  expect(isCloudGithubLoginMissing({ phase: "error", gitHost: "gitlab", completed: 0, total: 0, error: "Cloud sandboxes have no working GitHub login." })).toBe(false);
  expect(isCloudGithubLoginMissing({ phase: "complete", completed: 0, total: 0, error: "Cloud sandboxes have no working GitHub login." })).toBe(false);
});

it("gives overlapping identical Cloud sends distinct IDs while reusing the ID on retry after failure", async () => {
  localStorage.clear();
  const input = { id: "thread-1", input: [{ type: "text", text: "continue", mentions: [] }] };
  const first = await createCloudroomRequestId("thread-1", input);
  const second = await createCloudroomRequestId("thread-1", input);
  expect(second.requestId).not.toBe(first.requestId);
  second.release();
  const retry = await createCloudroomRequestId("thread-1", input);
  expect(retry.requestId).toBe(second.requestId);
  first.release();
  clearCloudroomRequestId("thread-1", retry.requestId);
});

it("keeps only the latest sign-in link the system browser failed to open, and trusts older desktop apps", async () => {
  const answers: ((opened: boolean) => void)[] = [];
  const desktop = { ...createRoomDesktopApi({ lastCheckedAt: null, latestVersion: null, pendingVersion: null, platform: "windows", updateAvailable: false, updateDownloaded: false, version: "199.0.0" }), openExternalUrl: (): Promise<boolean> | void => new Promise<boolean>((resolve) => answers.push(resolve)) };
  window.roomDesktop = desktop;
  try {
    const { result } = renderHook(() => useSignInLinkOpener());
    act(() => result.current.open("https://www.cloudroom.dev/desktop?state=old"));
    act(() => result.current.open("https://www.cloudroom.dev/desktop?state=new"));
    await act(async () => { answers[1]!(true); answers[0]!(false); });
    expect(result.current.unopened).toBeNull();
    act(() => result.current.open("https://www.cloudroom.dev/desktop?state=new"));
    await act(async () => answers[2]!(false));
    expect(result.current.unopened).toBe("https://www.cloudroom.dev/desktop?state=new");
    desktop.openExternalUrl = () => undefined;
    await act(async () => result.current.open("https://www.cloudroom.dev/desktop?state=next"));
    expect(result.current.unopened).toBeNull();
  } finally {
    delete window.roomDesktop;
  }
});

it("requires set_model on loaded Cloud capabilities for busy in-session model swaps", () => {
  const status = cloudroomStatusSchema.parse({
    ready: true,
    projectId: null,
    repository: "/code/test",
    model: "gpt-6-astra",
    error: null,
    harnesses: [
      { id: "claude-code", set_model: false, idle_set_model: true, reasoning_levels: ["medium"] },
      { id: "hermes", set_model: true, idle_set_model: false, reasoning_levels: ["medium"] },
      { id: "codex", set_model: false, idle_set_model: false, reasoning_levels: ["medium"] },
    ],
  });
  // Matches server messaging.ts:282-287: idle_set_model alone does not allow live set_model.
  expect(canCloudChangeModelInSession(status, "claude-code", "sess-1")).toBe(false);
  expect(canCloudChangeModelInSession(status, "acp-hermes-agent", "sess-1")).toBe(true);
  expect(canCloudChangeModelInSession(status, "codex", "sess-1")).toBe(false);
  expect(canCloudChangeModelInSession(status, "acp-hermes-agent", null)).toBe(false);
  // Before capabilities load, keep Claude/Hermes unblocked without gating on login state.
  expect(canCloudChangeModelInSession(undefined, "claude-code", "sess-1")).toBe(true);
  expect(canCloudChangeModelInSession(undefined, "acp-hermes-agent", "sess-1")).toBe(true);
  expect(canCloudChangeModelInSession(undefined, "codex", "sess-1")).toBe(false);
});
