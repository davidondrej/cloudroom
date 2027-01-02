// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudError, cloudApi } from "./cloud-api";
import { installCloudServer } from "./cloud-server";

vi.mock("@/lib/net/socket", () => ({
  wsManager: {
    getConnectionState: () => "disconnected",
    runWithoutSocket: vi.fn(),
    handleIncomingMessage: vi.fn(),
  },
}));

vi.mock("./cloud-mode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cloud-mode")>();
  return {
    ...actual,
    macOnline: vi.fn(async () => false),
    markMacOff: vi.fn(),
  };
});

describe("CloudServer send/stop coordination", () => {
  const originalFetch = window.fetch;
  // Each test's server goes with it: an earlier one's thread would answer the same mocks.
  const listeners: Parameters<typeof document.addEventListener>[] = [];

  beforeEach(() => {
    const add = document.addEventListener.bind(document);
    vi.spyOn(document, "addEventListener").mockImplementation((...args) => {
      listeners.push(args);
      add(...args);
    });
    vi.useFakeTimers();
    vi.spyOn(cloudApi, "subscribeEvents").mockReturnValue(() => undefined);
    vi.spyOn(cloudApi, "threads").mockResolvedValue([
      {
        thread_id: "thr_cloud1",
        title: "Cloud thread",
        project_id: "proj_1",
        project_name: "Project",
        state: "asleep",
        created_at: "2026-12-28T00:00:00Z",
        woke_at: null,
      },
    ]);
    vi.spyOn(cloudApi, "history").mockResolvedValue({
      records: [],
      awake: true,
      truncated: false,
    });
    vi.spyOn(cloudApi, "listen").mockReturnValue(() => undefined);
    // Network fallback for saved config / non-cloud reads.
    window.fetch = vi.fn(
      async () => new Response(JSON.stringify({}), { status: 404 }),
    ) as never;
    installCloudServer();
  });

  afterEach(() => {
    for (const [type, listener] of listeners.splice(0)) document.removeEventListener(type, listener);
    window.fetch = originalFetch;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("stops the agent again when Stop arrives during an in-flight retry that finishes waking the sandbox", async () => {
    const retryReady = Promise.withResolvers<void>();
    const retryFinished = Promise.withResolvers<void>();
    const sendSpy = vi
      .spyOn(cloudApi, "send")
      .mockRejectedValueOnce(new CloudError("This sandbox is busy.", 409, "sandbox_busy"))
      .mockImplementationOnce(async () => {
        retryReady.resolve();
        await retryFinished.promise;
      });
    const stopSpy = vi.spyOn(cloudApi, "stop").mockResolvedValue(undefined);

    const sendResponse = window.fetch(
      `${window.location.origin}/api/v1/threads/thr_cloud1/send`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "req_1",
          input: [{ type: "text", text: "Wake and run" }],
        }),
      },
    );

    // Advance past the 3s backoff so retry attempt #2 is in flight.
    await vi.advanceTimersByTimeAsync(3_000);
    await retryReady.promise;
    expect(sendSpy).toHaveBeenCalledTimes(2);

    // User clicks Stop while retry attempt #2 is in flight (server sees asleep sandbox -> no-op).
    const stopRes = await window.fetch(
      `${window.location.origin}/api/v1/threads/thr_cloud1/stop`,
      {
        method: "POST",
      },
    );
    expect(stopRes.ok).toBe(true);
    expect(stopSpy).toHaveBeenCalledTimes(1);

    // Retry attempt #2 finishes waking the sandbox and returns 200.
    retryFinished.resolve();
    const res = await sendResponse;
    expect(res.ok).toBe(true);

    // CloudThread must issue a follow-up stop before resolving so the agent cannot keep running.
    expect(stopSpy).toHaveBeenCalledTimes(2);
  });

  it("ends a sleeping retry wait immediately on Stop without sending again", async () => {
    const busy = new CloudError("This sandbox is busy.", 409, "sandbox_busy");
    const firstAttempt = Promise.withResolvers<void>();
    const sendSpy = vi.spyOn(cloudApi, "send").mockImplementationOnce(async () => {
      firstAttempt.resolve();
      throw busy;
    });
    vi.spyOn(cloudApi, "stop").mockResolvedValue(undefined);

    const sendResponse = window.fetch(
      `${window.location.origin}/api/v1/threads/thr_cloud1/send`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "req_2",
          input: [{ type: "text", text: "Wait for wake" }],
        }),
      },
    );

    await firstAttempt.promise;
    await Promise.resolve();
    await Promise.resolve();

    // Stop while sleeping in the 3s retry delay.
    await window.fetch(`${window.location.origin}/api/v1/threads/thr_cloud1/stop`, {
      method: "POST",
    });

    // Send settles immediately without advancing the 3s timer and without a second send attempt.
    const res = await sendResponse;
    expect(res.ok).toBe(false);
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  const thread = `${window.location.origin}/api/v1/threads/thr_cloud1`;
  const record = (sequence: number) => ({ sequence, kind: "state", timestamp_ms: 1, data: { state: "idle" } });
  // A prompt's receipt, then its turn's start.
  const prompt = (sequence: number, request_id: string, text: string) => [
    { sequence, kind: "receipt", timestamp_ms: 1, data: { command: "prompt", state: "accepted", request_id, input: { content: [{ type: "text", text }] } } },
    { sequence: sequence + 1, kind: "state", timestamp_ms: 1, data: { state: "starting_turn", request_id } },
  ];
  type History = Awaited<ReturnType<typeof cloudApi.history>>;
  const timeline = async () => JSON.stringify(await (await window.fetch(`${thread}/timeline`)).json());

  it("switches a thread's agent with the Mac off, and reads its chat again from the new session", async () => {
    const history = vi.mocked(cloudApi.history);
    const listen = vi.mocked(cloudApi.listen);
    history.mockResolvedValue({ records: [...prompt(5, "req_a", "First"), record(7)], awake: true, truncated: false, session: "cr_a" });
    await window.fetch(`${thread}/timeline`);
    expect(history).toHaveBeenLastCalledWith("thr_cloud1", 0);

    // A read of the old session is still out when the switch lands: its answer must not join the new session's chat.
    const late = Promise.withResolvers<History>();
    history.mockReturnValueOnce(late.promise);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(history).toHaveBeenLastCalledWith("thr_cloud1", 7);
    const switchAgent = vi.spyOn(cloudApi, "switchAgent").mockResolvedValue({ harness: "codex", model: "gpt-6.3-astra", reasoning: "high", pending: false });
    // The new session names the one it continued; that one's saved chat shows above it, with a "Switched" row.
    history.mockImplementation(async (_id, _after, session) => session === "cr_a"
      ? { records: prompt(3, "req_old", "Before the switch"), awake: false, truncated: false, session: "cr_a", continued_from: null, continued_agent: { harness: "claude-code", model: "claude-opus-5-5" } }
      : { records: [record(2)], awake: true, truncated: false, session: "cr_b", continued_from: "cr_a" });
    // A message whose send overlaps the switch lands in the new session.
    const sending = Promise.withResolvers<void>();
    const sent = Promise.withResolvers<void>();
    vi.spyOn(cloudApi, "send").mockImplementationOnce(() => {
      sent.resolve();
      return sending.promise;
    });
    const send = window.fetch(`${thread}/send`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: "req_new", input: [{ type: "text", text: "After the switch" }] }) });
    await sent.promise;
    const patch = (body: object) => window.fetch(thread, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await patch({ providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high" })).ok).toBe(true);
    expect(switchAgent).toHaveBeenCalledWith("thr_cloud1", { requestId: expect.any(String), harness: "codex", model: "gpt-6.3-astra", reasoning: "high" });
    // The new session counts from 1 again, so its chat is read from the start.
    history.mockClear();
    late.resolve({ records: prompt(8, "req_late", "Old session"), awake: true, truncated: false, session: "cr_a" });
    await vi.advanceTimersByTimeAsync(0);
    sending.resolve();
    expect((await send).ok).toBe(true);
    const timeline = JSON.stringify(await (await window.fetch(`${thread}/timeline`)).json());
    expect(history.mock.calls).toEqual([["thr_cloud1", 0], ["thr_cloud1", 0, "cr_a"]]);
    expect([timeline.includes("Before the switch"), timeline.includes("Switched from Claude Code (claude-opus-5-5) to Codex (gpt-6.3-astra)"), timeline.includes("Old session")]).toEqual([true, true, false]);
    expect(listen.mock.calls.at(-1)?.[1]).toBe(2);

    // It leaves the outbox once it's in the new session's chat, also when matched by its text from that session's start.
    const queued = async () => ((await (await window.fetch(`${thread}/queued-messages`)).json()) as unknown[]).length;
    expect(await queued()).toBe(1);
    listen.mock.calls.at(-1)![2].records(prompt(3, "req_core", "After the switch"));
    expect(await queued()).toBe(0);

    // A switch elsewhere shows on the stream's first frame: another session than the one held, read again from 0.
    history.mockClear();
    history.mockResolvedValue({ records: [record(1)], awake: true, truncated: false, session: "cr_c" });
    listen.mock.calls.at(-1)![2].session?.("cr_c");
    await window.fetch(`${thread}/timeline`);
    expect(history).toHaveBeenLastCalledWith("thr_cloud1", 0);
    // And on the next read without a stream.
    history.mockClear();
    history.mockResolvedValue({ records: [record(1)], awake: true, truncated: false, session: "cr_d" });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(history.mock.calls.map(([, from]) => from)).toEqual([1, 0]);

    // A website from before the switch: the computer's message, as before.
    switchAgent.mockRejectedValueOnce(new CloudError("Invalid request.", 400, null));
    const old = await patch({ providerId: "pi", model: "openrouter/deepseek/deepseek-v4-flash" });
    expect([old.status, ((await old.json()) as { error: { code: string } }).error.code]).toEqual([422, "needs_mac"]);
  });

  it("lets the picker switch agents with the Mac off only when the website can, and not for a shared-sandbox child", async () => {
    const state = async () => ((await (await window.fetch(`${window.location.origin}/api/v1/cloudroom/threads/thr_cloud1`)).json()) as { switchAgent: boolean }).switchAgent;
    const models = vi.spyOn(cloudApi, "models").mockResolvedValue({});
    await window.fetch(`${thread}/timeline`);
    expect(await state()).toBe(false);
    models.mockResolvedValue({ switch_agent: true });
    expect(await state()).toBe(true);
    vi.mocked(cloudApi.threads).mockResolvedValue([{ thread_id: "thr_cloud1", title: "Child", project_id: "proj_1", project_name: "Project", state: "asleep", created_at: "2026-12-28T00:00:00Z", woke_at: null, sandbox_thread_id: "thr_parent" }]);
    vi.advanceTimersByTime(60_000);
    await window.fetch(`${window.location.origin}/api/v1/sidebar-bootstrap`);
    expect(await state()).toBe(false);
  });

  it("shows earlier messages once when the phone returns before the new session's first history upload", async () => {
    const history = vi.mocked(cloudApi.history);
    history.mockResolvedValueOnce({ records: [], awake: true, truncated: false, session: "cr_new" });
    await timeline();
    history.mockImplementation(async (_id, _after, session) => session === "cr_old"
      ? { records: prompt(1, "req_old", "Earlier message"), awake: false, truncated: false, session, continued_from: null }
      : { records: [record(1)], awake: true, truncated: false, session: "cr_new", continued_from: "cr_old" });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(await timeline()).toContain("Earlier message");
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await timeline()).match(/Earlier message/g)).toHaveLength(1);
  });

  it("keeps earlier sessions in order, from answers for the session asked only, and follows a switch still finishing", async () => {
    const history = vi.mocked(cloudApi.history);
    const listen = vi.mocked(cloudApi.listen);
    const chat = (session: string, text: string, from?: string | null): History => ({ records: prompt(1, `req_${session}`, text), awake: false, truncated: false, session,
      ...(from !== undefined ? { continued_from: from } : {}) });
    // B continued A. A's read is slow, and a switch to C lands meanwhile: A, B, C, in that order, each once.
    const slowA = Promise.withResolvers<History>();
    let first = true;
    history.mockImplementation(async (_id, _after, session) =>
      session === "cr_a" ? (first ? ((first = false), slowA.promise) : chat("cr_a", "Chat in A", null))
        : session === "cr_b" ? chat("cr_b", "Chat in B", "cr_a")
          : { ...chat("cr_b", "Chat in B", "cr_a"), awake: true });
    const opening = window.fetch(`${thread}/timeline`);
    // The current chat shows while an earlier session is still being read.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(JSON.stringify(await (await opening).json())).toContain("Chat in B");
    expect(history).toHaveBeenLastCalledWith("thr_cloud1", 0, "cr_a");
    history.mockImplementation(async (_id, _after, session) =>
      session === "cr_a" ? chat("cr_a", "Chat in A", null) : session === "cr_b" ? chat("cr_b", "Chat in B", "cr_a") : { ...chat("cr_c", "Chat in C", "cr_b"), awake: true });
    vi.spyOn(cloudApi, "switchAgent").mockResolvedValue({ harness: "codex", model: "gpt-6.3-astra", reasoning: "high", pending: false });
    const patch = (body: object) => window.fetch(thread, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    await patch({ providerId: "codex", model: "gpt-6.3-astra" });
    const order = (text: string) => ["Chat in A", "Chat in B", "Chat in C"].map((chat) => text.split(chat).length - 1);
    await vi.advanceTimersByTimeAsync(0);
    const shown = await timeline();
    // The late answer is for a chat no longer shown: dropped, never added below C.
    slowA.resolve({ records: prompt(1, "req_late_a", "Late A"), awake: false, truncated: false, session: "cr_a", continued_from: null });
    await vi.advanceTimersByTimeAsync(0);
    const after = await timeline();
    expect([order(shown), order(after), after.includes("Late A"), JSON.parse(after).maxSeq === JSON.parse(shown).maxSeq, after.indexOf("Chat in A") < after.indexOf("Chat in B"), after.indexOf("Chat in B") < after.indexOf("Chat in C")]).toEqual([[1, 1, 1], [1, 1, 1], false, true, true, true]);
    // The stream says which session its cursor is from.
    expect(listen.mock.calls.at(-1)?.[3]).toBe("cr_c");

    // An old website answers `?session=` with the thread's own chat: dropped, not shown twice.
    history.mockImplementation(async (_id, _after, session) =>
      session === "cr_e" ? { records: prompt(1, "req_f", "Chat in F"), awake: false, truncated: false } : { ...chat("cr_f", "Chat in F", "cr_e"), awake: true });
    await switchTo("cr_f");
    expect((await timeline()).split("Chat in F").length - 1).toBe(1);
    // A session that comes up twice ends the chain: the current one is never read as an earlier one.
    history.mockImplementation(async (_id, _after, session) =>
      session === "cr_j" ? chat("cr_j", "Chat in J", "cr_k") : { ...chat("cr_k", "Chat in K", "cr_j"), awake: true });
    await switchTo("cr_k");
    const cycle = await timeline();
    expect([cycle.split("Chat in J").length - 1, cycle.split("Chat in K").length - 1]).toEqual([1, 1]);
    expect(history.mock.calls.filter(([, , session]) => session === "cr_k")).toEqual([]);

    // Not known yet (nothing saved when the switch landed): asked again a little later, never in a tight loop.
    history.mockImplementation(async (_id, _after, session) => session ? chat("cr_h", "Chat in H") : { ...chat("cr_h", "Chat in H"), awake: true });
    await switchTo("cr_h");
    history.mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(history).not.toHaveBeenCalledWith("thr_cloud1", 0, "cr_h");
    history.mockImplementation(async (_id, _after, session) =>
      session === "cr_h" ? chat("cr_h", "Chat in H", "cr_g") : session === "cr_g" ? chat("cr_g", "Chat in G", null) : { ...chat("cr_h", "Chat in H", "cr_g"), awake: true });
    await vi.advanceTimersByTimeAsync(60_000);
    const late = await timeline();
    expect([late.indexOf("Chat in G") > -1 && late.indexOf("Chat in G") < late.indexOf("Chat in H"), history.mock.calls.filter(([, , session]) => session === "cr_h").length]).toEqual([true, 1]);

    // A switch still finishing in Core: the chat follows the new session once it lands.
    vi.mocked(cloudApi.switchAgent).mockResolvedValue({ harness: "pi", model: "openrouter/deepseek/deepseek-v4-flash", reasoning: "medium", pending: true });
    expect((await patch({ providerId: "pi", model: "openrouter/deepseek/deepseek-v4-flash" })).ok).toBe(true);
    history.mockImplementation(async (_id, _after, session) => session === "cr_h" ? chat("cr_h", "Chat in H", "cr_g") : session === "cr_g" ? chat("cr_g", "Chat in G", null) : { ...chat("cr_i", "Chat in I", "cr_h"), awake: true });
    await vi.advanceTimersByTimeAsync(30_000);
    const landed = await timeline();
    expect([landed.includes("Chat in I"), landed.indexOf("Chat in H") < landed.indexOf("Chat in I")]).toEqual([true, true]);

    /** A switch made elsewhere, seen on the stream's first frame. */
    async function switchTo(session: string) {
      listen.mock.calls.at(-1)![2].session?.(session);
      await vi.advanceTimersByTimeAsync(0);
      await timeline();
    }
  });
});
