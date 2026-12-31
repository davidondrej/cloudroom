import { createFakePluginHost, makeThreadResponse } from "@cloudroom/plugin-sdk/testing";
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
