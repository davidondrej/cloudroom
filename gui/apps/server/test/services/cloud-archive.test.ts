import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { CALLER_TOKEN_HEADER } from "@cloudroom/config/caller-proof";
import { createDeferredPromise } from "@cloudroom/test-helpers";
import { afterEach, expect, it, vi } from "vitest";
import {
  cloudroomCommands,
  cloudroomThreads,
  createThread,
  getThread,
  threads,
} from "@cloudroom/db";
import { CloudroomError } from "../../src/services/cloudroom/client.js";
import { CloudSync, type SyncHost } from "../../src/services/cloudroom/cloud-sync.js";
import { CloudThreadStates } from "../../src/services/cloudroom/cloud-threads.js";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { binding, saveBinding } from "../../src/services/cloudroom/store.js";
import type { SandboxDirectory, ThreadChange, ThreadPage } from "../../src/services/cloudroom/sandboxes.js";
import { createMockHubSocket } from "../helpers/mock-hub-socket.js";
import { createTestAppHarness } from "../helpers/test-app.js";
import { seedHostSession, seedProjectWithSource } from "../helpers/seed.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function archiveFixture(shared: boolean) {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const create = (parentThreadId?: string) =>
    createThread(harness.db, harness.hub, {
      projectId: project.id,
      parentThreadId,
      executionTarget: "cloud",
      providerId: "codex",
      status: "idle",
    });
  const parent = create(),
    child = create(parent.id);
  harness.db
    .insert(cloudroomThreads)
    .values(
      [parent, child].map((thread) => ({
        threadId: thread.id,
        coreUrl: `sandbox:${shared ? parent.id : thread.id}`,
        sessionId: "cr_" + thread.id,
        startRequestId: "first_" + thread.id,
        model: "test-model",
        reasoning: "medium",
      })),
    )
    .run();
  const service = cloudroom(harness.deps);
  const website = "http://127.0.0.1:12340";
  vi.spyOn(service.sandboxes, "account").mockResolvedValue({
    website,
    userId: "test",
    token: "fixture",
  });
  const post = (id: string, action: string) =>
    harness.app.request(`/api/v1/threads/${id}/${action}`, { method: "POST" });
  return { harness, service, parent, child, website, post };
}

it("checks each awake sandbox concurrently, drops cached addresses and cancels outstanding Core reads", async () => {
  const { harness, service, parent, child, website } =
    await archiveFixture(false);
  let awake = [parent, child],
    directoryReads = 0;
  const sessions: AbortSignal[] = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    if (input.startsWith(website)) {
      expect(JSON.parse(String(init.body)).action).toBe("awake");
      directoryReads++;
      return Response.json({
        sandboxes: awake.map((t) => ({
          thread: t.id,
          origin: "http://127.0.0.1:12341/" + t.id,
          token: "fixture",
        })),
      });
    }
    expect(input).toMatch(/\/v1\/sessions$/);
    sessions.push(init.signal!);
    return new Promise<Response>((_, reject) =>
      init.signal!.addEventListener(
        "abort",
        () => reject(init.signal!.reason),
        { once: true },
      ),
    );
  });
  const read = (signal?: AbortSignal) =>
    harness.app.fetch(
      new Request(
        `http://localhost/api/v1/cloudroom/threads/${parent.id}/running`,
        {
          headers: { [CALLER_TOKEN_HEADER]: harness.callerToken },
          signal,
        },
      ),
    );
  try {
    await service.sandboxes.connection(
      parent.id,
      { id: parent.projectId, folder: "", repository: null },
      false,
      undefined,
      true,
    );
    awake = [];
    expect(await (await read()).json()).toEqual({ running: [] });
    expect(directoryReads).toBe(2);
    expect(sessions).toHaveLength(0);
    awake = [parent, child];
    const controller = new AbortController();
    const answer = read(controller.signal);
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    controller.abort();
    expect(sessions.every((signal) => signal.aborted)).toBe(true);
    expect(await (await answer).json()).toEqual({ running: [] });
    expect(directoryReads).toBe(3);
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 8_000 ? deadline.signal : timeout(ms),
    );
    const slow = read();
    await vi.waitFor(() => expect(sessions).toHaveLength(4));
    deadline.abort();
    expect(await (await slow).json()).toEqual({ running: [] });
    expect(sessions.every((signal) => signal.aborted)).toBe(true);
  } finally {
    service.stop();
    await harness.cleanup();
  }
});

it("rejects a confirmed archive of a family containing another account's thread before changing any row", async () => {
  const { harness, service, parent, child, post } = await archiveFixture(true);
  try {
    harness.db
      .update(cloudroomThreads)
      .set({ accountId: "another-account" })
      .where(eq(cloudroomThreads.threadId, child.id))
      .run();
    const result = await post(parent.id, "archive-all?includeLive=true");
    expect(result.status).toBe(409);
    expect((await result.json()).code).toBe("cloudroom_other_account");
    for (const thread of [parent, child])
      expect(getThread(harness.db, thread.id)?.archivedAt).toBeNull();
  } finally {
    service.stop();
    await harness.cleanup();
  }
});

it.each([
  { actFrom: 1, home: null, archived: true },
  { actFrom: 0, home: "elsewhere", archived: true },
  { actFrom: 1, home: null, archived: false },
])("mirrors a shared child's CLI archive only while Core still has it archived (#4560) %o", async ({ actFrom, home, archived }) => {
  const { harness, service, parent, child } = await archiveFixture(true);
  const session = "cr_child_test";
  saveBinding(harness.db, child.id, { sessionId: session });
  service.threadStates.set(child.id, { session, actFrom, home, from: parent.id });
  vi.spyOn(service.sandboxes, "isAwake").mockReturnValue(true);
  vi.spyOn(service.sandboxes, "connection").mockResolvedValue({ url: "http://127.0.0.1:12341", token: "fixture" });
  vi.stubGlobal("fetch", async (url: string) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/requests/archive")) return Response.json({ archived });
    if (path !== `/v1/sessions/${session}/stream`) return Response.json({});
    const record = { sequence: 1, session_id: session, kind: "archive", data: { id: session, archived: true, kept_live: [] } };
    return new Response(`id: 1\nevent: record\ndata: ${JSON.stringify(record)}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  });
  try {
    // The delivery tick follows idle children at home and only watched ones elsewhere.
    if (home === "elsewhere") harness.hub.subscribe(createMockHubSocket(), { kind: "thread-detail", threadId: child.id });
    service.start();
    await vi.waitFor(() => expect(binding(harness.db, child.id)?.cursor).toBe(1), { timeout: 4000 });
    expect(getThread(harness.db, child.id)?.archivedAt).toEqual(archived ? expect.any(Number) : null);
    expect(getThread(harness.db, parent.id)?.archivedAt).toBeNull();
  } finally {
    service.stop();
    await harness.cleanup();
  }
});

it("restores shared child loops and keeps the Core restore queued until its sandbox is awake", async () => {
  const { harness, service, parent, child, post } = await archiveFixture(true);
  let awake = true;
  let coreArchived = false;
  let archiveSequence = 1;
  const calls: string[] = [],
    restorations: string[] = [];
  const finishArchive = createDeferredPromise<void>();
  vi.spyOn(service.sandboxes, "archive").mockImplementation(async () => {
    await finishArchive.promise;
    awake = false;
  });
  vi.spyOn(service.sandboxes, "followsThreads").mockResolvedValue(true);
  // The website's awake list says what connection() answers: idle unwatched threads only reconnect to awake sandboxes.
  vi.spyOn(service.sandboxes, "isAwake").mockImplementation(() => awake);
  vi.spyOn(service.sandboxes, "hasAwakeIssue").mockReturnValue(false);
  vi.spyOn(service.sandboxes, "restore").mockImplementation(
    async (_, session) => {
      restorations.push(session!);
    },
  );
  vi.spyOn(service.sandboxes, "automations").mockResolvedValue({});
  vi.spyOn(service.sandboxes, "connection").mockImplementation(
    async (_id, _project, wake) => {
      expect(wake).toBe(false);
      return awake ? { url: "http://127.0.0.1:12341", token: "fixture" } : null;
    },
  );
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/archive") && init.method === "POST") {
      const id = path.split("/")[3];
      const { archived } = JSON.parse(String(init.body));
      coreArchived = archived;
      calls.push((archived ? "archive " : "restore ") + id);
      return Response.json({ id, archived });
    }
    if (path.endsWith("/stop") || path.endsWith("/sleep")) calls.push(path);
    if (path === "/v1/capabilities")
      return Response.json({
        version: 1,
        repository: "/code",
        stop: true,
        resume: true,
        launch_settings: true,
        cloud_threads: true,
        harnesses: [],
      });
    if (path.endsWith("/requests/archive"))
      return Response.json({ archived: coreArchived });
    if (path === `/v1/sessions/cr_${child.id}/stream`) {
      const record = {
        sequence: archiveSequence,
        session_id: "cr_" + child.id,
        kind: "archive",
        data: { user: true, archived: true },
      };
      const after = Number(new URL(url).searchParams.get("after"));
      const frame = `id: ${archiveSequence}\nevent: record\ndata: ${JSON.stringify(record)}\n\n`;
      return new Response(after < archiveSequence ? frame : "", {
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    if (path.includes("/stream")) return new Response(null, { status: 503 });
    return Response.json({});
  });
  try {
    const result = await post(parent.id, "archive-all?includeLive=true");
    expect((await result.json()).archivedThreadIds).toEqual([
      child.id,
      parent.id,
    ]);
    await vi.waitFor(() =>
      expect(service.sandboxes.archive).toHaveBeenCalled(),
    );
    await post(child.id, "unarchive?keepParent=true");
    await post(parent.id, "unarchive?keepParent=true");
    finishArchive.resolve();
    await vi.waitFor(() =>
      expect(restorations.sort()).toEqual(
        ["cr_" + child.id, "cr_" + parent.id].sort(),
      ),
    );
    const pending = () =>
      harness.db
        .select()
        .from(cloudroomCommands)
        .all()
        .find((c) => c.command === "unarchive_session");
    expect(pending()?.state).toBe("sending");
    expect(calls).toEqual(["archive cr_" + child.id]);
    awake = true;
    service.start();
    await vi.waitFor(() => expect(pending()?.state).toBe("completed"), {
      timeout: 4000,
    });
    await vi.waitFor(() =>
      expect(
        harness.db
          .select()
          .from(cloudroomThreads)
          .where(eq(cloudroomThreads.threadId, child.id))
          .get()?.cursor,
      ).toBe(1),
    );
    expect(getThread(harness.db, child.id)?.archivedAt).toBeNull();

    // An archive from another app still applies locally, without writing it back to Core.
    coreArchived = true;
    archiveSequence++;
    await vi.waitFor(
      () =>
        expect(getThread(harness.db, child.id)?.archivedAt).toEqual(
          expect.any(Number),
        ),
      { timeout: 4000 },
    );
    expect(calls).toEqual(["archive cr_" + child.id, "restore cr_" + child.id]);
  } finally {
    finishArchive.resolve();
    service.stop();
    await harness.cleanup();
  }
});

it("an agent's own archive leaves children in their own sandboxes open, working or idle (#3158)", async () => {
  const { harness, service, parent, child } = await archiveFixture(false);
  const add = (sandbox: string, under: object) => {
    const made = createThread(harness.db, harness.hub, { projectId: parent.projectId, executionTarget: "cloud", providerId: "codex", status: "idle", ...under });
    harness.db.insert(cloudroomThreads).values({ threadId: made.id, coreUrl: `sandbox:${sandbox || made.id}`, sessionId: "cr_" + made.id, startRequestId: "first_" + made.id, model: "test-model", reasoning: "medium" }).run();
    return made;
  };
  // Own-sandbox children show idle here, as a child that just took its first prompt can: under the parent, under an
  // idle child in the parent's sandbox, and under the parent's side chat.
  const idle = add("", { parentThreadId: parent.id }), shared = add(parent.id, { parentThreadId: parent.id });
  const side = add(parent.id, { sourceThreadId: parent.id, visibility: "hidden" });
  const open = [child, idle, add("", { parentThreadId: shared.id }), add("", { parentThreadId: side.id })];
  const archived = vi.spyOn(service.sandboxes, "archive").mockResolvedValue();
  vi.stubGlobal("fetch", async () => Response.json({}));
  try {
    service.archiveRequest?.(parent.id, []);
    // Threads in the parent's sandbox follow Core's `kept_live`, as before: idle, they go with the parent.
    for (const gone of [parent, shared, side]) expect(getThread(harness.db, gone.id)?.archivedAt).toEqual(expect.any(Number));
    for (const thread of open) expect(getThread(harness.db, thread.id)?.archivedAt).toBeNull();
    await vi.waitFor(() => expect(archived).toHaveBeenCalledWith(parent.id));
    for (const thread of open) expect(archived).not.toHaveBeenCalledWith(thread.id);
  } finally {
    service.stop();
    await harness.cleanup();
  }
});

it("persists failed archives for retry, cancels on restore, drops permanent errors, and backfills old ghosts once", async () => {
  const { harness, service, parent, child } = await archiveFixture(false);
  try {
    const syncPath = join(harness.deps.config.dataDir, "cloudroom-thread-sync.json");
    const archivedAt = Date.parse("2026-12-16T22:00:00.000Z");
    const extra = (id: string) => {
      const made = createThread(harness.db, harness.hub, { id, projectId: parent.projectId, executionTarget: "cloud", providerId: "codex", status: "idle" });
      harness.db.insert(cloudroomThreads).values({ threadId: made.id, coreUrl: `sandbox:${made.id}`, sessionId: `cr_${made.id}`, startRequestId: `first_${made.id}`, model: "test-model", reasoning: "medium" }).run();
      harness.db.update(threads).set({ archivedAt }).where(eq(threads.id, made.id)).run();
      return made;
    };
    const restored = extra("thr_restored"), vpsGone = extra("thr_vpsgone"), ghost = extra("thr_ghost"), usedLater = extra("thr_usedlater");
    for (const id of [parent.id, child.id]) harness.db.update(threads).set({ archivedAt }).where(eq(threads.id, id)).run();

    // Seed an upgraded install (`first: false`, `archivesSynced: false`) where `child` was confirmed archived earlier.
    await writeFile(syncPath, JSON.stringify({ account: "test", cursor: "2026-12-17T00:00:00.000Z~", first: false, pinsSynced: true, archived: [child.id] }));

    const archivedCalls: string[] = [];
    let openOnlyCalls = 0, failParent = true;
    const makeRow = (thread: string, woke_at: string | null): ThreadChange => ({
      thread, session: `cr_${thread}`, project: parent.projectId, project_name: "App", repository: null,
      title: null, state: "open", sandbox: "asleep", harness: "codex", model: "test-model", reasoning: "medium",
      parent: null, parent_state: null, loop: false, pinned_at: null, created_at: "2026-12-16T21:00:00.000Z", woke_at, updated_at: "2026-12-16T22:30:00.000Z",
    });
    const hostOf = (): SyncHost => ({
      sandboxes: {
        account: async () => ({ userId: "test" }),
        followsThreads: async () => true,
        archive: async (id: string) => {
          archivedCalls.push(id);
          if (id === parent.id && failParent) throw new CloudroomError("Website unavailable", null);
          if (id === vpsGone.id) throw new CloudroomError("VPS gone", 409, "vps_gone");
        },
        automations: async () => ({}),
        threads: async (_since: string | null, opts?: { openOnly?: boolean }): Promise<ThreadPage> => {
          if (opts?.openOnly) {
            openOnlyCalls += 1;
            return {
              threads: [
                makeRow(ghost.id, "2026-12-16T22:02:00.000Z"), // woke within 5 min -> backfill
                makeRow(child.id, "2026-12-16T21:55:00.000Z"), // in state.archived -> remote restore, skip
                makeRow(usedLater.id, "2026-12-16T23:00:00.000Z"), // woke 1 h later -> skip
              ],
              next: "2026-12-17T00:00:00.000Z~", more: false, recheck_ms: 3_600_000, recheck_offline_ms: 600_000,
            };
          }
          return { threads: [], next: "2026-12-17T00:00:00.000Z~", more: false, recheck_ms: 3_600_000, recheck_offline_ms: 600_000 };
        },
      } as unknown as SandboxDirectory,
      threadStates: new CloudThreadStates(join(harness.deps.config.dataDir, "cloudroom-thread-state.json")),
      me: async () => "tag_1234567890ab", quietly: (_id, apply) => apply(), isHome: () => true, restoredSince: () => false, detach: () => {}, adopted: () => {}, resendLabel: () => {},
    });

    const firstSync = new CloudSync(harness.deps, hostOf());
    // Transient 5xx stays queued on disk; permanent 409 `vps_gone` drops immediately.
    await firstSync.archiveOnWebsite(parent.id);
    await firstSync.archiveOnWebsite(vpsGone.id);
    const savedBefore = JSON.parse(await readFile(syncPath, "utf8"));
    expect(savedBefore.pendingArchivesByAccount.test).toEqual([parent.id]);

    // Queue `restored`, then restore it locally and verify cancel drops it before a fresh restart sync runs.
    failParent = false;
    await writeFile(syncPath, JSON.stringify({ ...savedBefore, pendingArchivesByAccount: { test: [parent.id, restored.id] } }));
    harness.db.update(threads).set({ archivedAt: null }).where(eq(threads.id, restored.id)).run();

    const secondSync = new CloudSync(harness.deps, hostOf());
    await secondSync.cancelArchive(restored.id);
    archivedCalls.length = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await secondSync.run();
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() => expect(archivedCalls).toEqual([parent.id, ghost.id]));
      expect(openOnlyCalls).toBe(1);

      // Next sync does not re-run `open_only` backfill or re-archive anything.
      await secondSync.run();
      expect(openOnlyCalls).toBe(1);
      expect(archivedCalls).toEqual([parent.id, ghost.id]);
    } finally {
      vi.useRealTimers();
      firstSync.stop();
      secondSync.stop();
    }
    const savedAfter = JSON.parse(await readFile(syncPath, "utf8"));
    expect(savedAfter.archivesSynced).toBe(true);
    expect(savedAfter.pendingArchivesByAccount).toEqual({});
    expect(savedAfter.archived).toEqual(expect.arrayContaining([parent.id, ghost.id]));
  } finally {
    service.stop();
    await harness.cleanup();
  }
});
