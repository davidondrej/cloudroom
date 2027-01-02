import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { cloudroomThreads, listEvents, threads } from "@cloudroom/db";
import { encodeClientTurnRequestIdNumber, threadScope } from "@cloudroom/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as teleportLocalMod from "../../src/services/cloudroom/teleport-local.js";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { setMacAccess } from "../../src/services/cloudroom/previews.js";
import { saveTeleportProgress } from "../../src/services/cloudroom/store.js";
import { teleports } from "../../src/services/cloudroom/teleport.js";
import { runQueuedMessageDispatch } from "../../src/services/threads/queued-message-dispatch.js";
import { assertValidParentThread } from "../../src/services/threads/thread-parent.js";
import { handleCloudAgentTeleportToLocal } from "../../src/services/threads/thread-teleport.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedStoredEvent,
  seedThread,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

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
  it("reports a failed Teleport on the owner and child until the owner retries (#751)", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedLocalParent(harness, "idle");
      const child = seedThread(harness.deps, { projectId: thread.projectId, environmentId: thread.environmentId, parentThreadId: thread.id });
      const transfer = { id: "tp", owner: thread.id, completed: 0, total: 1 };
      saveTeleportProgress(harness.db, child.id, { ...transfer, phase: "stopping" });
      saveTeleportProgress(harness.db, thread.id, { ...transfer, phase: "error", error: "private details" });
      const send = async (id: string) => {
        const res = await harness.app.request(`/api/v1/threads/${id}/send`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ input: [{ type: "text", text: "Continue" }], mode: "auto" }),
        });
        expect(res.status).toBe(409);
        return (await res.json() as { message: string }).message;
      };
      const failed = await send(thread.id);
      expect(failed).toBe(`Teleport failed. Run room-cli cloud teleport ${thread.id} to retry, or add --cancel.`);
      expect(await send(child.id)).toBe(failed);
      expect(() => assertValidParentThread(harness.deps, { parentThreadId: child.id, cloudChild: true })).toThrow(failed);
      const status = await harness.app.request(`/api/v1/cloudroom/threads/${child.id}/teleport`);
      expect(await status.json()).toMatchObject({ phase: "error", error: failed });

      saveTeleportProgress(harness.db, thread.id, { ...transfer, phase: "error", cloudStarted: true });
      expect(await send(child.id)).toContain("use Stop");
      saveTeleportProgress(harness.db, thread.id, { ...transfer, phase: "uploading" });
      expect(await send(child.id)).toContain("Teleport is in progress");
    });
  });

  it("rejects every manual Teleport of the Director in both directions", async () => {
    await withTestHarness(async (harness) => {
      const director = { originPluginId: "director", visibility: "hidden" as const };
      const { thread: local } = seedLocalParent(harness, "active");
      const { thread: cloud } = seedCloudParent(harness, "idle");
      harness.db.update(threads).set(director).where(eq(threads.id, local.id)).run();
      harness.db.update(threads).set(director).where(eq(threads.id, cloud.id)).run();
      const requests: Array<[string, Record<string, unknown>]> = [
        [local.id, { action: "start" }],
        [local.id, { action: "start", defer: true }],
        [cloud.id, { action: "local" }],
        [cloud.id, { action: "local", defer: true }],
      ];
      for (const [id, body] of requests) {
        const res = await harness.app.request(`/api/v1/cloudroom/threads/${id}/teleport`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(res.status, JSON.stringify(body)).toBe(409);
        expect(await res.json()).toMatchObject({ code: "teleport_unavailable" });
      }
    });
  });

  it.each([
    ["a thread a teammate may steer", "guest", "A teammate can steer this thread's agent"],
    ["a scoped Cloud loop", "keys", "This sandbox has only the API keys picked for it"],
    ["a thread in a named Cloud environment", "environment", "This thread runs in a named Cloud environment"],
  ] as const)("asks for a one-click approval when %s requests Teleport to Local", async (_, limit, why) => {
    await withTestHarness(async (harness) => {
      const { thread } = seedCloudParent(harness, "idle");
      await setMacAccess(harness.deps, "full");
      vi.spyOn(cloudroom(harness.deps), "macLimit").mockResolvedValue(limit);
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
        requests: { id: string; action: string; verb: string; askedBy: string | null; rows: { label: string; value: string }[] }[];
      };
      expect(list.requests).toHaveLength(1);
      expect(list.requests[0]?.action).toBe("teleport-local");
      expect(list.requests[0]?.verb).toBe("Teleport");
      expect(list.requests[0]?.askedBy).toBe("PR review thread");
      expect(list.requests[0]?.rows).toContainEqual({ label: "why asked", value: why });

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

  // A teammate typing in the thread also takes its Mac access (web/lib/org-guests.ts): that alone read as a key list.
  it("says a teammate can steer the thread, not that it has picked API keys (#5871)", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedCloudParent(harness, "idle");
      const reach = vi.spyOn(cloudroom(harness.deps).sandboxes, "sandboxReach");
      reach.mockResolvedValueOnce({ keys: null, environment: null, allowMac: false, guest: true });
      expect(await cloudroom(harness.deps).macLimit(thread.id)).toBe("guest");
      reach.mockResolvedValueOnce({ keys: null, environment: null, allowMac: false });
      expect(await cloudroom(harness.deps).macLimit(thread.id)).toBe("keys");
    });
  });

  // Read-only and Ask are macOS and Windows levels, so the file is written as those apps save it.
  it.each([null, "off", "read-only", "ask"] as const)("names the teammate on the approval at computer access %s too (#5871)", async (level) => {
    await withTestHarness(async (harness) => {
      const { thread } = seedCloudParent(harness, "idle");
      if (level) writeFileSync(join(harness.deps.config.dataDir, "cloudroom-mac-access.json"), JSON.stringify({ level }));
      vi.spyOn(cloudroom(harness.deps), "macLimit").mockResolvedValue("guest");
      await handleCloudAgentTeleportToLocal(harness.deps, thread.id);
      const list = (await (await harness.app.request("/api/v1/human-clicks")).json()) as { requests: { rows: { label: string; value: string }[] }[] };
      expect(list.requests[0]?.rows).toContainEqual({ label: "why asked", value: "A teammate can steer this thread's agent" });
    });
  });

  it("adds a one-way note to the approval only for a Cursor thread (#4395)", async () => {
    const note = { label: "note", value: "Cursor threads can't Teleport back to Cloud yet" };
    const rows = (providerId: string) => withTestHarness(async (harness) => {
      const { thread } = seedCloudParent(harness, "idle");
      harness.db.update(threads).set({ providerId }).where(eq(threads.id, thread.id)).run();
      await setMacAccess(harness.deps, "full");
      vi.spyOn(cloudroom(harness.deps), "macLimit").mockResolvedValue("keys");
      await handleCloudAgentTeleportToLocal(harness.deps, thread.id);
      const list = (await (await harness.app.request("/api/v1/human-clicks")).json()) as { requests: { rows: unknown[] }[] };
      return list.requests[0]?.rows;
    });
    expect(await rows("acp-cursor")).toContainEqual(note);
    expect(await rows("codex")).not.toContainEqual(note);
  });

  it("always asks before a Cursor agent's own Teleport to Local, even with Full access (#4395)", async () => {
    const run = (providerId: string) => withTestHarness(async (harness) => {
      const { thread } = seedCloudParent(harness, "idle");
      harness.db.update(threads).set({ providerId }).where(eq(threads.id, thread.id)).run();
      await setMacAccess(harness.deps, "full");
      vi.spyOn(cloudroom(harness.deps), "macLimit").mockResolvedValue(null);
      const teleportSpy = vi.spyOn(teleportLocalMod, "teleportToLocal").mockResolvedValue({ conflicts: 0 });
      await handleCloudAgentTeleportToLocal(harness.deps, thread.id);
      const list = (await (await harness.app.request("/api/v1/human-clicks")).json()) as { requests: unknown[] };
      return { asked: list.requests.length, moved: teleportSpy.mock.calls.length };
    });
    expect(await run("acp-cursor")).toEqual({ asked: 1, moved: 0 });
    // Other agents keep main's automatic move.
    expect(await run("codex")).toEqual({ asked: 0, moved: 1 });
  });

  it("defers unscoped Full-access Cloud -> Local teleport until the turn becomes idle", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedCloudParent(harness, "active");
      await setMacAccess(harness.deps, "full");
      vi.spyOn(cloudroom(harness.deps), "macLimit").mockResolvedValue(null);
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

  it.each(["during", "after"])("rechecks for a teammate when the turn ends %s the initial Teleport approval check (#5871)", async (timing) => {
    await withTestHarness(async (harness) => {
      const { thread } = seedCloudParent(harness, "active");
      await setMacAccess(harness.deps, "full");
      const reachSpy = vi
        .spyOn(cloudroom(harness.deps).sandboxes, "sandboxReach")
        .mockResolvedValueOnce({ keys: null, environment: null, allowMac: true })
        .mockResolvedValueOnce({ keys: null, environment: null, allowMac: false, guest: true });
      const teleportCalled = deferred();
      const teleportSpy = vi
        .spyOn(teleportLocalMod, "teleportToLocal")
        .mockImplementation(async () => {
          teleportCalled.resolve();
          return { conflicts: 0 };
        });

      const request = handleCloudAgentTeleportToLocal(harness.deps, thread.id);
      if (timing === "after") await request;
      expect(teleportSpy).not.toHaveBeenCalled();

      // Turn finishes after a teammate typed mid-turn: must recheck fresh and ask instead of moving.
      harness.db
        .update(threads)
        .set({ status: "idle" })
        .where(eq(threads.id, thread.id))
        .run();
      harness.hub.notifyThread(thread.id, ["status-changed"]);
      await request;

      await vi.waitFor(async () => {
        const list = (await (await harness.app.request("/api/v1/human-clicks")).json()) as {
          requests: { id: string; action: string; rows: { label: string; value: string }[] }[];
        };
        expect(list.requests).toHaveLength(1);
        expect(list.requests[0]?.action).toBe("teleport-local");
        expect(list.requests[0]?.rows).toContainEqual({
          label: "why asked",
          value: "A teammate can steer this thread's agent",
        });
      });
      expect(reachSpy).toHaveBeenCalledTimes(2);
      expect(reachSpy).toHaveBeenLastCalledWith(
        expect.stringContaining(thread.id),
        true,
        true,
      );
      expect(teleportSpy).not.toHaveBeenCalled();

      // Approving the dialog runs Teleport to Local without re-prompting.
      const list = (await (await harness.app.request("/api/v1/human-clicks")).json()) as {
        requests: { id: string }[];
      };
      const approveRes = await harness.app.request(
        `/api/v1/human-clicks/${list.requests[0]!.id}/approve`,
        { method: "POST" },
      );
      expect(approveRes.status).toBe(200);
      await teleportCalled.promise;
      expect(teleportSpy).toHaveBeenCalledTimes(1);
      expect(teleportSpy).toHaveBeenCalledWith(harness.deps, thread.id);
    });
  });

  it("asks when computer access drops mid-turn, and does not re-prompt a user-approved deferred move (#5871)", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedCloudParent(harness, "active");
      await setMacAccess(harness.deps, "full");
      vi.spyOn(cloudroom(harness.deps), "macLimit").mockResolvedValue(null);
      const teleportCalled = deferred();
      const teleportSpy = vi
        .spyOn(teleportLocalMod, "teleportToLocal")
        .mockImplementation(async () => {
          teleportCalled.resolve();
          return { conflicts: 0 };
        });

      await handleCloudAgentTeleportToLocal(harness.deps, thread.id);
      await setMacAccess(harness.deps, "off");

      harness.db
        .update(threads)
        .set({ status: "idle" })
        .where(eq(threads.id, thread.id))
        .run();
      harness.hub.notifyThread(thread.id, ["status-changed"]);

      let requestId = "";
      await vi.waitFor(async () => {
        const list = (await (await harness.app.request("/api/v1/human-clicks")).json()) as {
          requests: { id: string; rows: { label: string; value: string }[] }[];
        };
        expect(list.requests).toHaveLength(1);
        expect(list.requests[0]?.rows).toContainEqual({
          label: "why asked",
          value: expect.stringContaining("access is off"),
        });
        requestId = list.requests[0]!.id;
      });
      expect(teleportSpy).not.toHaveBeenCalled();

      // If another turn starts before the user clicks Approve, approving defers as a user move and does not re-prompt on idle.
      harness.db
        .update(threads)
        .set({ status: "active" })
        .where(eq(threads.id, thread.id))
        .run();
      const approveRes = await harness.app.request(
        `/api/v1/human-clicks/${requestId}/approve`,
        { method: "POST" },
      );
      expect(approveRes.status).toBe(200);
      expect(teleportSpy).not.toHaveBeenCalled();

      harness.db
        .update(threads)
        .set({ status: "idle" })
        .where(eq(threads.id, thread.id))
        .run();
      harness.hub.notifyThread(thread.id, ["status-changed"]);

      await teleportCalled.promise;
      expect(teleportSpy).toHaveBeenCalledTimes(1);
      const remaining = (await (await harness.app.request("/api/v1/human-clicks")).json()) as {
        requests: unknown[];
      };
      expect(remaining.requests).toHaveLength(0);
    });
  });

  it("aborts an in-flight deferred Teleport to Local recheck when the user cancels (#5871)", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedCloudParent(harness, "active");
      await setMacAccess(harness.deps, "full");
      const recheckStarted = deferred();
      const recheckResult = deferred<"guest" | null>();
      const limit = vi.spyOn(cloudroom(harness.deps), "macLimit")
        .mockResolvedValue(null)
        .mockResolvedValueOnce(null)
        .mockImplementationOnce(() => {
          recheckStarted.resolve();
          return recheckResult.promise;
        });
      const teleportSpy = vi
        .spyOn(teleportLocalMod, "teleportToLocal")
        .mockResolvedValue({ conflicts: 0 });

      await handleCloudAgentTeleportToLocal(harness.deps, thread.id);

      harness.db
        .update(threads)
        .set({ status: "idle" })
        .where(eq(threads.id, thread.id))
        .run();
      harness.hub.notifyThread(thread.id, ["status-changed"]);
      await recheckStarted.promise;

      // A repeated request must not replace the fresh check with a cached answer.
      await handleCloudAgentTeleportToLocal(harness.deps, thread.id);
      expect(limit).toHaveBeenCalledTimes(2);

      const cancelRes = await harness.app.request(
        `/api/v1/cloudroom/threads/${thread.id}/teleport`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "cancel" }),
        },
      );
      expect(cancelRes.status).toBe(202);
      expect(await cancelRes.json()).toMatchObject({ phase: "cancelled", deferred: true });

      recheckResult.resolve(null);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(teleportSpy).not.toHaveBeenCalled();
      const list = (await (await harness.app.request("/api/v1/human-clicks")).json()) as {
        requests: unknown[];
      };
      expect(list.requests).toHaveLength(0);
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
      const cancelled = (await cancelRes.json()) as {
        phase?: string;
        deferred?: boolean;
      };
      expect(cancelled).toMatchObject({ phase: "cancelled", deferred: true });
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

  it("keeps Local -> Cloud teleport queued when thread-ready fires while still active", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedLocalParent(harness, "active");
      const service = teleports(harness.deps);
      vi.spyOn(service, "check").mockResolvedValue({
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

      const res = await harness.app.request(
        `/api/v1/cloudroom/threads/${thread.id}/teleport`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "start", defer: true }),
        },
      );
      expect(res.status).toBe(202);

      // Mid-turn thread-ready (e.g. child notice) must not trigger teleport while active.
      await runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: thread.id,
      });
      expect(beginSpy).not.toHaveBeenCalled();

      // Once the turn actually finishes, the queued teleport runs.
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
    });
  });

  it("drops a deferred Local -> Cloud teleport when the turn fails and logs a note", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedLocalParent(harness, "active");
      const service = teleports(harness.deps);
      vi.spyOn(service, "check").mockResolvedValue({
        model: "claude-opus-5-5",
        reasoning: "high",
        warnings: [],
      });
      const beginSpy = vi.spyOn(service, "begin");

      await harness.app.request(
        `/api/v1/cloudroom/threads/${thread.id}/teleport`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "start", defer: true }),
        },
      );

      harness.db
        .update(threads)
        .set({ status: "error" })
        .where(eq(threads.id, thread.id))
        .run();
      harness.hub.notifyThread(thread.id, ["status-changed"]);

      // A later turn settling must not fire the dropped teleport.
      harness.db
        .update(threads)
        .set({ status: "idle" })
        .where(eq(threads.id, thread.id))
        .run();
      await runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: thread.id,
      });
      expect(beginSpy).not.toHaveBeenCalled();

      const ops = listEvents(harness.db, { threadId: thread.id }).filter(
        (e) => e.type === "system/operation",
      );
      expect(
        ops.some((e) => e.data.includes("ended with an error")),
      ).toBe(true);
    });
  });

  it("allows deferred self-teleport to retry after an errored transfer", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedLocalParent(harness, "active");
      saveTeleportProgress(harness.db, thread.id, {
        id: "tp_prev",
        owner: thread.id,
        phase: "error",
        completed: 0,
        total: 1,
        error: "network blip",
      });
      const service = teleports(harness.deps);
      const checkSpy = vi.spyOn(service, "check");

      const res = await harness.app.request(
        `/api/v1/cloudroom/threads/${thread.id}/teleport`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "start", defer: true }),
        },
      );
      expect(res.status).toBe(202);
      expect(checkSpy).not.toHaveBeenCalled();
    });
  });

  it("skips expired Cloud -> Local requests with a timeline note and no dialog", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedCloudParent(harness, "idle");
      await setMacAccess(harness.deps, "full");
      const teleportSpy = vi.spyOn(teleportLocalMod, "teleportToLocal");

      await handleCloudAgentTeleportToLocal(harness.deps, thread.id, {
        expired: true,
      });

      expect(teleportSpy).not.toHaveBeenCalled();
      const list = (await (
        await harness.app.request("/api/v1/human-clicks")
      ).json()) as { requests: unknown[] };
      expect(list.requests).toHaveLength(0);
      const ops = listEvents(harness.db, { threadId: thread.id }).filter(
        (e) => e.type === "system/operation",
      );
      expect(
        ops.some((e) => e.data.includes("older Teleport to Local request")),
      ).toBe(true);
    });
  });

  it("fails a Hermes agent's Teleport to Local at once, with no dialog or deferred move (#5521)", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedCloudParent(harness, "idle");
      harness.db.update(threads).set({ providerId: "acp-hermes-agent" }).where(eq(threads.id, thread.id)).run();
      await setMacAccess(harness.deps, "full");
      const teleportSpy = vi.spyOn(teleportLocalMod, "teleportToLocal");

      await handleCloudAgentTeleportToLocal(harness.deps, thread.id);

      expect(teleportSpy).not.toHaveBeenCalled();
      const list = (await (await harness.app.request("/api/v1/human-clicks")).json()) as { requests: unknown[] };
      expect(list.requests).toHaveLength(0);
      const ops = listEvents(harness.db, { threadId: thread.id }).filter((e) => e.type === "system/operation");
      expect(ops.some((e) => e.data.includes("Teleport to Local needs a Codex"))).toBe(true);
    });
  });

  it("cancels pending teleport and dismisses waiting approval dialog on user Stop", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedCloudParent(harness, "active");
      await setMacAccess(harness.deps, "off");
      vi.spyOn(cloudroom(harness.deps), "control").mockResolvedValue(undefined);

      await handleCloudAgentTeleportToLocal(harness.deps, thread.id);
      const before = (await (
        await harness.app.request("/api/v1/human-clicks")
      ).json()) as { requests: unknown[] };
      expect(before.requests).toHaveLength(1);

      const stopRes = await harness.app.request(
        `/api/v1/threads/${thread.id}/stop`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        },
      );
      expect(stopRes.status).toBe(200);

      const after = (await (
        await harness.app.request("/api/v1/human-clicks")
      ).json()) as { requests: unknown[] };
      expect(after.requests).toHaveLength(0);
    });
  });

  it("blocks reopening the approval dialog after decline until the next user message", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedCloudParent(harness, "idle");
      await setMacAccess(harness.deps, "off");

      await handleCloudAgentTeleportToLocal(harness.deps, thread.id);
      const first = (await (
        await harness.app.request("/api/v1/human-clicks")
      ).json()) as { requests: { id: string }[] };
      expect(first.requests).toHaveLength(1);

      const declineRes = await harness.app.request(
        `/api/v1/human-clicks/${first.requests[0]!.id}/decline`,
        { method: "POST" },
      );
      expect(declineRes.status).toBe(200);

      // Re-request before any new user message is ignored.
      await handleCloudAgentTeleportToLocal(harness.deps, thread.id);
      const blocked = (await (
        await harness.app.request("/api/v1/human-clicks")
      ).json()) as { requests: unknown[] };
      expect(blocked.requests).toHaveLength(0);

      const ops = listEvents(harness.db, { threadId: thread.id }).filter(
        (e) => e.type === "system/operation",
      );
      expect(
        ops.some((e) => e.data.includes("Declined the agent's request")),
      ).toBe(true);

      // A new user message clears the cooldown so the dialog can open again.
      seedStoredEvent(harness.deps, {
        threadId: thread.id,
        sequence: 10,
        type: "client/turn/requested",
        scope: threadScope(),
        data: {
          direction: "outbound",
          requestId: encodeClientTurnRequestIdNumber({ value: 10 }),
          input: [{ type: "text", text: "Try teleport again", mentions: [] }],
          target: { kind: "new-turn" },
          execution: {
            model: "claude-opus-5-5",
            serviceTier: "default",
            reasoningLevel: "high",
            permissionMode: "full",
            source: "client/turn/requested",
          },
          initiator: "user",
          senderThreadId: null,
          request: { method: "turn/start", params: {} },
          source: "tell",
        },
      });
      await handleCloudAgentTeleportToLocal(harness.deps, thread.id);
      const reopened = (await (
        await harness.app.request("/api/v1/human-clicks")
      ).json()) as { requests: unknown[] };
      expect(reopened.requests).toHaveLength(1);
    });
  });
});
