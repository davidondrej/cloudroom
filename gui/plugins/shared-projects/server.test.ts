import { createFakePluginHost, makeThreadResponse } from "@cloudroom/plugin-sdk/testing";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import plugin from "./server.js";

const T1 = "2026-12-01T10:00:00.000Z", T2 = "2026-12-02T10:00:00.000Z";

/** One owner's app: the website's answer, the thread, and kv failures are set per poll. `restart` reloads the plugin
 *  against the same saved kv. */
function boot() {
  // `switches`: accounts the next status reads answer, one each, before `account`.
  // `shareableMs`: undefined is an older website, which can't say whether a thread is shared. `answer` is its reply.
  const web = { account: "user_a", switches: [] as string[], taken: ["thr_orch"], takenAt: { thr_orch: T1 } as Record<string, string> | undefined,
    shareableMs: undefined as number | undefined, asked: [] as string[], answer: async (_thread: string): Promise<unknown> => ({ shareable: true }), hidden: [] as string[] };
  const thread = { executionTarget: "cloud" as const, archivedAt: null as number | null, updatedAt: Date.parse(T1) - 60_000 };
  const fail = { read: false, write: false };
  const archived: string[] = [];
  let polls = 0;
  const host = createFakePluginHost({
    pluginId: "shared-projects",
    sdk: {
      cloudroom: {
        status: async () => { const id = web.switches.shift() ?? web.account; return { account: { id, email: `${id}@example.com` } } as never; },
        projectShares: async (input: { action: string; thread?: string; hidden?: boolean }) => {
          if (input.action === "shareable") return (web.asked.push(input.thread!), web.answer(input.thread!)) as never;
          if (input.action === "hide" && input.hidden) throw new Error("Threads in a named Cloud environment are never shared.");
          if (input.action === "hide") return (web.hidden = web.hidden.filter((id) => id !== input.thread), { hidden: false }) as never;
          polls++;
          return { account: web.account, shares: [{ id: "share_1", repo: "o/r", owner: true, joined: true, project: null }], invites: [], hidden: web.hidden, taken: web.taken, ...(web.takenAt ? { taken_at: web.takenAt } : {}), ...(web.shareableMs ? { shareable_ms: web.shareableMs } : {}), recheck_ms: 60_000 } as never;
        },
      },
      projects: { list: async () => [{ id: "project-1", name: "r", gitRemoteUrl: "https://github.com/o/r" }] as never },
      threads: {
        get: async () => makeThreadResponse({ id: "thr_orch", ...thread }),
        archive: async ({ threadId }: { threadId: string }) => { archived.push(threadId); thread.archivedAt = thread.updatedAt = Date.now(); return { ok: true } as never; },
      },
    },
  });
  const flaky = (bb: RoomPluginApi): RoomPluginApi => {
    const kv = bb.storage.kv;
    return { ...bb, storage: { ...bb.storage, kv: { ...kv,
      get: (async (key: string) => { if (fail.read) throw new Error("read failed"); return kv.get(key); }) as typeof kv.get,
      set: async (key: string, value: unknown) => { if (fail.write) throw new Error("write failed"); return kv.set(key, value as never); },
    } } };
  };
  let current = host;
  const poll = async () => {
    const until = polls + 1, run = current.harness.runService("poll");
    await vi.waitFor(() => expect(polls).toBeGreaterThanOrEqual(until));
    await new Promise((resolve) => setTimeout(resolve, 0));
    run.controller.abort();
    await run.done;
  };
  // No newer `updatedAt`: only the saved take over may keep it restored.
  const restore = () => { thread.archivedAt = null; };
  return {
    web, thread, fail, archived, poll, restore,
    header: async (threadId: string) => (await current.harness.callRpc("thread", { threadId })) as { eligible: boolean; hidden: boolean },
    eligible: async (threadId = "thr_orch") => ((await current.harness.callRpc("thread", { threadId })) as { eligible: boolean }).eligible,
    hide: (threadId: string, hidden = true) => current.harness.callRpc("hide", { threadId, hidden }),
    event: (event: "thread.archived" | "thread.unarchived" | "thread.deleted", id: string) => current.harness.emitThreadEvent(event, { thread: makeThreadResponse({ id }) }),
    // The lock button asks in the background: lets answers already given land. `published`: the header reloads asked for.
    flush: () => new Promise((resolve) => setTimeout(resolve, 0)),
    published: () => current.harness.realtimeSignals.length,
    start: () => plugin(flaky(host.bb)),
    restart: async () => { current = await current.harness.reload((bb) => plugin(flaky(bb))); },
    saved: (account: string) => current.bb.storage.kv.get(`taken-archived:${account}`),
    seed: (value: unknown) => host.bb.storage.kv.set("taken-archived:user_a", value as never),
  };
}

describe("shared projects: a thread taken over", () => {
  it("is archived once, and a restore after it survives an app restart (#3782)", async () => {
    const app = boot();
    await app.start();
    await app.poll();
    expect(app.archived).toEqual(["thr_orch"]);
    app.restore();
    await app.restart();
    await app.poll();
    expect(app.archived).toEqual(["thr_orch"]);
  });

  it("archives only once its take over is saved, and nothing while the saved ones can't be read", async () => {
    const app = boot();
    app.fail.read = true;
    await app.start();
    await app.poll();
    app.fail.read = false;
    app.fail.write = true;
    await app.poll();
    expect(app.archived).toEqual([]);
    app.fail.write = false;
    await app.poll();
    expect(app.archived).toEqual(["thr_orch"]);
    expect(await app.saved("user_a")).toEqual({ thr_orch: { at: T1, done: true } });
  });

  it("matches a take over saved without a time once the website sends one", async () => {
    const app = boot();
    app.web.takenAt = undefined;
    await app.start();
    await app.poll();
    app.restore();
    app.web.takenAt = { thr_orch: T1 };
    await app.restart();
    await app.poll();
    expect(app.archived).toEqual(["thr_orch"]);
    // The record took the website's time, so a later take over is a new one.
    expect(await app.saved("user_a")).toEqual({ thr_orch: { at: T1, done: true } });
    app.web.takenAt = { thr_orch: T2 };
    await app.poll();
    expect(app.archived).toEqual(["thr_orch", "thr_orch"]);
  });

  it("archives a second take over of the same thread, without a restart", async () => {
    const app = boot();
    await app.start();
    await app.poll();
    app.restore();
    app.web.takenAt = { thr_orch: T2 };
    await app.poll();
    expect(app.archived).toEqual(["thr_orch", "thr_orch"]);
  });

  it("archives a take over even when the thread changed after it", async () => {
    const app = boot();
    // A Cloud status change in the background, after the take over and before the poll.
    app.thread.updatedAt = Date.parse(T1) + 3_600_000;
    await app.start();
    await app.poll();
    expect(app.archived).toEqual(["thr_orch"]);
  });

  it("archives a take over left pending, after a restart", async () => {
    const app = boot();
    // The app stopped between saving the take over and archiving it.
    await app.seed({ thr_orch: { at: T1, done: false } });
    await app.start();
    await app.poll();
    expect(app.archived).toEqual(["thr_orch"]);
  });

  it("counts only failed archives toward the tries, never failed saves", async () => {
    const app = boot();
    app.fail.write = true;
    await app.start();
    for (let i = 0; i < 11; i++) await app.poll();
    app.fail.write = false;
    await app.poll();
    expect(app.archived).toEqual(["thr_orch"]);
  });

  it("prunes nothing when another account signs in during a poll", async () => {
    const app = boot();
    await app.start();
    await app.poll();
    // This poll starts as user_a, but user_b's answer (no take overs) arrives.
    app.web.switches = ["user_a", "user_b"];
    app.web.taken = [];
    await app.poll();
    app.web.taken = ["thr_orch"];
    app.restore();
    await app.restart();
    await app.poll();
    expect(app.archived).toEqual(["thr_orch"]);
  });

  it("keeps each account's saved take overs when another account signs in", async () => {
    const app = boot();
    await app.start();
    await app.poll();
    app.web.account = "user_b";
    app.web.taken = [];
    await app.poll();
    app.web.account = "user_a";
    app.web.taken = ["thr_orch"];
    app.restore();
    await app.restart();
    await app.poll();
    expect(app.archived).toEqual(["thr_orch"]);
  });
});

describe("shared projects: the lock button (#5545)", () => {
  it("shows as before with an older website, which is never asked", async () => {
    const app = boot();
    app.web.taken = [];
    await app.start();
    await app.poll();
    expect(await app.eligible()).toBe(true);
    expect(app.web.asked).toEqual([]);
  });

  it("shows at once, asks once per thread, and hides only where the website said it is never shared", async () => {
    const app = boot();
    Object.assign(app.web, { taken: [], shareableMs: 600_000 });
    const answers: Record<string, unknown> = { thr_env: { shareable: false }, thr_ok: { shareable: true }, thr_new: { shareable: null } };
    let reply: () => void = () => {};
    app.web.answer = (thread) => new Promise((resolve, reject) => { reply = () => (answers[thread] ? resolve(answers[thread]) : reject(new Error("offline"))); });
    await app.start();
    await app.poll();
    const polled = app.published();
    // Never waits for the website: shown at once, and two headers at once share one request.
    expect(await Promise.all([app.eligible("thr_env"), app.eligible("thr_env")])).toEqual([true, true]);
    reply();
    // A first "never shared" reloads the open headers once; then the button is gone, without asking again.
    await vi.waitFor(() => expect(app.published()).toBe(polled + 1));
    app.web.answer = async (thread) => { if (!answers[thread]) throw new Error("offline"); return answers[thread]; };
    expect([await app.eligible("thr_env"), await app.eligible("thr_ok")]).toEqual([false, true]);
    // No sandbox row yet, no answer, or the same answer: shown as before, asked again at the next load, no reload.
    for (let load = 0; load < 2; load++) {
      expect([await app.eligible("thr_env"), await app.eligible("thr_ok"), await app.eligible("thr_new"), await app.eligible("thr_down")]).toEqual([false, true, true, true]);
      await app.flush();
    }
    expect(app.web.asked).toEqual(["thr_env", "thr_ok", "thr_new", "thr_down", "thr_new", "thr_down"]);
    expect(app.published()).toBe(polled + 1);
    // A refused lock asks again. Offline then, the last answer stays.
    delete answers.thr_ok;
    await expect(app.hide("thr_ok")).rejects.toThrow();
    expect(await app.eligible("thr_ok")).toBe(true);
    expect(app.web.asked.at(-1)).toBe("thr_ok");
  });

  it("asks again after `shareable_ms`, uses and keeps answers only for the account signed in now, and keeps 200 at most", async () => {
    const app = boot();
    Object.assign(app.web, { taken: [], shareableMs: 600_000 });
    await app.start();
    await app.poll();
    for (let i = 0; i <= 200; i++) await app.eligible(`thr_${i}`), await app.flush();
    await app.eligible("thr_200");
    await app.eligible("thr_0");
    expect(app.web.asked.length).toBe(202);
    app.web.shareableMs = 1;
    await app.poll();
    const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5);
    await app.eligible("thr_200");
    later.mockRestore();
    expect(app.web.asked.length).toBe(203);
    // user_a's "never shared" hides the button only while user_a is signed in, also before the next poll.
    app.web.shareableMs = 600_000;
    await app.poll();
    app.web.answer = async () => ({ shareable: false });
    await app.eligible("thr_y"), await app.flush();
    expect(await app.eligible("thr_y")).toBe(false);
    app.web.account = "user_b";
    expect(await app.eligible("thr_y")).toBe(true);
    app.web.account = "user_a";
    // user_b signs in while user_a's answer is on its way: it is dropped, and user_b asks for its own.
    let reply: (value: unknown) => void = () => {};
    app.web.answer = () => new Promise((resolve) => { reply = resolve; });
    expect(await app.eligible("thr_x")).toBe(true);
    await vi.waitFor(() => expect(app.web.asked.at(-1)).toBe("thr_x"));
    app.web.account = "user_b";
    reply({ shareable: false });
    await app.flush();
    await app.poll();
    app.web.answer = async () => ({ shareable: false });
    expect(await app.eligible("thr_x")).toBe(true);
    await app.flush();
    expect(await app.eligible("thr_x")).toBe(false);
    expect(app.web.asked.filter((id) => id === "thr_x").length).toBe(2);
  });

  it("forgets a thread archived, restored, or deleted, also mid-request, and still offers Unlock where locked before", async () => {
    const app = boot();
    Object.assign(app.web, { taken: [], shareableMs: 600_000, hidden: ["thr_locked"] });
    app.web.answer = async () => ({ shareable: false });
    await app.start();
    await app.poll();
    await app.eligible(), await app.flush();
    expect(await app.eligible()).toBe(false);
    for (const event of ["thread.archived", "thread.unarchived", "thread.deleted"] as const) await app.event(event, "thr_orch"), await app.eligible(), await app.flush();
    expect(app.web.asked).toEqual(["thr_orch", "thr_orch", "thr_orch", "thr_orch"]);
    // Archived while its answer is on its way: dropped without a reload, so restored, it is asked again.
    let reply: (value: unknown) => void = () => {};
    app.web.answer = () => new Promise((resolve) => { reply = resolve; });
    expect(await app.eligible("thr_mid")).toBe(true);
    await vi.waitFor(() => expect(app.web.asked.at(-1)).toBe("thr_mid"));
    await app.event("thread.archived", "thr_mid");
    const published = app.published();
    reply({ shareable: false });
    await app.flush();
    expect(app.published()).toBe(published);
    app.web.answer = async () => ({ shareable: true });
    expect(await app.eligible("thr_mid")).toBe(true);
    expect(app.web.asked.filter((id) => id === "thr_mid").length).toBe(2);
    // Locked before, though never shared: Unlock shows without asking. Once unlocked, the button goes.
    app.web.answer = async () => ({ shareable: false });
    expect(await app.header("thr_locked")).toEqual({ eligible: true, hidden: true });
    await app.hide("thr_locked", false);
    await app.header("thr_locked"), await app.flush();
    expect(await app.header("thr_locked")).toEqual({ eligible: false, hidden: false });
    expect(app.web.asked.filter((id) => id === "thr_locked").length).toBe(1);
  });
});
