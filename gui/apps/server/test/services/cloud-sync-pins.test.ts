import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getThread, pinThread, unpinThread } from "@cloudroom/db";
import { describe, expect, it, vi } from "vitest";
import {
  CloudSync,
  type SyncHost,
} from "../../src/services/cloudroom/cloud-sync.js";
import { CloudThreadStates } from "../../src/services/cloudroom/cloud-threads.js";
import type {
  SandboxDirectory,
  ThreadChange,
  ThreadPage,
} from "../../src/services/cloudroom/sandboxes.js";
import { seedHostSession, seedProjectWithSource } from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";

const makeRow = (
  overrides: Partial<ThreadChange> &
    Pick<ThreadChange, "thread" | "session" | "project">,
): ThreadChange => ({
  project_name: "app",
  repository: null,
  title: "Pinned Cloud run",
  state: "open",
  sandbox: "asleep",
  harness: "codex",
  model: "gpt-6.2-astra",
  reasoning: "high",
  parent: null,
  parent_state: null,
  loop: true,
  pinned_at: null,
  created_at: "2026-11-21T18:00:00.000Z",
  woke_at: "2026-11-21T18:00:00.000Z",
  updated_at: "2026-11-21T18:00:00.000Z",
  ...overrides,
});

/** A sync whose website answers each list with `threads`. */
const syncOf = (deps: ConstructorParameters<typeof CloudSync>[0], threads: () => Promise<ThreadChange[]>) => new CloudSync(deps, {
  sandboxes: { account: async () => ({ userId: "user_1" }), followsThreads: async () => true,
    threads: async (): Promise<ThreadPage> => ({ threads: await threads(), next: "2026-11-21T19:00:00.000Z~", more: false, recheck_ms: 3_600_000, recheck_offline_ms: 600_000 }) } as unknown as SandboxDirectory,
  threadStates: new CloudThreadStates(join(deps.config.dataDir, "cloudroom-thread-state.json")),
  me: async () => "tag_1234567890ab", quietly: (_id, apply) => apply(), isHome: () => true, restoredSince: () => false, detach: () => {}, adopted: () => {}, resendLabel: () => {},
});

describe("CloudSync pins belong to the thread (ADR 20261216-204144)", () => {
  it("follows an unpin made on another device, but never from a page older than a pin made here", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-sync-unpin" });
      const { project } = seedProjectWithSource(harness.deps, { hostId: host.id, path: "/tmp/sync-unpin" });
      const row = (hour: number, pinned_at: string | null) => makeRow({ thread: "thr_unpin", session: "cr_unpin", project: project.id, pinned_at, updated_at: `2026-11-21T${hour}:00:00.000Z` });
      let rows = [row(18, "2026-11-21T18:00:00.000Z")], gate = Promise.resolve();
      const sync = syncOf(harness.deps, async () => { const listed = rows; await gate; return listed; });
      const pinned = () => getThread(harness.db, "thr_unpin")?.pinnedAt != null;

      await sync.run();
      expect(pinned()).toBe(true);
      rows = [row(19, null)]; // The phone unpins it.
      await sync.run();
      expect(pinned()).toBe(false);

      // Pinned here while a page from before that is in flight: the page must not undo the pin.
      let open = () => {};
      gate = new Promise((resolve) => { open = resolve; });
      const running = sync.run();
      pinThread(harness.db, harness.deps.hub, { threadId: "thr_unpin" });
      const noted = sync.notePin("thr_unpin", "2026-11-21T20:00:00.000Z");
      await new Promise((resolve) => setTimeout(resolve, 20));
      open();
      await Promise.all([running, noted]);
      expect(pinned()).toBe(true);

      gate = Promise.resolve();
      rows = [row(21, null)]; // The phone unpins it again.
      await sync.run();
      expect(pinned()).toBe(false);
    });
  });

  it("asks again by itself after a failed list, and at once when the relay reconnects", async () => {
    await withTestHarness(async (harness) => {
      let asked = 0;
      const sync = syncOf(harness.deps, async () => { asked += 1; throw new Error("offline"); });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        await sync.run();
        await vi.advanceTimersByTimeAsync(5_000); // The first retry comes after 5 s.
        expect(asked).toBe(2);
        await vi.advanceTimersByTimeAsync(5_000); // The second waits 10 s...
        expect(asked).toBe(2);
        sync.changed(true); // ...unless the relay reconnects: 5 s after the last list is now.
        await vi.advanceTimersByTimeAsync(0);
        expect(asked).toBe(3);
      } finally {
        sync.stop();
        vi.useRealTimers();
      }
    });
  });
});

describe("CloudSync agent pins", () => {
  it("backfills pre-upgrade pins once, preserves manual unpins, re-pins on newer timestamps, and retries after write failure", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-cloud-sync-pins",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/cloud-sync-pins",
      });

      // Simulate an existing Mac upgraded from an older version whose cursor already passed the pinned thread.
      const savedCursor = "2026-11-21T19:00:00.000Z~";
      await writeFile(
        join(harness.deps.config.dataDir, "cloudroom-thread-sync.json"),
        JSON.stringify({
          account: "user_1",
          cursor: savedCursor,
          first: false,
        }),
      );

      const pinnedAt1 = "2026-11-21T18:05:00.000Z";
      const pinnedAt2 = "2026-11-21T20:05:00.000Z";
      let regularRows: ThreadChange[] = [];
      let pinnedOnlyRows: ThreadChange[] = [
        makeRow({
          thread: "thr_upgraded",
          session: "cr_upgraded",
          project: project.id,
          pinned_at: pinnedAt1,
        }),
      ];
      let pinnedOnlyCalls = 0;

      const sandboxes = {
        account: async () => ({ userId: "user_1" }),
        followsThreads: async () => true,
        threads: async (
          _since: string | null,
          options?: { pinnedOnly?: boolean },
        ): Promise<ThreadPage> => {
          if (options?.pinnedOnly) {
            pinnedOnlyCalls += 1;
            return {
              threads: pinnedOnlyRows,
              next: "2026-11-21T19:00:00.000Z~",
              more: false,
              recheck_ms: 3_600_000,
              recheck_offline_ms: 600_000,
            };
          }
          return {
            threads: regularRows,
            next: savedCursor,
            more: false,
            recheck_ms: 3_600_000,
            recheck_offline_ms: 600_000,
          };
        },
      } as unknown as SandboxDirectory;

      const hostShim: SyncHost = {
        sandboxes,
        threadStates: new CloudThreadStates(
          join(harness.deps.config.dataDir, "cloudroom-thread-state.json"),
        ),
        me: async () => "tag_1234567890ab",
        quietly: (_id, apply) => apply(),
        isHome: () => true,
        restoredSince: () => false,
        detach: () => {},
        adopted: () => {},
        resendLabel: () => {},
      };

      const sync = new CloudSync(harness.deps, hostShim);

      // 1. Upgrade backfill adopts and pins the sleeping thread once without resetting cursor.
      await sync.run();
      expect(pinnedOnlyCalls).toBe(1);
      expect(getThread(harness.db, "thr_upgraded")?.pinnedAt).toBe(
        Date.parse(pinnedAt1),
      );

      // 2. Manual unpin stays unpinned on subsequent syncs with the same pinned_at, and backfill does not re-run.
      unpinThread(harness.db, harness.deps.hub, { threadId: "thr_upgraded" });
      expect(getThread(harness.db, "thr_upgraded")?.pinnedAt).toBeNull();
      regularRows = [
        makeRow({
          thread: "thr_upgraded",
          session: "cr_upgraded",
          project: project.id,
          pinned_at: pinnedAt1,
          updated_at: "2026-11-21T19:30:00.000Z",
        }),
      ];
      await sync.run();
      expect(pinnedOnlyCalls).toBe(1);
      expect(getThread(harness.db, "thr_upgraded")?.pinnedAt).toBeNull();

      // 3. A failed SQLite write on a newer agent pin must not mark pinnedAt2 seen; the next sync still pins it.
      regularRows = [
        makeRow({
          thread: "thr_upgraded",
          session: "cr_upgraded",
          project: project.id,
          pinned_at: pinnedAt2,
          updated_at: "2026-11-21T20:05:00.000Z",
        }),
      ];
      const realTx = harness.db.transaction.bind(harness.db);
      let failOnce = true;
      harness.db.transaction = ((
        ...args: Parameters<typeof harness.db.transaction>
      ) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("SQLITE_BUSY");
        }
        return realTx(...args);
      }) as typeof harness.db.transaction;

      await sync.run();
      expect(getThread(harness.db, "thr_upgraded")?.pinnedAt).toBeNull();

      // Retry succeeds and pins the thread with the newer timestamp.
      await sync.run();
      expect(getThread(harness.db, "thr_upgraded")?.pinnedAt).toBe(
        Date.parse(pinnedAt2),
      );
    });
  });

  it("delivers remote awake nudges for applied rows even when a later row in the page fails, and skips initial backfill", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-sync-awake" });
      const { project } = seedProjectWithSource(harness.deps, { hostId: host.id, path: "/tmp/sync-awake" });
      const nudged: string[][] = [];
      let rows: ThreadChange[] = [makeRow({ thread: "thr_init", session: "cr_init", project: project.id, sandbox: "awake" })];
      const sandboxes = {
        account: async () => ({ userId: "user_1" }),
        followsThreads: async () => true,
        noteRemoteAwake: (ids: Iterable<string>) => { nudged.push([...ids]); },
        threads: async (): Promise<ThreadPage> => ({
          threads: rows,
          next: "2026-11-21T19:00:00.000Z~",
          more: false,
          recheck_ms: 3_600_000,
          recheck_offline_ms: 600_000,
        }),
      } as unknown as SandboxDirectory;
      const sync = new CloudSync(harness.deps, {
        sandboxes,
        threadStates: new CloudThreadStates(join(harness.deps.config.dataDir, "cloudroom-thread-state.json")),
        me: async () => "tag_1234567890ab",
        quietly: (_id, apply) => apply(),
        isHome: () => true,
        restoredSince: () => false,
        detach: () => {},
        adopted: () => {},
        resendLabel: () => {},
      });

      // Initial full sync (`first: true`) must not fire remote-wake nudges.
      await sync.run();
      expect(nudged).toEqual([]);

      // Incremental sync: first row applies cleanly, second row throws; first row still triggers noteRemoteAwake.
      rows = [
        makeRow({ thread: "thr_ok_awake", session: "cr_ok", project: project.id, sandbox: "awake", updated_at: "2026-11-21T20:00:00.000Z" }),
        makeRow({ thread: "thr_fail", session: "cr_fail", project: project.id, sandbox: "awake", updated_at: "2026-11-21T20:01:00.000Z" }),
      ];
      const realTx = harness.db.transaction.bind(harness.db);
      let txCount = 0;
      harness.db.transaction = ((...args: Parameters<typeof harness.db.transaction>) => {
        if (++txCount === 2) throw new Error("SQLITE_BUSY");
        return realTx(...args);
      }) as typeof harness.db.transaction;
      await sync.run();
      expect(nudged).toEqual([["thr_ok_awake"]]);
    });
  });
});
