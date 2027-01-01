import { HARNESS_SWITCH_CONTINUE_TEXT } from "@cloudroom/domain";
import { createFakePluginHost, makeQueueEntry, makeThreadResponse } from "@cloudroom/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import directorPlugin, { DEFAULTS } from "../server.js";

afterEach(() => vi.useRealTimers());

/** A ping more than an hour after the last read; `remote` is what the website answers by then. */
async function ping(remote: { subject?: object; threadId?: string }) {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  let later: typeof remote = {};
  const send = vi.fn(async () => null);
  const { bb, harness } = createFakePluginHost({
    pluginId: "director",
    sdk: {
      cloudroom: {
        status: async () => ({ ready: false, account: { id: "acct_1" } }),
        director: async () => ({ reviewed: 0, approved: 0, goal: 30, lessons: [], threadId: later.threadId, state: { subject: later.subject ?? null } }),
      } as never,
      projects: { list: async () => [] as never },
      system: { executionOptions: async () => ({ models: [], providers: [] }) } as never,
      threads: {
        // The other Director chat is still working.
        get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: threadId === "dir" ? "idle" : "running", executionTarget: "local", latestAttentionAt: 1, archivedAt: null, deletedAt: null }),
        list: async () => [],
        archive: async () => {},
        defaultExecutionOptions: async () => ({}),
        context: async () => ({ usage: null }),
        events: { list: async () => [] },
        send,
      } as never,
    },
  });
  await bb.storage.kv.set("look", 2);
  await bb.storage.kv.set("agentSet", true);
  await bb.storage.kv.set("config", { ...DEFAULTS, ping: true });
  await bb.storage.kv.set("learned", { reviewed: 0, approved: 0, goal: 30, lessons: [], account: "acct_1", at: 0 });
  await bb.storage.kv.set("state", { threadId: "dir", seen: {}, nextAt: Date.now() + 3_600_000, last: null, subject: null });
  await directorPlugin(bb);
  await vi.waitFor(async () => expect((await bb.storage.kv.get<{ at: number }>("learned"))!.at).toBeGreaterThan(0)); // the read at boot
  vi.setSystemTime(Date.now() + 61 * 60_000);
  later = remote;
  const at = Date.now(), service = harness.runService("ping");
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.waitFor(async () => expect((await bb.storage.kv.get<{ last: { text: string } | null }>("state"))!.last?.text).toBeTruthy());
  const state = (await bb.storage.kv.get<{ last: { text: string }; nextAt: number }>("state"))!;
  service.controller.abort();
  await harness.dispose();
  return { text: state.last.text, wait: state.nextAt - at, sent: send.mock.calls.length };
}

it("a scheduled ping waits for a question the Cloud cron asked while the computer slept (#4446)", async () => {
  const subject = { threadId: "t1", title: "Fix login", project: "P", at: Date.now() - 5 * 60_000, open: true };
  expect(await ping({ subject })).toMatchObject({ text: 'Waiting for your answer on "Fix login"', sent: 0 });
});

it("a ping whose read adopts another, busy Director chat tries again in about a minute", async () => {
  const result = await ping({ threadId: "dir2" });
  expect(result).toMatchObject({ text: "Switched to another Director chat", sent: 0 });
  expect(result.wait).toBeGreaterThanOrEqual(55_000);
  expect(result.wait).toBeLessThanOrEqual(70_000);
});

it("welcomes the Local fallback only on its first Learning ping while the Cloud chat is missing (#5127)", async () => {
  const fallback = makeThreadResponse({ id: "thr_local", executionTarget: "local", status: "idle", providerId: DEFAULTS.agent.providerId });
  const stopped = { ...fallback, id: "thr_work", latestAttentionAt: Date.now() - 3_600_000, hasPendingInteraction: false, queuedWork: "none" };
  const messages: string[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "director",
    sdk: {
      cloudroom: {
        status: async () => ({ ready: false, account: { id: "acct_1" } }),
        director: async () => ({ reviewed: 0, approved: 0, goal: 30, lessons: [], threadId: "thr_cloud" }),
      },
      projects: { list: async () => [] },
      system: { executionOptions: async () => ({ models: [], providers: [] }) } as never,
      threads: {
        get: async ({ threadId }) => threadId === fallback.id ? fallback : null,
        list: async () => [stopped],
        send: async ({ input }) => { if (input[0].type === "text") messages.push(input[0].text); },
      },
    },
  });
  await bb.storage.kv.set("agentSet", true);
  await bb.storage.kv.set("config", { ...DEFAULTS, ping: true, mode: "learning" });
  await bb.storage.kv.set("state", { threadId: null, fallbackThreadId: fallback.id, seen: {}, nextAt: Date.now(), last: null });
  await directorPlugin(bb);
  await harness.callRpc("pingNow", null);
  await harness.callRpc("pingNow", null);
  await harness.dispose();
  expect(messages).toHaveLength(2);
  expect(messages[0]).toContain("This is my first time using you");
  expect(messages[1]).toContain("[Director ping] Learning (1/30)");
  expect(messages[1]).not.toContain("This is my first time using you");
});

it("does not repeat the first-open scan on subsequent Local fallback pings (#5127)", async () => {
  const fallback = makeThreadResponse({ id: "thr_local", executionTarget: "local", status: "idle", providerId: DEFAULTS.agent.providerId });
  const recent = Array.from({ length: 5 }, (_, i) => ({
    ...fallback,
    id: `thr_work_${i}`,
    visibility: "visible" as const,
    latestAttentionAt: Date.now() - 3_600_000,
    hasPendingInteraction: false,
    queuedWork: "none" as const,
  }));
  const messages: string[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "director",
    sdk: {
      cloudroom: {
        status: async () => ({ ready: false, account: { id: "acct_1" } }),
        director: async () => ({ reviewed: 0, approved: 0, goal: 30, lessons: [], threadId: "thr_cloud" }),
      },
      projects: { list: async () => [] },
      system: { executionOptions: async () => ({ models: [], providers: [] }) } as never,
      threads: {
        get: async ({ threadId }) => threadId === fallback.id ? fallback : null,
        list: async (args) => (args?.hasParent || args?.archived ? [] : recent),
        events: {
          list: async () => [{ seq: 1, createdAt: Date.now(), type: "client/turn/requested", data: { initiator: "user", input: [{ type: "text", text: "Always keep replies short and run tests before pushing." }] } }],
        } as never,
        send: async ({ input }) => { if (input[0].type === "text") messages.push(input[0].text); },
      },
    },
  });
  await bb.storage.kv.set("agentSet", true);
  await bb.storage.kv.set("config", { ...DEFAULTS, ping: true, mode: "learning" });
  await bb.storage.kv.set("state", { threadId: null, fallbackThreadId: fallback.id, seen: {}, nextAt: Date.now(), last: null });
  await directorPlugin(bb);
  await harness.callRpc("pingNow", null);
  await harness.callRpc("pingNow", null);
  await harness.dispose();
  expect(messages).toHaveLength(2);
  expect(messages[0]).toContain("Introduce yourself, scan my 5 recent threads");
  expect(messages[1]).toContain("[Director ping] Fresh sweep (1/30)");
  expect(messages[1]).not.toContain("scan my 5 recent threads");
  expect(messages[1]).not.toContain("This is my first time using you");
});

const LEARNED = { reviewed: 30, approved: 30, goal: 30, lessons: [] };

/** Pinned to Local, with the account's busy Cloud chat as the only known chat. The switch to `to` lands in the ping's own read. */
async function pingAcrossSwitch(to: "cloud" | "auto" | "local") {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  let environment = "local", claimed = false;
  const sent: unknown[] = [], spawned: unknown[] = [];
  const row = (id: string) => ({ ...makeThreadResponse({ id, executionTarget: id === "thr_cloud" ? "cloud" : "local", status: id === "thr_cloud" ? "active" : "idle", providerId: DEFAULTS.agent.providerId }), title: id, visibility: "visible", projectId: "proj_1", latestAttentionAt: Date.now() - 3_600_000, hasPendingInteraction: false, queuedWork: "none" });
  const { bb, harness } = createFakePluginHost({
    pluginId: "director",
    sdk: {
      cloudroom: {
        status: async () => ({ ready: true, account: { id: "acct_1" } }),
        claudeAuth: async () => ({ state: "connected" }),
        director: async (input: { action?: string }) => {
          if (input.action === "claim_ping") { claimed = true; return { claimed: true, nextPingAt: null }; }
          if (claimed) environment = to; // the other device switches right after the claim
          return { ...LEARNED, threadId: "thr_cloud", config: { environment }, state: {} };
        },
      } as never,
      projects: { list: async () => [] as never },
      system: { executionOptions: async () => ({ models: [], providers: [] }) } as never,
      threads: {
        get: async ({ threadId }: { threadId: string }) => row(threadId),
        list: async (input: { hasParent?: boolean }) => (input.hasParent ? [] : [row("thr_a")]),
        archive: async () => {}, update: async () => ({}),
        send: async (input: unknown) => void sent.push(input),
        spawn: async (input: unknown) => { spawned.push(input); return row("thr_new"); },
        defaultExecutionOptions: async () => DEFAULTS.agent,
        context: async () => ({ usage: null }),
        events: { list: async () => [] },
      } as never,
    },
  });
  await bb.storage.kv.set("look", 3);
  await bb.storage.kv.set("agentSet", true);
  await bb.storage.kv.set("welcomed", "thr_old");
  await bb.storage.kv.set("config", { ...DEFAULTS, ping: true, environment: "local", mode: "autonomous", autonomous: true });
  await bb.storage.kv.set("learned", { ...LEARNED, account: "acct_1", at: 0 });
  await bb.storage.kv.set("state", { threadId: "thr_cloud", fallbackThreadId: null, seen: {}, nextAt: Date.now() + 3_600_000, last: null });
  await directorPlugin(bb);
  await vi.waitFor(async () => expect((await bb.storage.kv.get<{ at: number }>("learned"))!.at).toBeGreaterThan(0));
  vi.setSystemTime(Date.now() + 61 * 60_000);
  const service = harness.runService("ping");
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.waitFor(async () => expect((await bb.storage.kv.get<{ last: { text: string } | null }>("state"))!.last?.text).toBeTruthy());
  const { last } = (await bb.storage.kv.get<{ last: { text: string } }>("state"))!;
  service.controller.abort();
  await harness.dispose();
  return { text: last.text, sent: sent.length, spawned: spawned.length };
}

it.each(["cloud", "auto"] as const)("a ping holds back when the Director leaves Local for %s mid-ping: its busy Cloud chat was never checked", async (to) => {
  expect(await pingAcrossSwitch(to)).toEqual({ text: "The Director environment changed", sent: 0, spawned: 0 });
});

/** Learning Director chats whose turns are known by their turn requests, recorded like the app does (#3761). Cloud is
 *  unavailable, or with `cloud` it is up in Auto mode and refuses each send. `queue`: the app queues what the plugin
 *  sends, and `deliver` hands it over. `old`: a chat with a turn the user started before this version first ran. */
async function turns(state: Record<string, unknown>, { queue = false, old, cloud = false }: { queue?: boolean; old?: string; cloud?: boolean } = {}) {
  let n = 0;
  const requests = new Map<string, { createdAt: number; data: Record<string, unknown> }[]>();
  const queued: unknown[] = [];
  const pending: ReturnType<typeof makeQueueEntry>[] = [];
  const row = (id: string, executionTarget: "local" | "cloud") => ({ ...makeThreadResponse({ id, executionTarget, status: "idle", providerId: DEFAULTS.agent.providerId }), title: id, projectId: "p", latestAttentionAt: 1, hasPendingInteraction: false, queuedWork: "none" });
  const rows = new Map([["thr_cloud", row("thr_cloud", "cloud")], ["thr_local", row("thr_local", "local")], ["thr_work", row("thr_work", "local")]]);
  const request = (threadId: string, data: Record<string, unknown> = {}, createdAt = Date.now()) => {
    const requestId = `req_${++n}`;
    requests.set(threadId, [...(requests.get(threadId) ?? []), { createdAt, data: { requestId, initiator: "user", source: "tell", senderThreadId: null, target: { kind: "new-turn" }, input: [{ type: "text", text: "yes" }], ...data } }]);
    return requestId;
  };
  if (old) request(old, {}, Date.now() - 1_000);
  const { bb, harness } = createFakePluginHost({
    pluginId: "director",
    sdk: {
      cloudroom: {
        status: async () => ({ ready: cloud, account: { id: "acct_1" } }), claudeAuth: async () => ({ state: "connected" }),
        director: async () => ({ reviewed: 0, approved: 0, goal: 30, lessons: [], ...(cloud ? { threadId: "thr_cloud", config: { environment: "auto" }, state: {} } : {}) }),
      } as never,
      projects: { list: async () => [] as never },
      system: { executionOptions: async () => ({ models: [], providers: [] }) } as never,
      threads: {
        get: async ({ threadId }: { threadId: string }) => rows.get(threadId) ?? null,
        queuedMessages: { list: async ({ threadId }: { threadId: string }) => threadId === "thr_local" ? pending : [] },
        list: async (args?: { hasParent?: boolean }) => (args?.hasParent ? [] : [{ ...rows.get("thr_work"), latestAttentionAt: Date.now() - 3_600_000 }]),
        events: { list: async ({ threadId, limit }: { threadId: string; limit: string }) => [...(requests.get(threadId) ?? [])].reverse().slice(0, Number(limit)) },
        send: async ({ threadId, input }: { threadId: string; input: unknown }) => {
          if (rows.get(threadId)?.executionTarget === "cloud") throw new Error("Cloud refused the send");
          if (!queue) return { ok: true, delivery: "sent", requestId: request(threadId, { input }) };
          queued.push(input);
          return { ok: true, delivery: "queued", queuedMessage: { id: "qm_1" } };
        },
        spawn: async ({ prompt }: { prompt: string }) => {
          rows.set("thr_new", row("thr_new", "local"));
          request("thr_new", { source: "spawn", target: { kind: "thread-start" }, input: [{ type: "text", text: prompt }] });
          return rows.get("thr_new");
        },
        archive: async () => {}, update: async () => ({}), defaultExecutionOptions: async () => DEFAULTS.agent, context: async () => ({ usage: null }),
      } as never,
    },
  });
  await bb.storage.kv.set("agentSet", true);
  await bb.storage.kv.set("welcomed", "thr_old");
  await bb.storage.kv.set("config", { ...DEFAULTS, ping: true, mode: "learning" });
  await bb.storage.kv.set("state", { seen: {}, nextAt: Date.now() + 3_600_000, last: null, ...state });
  await directorPlugin(bb);
  const approve = async (threadId: string) => (await harness.runCli(["learn", "approve", "--thread", "thr_work"], { threadId })).exitCode === 0;
  const deliver = (threadId: string, data: Record<string, unknown>) => request(threadId, { input: queued.shift(), ...data });
  return { harness, request, approve, deliver, row, rows, pending, sent: (threadId: string) => requests.get(threadId)?.length ?? 0, ping: () => harness.callRpc("pingNow", null) };
}

it.each(["thr_local", "thr_cloud"])("scheduled pings to %s wait for the Local Director queue to clear after an error (#6236)", async (threadId) => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  const { harness, rows, pending, sent, ping } = await turns({ threadId, fallbackThreadId: threadId === "thr_cloud" ? "thr_local" : null, nextAt: 0 });
  const local = rows.get("thr_local")!;
  rows.get(threadId)!.status = "error";
  local.status = "error";
  local.queuedMessageCount = 1;
  pending.push(makeQueueEntry({
    threadId: local.id,
    payload: { kind: "retry", retryOfTurnRequestId: "creq_aaaaaaaaaa", attempt: 2, reason: "Internet dropped" },
    waitingOn: { kind: "plugin", pluginId: "internet-watch", reason: "Waiting for internet" },
  }));
  const service = harness.runService("ping");
  const tick = async () => {
    vi.setSystemTime(Date.now() + 61 * 60_000);
    await vi.advanceTimersByTimeAsync(5_000);
    return sent(local.id);
  };
  try {
    expect(await tick()).toBe(0);
    pending[0] = makeQueueEntry({ threadId: local.id, waitingOn: { kind: "host-offline", hostName: "PC" } });
    expect(await tick()).toBe(0);
    await ping();
    expect(sent(local.id)).toBe(1);
    pending[0] = makeQueueEntry({ threadId: local.id, failureReason: "Not delivered" });
    expect(await tick()).toBe(2);
    pending.length = 0;
    local.queuedMessageCount = 0;
    local.dispatchingMessageCount = 1;
    expect(await tick()).toBe(2);
    local.dispatchingMessageCount = 0;
    expect(await tick()).toBe(3);
    // After two failed turns this message can need a new turn before it drains.
    local.queuedMessageCount = 1;
    pending.push(makeQueueEntry({ threadId: local.id, waitingOn: { kind: "thread-busy" } }));
    expect(await tick()).toBe(4);
  } finally {
    service.controller.abort();
    await harness.dispose();
  }
});

it.each([["Cloud is unavailable", false], ["Cloud refuses the send and then reports the failure", true]] as const)(
  "counts the first answer in each turn of the Local fallback chat that called, not the Cloud chat's, even after a Stop, when %s (#3761)", async (_, cloud) => {
  const { harness, request, approve, ping, row, sent } = await turns({ threadId: "thr_cloud", fallbackThreadId: "thr_local" }, { cloud });
  await ping(); // the ping goes to the Local fallback
  if (cloud) {
    // The failure must not send it to the Local fallback a second time.
    await harness.emitThreadEvent("thread.failed", { thread: row("thr_cloud", "cloud"), error: "refused", errorInfo: null } as never);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const pinged = sent("thr_local");
  const answers = [await approve("thr_local")];
  // The user replies (after a Stop no turn end is recorded), then again in a later turn.
  for (const _ of [1, 2]) {
    request("thr_local");
    answers.push(await approve("thr_local"), await approve("thr_local"));
  }
  await harness.dispose();
  expect([pinged, answers]).toEqual([1, [false, true, false, true, false]]);
});

it("retries, however many, and Continues keep their turn: a ping's stays spent, an answered one counts no second time (#3761)", async () => {
  const { harness, request, approve, ping } = await turns({ threadId: "thr_local" });
  await ping();
  const resent = request("thr_local", { input: [{ type: "text", text: "Continue from where the previous model stopped." }] });
  for (const of of ["req_1", "req_1", resent, resent, resent]) request("thr_local", { initiator: "system", retryOfRequestId: of });
  const inPing = await approve("thr_local");
  const answered = request("thr_local");
  const first = await approve("thr_local");
  request("thr_local", { input: [{ type: "text", text: HARNESS_SWITCH_CONTINUE_TEXT, visibility: "agent-only" }] });
  for (const _ of [1, 2, 3, 4, 5]) request("thr_local", { initiator: "system", retryOfRequestId: answered });
  const retried = await approve("thr_local");
  // The user's next message fails before any answer: the retries, a switch and its own retries still carry the user's turn.
  const failed = request("thr_local");
  for (const _ of [1, 2]) request("thr_local", { initiator: "system", retryOfRequestId: failed });
  const switched = request("thr_local", { input: [{ type: "text", text: HARNESS_SWITCH_CONTINUE_TEXT, visibility: "agent-only" }] });
  for (const _ of [1, 2]) request("thr_local", { initiator: "system", retryOfRequestId: switched });
  const late = await approve("thr_local");
  await harness.dispose();
  expect([inPing, first, retried, late]).toEqual([false, true, false, true]);
});

it("a message nobody typed that joins a turn changes nothing, one that starts a turn counts none, and an edit counts (#3761)", async () => {
  const { harness, request, approve } = await turns({ threadId: "thr_local" });
  const report = { initiator: "system", systemMessageKind: "child-completed", target: { kind: "auto", expectedTurnId: "t" } };
  const tell = { initiator: "agent", senderThreadId: "thr_work", target: { kind: "auto", expectedTurnId: "t" } };
  const answers: boolean[] = [];
  for (const joins of [[], [report, tell]]) {
    request("thr_local");
    for (const data of joins) request("thr_local", data);
    answers.push(await approve("thr_local"));
    for (const data of [report, tell]) {
      request("thr_local", data);
      answers.push(await approve("thr_local"));
    }
  }
  for (const data of [report, tell]) {
    request("thr_local", { ...data, target: { kind: "new-turn" } });
    answers.push(await approve("thr_local"));
  }
  request("thr_local", { target: { kind: "thread-start" } }); // the user edits their reply
  answers.push(await approve("thr_local"));
  await harness.dispose();
  expect(answers).toEqual([true, false, false, true, false, false, false, false, true]);
});

it.each([["the queue", { queuedMessageId: "qm_1" }], ["Send now", {}]] as const)(
  "a queued ping delivered by %s counts none, even after the user's answer counted, and the user's reply counts (#3761)", async (_, how) => {
    const { harness, request, approve, deliver, ping } = await turns({ threadId: "thr_local" }, { queue: true });
    await ping();
    request("thr_local");
    const answered = await approve("thr_local");
    deliver("thr_local", how);
    const inPing = await approve("thr_local");
    request("thr_local");
    const reply = await approve("thr_local");
    await harness.dispose();
    expect([answered, inPing, reply]).toEqual([true, false, true]);
  },
);

it("counts none in a fresh chat's first turn or in a turn from before this version, and the user's reply counts (#3761)", async () => {
  const fresh = await turns({ threadId: null });
  await fresh.ping();
  const answers = [await fresh.approve("thr_new")];
  // A failed first turn resent after a harness switch arrives as agent-only `tell` input: still the spawn's turn.
  fresh.request("thr_new", { input: [{ type: "text", text: "spawned ping", visibility: "agent-only" }] });
  answers.push(await fresh.approve("thr_new"));
  fresh.request("thr_new");
  answers.push(await fresh.approve("thr_new"));
  // A manual or auto `/compact` turn never counts as a user answer.
  fresh.request("thr_new", { input: [{ type: "text", text: "/compact" }] });
  answers.push(await fresh.approve("thr_new"));
  fresh.request("thr_new");
  answers.push(await fresh.approve("thr_new"));
  await fresh.harness.dispose();
  const updated = await turns({ threadId: "thr_local", spentTurn: 1 }, { old: "thr_local" });
  answers.push(await updated.approve("thr_local"));
  updated.request("thr_local");
  answers.push(await updated.approve("thr_local"));
  await updated.harness.dispose();
  expect(answers).toEqual([false, false, true, false, true, false, true]);
});
