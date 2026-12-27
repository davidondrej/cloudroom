import { createFakePluginHost, makeThreadResponse } from "@cloudroom/plugin-sdk/testing";
import { expect, it } from "vitest";
import directorPlugin from "../server";

const fallback = makeThreadResponse({ id: "thr_fallback", executionTarget: "local", status: "idle", providerId: "claude-code" });
const cloud = makeThreadResponse({ id: "thr_cloud", executionTarget: "cloud", status: "active", providerId: "claude-code" });

/** Auto, no main chat, a live Local fallback, already welcomed. `remoteThreadId` is the account's Cloud Director. */
async function openTwice(remoteThreadId: string | null, ready: boolean) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "director",
    sdk: {
      cloudroom: {
        status: async () => ({ account: { id: "acct_fake" }, ready }),
        claudeAuth: async () => ({ state: "connected" }),
        director: async () => ({ threadId: remoteThreadId, reviewed: 3, approved: 3, goal: 30, lessons: [] }),
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) =>
          threadId === fallback.id ? fallback : threadId === cloud.id ? cloud : Promise.reject(Object.assign(new Error("missing"), { status: 404, code: "thread_not_found" })),
        send: async () => ({}),
        spawn: async () => cloud,
        defaultExecutionOptions: async () => ({}),
      },
    },
  });
  await bb.storage.kv.set("config", { environment: "auto", ping: false });
  await bb.storage.kv.set("state", { threadId: null, fallbackThreadId: fallback.id, seen: {}, nextAt: Date.now() + 3_600_000, last: null });
  await bb.storage.kv.set("agentSet", true);
  await bb.storage.kv.set("welcomed", "thr_old");
  await directorPlugin(bb);
  const opened = [await harness.callRpc("open", null), await harness.callRpc("open", null)];
  return { opened, sends: harness.sdk.callsTo("threads.send"), spawns: harness.sdk.callsTo("threads.spawn") };
}

it.each([false, true])("reopens a live Local fallback without sending the intro again when Cloud can't take over (#4741), Cloud ready: %s", async (ready) => {
  // The account's Cloud Director lives on another computer and has not synced here yet.
  const { opened, sends, spawns } = await openTwice("thr_remote", ready);
  expect(opened).toEqual([{ threadId: fallback.id }, { threadId: fallback.id }]);
  expect(sends).toEqual([]);
  expect(spawns).toEqual([]);
});

it("still starts the Cloud Director on open when Cloud is available and no other computer owns it", async () => {
  const { opened, sends, spawns } = await openTwice(null, true);
  expect(opened).toEqual([{ threadId: cloud.id }, { threadId: cloud.id }]);
  expect(sends).toEqual([]);
  expect(spawns).toHaveLength(1);
});
