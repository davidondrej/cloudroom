import { expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { cloudroomThreads, projectSources, threads } from "@cloudroom/db";
import { ApiError } from "../../src/errors.js";
import { CloudroomError, type CloudroomClient } from "../../src/services/cloudroom/client.js";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { saveTeleportProgress } from "../../src/services/cloudroom/store.js";
import { seedEnvironment, seedHost, seedPrimaryHost, seedThreadFixture, seedTurnStarted } from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";

vi.mock("../../src/services/cloudroom/teleport-local.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/services/cloudroom/teleport-local.js")>(),
  teleportingToLocal: () => true,
}));

it("lets tab and read-state writes through while Teleport to Local runs", async () => {
  await withTestHarness(async (harness) => {
    const { thread } = seedThreadFixture(harness);
    const request = (path: string, method: string, body?: unknown) => harness.app.request(`/api/v1/threads/${thread.id}${path}`, {
      method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });

    expect((await request("/tabs", "PUT", { expectedRevision: 0, tabs: [{ id: "git-diff", kind: "git-diff" }] })).status).toBe(200);
    expect((await request("/read", "POST", {})).status).not.toBe(409);
    expect((await request("", "PATCH", { title: "Renamed" })).status).toBe(200);
    const send = await request("/stop", "POST", {});
    expect(send.status).toBe(409);
    expect(await send.json()).toMatchObject({ code: "teleport_in_progress", message: "Teleport to Local is in progress." });
  });
});

it("Teleport to Local names the real blocker: a move in progress, already here, or Local on another computer (#1974)", async () => {
  await withTestHarness(async (harness) => {
    const { host, project, thread } = seedThreadFixture(harness);
    const toLocal = async () => {
      const response = await harness.app.request(`/api/v1/cloudroom/threads/${thread.id}/teleport`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "local" }),
      });
      return { status: response.status, ...await response.json() as { code: string; message: string } };
    };
    const refused = (message: string) => ({ status: 409, code: "teleport_unavailable", message });
    const progress = (phase: "stopping" | "running" | "complete") => saveTeleportProgress(harness.db, thread.id, { id: "t", owner: thread.id, phase, completed: 0, total: 1 });

    // A move to Cloud was accepted and is stopping the Local agent: no claim about where the thread ends up.
    progress("stopping");
    expect(await toLocal()).toMatchObject(refused("A Teleport for this thread is still in progress (stopping). Try again once it finishes."));
    // Its only connected host may be remote: without this computer's own host id, make no claim about it.
    progress("complete");
    expect(await toLocal()).toMatchObject(refused("This thread is not in Cloud."));
    // A repeated request after the move landed.
    seedPrimaryHost(harness.deps, host.id);
    expect(await toLocal()).toMatchObject(refused(expect.stringMatching(/^This thread is already on this /)));
    // Local, but on another enrolled computer.
    const other = seedEnvironment(harness, { hostId: seedHost(harness, { name: "Other" }).id, projectId: project.id });
    harness.db.update(threads).set({ environmentId: other.id }).where(eq(threads.id, thread.id)).run();
    expect(await toLocal()).toMatchObject(refused("This thread is not in Cloud."));
    // In Cloud, with its move there still running.
    harness.db.update(threads).set({ executionTarget: "cloud", environmentId: null }).where(eq(threads.id, thread.id)).run();
    harness.db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: "http://core", startRequestId: "start", sessionId: "cr_1974", nativeId: "native", model: "m", reasoning: "medium" }).run();
    progress("running");
    expect(await toLocal()).toMatchObject(refused("A Teleport for this thread is still in progress (running). Try again once it finishes."));
  });
});

it("Teleport to Cloud refuses a Local Cursor thread and says it can't go back to Cloud yet (#4395)", async () => {
  await withTestHarness(async (harness) => {
    const { thread } = seedThreadFixture(harness, { thread: { providerId: "acp-cursor" } });
    const response = await harness.app.request(`/api/v1/cloudroom/threads/${thread.id}/teleport`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "start" }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "teleport_unavailable", message: expect.stringMatching(/Cursor threads can't Teleport to Cloud yet/) });
  });
});

it("Teleport to Local refuses with a clear 409 only when Core confirms an older thread's session is gone (#4278)", async () => {
  const gone = () => new CloudroomError("Cloudroom rejected the request (HTTP 404): session not found", 404);
  await withTestHarness(async (harness) => {
    const folder = harness.deps.config.dataDir;
    const { host, project, thread } = seedThreadFixture(harness, { environment: { path: folder } });
    seedPrimaryHost(harness.deps, host.id);
    harness.db.update(projectSources).set({ path: folder }).where(eq(projectSources.projectId, project.id)).run();
    harness.db.update(threads).set({ executionTarget: "cloud", environmentId: null }).where(eq(threads.id, thread.id)).run();
    harness.db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: `sandbox:${thread.id}`, startRequestId: "start", sessionId: "cr_gone", nativeId: "native", model: "m", reasoning: "medium" }).run();
    seedTurnStarted(harness.deps, { threadId: thread.id, turnId: "turn", providerThreadId: "native_4278" });
    const client = {
      session: vi.fn().mockRejectedValue(gone()),
      runOnVm: vi.fn().mockResolvedValue({ code: 0, truncated: false, stdout: Buffer.from("/home/cloud/session.jsonl").toString("hex"), stderr: "" }),
      sessionWorkspace: vi.fn().mockRejectedValue(gone()),
    };
    vi.spyOn(cloudroom(harness.deps), "teleportClient").mockResolvedValue(client as unknown as CloudroomClient);
    const freeze = vi.spyOn(cloudroom(harness.deps), "freezeForTeleport").mockRejectedValue(gone());
    const stop = vi.spyOn(cloudroom(harness.deps), "control");
    const teleport = async () => {
      const response = await harness.app.request(`/api/v1/cloudroom/threads/${thread.id}/teleport`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "local" }) });
      return { status: response.status, ...await response.json() as { code: string; message: string } };
    };
    const lost = { status: 409, code: "teleport_unavailable", message: expect.stringContaining("send it a message to start a new Cloud session") };

    expect(await teleport()).toMatchObject(lost);
    // An older Core skips the freeze, so Stop is the first call to hit the missing session; delivery wraps Core's 404.
    freeze.mockResolvedValue(null);
    stop.mockRejectedValue(Object.assign(new ApiError(400, "cloudroom_unavailable", "session not found"), { cause: gone() }));
    expect(await teleport()).toMatchObject(lost);
    // The session is there but has no workspace: Core's 404 is the same, the conversation isn't lost.
    stop.mockResolvedValue(undefined);
    client.session.mockResolvedValue({ current_request: null });
    expect(await teleport()).not.toMatchObject({ message: expect.stringContaining("session is gone") });
    expect(client.sessionWorkspace).toHaveBeenCalled();
    expect(harness.db.select().from(threads).where(eq(threads.id, thread.id)).get()?.executionTarget).toBe("cloud");
  });
});
