import { createFakePluginHost, makeThreadResponse } from "@cloudroom/plugin-sdk/testing";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import plugin from "./server.js";

const T1 = "2026-12-01T10:00:00.000Z", T2 = "2026-12-02T10:00:00.000Z";

/** One owner's app: the website's answer, the thread, and kv failures are set per poll. `restart` reloads the plugin
 *  against the same saved kv. */
function boot() {
  // `switches`: accounts the next status reads answer, one each, before `account`.
  const web = { account: "user_a", switches: [] as string[], taken: ["thr_orch"], takenAt: { thr_orch: T1 } as Record<string, string> | undefined };
  const thread = { archivedAt: null as number | null, updatedAt: Date.parse(T1) - 60_000 };
  const fail = { read: false, write: false };
  const archived: string[] = [];
  let polls = 0;
  const host = createFakePluginHost({
    pluginId: "shared-projects",
    sdk: {
      cloudroom: {
        status: async () => { const id = web.switches.shift() ?? web.account; return { account: { id, email: `${id}@example.com` } } as never; },
        projectShares: async () => (polls++, { shares: [{ id: "share_1", repo: "o/r", owner: true, joined: true, project: null }], invites: [], hidden: [], taken: web.taken, ...(web.takenAt ? { taken_at: web.takenAt } : {}), recheck_ms: 60_000 }) as never,
      },
      projects: { list: async () => [] },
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
