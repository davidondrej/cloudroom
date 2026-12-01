import { eq } from "drizzle-orm";
import { cloudroomThreads, threads } from "@cloudroom/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as teleportLocalMod from "../../src/services/cloudroom/teleport-local.js";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { setMacAccess } from "../../src/services/cloudroom/previews.js";
import { teleports } from "../../src/services/cloudroom/teleport.js";
import { runQueuedMessageDispatch } from "../../src/services/threads/queued-message-dispatch.js";
import { handleCloudAgentTeleportToLocal } from "../../src/services/threads/thread-teleport.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

function seedCloudParent(harness: TestAppHarness, status: "idle" | "active") {
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    name: "cloudroom",
    path: "/tmp/teleport-test-project",
  });
  const thread = seedThread(harness.deps, {
    projectId: project.id,
    environmentId: null,
    status,
    title: "PR review thread",
  });
  harness.db
    .update(threads)
    .set({ executionTarget: "cloud" })
    .where(eq(threads.id, thread.id))
    .run();
  harness.db
    .insert(cloudroomThreads)
    .values({
      threadId: thread.id,
      coreUrl: `sandbox://${thread.id}`,
      startRequestId: `start_${thread.id}`,
      sessionId: "cr_test",
      nativeId: "native_1",
      model: "claude-opus-5-5",
      reasoning: "high",
    })
    .run();
  return { thread, project };
}

function seedLocalParent(harness: TestAppHarness, status: "idle" | "active") {
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    name: "cloudroom",
    path: "/tmp/teleport-test-local",
  });
  const env = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
    path: "/tmp/teleport-test-local",
  });
  const thread = seedThread(harness.deps, {
    projectId: project.id,
    environmentId: env.id,
    status,
    title: "Local work",
  });
  return { thread };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("thread teleport coordination", () => {
  it("asks for a one-click approval when a scoped Cloud loop requests Teleport to Local", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedCloudParent(harness, "idle");
      await setMacAccess(harness.deps, "full");
      vi.spyOn(cloudroom(harness.deps), "keyList").mockResolvedValue([
        "GITHUB_TOKEN",
      ]);
      const teleportSpy = vi
        .spyOn(teleportLocalMod, "teleportToLocal")
        .mockResolvedValue({ conflicts: 0 });

      await handleCloudAgentTeleportToLocal(harness.deps, thread.id);
      // Repeated requests deduplicate instead of opening multiple dialogs.
      await handleCloudAgentTeleportToLocal(harness.deps, thread.id);
      expect(teleportSpy).not.toHaveBeenCalled();

      const listRes = await harness.app.request("/api/v1/human-clicks");
      expect(listRes.status).toBe(200);
      const list = (await listRes.json()) as {
        requests: { id: string; action: string; verb: string; askedBy: string | null }[];
      };
      expect(list.requests).toHaveLength(1);
      expect(list.requests[0]?.action).toBe("teleport-local");
      expect(list.requests[0]?.verb).toBe("Teleport");
      expect(list.requests[0]?.askedBy).toBe("PR review thread");

      const approveRes = await harness.app.request(
        `/api/v1/human-clicks/${list.requests[0]!.id}/approve`,
        { method: "POST" },
      );
      expect(approveRes.status).toBe(200);
      await vi.waitFor(() => {
        expect(teleportSpy).toHaveBeenCalledWith(harness.deps, thread.id);
      });
    });
  });

  it("defers unscoped Full-access Cloud -> Local teleport until the turn becomes idle", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedCloudParent(harness, "active");
      await setMacAccess(harness.deps, "full");
      vi.spyOn(cloudroom(harness.deps), "keyList").mockResolvedValue(null);
      const teleportSpy = vi
        .spyOn(teleportLocalMod, "teleportToLocal")
        .mockResolvedValue({ conflicts: 0 });

      await handleCloudAgentTeleportToLocal(harness.deps, thread.id);
      expect(teleportSpy).not.toHaveBeenCalled();

      harness.db
        .update(threads)
        .set({ status: "idle" })
        .where(eq(threads.id, thread.id))
        .run();
      harness.hub.notifyThread(thread.id, ["status-changed"]);

      await vi.waitFor(() => {
        expect(teleportSpy).toHaveBeenCalledTimes(1);
        expect(teleportSpy).toHaveBeenCalledWith(harness.deps, thread.id);
      });
    });
  });

  it("defers Local -> Cloud self-teleport until turn end and supports cancelling before idle", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedLocalParent(harness, "active");
      const service = teleports(harness.deps);
      const checkSpy = vi.spyOn(service, "check").mockResolvedValue({
        model: "claude-opus-5-5",
        reasoning: "high",
        warnings: [],
      });
      const beginSpy = vi.spyOn(service, "begin").mockResolvedValue({
        id: "tp_1",
        owner: thread.id,
        phase: "stopping",
        completed: 0,
        total: 0,
      });

      const startRes = await harness.app.request(
        `/api/v1/cloudroom/threads/${thread.id}/teleport`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "start", defer: true }),
        },
      );
      expect(startRes.status).toBe(202);
      const started = (await startRes.json()) as { deferred?: boolean };
      expect(started.deferred).toBe(true);
      expect(checkSpy).toHaveBeenCalledTimes(1);
      expect(beginSpy).not.toHaveBeenCalled();

      // Cancel clears the deferred teleport before idle.
      const cancelRes = await harness.app.request(
        `/api/v1/cloudroom/threads/${thread.id}/teleport`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "cancel" }),
        },
      );
      expect(cancelRes.status).toBe(202);
      await runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: thread.id,
      });
      expect(beginSpy).not.toHaveBeenCalled();

      // Queue again and let the turn settle.
      const secondRes = await harness.app.request(
        `/api/v1/cloudroom/threads/${thread.id}/teleport`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "start", defer: true }),
        },
      );
      expect(secondRes.status).toBe(202);
      harness.db
        .update(threads)
        .set({ status: "idle" })
        .where(eq(threads.id, thread.id))
        .run();
      await runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: thread.id,
      });
      expect(beginSpy).toHaveBeenCalledTimes(1);
      expect(beginSpy).toHaveBeenCalledWith(thread.id, undefined);
    });
  });
});
