import { join } from "node:path";
import { getThread, threads } from "@cloudroom/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { CloudSync, type SyncHost } from "../../src/services/cloudroom/cloud-sync.js";
import { CloudThreadStates } from "../../src/services/cloudroom/cloud-threads.js";
import type { SandboxDirectory, ThreadChange, ThreadPage } from "../../src/services/cloudroom/sandboxes.js";
import { seedHostSession, seedProjectWithSource } from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";

const row = (overrides: Partial<ThreadChange> & Pick<ThreadChange, "thread" | "session" | "project">): ThreadChange => ({
  project_name: "app",
  repository: null,
  title: "Fix my issues · Dec 8",
  state: "open",
  sandbox: "asleep",
  harness: "codex",
  model: "gpt-6.2-astra",
  reasoning: "high",
  parent: null,
  parent_state: null,
  loop: true,
  pinned_at: null,
  created_at: "2026-12-08T18:00:00.000Z",
  woke_at: "2026-12-08T18:00:00.000Z",
  updated_at: "2026-12-08T18:00:00.000Z",
  ...overrides,
});

describe("CloudSync Loop runs", () => {
  it("tags Cloud Loop runs as Loops, leaves other threads alone, and tags ones an older app adopted", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-cloud-sync-loops" });
      const { project } = seedProjectWithSource(harness.deps, { hostId: host.id, path: "/tmp/cloud-sync-loops" });
      let rows: ThreadChange[] = [
        row({ thread: "thr_mine", session: "cr_mine", project: project.id, loop: false, title: "Fix the login bug" }),
        row({ thread: "thr_loop", session: "cr_loop", project: project.id }),
        // A Loop made with --parent: its runs sit under that thread and are still Loop runs.
        row({ thread: "thr_child_run", session: "cr_child_run", project: project.id, parent: "thr_mine", parent_state: "open" }),
      ];
      const sandboxes = {
        account: async () => ({ userId: "user_1" }),
        followsThreads: async () => true,
        threads: async (): Promise<ThreadPage> => ({
          threads: rows,
          next: "2026-12-08T19:00:00.000Z~",
          more: false,
          recheck_ms: 3_600_000,
          recheck_offline_ms: 600_000,
        }),
      } as unknown as SandboxDirectory;
      const hostShim: SyncHost = {
        sandboxes,
        threadStates: new CloudThreadStates(join(harness.deps.config.dataDir, "cloudroom-thread-state.json")),
        me: async () => "tag_1234567890ab",
        quietly: (_id, apply) => apply(),
        isHome: () => true,
        restoredSince: () => false,
        detach: () => {},
        adopted: () => {},
        resendLabel: () => {},
      };
      const sync = new CloudSync(harness.deps, hostShim);

      await sync.run();
      expect(getThread(harness.db, "thr_loop")?.originPluginId).toBe("automations");
      expect(getThread(harness.db, "thr_mine")?.originPluginId).toBeNull();
      expect(getThread(harness.db, "thr_child_run")?.parentThreadId).toBe("thr_mine");
      expect(getThread(harness.db, "thr_child_run")?.originPluginId).toBe("automations");

      // An older app adopted it untagged: the next row for it adds the tag.
      harness.db.update(threads).set({ originPluginId: null }).where(eq(threads.id, "thr_loop")).run();
      rows = [row({ thread: "thr_loop", session: "cr_loop", project: project.id, updated_at: "2026-12-08T19:30:00.000Z" })];
      await sync.run();
      expect(getThread(harness.db, "thr_loop")?.originPluginId).toBe("automations");
    });
  });
});
