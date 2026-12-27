import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { cloudroomThreads, projectSources, threads } from "@cloudroom/db";
import { ApiError } from "../../src/errors.js";
import { CloudroomError, type CloudroomClient } from "../../src/services/cloudroom/client.js";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { saveTeleportProgress } from "../../src/services/cloudroom/store.js";
import { seedEnvironment, seedHost, seedPrimaryHost, seedThreadFixture, seedThreadRuntimeState, seedTurnStarted } from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";
import { reportQueuedCommandSuccess, waitForQueuedCommand } from "../helpers/commands.js";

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

it("Teleport to Cloud says a thread is already in Cloud when a retry comes after the move (#5171)", async () => {
  await withTestHarness(async (harness) => {
    const { thread } = seedThreadFixture(harness);
    harness.db.update(threads).set({ executionTarget: "cloud", environmentId: null }).where(eq(threads.id, thread.id)).run();
    const response = await harness.app.request(`/api/v1/cloudroom/threads/${thread.id}/teleport`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "start" }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "teleport_unavailable", message: "This thread is already in Cloud." });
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

it("checks the Cloud Pi and OpenCode models before stopping, including on older Cores (#4397)", async ({ onTestFinished }) => {
  onTestFinished(() => { vi.unstubAllEnvs(); });
  await withTestHarness(async (harness) => {
    const home = harness.deps.config.dataDir;
    vi.stubEnv("PI_CODING_AGENT_DIR", home);
    const setup = (baseUrl: string) => writeFile(join(home, "models.json"), JSON.stringify({ providers: { "my-gpu": { baseUrl } } }));
    const { thread, environment } = seedThreadFixture(harness, { thread: { providerId: "pi" } });
    seedThreadRuntimeState(harness.deps, { threadId: thread.id, environmentId: environment.id, providerThreadId: "native", model: "llamacpp/qwen" });
    const pi = { id: "pi", model: "default", provider_selection: true, teleport_provider: false };
    const opencode = { id: "opencode", model: "default", models: [{ model: "openai/chat", reasoning_levels: ["high"] }] };
    const client = {
      capabilities: async () => ({ version: 1, repository: "/repo", stop: true, resume: true, launch_settings: true, harnesses: [pi, opencode] }),
      checkTeleport: vi.fn().mockResolvedValue({ ok: true }),
    };
    vi.spyOn(cloudroom(harness.deps), "teleportClient").mockResolvedValue(client as unknown as CloudroomClient);
    const check = async (model?: string) => {
      const result = harness.app.request(`/api/v1/cloudroom/threads/${thread.id}/teleport`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(model ? { action: "check", model, reasoning: "high" } : { action: "start" }),
      });
      const size = await waitForQueuedCommand(harness, ({ command }) => command.type === "thread.teleport");
      await reportQueuedCommandSuccess(harness, size, { files: [] });
      const response = await result;
      return { status: response.status, body: await response.json() };
    };
    const unavailable = { status: 409, body: { code: "teleport_model_unavailable" } };
    await expect(check()).resolves.toMatchObject(unavailable);
    await expect(check("ollama/qwen")).resolves.toMatchObject(unavailable);
    await expect(check("no-provider")).resolves.toMatchObject(unavailable);
    for (const host of [
      "127.0.0.1:8080", "localhost", "0.0.0.0", "10.2.3.4", "172.16.0.1", "192.168.2.1", "169.254.1.2",
      "[::]", "[::1]", "[::ffff:127.0.0.1]", "[fe80::1]", "[fc00::1]", "gpu.local",
    ]) {
      await setup(`http://${host}/v1`);
      await expect(check("my-gpu/custom chat")).resolves.toMatchObject(unavailable);
    }
    expect(client.checkTeleport).not.toHaveBeenCalled();
    await setup("https://172.32.0.1/v1");
    await expect(check("my-gpu/custom chat")).resolves.toMatchObject({ status: 200 });
    // An older Core without a catalog can't be asked: its VM commands can't see keys saved in Cloud environment settings.
    await expect(check("openrouter/vendor/chat")).resolves.toMatchObject({ status: 200, body: { model: "openrouter/vendor/chat" } });
    expect(client.checkTeleport.mock.lastCall?.[0]).not.toHaveProperty("provider");
    Object.assign(pi, { models: [{ model: "anthropic/chat", reasoning_levels: ["high"] }] });
    await expect(check("openrouter/vendor/chat")).resolves.toMatchObject(unavailable);
    await expect(check("anthropic/chat")).resolves.toMatchObject({ status: 200 });
    pi.teleport_provider = true;
    client.checkTeleport.mockResolvedValueOnce({ ok: false, code: "model_unavailable", error: "Unavailable" });
    await expect(check("openrouter/vendor/chat")).resolves.toMatchObject(unavailable);
    expect(client.checkTeleport.mock.lastCall?.[0]).toMatchObject({ provider: "openrouter", model: "vendor/chat" });

    harness.db.update(threads).set({ providerId: "acp-opencode" }).where(eq(threads.id, thread.id)).run();
    await expect(check("ollama/qwen")).resolves.toMatchObject(unavailable);
    await expect(check("missing/chat")).resolves.toMatchObject(unavailable);
    await expect(check("openai/chat")).resolves.toMatchObject({ status: 200 });
    await expect(check("acp-default")).resolves.toMatchObject({ status: 200 });
  });
});
