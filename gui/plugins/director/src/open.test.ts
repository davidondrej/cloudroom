import { createFakePluginHost, makeThreadResponse } from "@cloudroom/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import directorPlugin from "../server";

afterEach(() => vi.useRealTimers());

const fallback = makeThreadResponse({ id: "thr_fallback", executionTarget: "local", status: "idle", providerId: "claude-code" });
const cloud = makeThreadResponse({ id: "thr_cloud", executionTarget: "cloud", status: "active", providerId: "claude-code" });

it.each([["auto", "rejected"], ["cloud", "expired"], ["cloud", "saved"]])("opens the Director in %s when scan data is %s (#6021)", async (environment, sync) => {
  const state: { scanPending?: { at: number } | null } = {};
  const { bb, harness } = createFakePluginHost({
    pluginId: "director",
    sdk: {
      cloudroom: {
        status: async () => ({ account: { id: "acct_fake" }, ready: true }),
        claudeAuth: async () => ({ state: "connected" }),
        director: async ({ state: patch }) => {
          if (sync === "rejected" && (patch as typeof state | undefined)?.scanPending) throw new Error("Sync failed");
          Object.assign(state, patch);
          if (sync === "expired" && state.scanPending) state.scanPending = null;
          return { threadId: null, reviewed: 0, approved: 0, goal: 30, lessons: [], state };
        },
      },
      projects: { list: async () => [] },
      threads: {
        list: async () => Array.from({ length: 5 }, (_, i) => ({ ...fallback, id: `thr_${i}`, visibility: "visible" as const })),
        events: { list: async () => [{ type: "client/turn/requested", data: { initiator: "user", input: [{ type: "text", text: "Always check the tests before pushing." }] } }] } as never,
        spawn: async () => cloud,
      },
    },
  });
  await bb.storage.kv.set("config", { environment });
  await bb.storage.kv.set("agentSet", true);
  await directorPlugin(bb);
  await expect(harness.callRpc("open", null)).resolves.toEqual({ threadId: cloud.id });
  const expected = sync === "saved" ? /scan my 5 recent threads/ : /couldn't sync your thread scan.*::director-scan\{/;
  expect(harness.sdk.callsTo("threads.spawn")).toMatchObject([[{ executionTarget: "cloud", prompt: expect.stringMatching(expected) }]]);
  if (sync !== "saved") expect(await bb.storage.kv.get("state")).toMatchObject({ scanPending: null });
  await harness.dispose();
});

it.each([["Codex is ready and the others are stuck", true], ["every check fails", false]])("picks an agent or says why on a slow PC's first start: %s", async (_, codexReady) => {
  vi.useFakeTimers();
  const { bb, harness } = createFakePluginHost({
    pluginId: "director",
    sdk: {
      cloudroom: {
        status: async () => ({ account: { id: "acct_fake" }, ready: true }),
        claudeAuth: async () => ({ state: "connected" }),
        director: async () => ({ threadId: null, reviewed: 0, approved: 0, goal: 30, lessons: [] }),
      },
      projects: { list: async () => [] },
      system: {
        config: async () => ({ generalSettings: { hiddenProviderIds: [] } }),
        providerStates: async ({ providerId }: { providerId?: string }) => {
          if (!codexReady) throw new Error("timed out");
          return providerId === "codex" ? { providers: [{ providerId, status: "ready" }] } : new Promise(() => {});
        },
        executionOptions: async () => ({ models: [{ id: "gpt-6.3-astra", model: "gpt-6.3-astra", displayName: "GPT-6.3 Astra", defaultReasoningEffort: "high", supportedReasoningEfforts: [] }] }),
      },
      threads: { list: async () => [], spawn: async () => cloud },
    } as never,
  });
  await directorPlugin(bb);
  const opened = harness.callRpc("open", null).catch((error: Error) => error.message);
  await vi.advanceTimersByTimeAsync(10_000);
  // "Sign in to an agent" is wrong here: nobody knows whether they are signed in.
  expect(await opened).toEqual(codexReady ? { threadId: cloud.id } : expect.stringMatching(/^Couldn't check your agents/));
  expect(harness.sdk.callsTo("threads.spawn")).toMatchObject(codexReady ? [[{ providerId: "codex" }]] : []);
  await harness.dispose();
});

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

it.each([[false, null], [true, null], [false, cloud.id]])("does not open the Local fallback when Cloud only syncs during its lookup, Cloud ready: %s, main chat: %s", async (ready, threadId) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  let environment = "auto", holdNext = false, opening = false;
  let release: (() => void) | null = null;
  const answer = () => ({ threadId: threadId ?? "thr_remote", reviewed: 3, approved: 3, goal: 30, lessons: [], config: { environment }, state: {} });
  const { bb, harness } = createFakePluginHost({
    pluginId: "director",
    sdk: {
      cloudroom: {
        status: async () => ({ account: { id: "acct_fake" }, ready }),
        claudeAuth: async () => ({ state: "connected" }),
        director: async () => {
          if (holdNext) {
            holdNext = false;
            await new Promise<void>((resolve) => (release = resolve));
          }
          return answer();
        },
      },
      projects: { list: async () => [] as never },
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          if (threadId === cloud.id) return { ...cloud, status: "idle" };
          if (threadId !== fallback.id) throw Object.assign(new Error("missing"), { status: 404, code: "thread_not_found" });
          if (opening && release) {
            // Another computer picked Cloud only, and the app's slow read now says so.
            environment = "cloud";
            release();
            release = null;
            await vi.waitFor(async () => expect((await bb.storage.kv.get<{ environment: string }>("config"))!.environment).toBe("cloud"));
          }
          return fallback;
        },
        list: async () => [],
        send: async () => ({}),
        spawn: async () => cloud,
        defaultExecutionOptions: async () => ({}),
      },
    } as never,
  });
  await bb.storage.kv.set("config", { environment: "auto", ping: false });
  await bb.storage.kv.set("state", { threadId, fallbackThreadId: fallback.id, seen: {}, nextAt: Date.now() + 3_600_000, last: null });
  await bb.storage.kv.set("agentSet", true);
  await bb.storage.kv.set("welcomed", "thr_old");
  await directorPlugin(bb);
  await vi.waitFor(async () => expect(await bb.storage.kv.get("learned")).toBeTruthy()); // the read at boot
  vi.setSystemTime(Date.now() + 11 * 60_000);
  holdNext = true;
  const viewing = harness.callRpc("get", null).catch(() => null);
  await vi.waitFor(() => expect(release).not.toBeNull());
  opening = true;
  await expect(harness.callRpc("open", null)).rejects.toThrow("The Director environment changed. Try again.");
  await viewing;
  expect(harness.sdk.callsTo("threads.send")).toEqual([]);
  expect(harness.sdk.callsTo("threads.spawn")).toEqual([]);
});
