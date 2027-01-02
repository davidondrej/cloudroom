import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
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
import {
  binding,
  localTeleports,
  saveBinding,
} from "../../src/services/cloudroom/store.js";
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

it("an agent's own archive takes every thread under it, also working ones and ones in sandboxes of their own", async () => {
  const { harness, service, parent, child } = await archiveFixture(false);
  const add = (sandbox: string, under: object) => {
    const made = createThread(harness.db, harness.hub, { projectId: parent.projectId, executionTarget: "cloud", providerId: "codex", status: "idle", ...under });
    harness.db.insert(cloudroomThreads).values({ threadId: made.id, coreUrl: `sandbox:${sandbox || made.id}`, sessionId: "cr_" + made.id, startRequestId: "first_" + made.id, model: "test-model", reasoning: "medium" }).run();
    return made;
  };
  // Own-sandbox children: under the parent, one of them working, under a child in the parent's sandbox, and under the
  // parent's side chat.
  const working = add("", { parentThreadId: parent.id, status: "active" }), shared = add(parent.id, { parentThreadId: parent.id });
  const side = add(parent.id, { sourceThreadId: parent.id, visibility: "hidden" });
  const own = [child, working, add("", { parentThreadId: shared.id }), add("", { parentThreadId: side.id })];
  const archived = vi.spyOn(service.sandboxes, "archive").mockResolvedValue();
  vi.stubGlobal("fetch", async () => Response.json({}));
  try {
    service.archiveRequest?.(parent.id);
    for (const gone of [parent, shared, side, ...own]) expect(getThread(harness.db, gone.id)?.archivedAt).toEqual(expect.any(Number));
    for (const thread of [parent, ...own]) await vi.waitFor(() => expect(archived).toHaveBeenCalledWith(thread.id));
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

it("sends a move to Local the website missed on a later sync, only while it applies and never for a newer session (#5304)", async () => {
  const { harness, service, parent, child, website } =
    await archiveFixture(false);
  try {
    const local = (id: string) =>
      createThread(harness.db, harness.hub, {
        id,
        projectId: parent.projectId,
        executionTarget: "local",
        providerId: "codex",
        status: "idle",
      });
    const moved = local("thr_moved"),
      paused = local("thr_paused"),
      signedOut = local("thr_signed_out"),
      starting = local("thr_starting"),
      refused = local("thr_refused");
    // Deleted here since: the move is its session's, so it is still sent.
    harness.db
      .update(threads)
      .set({ deletedAt: Date.now() })
      .where(eq(threads.id, moved.id))
      .run();
    // A Teleport back to Cloud is starting: its binding has no session yet.
    harness.db
      .insert(cloudroomThreads)
      .values({
        threadId: starting.id,
        coreUrl: "sandbox:x",
        startRequestId: "teleport_x",
        model: "test-model",
        reasoning: "medium",
      })
      .run();
    const sent: string[] = [];
    let down = true,
      gate: Promise<void> | null = null;
    vi.spyOn(service.sandboxes, "markLocal").mockImplementation(
      async (thread) => {
        sent.push(thread);
        if (thread === moved.id) await gate;
        if (thread === refused.id)
          throw new CloudroomError("Invalid thread.", 400);
        // Only a 400 is for good: a database blip, a sign-out or an outage keeps the move.
        if (down)
          throw thread === paused.id
            ? new CloudroomError("Cloud is paused.", 503, "cloud_paused")
            : thread === signedOut.id
              ? new CloudroomError(
                  "You were signed out.",
                  403,
                  "desktop_signed_out",
                )
              : new CloudroomError("Website unavailable", null);
        return true;
      },
    );
    // `parent` is in Cloud on a newer session; `child` still has its session: switching now, then a switch that never happened.
    const moves: [string, string][] = [
      [moved.id, "cr_moved"],
      [paused.id, "cr_paused"],
      [signedOut.id, "cr_signed_out"],
      [parent.id, "cr_old"],
      [child.id, `cr_${child.id}`],
      [starting.id, "cr_starting"],
      [refused.id, "cr_refused"],
    ];
    for (const [thread, session] of moves)
      expect(await service.sync.willMoveToLocal(thread, session, "test")).toBe(
        true,
      );
    // Another account's Teleport, or a write that fails, saves nothing and stops the Teleport.
    const file = join(
        harness.deps.config.dataDir,
        "cloudroom-thread-sync.json",
      ),
      pending = async () =>
        JSON.parse(await readFile(file, "utf8")).pendingLocalByAccount;
    expect(
      await service.sync.willMoveToLocal(moved.id, "cr_x", "another"),
    ).toBe(false);
    const saved = await readFile(file, "utf8");
    await rm(file);
    await mkdir(join(file, "blocked"), { recursive: true });
    expect(await service.sync.willMoveToLocal(moved.id, "cr_x", "test")).toBe(
      false,
    );
    await rm(file, { recursive: true });
    await writeFile(file, saved);
    await service.sync.willMoveToLocal(moved.id, "cr_moved", "test");
    localTeleports.set(child.id, "switching");
    expect((await service.sync.sendMovesToLocal())?.error).toBeInstanceOf(
      CloudroomError,
    );
    expect(sent).toEqual([moved.id, paused.id, signedOut.id, refused.id]);
    expect(await pending()).toEqual({
      test: {
        [moved.id]: "cr_moved",
        [paused.id]: "cr_paused",
        [signedOut.id]: "cr_signed_out",
        [child.id]: `cr_${child.id}`,
        [starting.id]: "cr_starting",
      },
    });
    localTeleports.delete(child.id);
    down = false;
    sent.length = 0;
    // A pass asked for while one runs (its first send is slow) gets that pass's answer: each move goes once.
    const slow = createDeferredPromise<void>();
    gate = slow.promise;
    const passes = [
      service.sync.sendMovesToLocal(),
      service.sync.sendMovesToLocal(),
    ];
    await vi.waitFor(() => expect(sent).toEqual([moved.id]));
    slow.resolve();
    expect(await Promise.all(passes)).toEqual([null, null]);
    expect(sent).toEqual([moved.id, paused.id, signedOut.id]);
    expect(await pending()).toEqual({ test: { [starting.id]: "cr_starting" } });
    // A Teleport's own failed send tries again 2 s and 4 s later, says so once, then waits for a sync. An account
    // switch or stop ends it.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    down = true;
    await service.sync.willMoveToLocal(moved.id, "cr_again", "test");
    const warn = vi.spyOn(harness.deps.logger, "warn");
    const warned = () =>
      warn.mock.calls.filter(
        (call) => call[1] === "Cloud did not save the move to the Mac",
      ).length;
    const tries = async (ms: number) => {
      const before = sent.length;
      await vi.advanceTimersByTimeAsync(ms);
      return sent.length - before;
    };
    const again = { account: "test", threadId: moved.id, session: "cr_again" };
    service.sync.kickMovesToLocal(again);
    expect([
      await tries(0),
      await tries(2_000),
      warned(),
      await tries(4_000),
      await tries(60_000),
      warned(),
    ]).toEqual([1, 1, 0, 1, 0, 1]);
    service.sync.kickMovesToLocal(again);
    expect(await tries(0)).toBe(1);
    // The next account's own saved move is not this retry's to send, and the first account's entry can still go.
    vi.mocked(service.sandboxes.account).mockResolvedValue({
      website,
      userId: "another",
      token: "fixture",
    });
    await service.sync.willMoveToLocal(moved.id, "cr_another", "another");
    expect([await tries(60_000), warned()]).toEqual([0, 1]);
    await service.sync.forgetMoveToLocal(moved.id, "cr_again", "test");
    expect((await pending()).test).toEqual({ [starting.id]: "cr_starting" });
    vi.mocked(service.sandboxes.account).mockResolvedValue({
      website,
      userId: "test",
      token: "fixture",
    });
    await service.sync.willMoveToLocal(moved.id, "cr_again", "test");
    service.sync.kickMovesToLocal(again);
    expect(await tries(0)).toBe(1);
    service.sync.stop();
    expect(await tries(60_000)).toBe(0);
  } finally {
    vi.useRealTimers();
    service.sync.stop();
    service.stop();
    await harness.cleanup();
  }
});

it("does not re-adopt a deleted Local thread's old Cloud session while its move is still pending or racing sync (#5304)", async () => {
  const { harness, service, parent } = await archiveFixture(false);
  try {
    const syncPath = join(harness.deps.config.dataDir, "cloudroom-thread-sync.json");
    const deletedId = "thr_deleted_local";
    const racingId = "thr_racing_local";
    const newerId = "thr_newer_cloud";
    const makeRow = (thread: string, session: string): ThreadChange => ({
      thread, session, project: parent.projectId, project_name: "App", repository: null,
      title: null, state: "open", sandbox: "asleep", harness: "codex", model: "test-model", reasoning: "medium",
      parent: null, parent_state: null, loop: false, pinned_at: null, created_at: "2026-12-16T21:00:00.000Z",
      woke_at: null, updated_at: "2026-12-16T22:30:00.000Z",
    });
    let markLocalDown = true;
    const markLocalCalls: [string, string][] = [];
    const sync = new CloudSync(harness.deps, {
      sandboxes: {
        account: async () => ({ userId: "test" }),
        followsThreads: async () => true,
        automations: async () => ({}),
        markLocal: async (thread: string, session: string) => {
          markLocalCalls.push([thread, session]);
          if (markLocalDown && thread === deletedId) throw new CloudroomError("Website unavailable", null);
          return true;
        },
        threads: async (): Promise<ThreadPage> => ({
          threads: [
            makeRow(deletedId, "cr_old_deleted"),
            makeRow(racingId, "cr_old_racing"),
            makeRow(newerId, "cr_newer_session"),
          ],
          next: "2026-12-17T00:00:00.000Z~", more: false, recheck_ms: 3_600_000, recheck_offline_ms: 600_000,
        }),
      } as unknown as SandboxDirectory,
      threadStates: new CloudThreadStates(join(harness.deps.config.dataDir, "cloudroom-thread-state.json")),
      me: async () => "tag_1234567890ab", quietly: (_id, apply) => apply(), isHome: () => true, restoredSince: () => false, detach: () => {}, adopted: () => {}, resendLabel: () => {},
    });
    try {
      expect(await sync.willMoveToLocal(deletedId, "cr_old_deleted", "test")).toBe(true);
      expect(await sync.willMoveToLocal(racingId, "cr_old_racing", "test")).toBe(true);
      expect(await sync.willMoveToLocal(newerId, "cr_old_before_return", "test")).toBe(true);
      await sync.run();
      await sync.sendMovesToLocal();
      // Neither deleted Local thread's old session was resurrected; the newer Cloud session was adopted.
      expect(getThread(harness.db, deletedId)).toBeNull();
      expect(binding(harness.db, deletedId)).toBeNull();
      expect(getThread(harness.db, racingId)).toBeNull();
      expect(binding(harness.db, racingId)).toBeNull();
      expect(getThread(harness.db, newerId)).not.toBeNull();
      expect(binding(harness.db, newerId)?.sessionId).toBe("cr_newer_session");
      // The failed markLocal is still queued; once the website recovers, the next sync sends and clears it.
      expect(JSON.parse(await readFile(syncPath, "utf8")).pendingLocalByAccount).toEqual({
        test: { [deletedId]: "cr_old_deleted" },
      });
      markLocalDown = false;
      await sync.sendMovesToLocal();
      expect(markLocalCalls).toContainEqual([deletedId, "cr_old_deleted"]);
      expect(JSON.parse(await readFile(syncPath, "utf8")).pendingLocalByAccount).toEqual({});
    } finally {
      sync.stop();
    }
  } finally {
    service.stop();
    await harness.cleanup();
  }
});

it("closes shared children Core archived as their parent connects, bottom up, and opens one again for work on its way (#4560)", async () => {
  const { harness, service, parent, post } = await archiveFixture(true);
  await writeFile(
    join(harness.config.dataDir, "cloudroom.json"),
    JSON.stringify({ sandboxToken: "a".repeat(64) }),
    { mode: 0o600 },
  );
  saveBinding(harness.db, parent.id, { cursor: 2 });
  // Children an older app followed up to Core's archive (sequence 2), with Core's entry and a command each.
  type Row = {
    under?: string;
    cursor?: number;
    account?: string;
    status?: "error";
    command?: string;
    core?: object;
  };
  const rows: Record<string, Row> = {
    stuck: { command: "tell_k prompt completed" },
    mid: { command: "task_m prompt completed" },
    leaf: { under: "mid" },
    holder: {},
    held: { under: "holder", core: { queued: 1 } },
    behind: { cursor: 1 },
    other: { account: "another" },
    open: { core: { archived: false } },
    told: { core: { last_app_prompt: { request_id: "app_t", sequence: 1 } } },
    working: { core: { state: "running" } },
    asked: { command: "app_q prompt accepted" },
    restored: {
      command: "0b6c9a4e-1111-4222-8333-944455556666 unarchive_session failed",
    },
    // Core lists `archived_since` while nothing the user did came after the archive: their earlier work doesn't count.
    // A send after a Stop, and a restore and send: each with its automatic resume (a UUID).
    messaged: {
      command:
        "1b6c9a4e-1111-4222-8333-944455556666 resume completed,app_0123456789ab_m prompt completed",
      core: {
        last_app_prompt: { request_id: "app_m", sequence: 1 },
        archived_since: 2,
      },
    },
    resent: {
      command:
        "2b6c9a4e-1111-4222-8333-944455556666 unarchive_session completed,3b6c9a4e-1111-4222-8333-944455556666 resume completed,app_0123456789ab_r prompt completed",
      core: {
        last_app_prompt: { request_id: "app_r", sequence: 1 },
        archived_since: 2,
      },
    },
    // A resume Core took after the archive: Core lists no `archived_since`.
    resumedAfter: {
      command: "4b6c9a4e-1111-4222-8333-944455556666 resume completed",
    },
    during: {
      command: "app_0123456789ab_d prompt sending",
      core: {
        last_app_prompt: { request_id: "app_d", sequence: 1 },
        archived_since: 2,
      },
    },
    failed: { command: "task_f prompt failed,tell_z prompt completed" },
    queuedTell: { command: "tell_q prompt accepted" },
    sent: {},
    tell: {},
  };
  const ids: Record<string, string> = {},
    sessions: object[] = [],
    posts: string[] = [],
    lists: AbortSignal[] = [];
  for (const [name, row] of Object.entries(rows)) {
    const id = (ids[name] = createThread(harness.db, harness.hub, {
      projectId: parent.projectId,
      parentThreadId: ids[row.under ?? ""] ?? parent.id,
      executionTarget: "cloud",
      providerId: "codex",
      status: row.status ?? "idle",
    }).id);
    harness.db
      .insert(cloudroomThreads)
      .values({
        threadId: id,
        coreUrl: `sandbox:${parent.id}`,
        sessionId: `cr_child_${name}`,
        startRequestId: name,
        model: "m",
        reasoning: "medium",
        cursor: row.cursor ?? 2,
        accountId: row.account,
      })
      .run();
    for (const item of row.command?.split(",") ?? []) {
      const [command, kind, state] = item.split(" ");
      harness.db
        .insert(cloudroomCommands)
        .values({
          id: command,
          threadId: id,
          command: kind as "prompt",
          input: "{}",
          state: state as "failed",
          createdAt: 1,
        })
        .run();
    }
    sessions.push({
      session_id: `cr_child_${name}`,
      state: "sleeping",
      archived: true,
      last_sequence: 2,
      ...row.core,
    });
  }
  vi.spyOn(service.sandboxes, "isAwake").mockReturnValue(true);
  vi.spyOn(service.sandboxes, "hasAwakeIssue").mockReturnValue(false);
  vi.spyOn(service.sandboxes, "connection").mockResolvedValue({
    url: "http://127.0.0.1:12341",
    token: "fixture",
  });
  const list = createDeferredPromise<void>(),
    relisted = createDeferredPromise<void>(),
    status = createDeferredPromise<void>(),
    connected = createDeferredPromise<void>();
  let drop = () => {};
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (!url.startsWith("http://127.0.0.1:12341")) return Response.json({});
    if (init?.method === "POST") posts.push(path);
    if (path === "/v1/capabilities")
      return Response.json({
        version: 1,
        repository: "/code",
        stop: true,
        resume: true,
        launch_settings: true,
        harnesses: [{ id: "codex", model: "m" }],
      });
    if (path === "/v1/sessions") {
      if (lists.push(init!.signal!) === 2) relisted.resolve();
      await list.promise;
      return Response.json({ total: sessions.length, sessions });
    }
    if (path === `/v1/sessions/cr_${parent.id}`) {
      connected.resolve();
      await status.promise;
      return Response.json({
        session: {
          session_id: `cr_${parent.id}`,
          harness: "codex",
          state: "idle",
          last_sequence: 2,
          queued: 0,
          current_request: null,
        },
      });
    }
    if (!path.endsWith("/stream")) return Response.json({});
    const own = path === `/v1/sessions/cr_${parent.id}/stream`;
    return new Response(
      own
        ? new ReadableStream({
            start: (controller) => void (drop = () => controller.close()),
          })
        : null,
      { headers: { "Content-Type": "text/event-stream" } },
    );
  });
  const read = (name: string) => getThread(harness.db, ids[name]!)!;
  const archived = () =>
    Object.keys(ids).filter((name) => read(name).archivedAt);
  const saved = (name: string) =>
    harness.db
      .select()
      .from(cloudroomCommands)
      .where(eq(cloudroomCommands.threadId, ids[name]!))
      .orderBy(cloudroomCommands.createdAt)
      .all()
      .map((row) => row.command);
  try {
    // The stream drops during its status sync: the list its connect asks for ends with it, and nothing closes.
    service["rt"].state(parent.id).needsStatusSync = true;
    service.start();
    await connected.promise;
    drop();
    status.resolve();
    await vi.waitFor(() => expect(lists[0]?.aborted).toBe(true));
    // A send and an agent's tell read their child before the reconnect closes it.
    const stale = { sent: read("sent"), tell: read("tell") };
    // A message Core takes while the reconnect's list is on its way: the list may predate it.
    await relisted.promise;
    harness.db
      .update(cloudroomCommands)
      .set({ state: "completed" })
      .where(eq(cloudroomCommands.threadId, ids.during!))
      .run();
    list.resolve();
    await vi.waitFor(
      () =>
        expect(archived()).toEqual([
          "stuck",
          "mid",
          "leaf",
          "messaged",
          "resent",
          "sent",
          "tell",
        ]),
      { timeout: 6000 },
    );
    expect(posts).toEqual([]);
    // Each opens again as its work or a clear is saved, with Core's restore saved ahead of it.
    service["queueEngine"].enqueue(ids.sent!, "clear_1", "clear", {});
    await service.send(stale.sent, {
      mode: "auto",
      input: [{ type: "text", text: "more", mentions: [] }],
    });
    await service["children"]["tellOther"](
      parent.id,
      stale.tell,
      "hi",
      "thread_t",
      "auto",
    );
    expect(archived()).toEqual(["stuck", "mid", "leaf", "messaged", "resent"]);
    expect([saved("sent"), saved("tell")]).toEqual([
      ["unarchive_session", "clear", "prompt"],
      ["unarchive_session", "prompt"],
    ]);
    // One the user restored and archived again by hand stays archived.
    await post(ids.stuck!, "unarchive");
    await post(ids.stuck!, "archive-all?includeLive=true");
    const hand = read("stuck").archivedAt;
    service["queueEngine"].enqueue(ids.stuck!, "app_late", "prompt", {
      text: "late",
    });
    expect(read("stuck").archivedAt).toBe(hand);
    // They closed together, so "Restore with children" brings the leaf back too.
    await post(ids.mid!, "unarchive?withChildren=true");
    expect(archived()).toEqual(["stuck", "messaged", "resent"]);
  } finally {
    list.resolve();
    status.resolve();
    service.stop();
    await harness.cleanup();
  }
}, 20_000);
