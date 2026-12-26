import { createFakePluginHost } from "@cloudroom/plugin-sdk/testing";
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
