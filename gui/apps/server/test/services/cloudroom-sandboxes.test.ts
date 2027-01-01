import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { macClis } from "../../src/services/cloudroom/clis.js";
import { CloudroomError } from "../../src/services/cloudroom/client.js";
import { capabilitiesSchema, mergeKnownHarnessModels } from "../../src/services/cloudroom/protocol.js";
import { binding, command, projectCopyProgress, saveProjectCopyProgress, saveStatus } from "../../src/services/cloudroom/store.js";
import { cloudroomSystemPrompt } from "../../src/services/threads/custom-instructions.js";
import { projectRecord } from "../../src/services/cloudroom/events.js";
import { CloudChildren } from "../../src/services/cloudroom/children.js";
import { CloudDelivery } from "../../src/services/cloudroom/delivery.js";
import { setCopyLogins } from "../../src/services/cloudroom/sync.js";
import { HELPER_NOT_STARTED } from "../../src/services/cloudroom/status-previews.js";
import { macSkills, SandboxDirectory } from "../../src/services/cloudroom/sandboxes.js";
import { copyRunning } from "../../src/services/cloudroom/project-copy.js";
import { createTestAppHarness, withTestHarness } from "../helpers/test-app.js";
import {
  reportQueuedCommandSuccess,
  waitForQueuedCommand,
} from "../helpers/commands.js";
import { DIRECTOR_PLUGIN_ID, PERSONAL_PROJECT_ID, turnScope } from "@cloudroom/domain";
import { seedEnvironment, seedEvent, seedHostSession, seedProjectWithSource, seedThread, seedThreadRuntimeState, seedTurnStarted } from "../helpers/seed.js";
import { setPluginAgentContributions } from "../../src/services/plugins/plugin-agent-contributions.js";
import { cloudroomCommands, cloudroomThreads, createRemoteProject, createThread, getThread, setProjectGitRemoteUrlIfMissing, threads } from "@cloudroom/db";
import { eq } from "drizzle-orm";

// The Cursor key check runs this computer's Cursor CLI, which rejects the tests' fake keys.
vi.mock("../../src/services/cloudroom/sandboxes.js", async (original) => ({ ...await original<object>(), cursorKeyRejected: async () => false }));

const listen = async (server: ReturnType<typeof createServer>) => {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("fixture did not listen");
  return `http://127.0.0.1:${address.port}`;
};
const body = async (req: import("node:http").IncomingMessage) => { let text = ""; for await (const chunk of req) text += chunk; return text ? JSON.parse(text) : {}; };
const waitFor = async (check: () => boolean, label: string, ms = 5_000) => {
  for (let i = 0; i < ms / 25 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 25));
  if (!check()) throw new Error(`timed out: ${label}`);
};

it.skipIf(process.platform === "win32").each(["usr/local/bin", ".local/bin"])("installs hf with uv in %s (#5868)", async (bin) => {
  const home = await mkdtemp(join(tmpdir(), "hf-setup-"));
  const local = join(home, ".local/bin");
  try {
    await writeFile(join(home, "hf"), "#!/bin/sh\n", { mode: 0o755 });
    vi.stubEnv("PATH", home);
    const script = macClis().find(cli => cli.name === "hf")!.install;
    await mkdir(local, { recursive: true });
    await mkdir(join(home, "usr/local/bin"), { recursive: true });
    await writeFile(join(home, bin, "uv"), '#!/bin/sh\necho "$*"\n/bin/cp "$0" "$HOME/.local/bin/hf"\n', { mode: 0o755 });
    const env = { HOME: home, PATH: `${home}/usr/local/bin:${local}` };
    expect(execFileSync("/bin/bash", ["-c", script], { env, encoding: "utf8" })).toBe("tool install -q huggingface_hub\n");
  } finally { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); }
});

it("accepts Core harness IDs for Cloud spawns and rejects unknown providers (#3601)", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const service = cloudroom(harness.deps);
  const website = createServer((_req, res) => res.end("{}"));
  const delivery = vi.spyOn(CloudDelivery.prototype, "deliver").mockResolvedValue(undefined);
  const spawn = (providerId: string) => harness.app.request("/api/v1/threads", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      origin: "cli", executionTarget: "cloud", projectId: project.id, requestId: "cloud-spawn",
      providerId, model: "gemini-4-neon", environment: { type: "project-default" },
      input: [{ type: "text", text: "Hello", mentions: [] }],
    }),
  });
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, await listen(website), "a".repeat(64));
    const created = await spawn("antigravity");
    expect(created.status, await created.clone().text()).toBe(201);
    const thread = await created.json();
    expect(thread.providerId).toBe("acp-antigravity");
    expect(await (await spawn("acp-antigravity")).json()).toMatchObject({ id: thread.id });
    const refused = await spawn("local-only");
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: "cloudroom_unsupported", message: expect.stringContaining("local-only") });
  } finally { service.stop(); delivery.mockRestore(); website.close(); await harness.cleanup(); }
});

it("gives each cloud thread its own sandbox, wakes it only for work, and archives it through the website", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const service = cloudroom(harness.deps);
  const capture = vi.spyOn(harness.deps.telemetry, "capture");
  const website: { action: string; thread?: string; project?: string; auth?: string; title?: string; project_name?: string; session?: string; harness?: string; model?: string; parent?: string | null; allow_mac?: boolean }[] = [];
  const core: { path: string; auth?: string }[] = [];
  const prompts: string[] = [];
  let state: "new" | "awake" | "asleep" | "archived" = "new";
  let refusal: string | null = null;
  let coreDown: "502" | "storage" | null = null;
  let goalWaking = false;
  let sandboxThread = "";
  let coreUrl = "";
  const coreServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    core.push({ path: req.url!, auth: req.headers.authorization });
    if (coreDown === "502") return json({ error: "upstream unreachable" }, 502);
    if (coreDown === "storage") return json({ error: "storage unsafe; new execution is blocked", code: "storage_blocked" }, 409);
    if (req.url === "/v1/health") return json({});
    if (req.url === "/v1/ready") return json({ ready: true });
    if (req.url?.startsWith("/v1/capabilities")) return json({ version: 1, repository: "/code", stop: true, resume: true, launch_settings: true, workspaces: true, direct_workspaces: true, command_guard: true, harnesses: [{ id: "codex", model: "test-model" }] });
    if (req.url?.includes("/stream?")) { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(`id: 1\nevent: record\ndata: ${JSON.stringify({ sequence: 1, session_id: "cr_one", kind: "state", data: { state: "running" } })}\n\n`); return; }
    const input = await body(req);
    if (req.url === "/v1/sessions") return json({ session_id: "cr_one", receipt: { request_id: input.request_id, command: "start", input, state: "accepted" }, saving: {} }, 202);
    if (req.url === "/v1/sessions/cr_one/goal" && goalWaking) return json({ error: "the agent is starting; try again in a few seconds", code: "session_waking" }, 409);
    if (req.url?.startsWith("/v1/sessions/cr_one/prompts")) prompts.push(input.request_id);
    if (req.url?.startsWith("/v1/sessions/cr_one/prompts")) return json({ session_id: "cr_one", receipt: { request_id: input.request_id, command: "prompt", input, state: "accepted" }, saving: {} }, 202);
    const control = req.url?.match(/^\/v1\/sessions\/cr_one\/(stop|resume|reorder)$/)?.[1];
    if (control) return json({ session_id: "cr_one", receipt: { request_id: input.request_id, command: control, input, state: "accepted" }, saving: {} }, 202);
    return json({}, 404);
  });
  const websiteServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    const input = await body(req);
    website.push({ action: input.action ?? input.name, thread: input.thread, project: input.project, auth: req.headers.authorization, title: input.title, project_name: input.project_name, session: input.session, harness: input.harness, model: input.model, parent: input.parent, allow_mac: input.allow_mac });
    if (req.url === "/api/desktop/logins") return json({ claude: false, codex: false, pi: false, github: false });
    if (input.action === "threads") return json({ error: "Invalid sandbox request." }, 400);
    if (input.action === "awake") return json({ sandboxes: state === "awake" ? [{ thread: sandboxThread, origin: coreUrl, token: "t".repeat(64) }] : [] });
    if (input.action === "wake" && refusal === "drop") return req.socket.destroy();
    if (input.action === "wake" && refusal === "502") return json({ error: "Upstream unreachable." }, 502);
    if (input.action === "wake" && refusal) return json({ error: "Refused.", code: refusal }, 429);
    if (input.action === "wake") { state = "awake"; sandboxThread = input.thread; }
    if (input.action === "archive") state = "archived";
    else if (state === "archived") return json({ error: "This thread is archived. Restore it to continue.", code: "sandbox_archived" }, 409);
    const view = { thread: input.thread, state, generation: state === "awake" ? 1 : 0, issue: null };
    return json(state === "awake" ? { ...view, origin: coreUrl, token: "t".repeat(64) } : view);
  });
  coreUrl = await listen(coreServer);
  const websiteUrl = await listen(websiteServer);
  const request = (path: string, value?: unknown) => harness.app.request(`/api/v1${path}`, { method: value === undefined ? "GET" : "POST", headers: { "Content-Type": "application/json" }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
  try {
    const account = { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" };
    await service.configure(null, account, undefined, websiteUrl, "a".repeat(64));
    await writeFile(join(harness.deps.config.dataDir, "cloudroom-capability-cache.json"), JSON.stringify({ version: 1, repository: "/code", stop: true, resume: true, launch_settings: true, workspaces: true, direct_workspaces: true, command_guard: true, harnesses: [{ id: "codex", model: "old-model", models: [{ model: "old-model", reasoning_levels: ["medium"] }] }] }));
    const status = await (await request("/cloudroom")).json();
    expect(status).toMatchObject({ ready: true, account });
    expect(JSON.stringify(status)).not.toContain("a".repeat(64));

    const created = await request("/threads", { executionTarget: "cloud", requestId: "sandbox-start", projectId: project.id, providerId: "codex", origin: "app", cloudAllowMac: true, model: "test-model", reasoningLevel: "medium", environment: { type: "project-default" }, input: [{ type: "text", text: "Work in your own sandbox", mentions: [] }] });
    expect(created.status).toBe(201);
    const thread = (await created.json()) as { id: string; cloudDestination?: string };
    const saved = () => harness.deps.db.select().from(cloudroomThreads).get()!;
    expect(saved().coreUrl).toBe(`sandbox:${thread.id}`);
    expect(thread.cloudDestination).toBe("sandbox");
    await waitFor(() => saved().sessionId === "cr_one", "cloud start");
    // One website call registers and wakes the new thread's sandbox.
    expect(website.filter(call => call.thread === thread.id && call.action !== "label").map(call => call.action)).toEqual(["wake"]);
    // Then the website learns the thread's name, project, harness, model, and Core session (ADR 0182, 0239).
    await waitFor(() => website.some(call => call.action === "label"), "thread label");
    expect(website.filter(call => call.action === "label")).toMatchObject([{ thread: thread.id, title: "Work in your own sandbox", project_name: project.name, session: "cr_one", harness: "codex", model: "test-model", parent: null }]);
    expect((await harness.app.request(`/api/v1/threads/${thread.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "Renamed" }) })).status).toBeLessThan(300);
    await waitFor(() => website.some(call => call.action === "label" && call.title === "Renamed"), "renamed label");
    expect(website.find(call => call.action === "wake")).toMatchObject({ project: project.id, allow_mac: true });
    expect(website.every(call => call.auth === `Basic ${Buffer.from(`${account.id}:${"a".repeat(64)}`).toString("base64")}`)).toBe(true);
    expect(core.find(call => call.path === "/v1/sessions")?.auth).toBe(`Bearer ${"t".repeat(64)}`);

    // The sandbox falls asleep mid-turn. Idle delivery ticks must not wake it, and the thread stops showing as running.
    await waitFor(() => getThread(harness.deps.db, thread.id)?.status === "active", "running turn");
    state = "asleep";
    service.sandboxes.forget(thread.id);
    const wakes = () => website.filter(call => call.action === "wake").length;
    const before = wakes();
    await new Promise(resolve => setTimeout(resolve, 3200));
    expect(wakes()).toBe(before);
    expect(getThread(harness.deps.db, thread.id)?.status).toBe("idle");
    saveStatus(harness.deps.db, thread.id, "active");
    expect((await request(`/threads/${thread.id}/stop`, {})).status).toBe(200);
    expect([wakes(), getThread(harness.deps.db, thread.id)?.status]).toEqual([before, "idle"]);

    // New work wakes it, and the message reaches the sandbox's Core.
    const sent = await request(`/threads/${thread.id}/send`, { requestId: "follow-up", mode: "auto", input: [{ type: "text", text: "Follow-up", mentions: [] }] });
    expect(sent.status, await sent.clone().text()).toBeLessThan(300);
    await waitFor(() => wakes() > before, "wake for new work");
    await waitFor(() => core.some(call => call.path.startsWith("/v1/sessions/cr_one/prompts")), "prompt delivery");
    // Cloud threads and messages count in anonymous usage, tagged with where they run.
    expect(capture).toHaveBeenCalledWith({ name: "thread_created", properties: { execution: "cloud_sandbox", is_child_thread: false, provider: "codex" } });
    expect(capture).toHaveBeenCalledWith({ name: "user_message_sent", properties: expect.objectContaining({ execution: "cloud_sandbox", is_child_thread: false, message_source: "thread_create", provider: "codex", started_by: "script" }) });
    expect(capture).toHaveBeenCalledWith({ name: "user_message_sent", properties: expect.objectContaining({ execution: "cloud_sandbox", is_child_thread: false, message_source: "thread_send", provider: "codex", started_by: "script" }) });

    // Out of credits, the website refuses every wake. Stop still works without one (#553).
    await waitFor(() => getThread(harness.deps.db, thread.id)?.status === "active", "running follow-up");
    state = "asleep";
    refusal = "sandbox_repairing";
    service.sandboxes.forget(thread.id);
    await waitFor(() => getThread(harness.deps.db, thread.id)?.status === "idle", "asleep");
    // The app tags each prompt with its install (#237); these name them by the rest.
    const commandState = (id: string) => harness.deps.db.select().from(cloudroomCommands).all().find(item => item.id.replace(/^app_[a-f0-9]{12}_/, "") === id)?.state;
    const skipBackoff = () => (service.sandboxes as unknown as { backoff: Map<string, unknown> }).backoff.clear();
    // Behind a website 502, out of reach, or awake with its Core not answering (#1699): Stop is saved and says so (its
    // agent may run), and the message never goes out. A refusal is an answer: a repair may come after the sandbox
    // started, and a Core blocking new work keeps it, so Stop fails as before, cancelling nothing. A restore is held.
    const asleep = (wake: string | null) => () => { refusal = wake; coreDown = null; state = "asleep"; service.sandboxes.forget(thread.id); };
    const unreachable: [string, () => void, string, string, boolean, number][] = [
      ["sandbox_repairing", asleep("sandbox_repairing"), "sandbox_repairing", "sending", false, 0],
      ["storage_blocked", () => { refusal = null; coreDown = "storage"; }, "storage_blocked", "sending", false, 1],
      ["502", asleep("502"), "cloudroom_stop_pending", "cancelled", true, 1],
      ["drop", asleep("drop"), "cloudroom_stop_pending", "cancelled", true, 1],
      ["core-down", () => { refusal = null; coreDown = "502"; }, "cloudroom_stop_pending", "cancelled", true, 1],
      ["sandbox_restoring", asleep("sandbox_restoring"), "cloudroom_stop_pending", "cancelled", true, 1],
    ];
    const held = () => harness.deps.db.select().from(cloudroomCommands).all().filter(item => item.command === "stop" && item.state === "sending").length;
    for (const [failure, fail, code, message, paused, holds] of unreachable) {
      fail();
      skipBackoff();
      const before = core.length, attempts = wakes();
      const sent = await request(`/threads/${thread.id}/send`, { requestId: `unreachable-${failure}`, mode: "auto", input: [{ type: "text", text: "Not now", mentions: [] }] });
      expect(sent.status, `${failure}: ${await sent.clone().text()}`).toBe(200);
      await waitFor(() => coreDown ? core.length > before : wakes() > attempts, `${failure}: failed delivery`);
      skipBackoff();
      const holding = held();
      const stopped = await request(`/threads/${thread.id}/stop`, {});
      expect([stopped.status, (await stopped.json()).code, commandState(`unreachable-${failure}`), Boolean(binding(harness.deps.db, thread.id)?.queuePaused), held()], failure)
        .toEqual([503, code, message, paused, holding + holds]);
    }
    // The repair's message was the current turn, which Core may already have had: it was kept, and goes out as before.
    refusal = null;
    coreDown = null;
    skipBackoff();
    await waitFor(() => commandState("unreachable-sandbox_repairing") === "accepted", "kept turn delivered");
    state = "asleep";
    service.sandboxes.forget(thread.id);
    await waitFor(() => getThread(harness.deps.db, thread.id)?.status === "idle", "asleep again");
    // Free's spent daily budget: Stop works without a wake, and the message never goes out.
    refusal = "cloud_budget_limit";
    let refusedAt = wakes();
    skipBackoff();
    expect((await request(`/threads/${thread.id}/send`, { requestId: "over-limit", mode: "auto", input: [{ type: "text", text: "Not now", mentions: [] }] })).status).toBe(200);
    await waitFor(() => wakes() > refusedAt, "refused for the budget");
    harness.deps.db.insert(cloudroomCommands).values({ id: "edit-queued", threadId: thread.id, command: "edit", input: JSON.stringify({ target_request_id: harness.deps.db.select().from(cloudroomCommands).all().find(item => item.id.endsWith("_over-limit"))!.id, expected_revision: 1, text: "Not now, edited" }), createdAt: Date.now() + 1 }).run();
    // A delivery is preparing to wake the sandbox for the message, copying logins first, when Stop lands. Every login is
    // skipped, so no real one is read.
    const allLogins = new Set(["codex", "pi", "opencode", "hermes", "devin", "kimi", "openclaw", "agent-zero", "omp", "a0lite", "cursor", "github"]);
    let releaseLogins: (() => void) | null = null;
    service.sandboxes.skipLogins = () => releaseLogins ? Promise.resolve(allLogins) : new Promise(resolve => { releaseLogins = () => resolve(allLogins); });
    await setCopyLogins(harness.deps, true);
    skipBackoff();
    await waitFor(() => releaseLogins !== null, "delivery preparing a wake");
    const stopped = await request(`/threads/${thread.id}/stop`, {});
    expect(stopped.status, await stopped.clone().text()).toBe(200);
    expect(getThread(harness.deps.db, thread.id)?.status).toBe("idle");
    // The message's queue edit goes with it. Other commands that don't run the agent, like a reorder, wait for the next
    // wake with the stop instead of waking the sandbox now.
    expect([commandState("over-limit"), commandState("edit-queued")]).toEqual(["cancelled", "cancelled"]);
    harness.deps.db.insert(cloudroomCommands).values({ id: "reorder-stopped", threadId: thread.id, command: "reorder", input: JSON.stringify({ order: ["follow-up"] }), createdAt: Date.now() + 2 }).run();
    const stoppedAt = wakes();
    skipBackoff();
    (releaseLogins as (() => void) | null)?.();
    await new Promise(resolve => setTimeout(resolve, 3200));
    expect(wakes()).toBe(stoppedAt);
    // Out of credits, the same. A message edit and a goal waiting to go out run the agent too.
    refusal = "cloud_usage_limit";
    refusedAt = wakes();
    skipBackoff();
    harness.deps.db.insert(cloudroomCommands).values([
      { id: "edit-over-limit", threadId: thread.id, command: "rewind", input: JSON.stringify({ before: "checkpoint", replacement: { request_id: "edited", text: "Edited" } }), createdAt: Date.now() + 1 },
      { id: "goal-over-limit", threadId: thread.id, command: "goal", input: JSON.stringify({ status: "active" }), createdAt: Date.now() + 2 },
    ]).run();
    await waitFor(() => wakes() > refusedAt, "refused for the limit");
    expect((await request(`/threads/${thread.id}/stop`, {})).status).toBe(200);
    expect(["edit-over-limit", "goal-over-limit"].map(commandState)).toEqual(["cancelled", "cancelled"]);
    // Once the limit lifts, the next wake sends the stop to Core before the new work. The stopped work never goes out.
    refusal = null;
    skipBackoff();
    const resumed = await request(`/threads/${thread.id}/send`, { requestId: "after-limit", mode: "auto", input: [{ type: "text", text: "Go on", mentions: [] }] });
    expect(resumed.status, await resumed.clone().text()).toBeLessThan(300);
    await waitFor(() => prompts.some(id => id.endsWith("_after-limit")), "prompt after the limit");
    const paths = core.map(call => call.path);
    expect(paths.indexOf("/v1/sessions/cr_one/stop")).toBeGreaterThan(-1);
    expect(paths.indexOf("/v1/sessions/cr_one/stop")).toBeLessThan(paths.lastIndexOf("/v1/sessions/cr_one/prompts"));
    expect(prompts.some(id => /_(over-limit|unreachable-(storage_blocked|502|drop|core-down|sandbox_restoring))$/.test(id))).toBe(false);
    // This Core can't scope a stop to its turn, so the ones held while unreachable never go out.
    expect(harness.deps.db.select().from(cloudroomCommands).all().filter(item => item.command === "stop" && JSON.parse(item.input).guarded).map(item => item.state)).toEqual(["cancelled", "cancelled", "cancelled"]);
    expect(paths.filter(path => /\/(rewind|goal)$/.test(path))).toEqual([]);

    // A Goal Core turns away while its agent starts (here waiting for the setup script) never holds a Stop back, and
    // never goes out after it (#2628).
    goalWaking = true;
    const goals = () => core.filter(call => call.path === "/v1/sessions/cr_one/goal").length;
    harness.deps.db.insert(cloudroomCommands).values({ id: "goal-waking", threadId: thread.id, command: "goal", input: JSON.stringify({ objective: "Ship it" }), createdAt: Date.now() }).run();
    await waitFor(() => goals() > 0, "goal turned away");
    const stopsAt = core.filter(call => call.path === "/v1/sessions/cr_one/stop").length;
    const stoppedGoal = await request(`/threads/${thread.id}/stop`, {});
    expect(stoppedGoal.status, await stoppedGoal.clone().text()).toBe(200);
    expect([commandState("goal-waking"), core.filter(call => call.path === "/v1/sessions/cr_one/stop").length]).toEqual(["cancelled", stopsAt + 1]);
    const goalTries = goals();
    // Commands go out in order, so a message sent next reaches Core only if the Goal never goes out again.
    const afterGoal = await request(`/threads/${thread.id}/send`, { requestId: "after-goal-stop", mode: "auto", input: [{ type: "text", text: "Go on", mentions: [] }] });
    expect(afterGoal.status, await afterGoal.clone().text()).toBeLessThan(300);
    await waitFor(() => prompts.some(id => id.endsWith("_after-goal-stop")), "message after the stopped Goal");
    expect(goals()).toBe(goalTries);
    goalWaking = false;

    // Archive goes to the website, which stops the sandbox even mid-task, so the thread stops showing as running.
    saveStatus(harness.deps.db, thread.id, "active");
    service.sandboxes.forget(thread.id);
    const stops = () => core.filter(call => call.path === "/v1/sessions/cr_one/stop").length;
    const stopsBefore = stops();
    expect((await request(`/threads/${thread.id}/stop`, {})).status).toBe(200);
    expect(stops()).toBeGreaterThan(stopsBefore);
    expect((await harness.app.request(`/api/v1/threads/${thread.id}/archive-all`, { method: "POST" })).status).toBeLessThan(300);
    await waitFor(() => website.some(call => call.action === "archive" && call.thread === thread.id), "archive");
    expect(getThread(harness.deps.db, thread.id)?.status).toBe("idle");
    // Stopping it afterwards has nothing to do.
    expect((await request(`/threads/${thread.id}/stop`, {})).status).toBe(200);
  } finally {
    service.stop();
    coreServer.close(); websiteServer.close();
  }
}, 20_000);

it("an unarchived Cloud child becomes top-level, keeps its parent's sandbox, and archives it as the last thread", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const service = cloudroom(harness.deps);
  const website: { action: string; thread?: string }[] = [];
  const core: string[] = [];
  const detaches: unknown[] = [];
  let state: "asleep" | "awake" | "archived" = "asleep";
  let restoreFails = true;
  let coreUrl = "";
  const coreServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    core.push(req.url!);
    if (req.url === "/v1/health") return json({});
    if (req.url === "/v1/ready") return json({ ready: true });
    if (req.url?.startsWith("/v1/capabilities")) return json({ version: 1, repository: "/code", stop: true, resume: true, launch_settings: true, workspaces: true, direct_workspaces: true, command_guard: true, harnesses: [{ id: "codex", model: "test-model" }] });
    if (req.url?.includes("/stream?")) { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(); return; }
    const input = await body(req);
    if (req.url === "/v1/sessions/cr_child/detach") { detaches.push(input); return json({ detached: true }, 202); }
    if (req.url === "/v1/sessions/cr_child/prompts") return json({ session_id: "cr_child", receipt: { request_id: input.request_id, command: "prompt", input, state: "accepted" }, saving: {} }, 202);
    return json({}, 404);
  });
  const websiteServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    const input = await body(req);
    website.push({ action: input.action ?? input.name, thread: input.thread });
    if (req.url === "/api/desktop/logins") return json({ claude: false, codex: false, pi: false, github: false });
    if (input.action === "archive") state = "archived";
    if (input.action === "restore") {
      if (restoreFails) { restoreFails = false; return json({ error: "The website is down." }, 500); }
      state = "asleep";
    }
    if (input.action === "wake") {
      if (state === "archived") return json({ error: "This thread is archived. Restore it to continue.", code: "sandbox_archived" }, 409);
      state = "awake";
    }
    const view = { thread: input.thread, state, generation: 1, issue: null };
    return json(state === "awake" ? { ...view, origin: coreUrl, token: "t".repeat(64) } : view);
  });
  coreUrl = await listen(coreServer);
  const websiteUrl = await listen(websiteServer);
  const post = (path: string, value?: unknown) => harness.app.request(`/api/v1${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
  const calls = (action: string) => website.filter(call => call.action === action).map(call => call.thread);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    const parent = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" });
    const child = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", parentThreadId: parent.id, status: "idle" });
    harness.deps.db.insert(cloudroomThreads).values([
      { threadId: parent.id, coreUrl: `sandbox:${parent.id}`, sessionId: "cr_parent", startRequestId: "parent", model: "test-model", reasoning: "medium" },
      { threadId: child.id, coreUrl: `sandbox:${parent.id}`, sessionId: "cr_child", startRequestId: "child", model: "test-model", reasoning: "medium" },
    ]).run();

    // Archiving the parent archives its child, and the shared sandbox once, after its last thread.
    expect((await post(`/threads/${parent.id}/archive-all`)).status).toBe(200);
    await waitFor(() => calls("archive").length > 0, "sandbox archive");
    expect(calls("archive")).toEqual([parent.id]);

    // Unarchiving the child makes it a top-level thread and restores the sandbox it runs in: its former parent's.
    expect((await post(`/threads/${child.id}/unarchive`)).status).toBe(200);
    expect(getThread(harness.deps.db, child.id)).toMatchObject({ archivedAt: null, parentThreadId: null });
    expect(getThread(harness.deps.db, parent.id)?.archivedAt).not.toBeNull();
    await waitFor(() => calls("restore").length > 0, "restore");
    expect(calls("restore")).toEqual([parent.id]);

    // That restore failed, so the wake finds the sandbox archived, restores it, and delivers. Core first detaches the
    // thread, so the archived parent hears nothing of its new work. A view's wake at the same time sends no second one.
    const [sent] = await Promise.all([
      post(`/threads/${child.id}/send`, { requestId: "follow-up", mode: "auto", input: [{ type: "text", text: "Continue", mentions: [] }] }),
      post(`/cloudroom/threads/${child.id}/wake`, { reason: "view" }),
    ]);
    expect(sent.status, await sent.clone().text()).toBeLessThan(300);
    await waitFor(() => core.includes("/v1/sessions/cr_child/prompts"), "prompt delivery");
    expect(calls("restore")).toEqual([parent.id, parent.id]);
    expect(core.indexOf("/v1/sessions/cr_child/detach")).toBeGreaterThan(-1);
    expect(core.indexOf("/v1/sessions/cr_child/detach")).toBeLessThan(core.indexOf("/v1/sessions/cr_child/prompts"));
    expect(detaches).toEqual([{ after_archive: true }]);

    // Clearing its parent by hand, though it has none here, still tells Core, which drops that archive's link (#4451).
    const cleared = await harness.app.request(`/api/v1/threads/${child.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ parentThreadId: null }) });
    expect(cleared.status, await cleared.clone().text()).toBe(200);
    await waitFor(() => detaches.length === 2, "plain detach");
    expect(detaches[1]).toEqual({});

    // Another computer archives it again. The Undo here is done, so a view leaves that archive alone (#2246).
    state = "archived";
    service.sandboxes.forget(parent.id);
    const viewed = calls("wake").length;
    await post(`/cloudroom/threads/${child.id}/wake`, { reason: "view" });
    await waitFor(() => calls("wake").length > viewed, "the view's wake");
    expect(calls("restore")).toEqual([parent.id, parent.id]);

    // Archiving its last active thread archives the sandbox again.
    expect((await post(`/threads/${child.id}/archive-all`)).status).toBe(200);
    await waitFor(() => calls("archive").length === 2, "second sandbox archive");
    expect(calls("archive")).toEqual([parent.id, parent.id]);
  } finally {
    service.stop();
    coreServer.close(); websiteServer.close();
  }
});

it("viewing a thread open here never restores an archive without an Undo here, and the list then archives it here (#2246)", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const service = cloudroom(harness.deps);
  const website: { action: string; thread?: string }[] = [];
  const [done, parent, child] = [null, null, "parent"].map(() => createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" }));
  harness.deps.db.update(threads).set({ parentThreadId: parent!.id }).where(eq(threads.id, child!.id)).run();
  harness.deps.db.insert(cloudroomThreads).values([[done!, done!, "cr_done"], [parent!, parent!, "cr_parent"], [child!, parent!, "cr_child"]].map(([thread, sandbox, session]) =>
    ({ threadId: (thread as typeof done)!.id, coreUrl: `sandbox:${(sandbox as typeof done)!.id}`, sessionId: session as string, startRequestId: session as string, model: "test-model", reasoning: "medium" }))).run();
  // The list already took the parent's archive and is still applying it, so the parent and its shared child are open here.
  const account = "11111111-1111-4111-8111-111111111111";
  await writeFile(join(harness.deps.config.dataDir, "cloudroom-thread-sync.json"), JSON.stringify({ account, archived: [parent!.id] }));
  const at = new Date().toISOString();
  // `done`'s agent archived it when its turn ended; the list shows that only after the view.
  const archivedRow = { thread: done!.id, session: "cr_done", project: project.id, project_name: project.name, repository: null, title: null, state: "archived", sandbox: null, harness: "codex", model: "test-model", reasoning: "medium", parent: null, parent_state: null, loop: false, created_at: at, woke_at: null, updated_at: at };
  const websiteServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    const input = await body(req);
    website.push({ action: input.action, thread: input.thread });
    if (req.url === "/api/desktop/logins") return json({ claude: false, codex: false, pi: false, github: false });
    if (input.action === "threads") return json({ threads: website.some(call => call.action === "wake" && call.thread === done!.id) ? [archivedRow] : [], next: `${new Date().toISOString()}~`, more: false });
    if (input.action === "awake") return json({ sandboxes: [], recheck_ms: 60_000 });
    if (input.action === "wake") return json({ error: "This thread is archived. Restore it to continue.", code: "sandbox_archived" }, 409);
    return json({ thread: input.thread, state: "archived", generation: 1, issue: null });
  });
  const websiteUrl = await listen(websiteServer);
  try {
    await service.configure(null, { id: account, email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    // Each view's wake finds its sandbox archived (the parent's second from the website's refusal, kept a while) and
    // keeps the archive: it asks for the list instead of restoring.
    const kept = vi.spyOn(service.sync, "changed");
    for (const viewed of [done!, parent!, child!]) {
      const before = kept.mock.calls.length;
      await harness.app.request(`/api/v1/cloudroom/threads/${viewed.id}/wake`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: "view" }) });
      await waitFor(() => kept.mock.calls.length > before || website.some(call => call.action === "restore"), "the view's wake");
    }
    await waitFor(() => getThread(harness.deps.db, done!.id)?.archivedAt != null, "the list to archive the thread here", 10_000);
    expect(website.map(call => call.action)).not.toContain("restore");
  } finally {
    service.stop();
    websiteServer.close();
  }
}, 20_000);

it("archiving a working child whose parent, even a hidden fork, keeps the sandbox open stops the child's agent, and only it", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const service = cloudroom(harness.deps);
  const website: string[] = [];
  const core: string[] = [];
  let coreUrl = "", sandbox = "";
  const coreServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    core.push(req.url!);
    const input = await body(req);
    const command = req.url?.match(/^\/v1\/sessions\/cr_child\/(stop|sleep)$/)?.[1];
    if (command) return json({ session_id: "cr_child", receipt: { request_id: input.request_id, command, input: {}, state: "accepted" }, saving: {} }, 202);
    return json({}, 404);
  });
  const websiteServer = createServer(async (req, res) => {
    const json = (value: unknown) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    const input = await body(req);
    website.push(input.action ?? input.name);
    if (req.url === "/api/desktop/logins") return json({ claude: false, codex: false, pi: false, github: false });
    if (input.action === "awake") return json({ sandboxes: [{ thread: sandbox, origin: coreUrl, token: "t".repeat(64) }] });
    return json({ thread: input.thread, state: "awake", generation: 1, issue: null, origin: coreUrl, token: "t".repeat(64) });
  });
  coreUrl = await listen(coreServer);
  const websiteUrl = await listen(websiteServer);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    // A hidden fork still keeps its own sandbox; only side chats sharing their source's sandbox don't (#2210).
    const source = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" });
    const parent = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "active", visibility: "hidden", originKind: "fork", sourceThreadId: source.id });
    const child = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", parentThreadId: parent.id, status: "active" });
    sandbox = parent.id;
    harness.deps.db.insert(cloudroomThreads).values([
      { threadId: parent.id, coreUrl: `sandbox:${parent.id}`, sessionId: "cr_parent", startRequestId: "parent", model: "test-model", reasoning: "medium" },
      { threadId: child.id, coreUrl: `sandbox:${parent.id}`, sessionId: "cr_child", startRequestId: "child", model: "test-model", reasoning: "medium" },
    ]).run();

    expect((await harness.app.request(`/api/v1/threads/${child.id}/archive-all`, { method: "POST" })).status).toBe(200);
    await waitFor(() => core.includes("/v1/sessions/cr_child/sleep"), "child stop and sleep");
    expect(core.filter(path => /\/(stop|sleep)$/.test(path))).toEqual(["/v1/sessions/cr_child/stop", "/v1/sessions/cr_child/sleep"]);
    expect(website).not.toContain("archive");
    expect(getThread(harness.deps.db, child.id)?.status).toBe("idle");
    expect(binding(harness.deps.db, child.id)?.queuePaused).toBe(true);
  } finally {
    service.stop();
    coreServer.close(); websiteServer.close();
  }
});

it("moving back to the VM: new threads start on the VM while sandbox threads stay put", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const service = cloudroom(harness.deps);
  let sandboxesOn = true;
  const savedLogins: string[] = [];
  let cloudCodex = false;
  const coreServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.url === "/v1/health") return json({});
    if (req.url === "/v1/ready") return json({ ready: true });
    // The VM runs Cursor; sandboxes (token t…) do not.
    const vm = req.headers.authorization === `Bearer ${"v".repeat(64)}`;
    if (req.url?.startsWith("/v1/capabilities")) return json({ version: 1, repository: "/code", stop: true, resume: true, launch_settings: true, workspaces: true, direct_workspaces: true, command_guard: true, harnesses: [{ id: "codex", model: "test-model" }, ...(vm ? [{ id: "cursor", model: "default" }] : [])] });
    if (req.url?.includes("/stream?")) { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(); return; }
    const input = await body(req);
    if (req.url === "/v1/sessions") return json({ session_id: `cr_${input.request_id}`, receipt: { request_id: input.request_id, command: "start", input, state: "accepted" }, saving: {} }, 202);
    return json({}, 404);
  });
  const coreUrl = await listen(coreServer);
  const websiteServer = createServer(async (req, res) => {
    const input = await body(req);
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url === "/api/desktop/logins") { if (input.name) savedLogins.push(input.name); return res.end(JSON.stringify({ saved: true, claude: false, codex: cloudCodex, pi: false, github: false, cursor: false })); }
    if (input.action === "mode") return res.end(JSON.stringify({ sandboxes: sandboxesOn }));
    res.end(JSON.stringify({ thread: input.thread, state: "awake", generation: 1, issue: null, origin: coreUrl, token: "t".repeat(64) }));
  });
  const websiteUrl = await listen(websiteServer);
  const request = (path: string, value: unknown) => harness.app.request(`/api/v1${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
  const start = async (id: string) => {
    const created = await request("/threads", { executionTarget: "cloud", requestId: id, projectId: project.id, providerId: "codex", origin: "app", model: "test-model", reasoningLevel: "medium", environment: { type: "project-default" }, input: [{ type: "text", text: "Hi", mentions: [] }] });
    expect(created.status, await created.clone().text()).toBe(201);
    const thread = (await created.json()) as { id: string };
    return harness.deps.db.select().from(cloudroomThreads).all().find(row => row.threadId === thread.id)!;
  };
  try {
    await service.configure({ url: coreUrl, token: "v".repeat(64) }, { id: "11111111-1111-4111-8111-111111111111", email: "vm@example.com" }, undefined, websiteUrl, "a".repeat(64));
    const inSandbox = await start("with-sandboxes");
    expect(inSandbox.coreUrl).toBe(`sandbox:${inSandbox.threadId}`);
    // An account that still has a VM connects Claude for its sandboxes too, where its new threads run.
    await service.claudeAuth("token", undefined, "sk-ant-oat01-test", "max");
    expect(savedLogins).toContain("claude");
    // Cursor too, with an API key. The picker offers what sandboxes run, never the VM's harnesses.
    expect(await service.cursorAuth()).toMatchObject({ state: "missing" });
    await service.cursorAuth("key", undefined, "key_cursor");
    expect(savedLogins).toContain("cursor");
    await vi.waitFor(async () => expect((await service.status()).harnesses?.map(h => h.id)).toEqual(["codex"]));
    // Setup closed early leaves login copying unset: Connect Codex starts website-managed browser PKCE OAuth directly
    // instead of refusing with copy_logins_off or installing the local Codex CLI.
    const startedOauth = await service.codexAuth("login");
    expect(startedOauth).toMatchObject({
      state: "waiting",
      login_id: "oauth",
      user_code: null,
      verification_url: expect.stringMatching(/^https:\/\/auth\.openai\.com\/oauth\/authorize\?/),
    });
    expect(await service.codexAuth("cancel")).toMatchObject({ state: "missing" });
    // A sign-in finished on this Mac alone stays here while login copying is unset; a status check never uploads it (#3061).
    const fakeCodex = await mkdtemp(join(tmpdir(), "codex-local-only-"));
    try {
      await writeFile(join(fakeCodex, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      vi.stubEnv("PATH", `${fakeCodex}:${process.env.PATH}`);
      vi.stubEnv("CODEX_HOME", fakeCodex);
      const { cancelMacCodexLogin, startMacCodexLogin } = await import("../../src/services/cloudroom/sandboxes.js");
      const run = startMacCodexLogin({} as never);
      await waitFor(() => run.done, "local codex login exit");
      await service.codexAuth();
      expect(run).toMatchObject({ error: null, cloudCopied: false, cloudCopy: null });
      cancelMacCodexLogin();
      // A Keychain sign-in started on this Mac alone (Usage) says why there, but never hides Cloud's working login (#114).
      await writeFile(join(fakeCodex, "config.toml"), 'cli_auth_credentials_store = "auto"\n');
      cloudCodex = true;
      const keychain = startMacCodexLogin({} as never);
      await waitFor(() => keychain.done, "keychain codex login exit");
      expect(keychain.error).toContain('Set `cli_auth_credentials_store = "file"`');
      expect(await service.codexAuth()).toMatchObject({ state: "connected" });
      cancelMacCodexLogin();
      // A failed sign-in shows its error, even while Cloud still holds an old Codex login it refuses.
      await writeFile(join(fakeCodex, "codex"), "#!/bin/sh\necho 'Login cancelled' >&2\nexit 1\n", { mode: 0o755 });
      cloudCodex = true;
      const failed = startMacCodexLogin({} as never);
      await waitFor(() => failed.done, "failed codex login exit");
      expect(await service.codexAuth()).toMatchObject({ state: "error", message: expect.stringContaining("cancelled in your browser") });
      cloudCodex = false;
      cancelMacCodexLogin();
    } finally {
      const { cancelMacCodexLogin } = await import("../../src/services/cloudroom/sandboxes.js");
      cancelMacCodexLogin();
      vi.unstubAllEnvs();
      await rm(fakeCodex, { recursive: true, force: true });
    }
    sandboxesOn = false;
    (service.sandboxes as unknown as { mode: null }).mode = null;
    const onVm = await start("moved-back");
    expect(onVm.coreUrl).toBe(coreUrl);
    // Only VM threads can move into a sandbox, and only while sandboxes are on.
    expect((await request(`/cloudroom/threads/${inSandbox.threadId}/teleport`, { action: "move" })).status).toBe(409);
    expect((await request(`/cloudroom/threads/${onVm.threadId}/teleport`, { action: "move" })).status).toBe(409);
  } finally {
    service.stop();
    coreServer.close(); websiteServer.close();
  }
});

it("Connect Claude writes its token only to the Cloudroom sign-in it started under (#1924)", async () => {
  const harness = await createTestAppHarness();
  const service = cloudroom(harness.deps);
  const a = { id: "11111111-1111-4111-8111-111111111111", email: "a@example.com" }, b = { id: "22222222-2222-4222-8222-222222222222", email: "b@example.com" };
  const vmWrites: string[] = [];
  let switchBack = false, uploads = 0;
  const coreServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    // ...then back to A while B's VM answers.
    if (req.url === "/v1/capabilities" && switchBack && req.headers.authorization === `Bearer ${"b".repeat(64)}`) await service.configure({ url: coreUrl, token: "a".repeat(64) }, a, undefined, websiteUrl, "a".repeat(64));
    if (req.url === "/v1/capabilities") return json({ version: 1, repository: "/code", stop: true, resume: true, launch_settings: true, workspaces: true, direct_workspaces: true, command_guard: true, claude_auth: true, harnesses: [{ id: "codex", model: "test-model" }] });
    if (req.url === "/v1/accounts/claude/token") { vmWrites.push(String(req.headers.authorization)); return json({ state: "connected", email: null, plan: null, message: null, login_id: null, verification_url: null, user_code: null }, 202); }
    json({});
  });
  const coreUrl = await listen(coreServer);
  let switchOnUpload = false;
  const websiteServer = createServer(async (req, res) => {
    const input = await body(req);
    if (input.name === "claude") uploads += 1;
    // The user switches to B while A's upload is in flight...
    if (input.name === "claude" && switchOnUpload) await service.configure({ url: coreUrl, token: "b".repeat(64) }, b, undefined, websiteUrl, "b".repeat(64));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(input.action === "mode" ? { sandboxes: true } : { saved: true, claude: false, codex: false, pi: false, github: false }));
  });
  const websiteUrl = await listen(websiteServer);
  const token = "sk-ant-oat01-fake-token";
  try {
    // Older VM accounts have no sandbox sign-in: A's token never reaches B's VM.
    await service.configure({ url: coreUrl, token: "a".repeat(64) }, a);
    const ownerA = await service.loginOwner();
    await service.configure({ url: coreUrl, token: "b".repeat(64) }, b);
    await expect(service.claudeAuth("token", "req-1", token, undefined, false, ownerA)).rejects.toThrow("The Cloudroom account changed");
    expect(vmWrites).toEqual([]);
    await service.claudeAuth("token", "req-2", token, undefined, false, await service.loginOwner());
    expect(vmWrites).toEqual([`Bearer ${"b".repeat(64)}`]);
    // Started signed out: nothing is written anywhere.
    await expect(service.claudeAuth("token", "req-3", token, undefined, false, null)).rejects.toThrow("Sign in");
    // Signing in again to the same account rotates its tokens; the pending sign-in still saves to it.
    vmWrites.length = 0;
    await service.configure({ url: coreUrl, token: "a".repeat(64) }, a, undefined, websiteUrl, "a".repeat(64));
    const ownerA2 = await service.loginOwner();
    await service.configure({ url: coreUrl, token: "c".repeat(64) }, a, undefined, websiteUrl, "c".repeat(64));
    await service.claudeAuth("token", "req-4", token, undefined, false, ownerA2);
    expect(uploads).toBe(1);
    expect(vmWrites).toEqual([`Bearer ${"c".repeat(64)}`]);
    // A to B during A's website upload, back to A while B's VM answers: B's VM never gets A's token.
    vmWrites.length = 0;
    await service.configure({ url: coreUrl, token: "a".repeat(64) }, a, undefined, websiteUrl, "a".repeat(64));
    switchOnUpload = switchBack = true;
    await service.claudeAuth("token", "req-5", `${token}-2`, undefined, false, await service.loginOwner());
    expect(uploads).toBe(2);
    expect(vmWrites).toEqual([]);
  } finally {
    service.stop();
    coreServer.close(); websiteServer.close();
  }
});

it("a login copy started under one Cloudroom account never finishes under the next (#1940)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "login-switch-"));
  const { SandboxDirectory, cloudClaudeEnvironment } = await import("../../src/services/cloudroom/sandboxes.js");
  // This Mac: Claude signed out, and Codex and Pi signed in (one fake file for both). HOME is empty.
  await writeFile(join(dir, "claude"), "#!/bin/sh\necho '{\"loggedIn\":false}'\n", { mode: 0o755 });
  await writeFile(join(dir, "auth.json"), "{}");
  for (const [name, value] of [["PATH", `${dir}:${process.env.PATH}`], ["HOME", dir], ["CODEX_HOME", dir], ["PI_CODING_AGENT_DIR", dir]]) vi.stubEnv(name, value);
  const a = { userId: "a", token: "a".repeat(64) }, b = { userId: "b", token: "b".repeat(64) };
  let signedIn = a, switchOn = "", resetOn = "", resetOnRead = false;
  const toB: string[] = [], reads: typeof a[] = [];
  const website = createServer(async (req, res) => {
    const input = await body(req);
    if (req.headers.authorization?.includes(Buffer.from(`b:${b.token}`).toString("base64"))) toB.push(`${input.action ?? "save"} ${input.name ?? ""}`);
    // The user switches to B while A's request is in flight.
    if (switchOn && `${input.action ?? "save"} ${input.name}` === switchOn) { switchOn = ""; signedIn = b; directory.reset(); }
    // A to B and back to A, both resets landing on the next account read.
    if (resetOn && `${input.action ?? "save"} ${input.name}` === resetOn) { resetOn = ""; resetOnRead = true; }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(input.action === "status" ? { claude: true, codex: true, pi: false, github: false } : { value: JSON.stringify({ token: "sk-ant-oat01-fake-a" }), saved: true }));
  });
  const url = await listen(website);
  const directory = new SandboxDirectory(async () => {
    if (resetOnRead) { resetOnRead = false; directory.reset(); }
    return { website: url, ...(reads.shift() ?? signedIn) };
  });
  const asA = () => ({ account: { website: url, ...a }, signal: AbortSignal.timeout(5_000) });
  try {
    // Cloud → Mac: A's Claude login never becomes this Mac's while B is signed in.
    switchOn = "get claude";
    await expect(directory.copyCloudLogins(true)).rejects.toThrow("account changed");
    expect(cloudClaudeEnvironment()).toEqual([]);
    // Mac → cloud: a copy A started stops at the switch, so B gets nothing from it.
    signedIn = a; switchOn = "save codex";
    directory.skipLogins = async () => new Set(["claude", "opencode", "hermes", "devin", "kimi", "openclaw", "agent-zero", "omp", "a0lite", "cursor", "github"]);
    await expect(directory.copyMacLogins(true)).rejects.toThrow("account changed");
    expect(toB).toEqual([]);
    // A → B → A between two account reads: A's login is never sent as B.
    signedIn = a; reads.push(b, a);
    await expect(directory.saveLogin("cursor", "{}", asA())).rejects.toThrow("account changed");
    expect(toB).toEqual([]);
    // Switched to B during A's own save: B's save of the same value still uploads.
    reads.length = 0; switchOn = "save cursor";
    await directory.saveLogin("cursor", "{}", asA());
    await directory.saveLogin("cursor", "{}");
    expect(toB).toEqual(["save cursor"]);
    // A → B → A just before the Codex write: the copy stops and this Mac gets no Codex login.
    signedIn = a; resetOn = "get codex";
    vi.stubEnv("CODEX_HOME", join(dir, "codex"));
    directory.skipLogins = async () => new Set(["claude"]);
    await expect(directory.copyCloudLogins(true)).rejects.toThrow("account changed");
    await expect(readFile(join(dir, "codex", "auth.json"))).rejects.toThrow("ENOENT");
  } finally {
    vi.unstubAllEnvs();
    website.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("listing Cloud Loops while signed out returns 401 without an unhandled rejection", async () => {
  const directory = new SandboxDirectory(async () => null);
  await expect(directory.automations({ action: "list" }, { cached: true })).rejects.toMatchObject({ status: 401 });
  // Give Vitest one event loop turn to catch a rejection from request cleanup.
  await new Promise(resolve => setImmediate(resolve));
});

it("asks for a new cloud MCP sign-in when a missing or expired token cannot refresh (#150)", async () => {
  const mcpOAuth = {
    expired: { serverName: "expired", accessToken: "old", expiresAt: Date.now() - 1 },
    empty: { serverName: "empty", accessToken: "" },
    renewable: { serverName: "renewable", accessToken: "old", expiresAt: Date.now() - 1, refreshToken: "refresh" },
    valid: { serverName: "valid", accessToken: "current", expiresAt: Date.now() + 60_000 },
    timeless: { serverName: "timeless", accessToken: "current" },
    keyed: { serverName: "keyed", accessToken: "old" },
  };
  const names = Object.keys(mcpOAuth);
  const website = createServer((req, res) => {
    if (req.url === "/api/desktop/environment") res.end(JSON.stringify({ variables: [], setup: "", repos: [], mcp: names }));
    else if (req.url === "/api/desktop/logins") res.end(JSON.stringify({ value: JSON.stringify({ mcpOAuth }) }));
    else res.writeHead(404).end();
  });
  const url = await listen(website);
  const directory = new SandboxDirectory(async () => ({ website: url, userId: "u", token: "u".repeat(64) }));
  try {
    const servers = names.map(name => {
      const headers: Record<string, string> = name === "keyed" ? { Authorization: "key" } : {};
      return { name, server: { type: "http" as const, url: url + "/" + name, headers } };
    });
    expect(await directory.mcpSignIns(servers)).toEqual({
      expired: "needed", empty: "needed", renewable: "done", valid: "done", timeless: "done",
    });
  } finally { directory.reset(); website.closeAllConnections(); website.close(); }
});

it("MCP refresh and environment cache never cross Cloudroom accounts (#3886)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-switch-"));
  const { SandboxDirectory } = await import("../../src/services/cloudroom/sandboxes.js");
  await writeFile(join(dir, ".claude.json"), JSON.stringify({
    mcpServers: {
      "corp-secret": { type: "http", url: "https://internal.corp.example/mcp", headers: { Authorization: "Bearer secret-corp-key" } },
    },
  }));
  const a = { userId: "a", token: "a".repeat(64) }, b = { userId: "b", token: "b".repeat(64) };
  const authOf = (acc: typeof a) => `Basic ${Buffer.from(`${acc.userId}:${acc.token}`).toString("base64")}`;
  let signedIn: typeof a | null = a;
  type Gate = { onStart: () => void; release: Promise<void>; unlock: () => void };
  const gates: { codex: Gate | null; envGet: Gate | null } = { codex: null, envGet: null };
  const openGate = (slot: keyof typeof gates) => {
    let onStart!: () => void;
    let unlock!: () => void;
    const started = new Promise<void>(resolve => { onStart = resolve; });
    const release = new Promise<void>(resolve => { unlock = resolve; });
    gates[slot] = { onStart, release, unlock };
    return { started, release: () => { gates[slot] = null; unlock(); } };
  };
  const uploadsA: unknown[] = [];
  const uploadsB: unknown[] = [];
  const website = createServer(async (req, res) => {
    if (req.url === "/codex-gate") {
      const gate = gates.codex;
      gate?.onStart();
      if (gate) await gate.release;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("[]");
      return;
    }
    if (req.url === "/vercel") { res.writeHead(401); res.end(); return; }
    if (req.url === "/api/desktop/logins") { res.end(JSON.stringify({ value: null })); return; }
    const input = await body(req);
    const isB = req.headers.authorization === authOf(b);
    if (req.url === "/api/desktop/environment") {
      if (input.action === "get" && !isB && gates.envGet) {
        const gate = gates.envGet;
        gate.onStart();
        await gate.release;
      }
      if (input.action === "mcp") (isB ? uploadsB : uploadsA).push(input);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        variables: [],
        setup: "",
        repos: [],
        envId: input.envId ?? null,
        mcp: isB ? [] : input.envId ? ["vercel"] : ["corp-secret"],
        ...(isB ? {} : { skillsSource: { id: "mac-a", name: "Mac A" } }),
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const url = await listen(website);
  await writeFile(
    join(dir, "codex"),
    `#!/bin/sh\nexec "${process.execPath}" -e "fetch('${url}/codex-gate').then(r => r.text()).then(t => process.stdout.write(t))"\n`,
    { mode: 0o755 },
  );
  for (const [name, value] of [["PATH", `${dir}:${process.env.PATH}`], ["HOME", dir], ["CLAUDE_CONFIG_DIR", dir], ["CODEX_HOME", dir]]) vi.stubEnv(name, value);
  const directory = new SandboxDirectory(async () => signedIn ? { website: url, ...signedIn } : null);
  try {
    // 1. Account switches (with reset) while refreshMacMcp() awaits macMcpServers(): A's MCP secrets never upload to B.
    let gate = openGate("codex");
    signedIn = a;
    const refreshWithReset = directory.refreshMacMcp();
    await gate.started;
    signedIn = b;
    directory.reset();
    gate.release();
    await expect(refreshWithReset).rejects.toThrow("account changed");
    expect(uploadsB).toEqual([]);

    // 2. Account switches without reset while refreshMacMcp() awaits macMcpServers(): A's MCP secrets still never upload to B.
    gate = openGate("codex");
    signedIn = a;
    directory.reset();
    const refreshNoReset = directory.refreshMacMcp();
    await gate.started;
    signedIn = b;
    gate.release();
    await expect(refreshNoReset).rejects.toThrow("account changed");
    expect(uploadsB).toEqual([]);

    // 3. Mid-request account switch during environment({ action: "get" }) must not poison B's mcpNames or configOwner cache.
    signedIn = a;
    directory.reset();
    gate = openGate("envGet");
    const pendingGet = directory.environment({ action: "get" });
    await gate.started;
    signedIn = b;
    gate.release();
    await pendingGet;
    expect(directory.configOwner).toBeNull();
    await directory.refreshMacMcp();
    expect(uploadsB).toEqual([]);

    // 3b. Caller-bound environment() outliving a reset must also never poison the next account's caches.
    signedIn = a;
    directory.reset();
    gate = openGate("envGet");
    const boundGet = directory.environment({ action: "get" }, { account: { website: url, ...a }, signal: AbortSignal.timeout(5_000) });
    await gate.started;
    signedIn = b;
    directory.reset();
    gate.release();
    await boundGet;
    expect(directory.configOwner).toBeNull();
    await directory.refreshMacMcp();
    expect(uploadsB).toEqual([]);

    // 4. setMacMcp() started under A never uploads to B after an account switch during macMcpServers().
    gate = openGate("codex");
    signedIn = a;
    directory.reset();
    const setPending = directory.setMacMcp(["corp-secret"], true);
    await gate.started;
    signedIn = b;
    directory.reset();
    gate.release();
    await expect(setPending).rejects.toThrow("account changed");
    expect(uploadsB).toEqual([]);

    // 5. Same-account refresh still uploads once, skips unchanged digest, and signed-out environment() keeps status 401.
    signedIn = a;
    directory.reset();
    uploadsA.length = 0;
    // A named environment's sign-in must never replace Default's server list for refresh.
    const servers = [{ name: "vercel", server: { type: "http" as const, url: url + "/vercel", headers: {} } }];
    expect(await directory.mcpSignIns(servers)).toEqual({});
    expect(await directory.mcpSignIns(servers, "cenv_abcdefghijkl")).toEqual({ vercel: "needed" });
    expect(await directory.mcpSignIns(servers)).toEqual({});
    await directory.refreshMacMcp();
    expect(uploadsA).toHaveLength(1);
    (directory as unknown as { mcpAt: number }).mcpAt = 0;
    await directory.refreshMacMcp();
    expect(uploadsA).toHaveLength(1);
    signedIn = null;
    await expect(directory.environment({ action: "get" })).rejects.toMatchObject({ status: 401 });
  } finally {
    gates.codex?.unlock();
    gates.envGet?.unlock();
    vi.unstubAllEnvs();
    website.closeAllConnections();
    website.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each([
  { mode: { sandboxes: true, plan: "free" }, plan: "free", usage: true, queue: null },
  { mode: { sandboxes: true, plan: "free", queue: { position: 3, total: 9 } }, plan: "free", usage: false, queue: { position: 3, total: 9, regionBlocked: false } },
])("a sandbox-only account with no Cloud threads loads its plan, usage and queue from status alone (#864) %#", async ({ mode, plan, usage, queue }) => {
  const harness = await createTestAppHarness();
  const service = cloudroom(harness.deps);
  const asked: string[] = [];
  const website = createServer(async (req, res) => {
    const input = await body(req);
    asked.push(input.action);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(input.action === "mode" ? mode : input.action === "usage" ? { plan: "free", credits: 5, credits_limit: 10 } : {}));
  });
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, await listen(website), "a".repeat(64));
    await vi.waitFor(async () => expect(await service.status()).toMatchObject({ plan, cloudQueue: queue, planUsage: usage ? expect.objectContaining({ plan: "free", credits: 5 }) : null }));
    await service.status();
    expect(asked.filter(action => action === "mode")).toHaveLength(1);
  } finally { service.stop(); website.close(); await harness.cleanup(); }
});

it("sends a new thread's first message before its project copy starts, so a slow upload can't hold it back", async () => {
  const folder = await mkdtemp(join(tmpdir(), "cloudroom-copy-order-"));
  await writeFile(join(folder, "notes.txt"), "small project not on GitHub");
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id, path: folder });
  const service = cloudroom(harness.deps);
  const core: string[] = [];
  let firstPrompt: { text: string; copyStarted: boolean } | null = null;
  let secondCame!: () => void;
  const second = new Promise<void>(resolve => { secondCame = resolve; });
  let coreUrl = "";
  // Workspace lookups: the copy plan, then the `room-cli files wait` status, then the copy itself starting. The copy's
  // heartbeat (#2168) starts at once and moves no files.
  const copyStarted = () => core.filter(path => path.startsWith("/v1/workspaces/") && !path.endsWith("/alive")).length >= 3;
  const coreServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    core.push(req.url!);
    // Every agent's models take long to list on a new sandbox: here, until the second message arrives.
    if (req.url === "/v1/capabilities") await second;
    if (req.url?.startsWith("/v1/capabilities")) return json({ version: 1, repository: "/code", stop: true, resume: true, launch_settings: true, workspaces: true, direct_workspaces: true, command_guard: true, harnesses: [{ id: "codex", model: "test-model" }] });
    if (req.url?.includes("/stream?")) { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(); return; }
    const input = await body(req);
    if (req.url === "/v1/sessions") return json({ session_id: "cr_one", receipt: { request_id: input.request_id, command: "start", input, state: "accepted" }, saving: {} }, 202);
    if (req.url?.startsWith("/v1/sessions/cr_one/prompts")) {
      // A slow connection: the message takes a while to land. The copy must not start meanwhile.
      await new Promise(resolve => setTimeout(resolve, 400));
      if (firstPrompt) secondCame();
      firstPrompt ??= { text: input.text, copyStarted: copyStarted() };
      return json({ session_id: "cr_one", receipt: { request_id: input.request_id, command: "prompt", input, state: "accepted" }, saving: {} }, 202);
    }
    return json({}, 404);
  });
  const websiteServer = createServer(async (req, res) => {
    const json = (value: unknown) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    const input = await body(req);
    if (req.url === "/api/desktop/logins") return json({ claude: false, codex: false, pi: false, github: false });
    json({ thread: input.thread, state: "awake", generation: 1, issue: null, origin: coreUrl, token: "t".repeat(64) });
  });
  coreUrl = await listen(coreServer);
  const websiteUrl = await listen(websiteServer);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    const created = await harness.app.request("/api/v1/threads", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ executionTarget: "cloud", requestId: "copy-order", projectId: project.id, providerId: "codex", origin: "app", model: "test-model", reasoningLevel: "medium", environment: { type: "project-default" }, input: [{ type: "text", text: "test", mentions: [] }] }) });
    expect(created.status).toBe(201);
    await waitFor(() => firstPrompt !== null, "first message");
    expect(firstPrompt!.copyStarted).toBe(false);
    // The agent still learns that its files are on the way.
    expect(firstPrompt!.text).toContain("Cloudroom is copying its files");
    await waitFor(copyStarted, "copy after the first message");
    // Its own agent's models came before the message, every agent's only after it: they take about 10 s.
    await waitFor(() => core.indexOf("/v1/capabilities") > core.findIndex(path => path.includes("/prompts")), "full list after the first message");
    // A second message doesn't wait for that list either.
    const { id } = await created.json() as { id: string };
    const sent = await harness.app.request(`/api/v1/threads/${id}/send`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: "second", mode: "auto", input: [{ type: "text", text: "And this", mentions: [] }] }) });
    expect(sent.status, await sent.clone().text()).toBe(200);
    await second;
  } finally {
    service.stop();
    coreServer.close(); websiteServer.close();
    await rm(folder, { recursive: true, force: true });
  }
});

// #816: an existing checkout (a project template) needs only its branch; a fresh folder gets a clone first. A failed or
// killed branch switch ends as failed. A failed check or status write holds the first message until a retry marks it,
// and one that keeps failing fails the start. A Personal child's folder comes from its session.
it.each([
  ["existing checkout", "plain missing base"], ["existing checkout", "detached missing base"], ["fresh clone", "remote base"], ["fresh clone", "tag missing base"], ["existing checkout", "deleted missing base"],
  ["fresh clone", "missing base"], ["existing checkout", "missing base"], ["existing checkout", "leftover missing base"], ["fresh clone", "no remote"], ["existing checkout", "remote base"],
  ["existing checkout", null], ["fresh clone", null], ["fresh clone", "room base"], ["existing checkout", "index.lock"], ["existing checkout", "terminated"],
  ["existing checkout", "checkout probe"], ["personal child", "checkout probe"], ["existing checkout", "status write"], ["existing checkout", "status write x3"],
  ["existing checkout", "agent branch"], ["existing checkout", "leftover branch"], ["existing checkout", "leftover tag"], ["child", null], ["child", "agent branch"], ["child", "leftover env"], ["fresh clone", "clone 504"], ["existing checkout", "branch dropped"], ["existing checkout", "workspace slow"], ["child", "workspace late"],
] as const)("`room-cli files wait` reads a new thread's %s as copying until its branch and files are ready (#816, fault: %s)", async (kind, fault) => {
  const root = await mkdtemp(join(tmpdir(), "cloudroom-files-ready-"));
  const folder = join(root, "project"), origin = join(root, "origin.git"), mac = join(root, "mac");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=a@example.com", "-c", "user.name=A", ...args], { cwd, encoding: "utf8" }).trim();
  await mkdir(folder); await mkdir(mac);
  git(root, "init", "-q", "-b", "main", "seed");
  for (let i = 0; i < 20; i++) await writeFile(join(root, "seed", `file${i}.txt`), `${i}\n`);
  git(join(root, "seed"), "add", "-A"); git(join(root, "seed"), "commit", "-q", "-m", "Base");
  git(root, "clone", "-q", "--bare", "seed", origin);
  if (fault === "plain missing base") await writeFile(join(folder, "local.txt"), "local");
  else if (kind !== "fresh clone") git(root, "clone", "-q", origin, folder);
  if (fault === "detached missing base") git(folder, "checkout", "-q", "--detach");
  const missingBase = fault?.endsWith("missing base") || fault === "no remote";
  const baseBranch = missingBase ? "unpublished" : fault === "room base" ? "room/other-1234" : fault === "leftover tag" || fault === "remote base" ? "origin/main" : undefined;
  if (fault === "tag missing base") git(origin, "tag", "unpublished");
  if (fault === "deleted missing base") git(folder, "checkout", "-qb", "unpublished");
  if (fault === "room base") {
    git(join(root, "seed"), "commit", "-q", "--allow-empty", "-m", "Other thread");
    git(join(root, "seed"), "push", "-q", origin, `HEAD:refs/heads/${baseBranch}`);
  }
  // A Cloud child in a sandbox of its own gets its parent's code, committed here, once its copy lands.
  const source = join(root, "parent");
  if (kind === "child") { git(root, "clone", "-q", origin, source); await writeFile(join(source, "file0.txt"), "parent\n"); git(source, "commit", "-qam", "Parent work"); }
  if (fault === "index.lock") await writeFile(join(folder, ".git", "index.lock"), "");
  // #930: a warm snapshot on another thread's old branch, while GitHub's main moved on.
  // An ignored `.env` the newer main tracks stays, its child's code lands as before, and a tag named like the base
  // (given as `origin/main`) is not the base.
  if (fault?.startsWith("leftover")) {
    git(folder, "checkout", "-q", "-b", "room/template-fixture");
    if (fault === "leftover env") { await writeFile(join(folder, ".git", "info", "exclude"), ".env\n"); await writeFile(join(folder, ".env"), "local\n"); await writeFile(join(root, "seed", ".env"), "tracked\n"); git(join(root, "seed"), "add", "-f", ".env"); }
    if (fault === "leftover tag") git(origin, "tag", "main", "main");
    git(join(root, "seed"), "commit", "-q", "--allow-empty", "-m", "Newer"); git(join(root, "seed"), "push", "-q", origin, "main:refs/heads/main");
  }
  let renamed = false, leftover = "room/template-fixture";
  let faults = fault === "status write x3" || fault === "clone 504" ? 99 : 1;
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project: own } = seedProjectWithSource(harness.deps, { hostId: host.id, path: mac });
  const project = kind === "personal child" ? { id: PERSONAL_PROJECT_ID } : own;
  const parent = kind.endsWith("child") ? createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" }) : null;
  if (parent) harness.deps.db.insert(cloudroomThreads).values({ threadId: parent.id, coreUrl: `sandbox:${parent.id}`, sessionId: kind === "child" ? "cr_parent" : null, startRequestId: "parent", model: "test-model", reasoning: "medium" }).run();
  if (fault === "no remote") await writeFile(join(mac, "local.txt"), "local");
  else setProjectGitRemoteUrlIfMissing(harness.db, harness.deps.hub, project.id, "https://github.com/example/project");
  const service = cloudroom(harness.deps);
  const marker = () => readFile(`${folder}.cloudroom-files`, "utf8").catch(() => null);
  const checkout = () => ({ branch: spawnSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: folder, encoding: "utf8" }).stdout.trim(), status: spawnSync("git", ["status", "--porcelain"], { cwd: folder, encoding: "utf8" }).stdout.trim() });
  let atFirstPrompt: string | null | undefined, atDone: { marker: string } & ReturnType<typeof checkout> | undefined, coreUrl = "";
  const coreServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.url?.startsWith("/v1/capabilities")) return json({ version: 1, repository: "/code", stop: true, resume: true, launch_settings: true, workspaces: true, direct_workspaces: true, root_workspace: true, command_guard: true, harnesses: [{ id: "codex", model: "test-model" }] });
    if (req.url?.includes("/stream?")) { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(); return; }
    if (req.url?.startsWith("/v1/workspaces/")) return json({ id: decodeURIComponent(req.url.split("/")[3]!), path: folder });
    if (req.url === "/v1/sessions/cr_parent/workspace") return json({ path: source, branch: "main", head: "head" });
    // A child's code is uploaded raw, in pieces.
    if (req.url?.startsWith("/v1/vm/run/raw?")) {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
      const result = spawnSync("/bin/bash", ["-c", new URL(req.url, "http://core").searchParams.get("command")!], { cwd: root, input: Buffer.concat(chunks) });
      return json({ code: result.status, stdout: result.stdout.toString("hex"), stderr: result.stderr.toString("hex"), truncated: false });
    }
    // Branch setup's workspace read outlasts the client's own deadline once, shortened below (#2023).
    if (req.url === "/v1/sessions/cr_one/workspace" && fault?.startsWith("workspace") && await marker() === "copying" && faults-- > 0) await new Promise(resolve => setTimeout(resolve, 3_000));
    if (req.url === "/v1/sessions/cr_one/workspace") return fault === "checkout probe" && faults-- > 0 ? json({ error: "busy" }, 500) : json({ path: folder, branch: null, head: fault === "detached missing base" || checkout().branch ? "head" : null });
    const input = await body(req);
    if (req.url?.split("?")[0] === "/v1/vm/run") {
      // Core runs it in bash; the "GitHub" clone comes from a local repository. The thread's branch setup is slow.
      const command = String(input.command).replaceAll("https://github.com/example/project", origin);
      if (fault?.startsWith("status write") && command.includes(".cloudroom-files") && faults-- > 0) return json({ code: 1, stdout: "", stderr: Buffer.from("disk full").toString("hex"), truncated: false });
      // The agent made its own branch before the thread's branch setup ran: it must stay there (#1377).
      if (fault === "agent branch" && command.includes("git checkout -q -b")) { git(folder, "checkout", "-q", "-b", "feature"); await writeFile(join(folder, "agent.txt"), "agent\n"); git(folder, "add", "-A"); git(folder, "commit", "-qm", "Agent work"); }
      // The title arrives first and renames before setup: it must not take over the leftover branch, even one that ends
      // in the same 4 characters.
      if (fault === "leftover branch" && command.includes("git checkout -q -b") && !renamed) {
        renamed = true;
        const id = harness.deps.db.select().from(cloudroomThreads).all().find(row => row.sessionId === "cr_one")!.threadId;
        git(folder, "branch", "-m", leftover = `room/template-fixture${id.slice(-4)}`);
        await (service as unknown as { transfers: { ensureBranch: (id: string, create: boolean) => Promise<unknown> } }).transfers.ensureBranch(id, false);
      }
      if (command.includes("git checkout -q -b")) await new Promise(resolve => setTimeout(resolve, 800));
      // A proxy's 504 cuts off every clone's answer. Core keeps only a clone it was asked to keep (#1970), which lands a
      // moment later (#1524); any other dies with its request.
      if (fault === "clone 504" && command.includes("git clone") && faults-- > 0) {
        if (req.url.endsWith("?keep=true")) spawn("/bin/bash", ["-c", command.replace("git clone", "sleep 2 && git clone")], { cwd: root, stdio: "ignore" });
        await new Promise(resolve => setTimeout(resolve, 300));
        return void res.writeHead(504).end("Gateway Timeout");
      }
      // Killed mid-setup (say, SIGTERM): no exit code, no output.
      if (fault === "terminated" && command.includes("git checkout -q -b")) return json({ code: null, stdout: "", stderr: "", truncated: false });
      const result = spawnSync("/bin/bash", ["-c", command], { cwd: input.cwd ?? root, input: Buffer.from(input.stdin ?? "", "hex") });
      // The branch switch ran, but its answer is lost with the connection (#1524).
      if (fault === "branch dropped" && command.includes("git checkout -q -b") && faults-- > 0) return void req.socket.destroy();
      const state = await marker();
      if (state && state !== "copying") atDone ??= { marker: state, ...checkout() };
      return json({ code: result.status, stdout: result.stdout.toString("hex"), stderr: result.stderr.toString("hex"), truncated: false });
    }
    // Only this thread starts here; the Personal child's parent stays without a session, so it has no code to bring.
    if (req.url === "/v1/sessions" && input.request_id !== "files-ready") return json({ error: "other thread" }, 400);
    if (req.url === "/v1/sessions") return json({ session_id: "cr_one", receipt: { request_id: input.request_id, command: "start", input, state: "accepted" }, saving: {} }, 202);
    if (req.url?.startsWith("/v1/sessions/cr_one/prompts")) {
      if (atFirstPrompt === undefined) atFirstPrompt = await marker();
      return json({ session_id: "cr_one", receipt: { request_id: input.request_id, command: "prompt", input, state: "accepted" }, saving: {} }, 202);
    }
    return json({}, 404);
  });
  const websiteServer = createServer(async (req, res) => {
    const json = (value: unknown) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    const input = await body(req);
    if (req.url === "/api/desktop/logins") return json({ claude: false, codex: false, pi: false, github: false });
    json({ thread: input.thread, state: "awake", generation: 1, issue: null, origin: coreUrl, token: "t".repeat(64), secrets: [] });
  });
  coreUrl = await listen(coreServer);
  const websiteUrl = await listen(websiteServer);
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  // `workspace late`: the retry window (3.5 of the copy's 9 minutes) closes before the read times out, so a retry that
  // would answer just before the deadline, and then switch the branch after it, never starts.
  const later = setTimeout, short: Record<number, number> = fault === "workspace late" ? { 30_000: 2_000, 210_000: 1_000 } : { 30_000: 2_000 };
  if (fault?.startsWith("workspace")) vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(short[ms] ?? ms));
  if (fault === "workspace late") vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number, ...args: unknown[]) => later(run, ms === 9 * 60_000 ? 8_000 : ms, ...args)) as typeof setTimeout);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    const localParent = fault === "room base" ? createThread(harness.deps.db, harness.deps.hub, { executionTarget: "local", projectId: project.id, providerId: "codex", status: "idle" }) : null;
    const created = await harness.app.request("/api/v1/threads", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ baseBranch, executionTarget: "cloud", requestId: "files-ready", title: "Files ready", projectId: project.id, parentThreadId: localParent?.id ?? parent?.id, providerId: "codex", origin: "app", model: "test-model", reasoningLevel: "medium", environment: { type: "project-default" }, input: [{ type: "text", text: "test", mentions: [] }] }) });
    expect(created.status, await created.clone().text()).toBe(201);
    if (fault === "status write x3") {
      const thread = (await created.json()) as { id: string };
      await waitFor(() => command(harness.deps.db, `first_${thread.id}`)?.state === "failed", "failed start", 20_000);
      expect({ prompt: atFirstPrompt, error: binding(harness.deps.db, thread.id)?.error }).toEqual({ prompt: undefined, error: expect.stringContaining("could not prepare the project folder: disk full") });
      return;
    }
    await waitFor(() => atFirstPrompt !== undefined, "first message");
    // The agent's first `room-cli files wait` must wait: with no status, a folder with files reads as nothing running.
    if (fault === "plain missing base" || fault === "detached missing base") expect(atFirstPrompt).toMatch(/^(copying|failed: )/);
    else expect(atFirstPrompt).toBe("copying");
    if (fault === "workspace late") {
      for (let i = 0; i < 400 && !(await marker())?.startsWith("failed"); i++) await new Promise(resolve => later(resolve, 25));
      // It fails at once, as main does, and nothing changes the branch or the marker after the deadline.
      await new Promise(resolve => later(resolve, 8_000));
      expect({ marker: await marker(), branch: checkout().branch }).toEqual({ marker: expect.stringMatching(/^failed: Cloudroom could not set up the thread's branch .*: Cloudroom request cancelled or timed out$/), branch: "main" });
      return;
    }
    await waitFor(() => atDone !== undefined, "ready or failed", 15_000);
    if (missingBase) {
      expect(atDone!.marker).toMatch(/^failed: .*base branch unpublished/);
      return;
    }
    if (fault === "index.lock" || fault === "terminated") expect(atDone).toMatchObject({ marker: expect.stringMatching(fault === "index.lock" ? /^failed: Cloudroom could not switch the folder to the thread's branch room\/.*, so it is still on main\. Git said: .*index\.lock/s : /^failed: .*Git said: exit code null$/), branch: "main" });
    // The child's parent has no folder, so its code (none) ends as failed, after the branch.
    // The agent's own branch keeps its commit; a child's code lands only on the thread's branch (#1377).
    else if (fault === "agent branch") expect({ ...atDone, log: git(folder, "log", "--format=%s", "feature") }).toEqual({ marker: kind === "child" ? expect.stringMatching(/^failed: The folder was already on the agent's own branch feature/) : "ready", branch: "feature", status: "", log: "Agent work\nBase" });
    else expect(atDone).toEqual({ marker: kind === "personal child" ? expect.stringMatching(/^failed: The source thread's code was not copied/) : "ready", branch: expect.stringMatching(/^room\//), status: "" });
    if (fault === "room base") {
      const { id } = await created.json() as { id: string };
      expect(atDone!.branch).toBe(`room/files-ready-${id.slice(-4)}`);
      expect(git(folder, "log", "-1", "--format=%s")).toBe("Other thread");
      expect(git(folder, "rev-parse", `${baseBranch}@{upstream}`)).toBe(git(folder, "rev-parse", "HEAD"));
    }
    if (kind === "child" && !fault) expect(git(folder, "log", "-1", "--format=%s")).toBe("Parent work");
    if (fault === "remote base") {
      git(join(root, "seed"), "commit", "-q", "--allow-empty", "-m", "Newer");
      git(join(root, "seed"), "push", "-q", origin, "main");
      git(folder, "fetch", "-q");
      expect(git(folder, "log", "-1", "--format=%s", "origin/main")).toBe("Newer");
    }
    if (fault?.startsWith("leftover")) {
      // A refused switch renames the old branch, as main's child landing does; a refreshed one keeps it.
      expect({ old: git(folder, "branch", "--list", leftover), branch: checkout().branch, head: git(folder, "log", "-1", "--format=%s"), env: await readFile(join(folder, ".env"), "utf8").catch(() => null) }).toEqual(fault === "leftover env"
        ? { old: "", branch: expect.not.stringMatching(/template-fixture/), head: "Parent work", env: "local\n" }
        : { old: expect.stringContaining(leftover), branch: expect.not.stringMatching(/template-fixture/), head: "Newer", env: null });
      // The base's remote-tracking branch moves with it, so the Diff panel shows none of main's newer commits as the thread's.
      if (fault !== "leftover env") expect(git(folder, "rev-list", "--count", "origin/main..HEAD")).toBe("0");
    }
    expect(await readdir(folder)).toContain("file19.txt");
  } finally {
    vi.restoreAllMocks();
    service.stop();
    coreServer.close(); websiteServer.close();
    await harness.cleanup();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

// #1370: an `.env`-only copy (no GitHub remote, too big to upload) writes no status, so the agent clones, and keeps its
// branch when the copy lands. Only the start reads the folder, even when its first read gets no answer.
it("never switches the agent's own clone when a new thread's late `.env`-only copy lands (#1370)", async () => {
  const root = await mkdtemp(join(tmpdir(), "cloudroom-env-only-"));
  const folder = join(root, "project"), origin = join(root, "origin.git"), mac = join(root, "mac");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=a@example.com", "-c", "user.name=A", ...args], { cwd, encoding: "utf8" }).trim();
  await mkdir(folder); await mkdir(mac);
  git(root, "init", "-q", "-b", "main", "seed"); await writeFile(join(root, "seed", ".gitignore"), ".env\n");
  git(join(root, "seed"), "add", "-A"); git(join(root, "seed"), "commit", "-q", "-m", "Base");
  git(root, "clone", "-q", "--bare", "seed", origin);
  await writeFile(join(mac, ".env"), "A=1\n");
  for (const big of ["a.bin", "b.bin"]) { await writeFile(join(mac, big), ""); await truncate(join(mac, big), 30 * 1024 * 1024); }
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id, path: mac });
  const service = cloudroom(harness.deps);
  let atFirstPrompt: string | null | undefined, unpacked = false, coreUrl = "", reads = 0;
  let cloned!: () => void; const agentCloned = new Promise<void>((resolve) => { cloned = resolve; });
  const coreServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.url?.startsWith("/v1/capabilities")) return json({ version: 1, repository: "/code", stop: true, resume: true, launch_settings: true, workspaces: true, direct_workspaces: true, root_workspace: true, command_guard: true, harnesses: [{ id: "codex", model: "test-model" }] });
    if (req.url?.includes("/stream?")) { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(); return; }
    if (req.url?.startsWith("/v1/workspaces/")) return json({ id: decodeURIComponent(req.url.split("/")[3]!), path: folder });
    if (req.url === "/v1/sessions/cr_one/workspace") return ++reads === 1 ? undefined : json({ path: folder, branch: null, head: spawnSync("git", ["rev-parse", "HEAD"], { cwd: folder }).status === 0 ? "head" : null });
    const input = await body(req);
    if (req.url?.split("?")[0] === "/v1/vm/run") {
      // The copy packs and sends its `.env` files only after the agent cloned, as in prod.
      if (String(input.command).includes("tar -xzf")) { await agentCloned; unpacked = true; }
      const result = spawnSync("/bin/bash", ["-c", String(input.command)], { cwd: input.cwd ?? root, input: Buffer.from(input.stdin ?? "", "hex") });
      return json({ code: result.status, stdout: result.stdout.toString("hex"), stderr: result.stderr.toString("hex"), truncated: false });
    }
    if (req.url === "/v1/sessions") return json({ session_id: "cr_one", receipt: { request_id: input.request_id, command: "start", input, state: "accepted" }, saving: {} }, 202);
    if (req.url?.startsWith("/v1/sessions/cr_one/prompts")) {
      atFirstPrompt ??= await readFile(`${folder}.cloudroom-files`, "utf8").catch(() => null);
      return json({ session_id: "cr_one", receipt: { request_id: input.request_id, command: "prompt", input, state: "accepted" }, saving: {} }, 202);
    }
    return json({}, 404);
  });
  const websiteServer = createServer(async (req, res) => {
    const json = (value: unknown) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    const input = await body(req);
    if (req.url === "/api/desktop/logins") return json({ claude: false, codex: false, pi: false, github: false });
    json({ thread: input.thread, state: "awake", generation: 1, issue: null, origin: coreUrl, token: "t".repeat(64), secrets: [] });
  });
  coreUrl = await listen(coreServer);
  const websiteUrl = await listen(websiteServer);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    const created = await harness.app.request("/api/v1/threads", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ executionTarget: "cloud", requestId: "env-only", title: "Env only", projectId: project.id, providerId: "codex", origin: "app", model: "test-model", reasoningLevel: "medium", environment: { type: "project-default" }, input: [{ type: "text", text: "test", mentions: [] }] }) });
    expect(created.status, await created.clone().text()).toBe(201);
    const { id } = (await created.json()) as { id: string };
    await waitFor(() => atFirstPrompt !== undefined, "first message", 20_000);
    git(root, "clone", "-q", origin, folder);
    cloned();
    await waitFor(() => unpacked && !copyRunning(id), "late copy", 20_000);
    expect({ marker: atFirstPrompt, reads, branch: git(folder, "symbolic-ref", "--short", "HEAD"), env: await readFile(join(folder, ".env"), "utf8") }).toEqual({ marker: null, reads: 2, branch: "main", env: "A=1\n" });
  } finally {
    service.stop();
    coreServer.close(); websiteServer.close();
    await harness.cleanup();
    await rm(root, { recursive: true, force: true });
  }
}, 40_000);

it.each([true, false])("clones the destination repo on a Cloud move (stale project label: %s, #6110)", async (stale) =>
  withTestHarness(async ({ app, deps, db, hub }) => {
    const from = createRemoteProject(db, hub, { name: "Old", gitRemoteUrl: "https://github.com/example/old" });
    const to = createRemoteProject(db, hub, { name: "New", gitRemoteUrl: "https://github.com/example/new" });
    const thread = createThread(db, hub, { projectId: from.id, providerId: "codex", executionTarget: "cloud", status: "idle" });
    db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: `sandbox:${thread.id}`, sessionId: "cr_old", startRequestId: "old", model: "test-model", reasoning: "medium" }).run();
    const service = cloudroom(deps), listed = stale ? from : to;
    const clones: string[] = [];
    const core = createServer(async (req, res) => {
      const input = await body(req);
      res.writeHead(req.url === "/v1/sessions" ? 202 : 200, { "Content-Type": "application/json" });
      const json = (value: unknown) => res.end(JSON.stringify(value));
      if (req.url?.startsWith("/v1/capabilities")) return json({ version: 1, repository: "/code/Old", stop: true, resume: true, launch_settings: true, direct_workspaces: true, cloud_threads: true, harnesses: [{ id: "codex", model: "test-model" }] });
      if (req.url === "/v1/sessions/cr_old") return json({ session: { session_id: "cr_old", harness: "codex", state: "idle", native_id: null, current_request: null, last_sequence: 0, queue: [], receipts: { start: { request_id: "old", command: "start", state: "completed", input: {}, workspace: { id: `bb_${from.id}`, path: "/code/Old" } } } } });
      if (req.url === "/v1/sessions") return json({ session_id: "cr_new", receipt: { request_id: input.request_id, command: "start", state: "accepted", input: {} }, saving: {}, pending: false });
      if (req.url === "/v1/sessions/cr_new/workspace") {
        // Core publishes the new session before the app's project label reaches the website.
        if (!clones.length) await service.sync.run();
        return json({ path: "/code/New", head: null, branch: null });
      }
      if (req.url === `/v1/workspaces/bb_${to.id}`) return json({ id: `bb_${to.id}`, path: "/code/New" });
      if (input.command?.includes("git clone")) clones.push(input.command);
      json({ code: 0, stdout: "", stderr: "", truncated: false });
    });
    try {
      const url = await listen(core);
      vi.spyOn(service.sandboxes, "connection").mockResolvedValue({ url, token: "x".repeat(40) });
      vi.spyOn(service.sandboxes, "account").mockResolvedValue({ website: url, userId: "test", token: "x".repeat(64) });
      vi.spyOn(service.sandboxes, "followsThreads").mockResolvedValue(true);
      vi.spyOn(service.sandboxes, "label").mockResolvedValue(true);
      const now = new Date().toISOString();
      const row = { thread: thread.id, session: "cr_new", project: listed.id, project_name: listed.name, repository: listed.gitRemoteUrl, title: null, state: "open" as const, sandbox: "awake", harness: "codex", model: "test-model", reasoning: "medium", parent: null, parent_state: null, loop: false, pinned_at: null, created_at: now, updated_at: now, woke_at: null };
      vi.spyOn(service.sandboxes, "threads").mockResolvedValue({ threads: [row], next: now, more: false, recheck_ms: 60000, recheck_offline_ms: 60000 });
      const moved = await app.request(`/api/v1/threads/${thread.id}/move`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ projectId: to.id }) });
      expect(moved.status, await moved.clone().text()).toBe(200);
      await waitFor(() => !copyRunning(thread.id), "project copy");
      expect(clones).toEqual([expect.stringContaining(`'${to.gitRemoteUrl}' '/code/New.cloudroom-clone'`)]);
    } finally { service.stop(); core.closeAllConnections(); core.close(); vi.restoreAllMocks(); }
  }));

it("keeps the moved project when sync runs while the project label is still in flight or lands mid-page (#6110)", () =>
  withTestHarness(async ({ app, deps, db, hub }) => {
    const from = createRemoteProject(db, hub, { name: "Old", gitRemoteUrl: "https://github.com/example/old" });
    const to = createRemoteProject(db, hub, { name: "New", gitRemoteUrl: "https://github.com/example/new" });
    const third = createRemoteProject(db, hub, { name: "Third", gitRemoteUrl: "https://github.com/example/third" });
    const thread = createThread(db, hub, { projectId: from.id, providerId: "codex", executionTarget: "cloud", status: "idle" });
    db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: `sandbox:${thread.id}`, sessionId: "cr_old", startRequestId: "old", model: "test-model", reasoning: "medium" }).run();
    const service = cloudroom(deps);
    const clones: string[] = [];
    let releaseLabel!: (value: boolean) => void;
    let labelStarted!: () => void;
    const labelInFlight = new Promise<void>((resolve) => { labelStarted = resolve; });
    const labelGate = new Promise<boolean>((resolve) => { releaseLabel = resolve; });
    let releasePage!: () => void;
    let pageStarted!: () => void;
    const pageInFlight = new Promise<void>((resolve) => { pageStarted = resolve; });
    const pageGate = new Promise<void>((resolve) => { releasePage = resolve; });
    const core = createServer(async (req, res) => {
      const input = await body(req);
      res.writeHead(req.url === "/v1/sessions" ? 202 : 200, { "Content-Type": "application/json" });
      const json = (value: unknown) => res.end(JSON.stringify(value));
      if (req.url?.startsWith("/v1/capabilities")) return json({ version: 1, repository: "/code/Old", stop: true, resume: true, launch_settings: true, direct_workspaces: true, cloud_threads: true, harnesses: [{ id: "codex", model: "test-model" }] });
      if (req.url === "/v1/sessions/cr_old") return json({ session: { session_id: "cr_old", harness: "codex", state: "idle", native_id: null, current_request: null, last_sequence: 0, queue: [], receipts: { start: { request_id: "old", command: "start", state: "completed", input: {}, workspace: { id: `bb_${from.id}`, path: "/code/Old" } } } } });
      if (req.url === "/v1/sessions") return json({ session_id: "cr_new", receipt: { request_id: input.request_id, command: "start", state: "accepted", input: {} }, saving: {}, pending: false });
      if (req.url === "/v1/sessions/cr_new/workspace") {
        // Sync runs once while the label is still in flight, then starts a second page that finishes after the label lands.
        if (!clones.length) {
          await labelInFlight;
          await service.sync.run();
        }
        return json({ path: "/code/New", head: null, branch: null });
      }
      if (req.url === `/v1/workspaces/bb_${to.id}`) return json({ id: `bb_${to.id}`, path: "/code/New" });
      if (input.command?.includes("git clone")) clones.push(input.command);
      json({ code: 0, stdout: "", stderr: "", truncated: false });
    });
    try {
      const url = await listen(core);
      vi.spyOn(service.sandboxes, "connection").mockResolvedValue({ url, token: "x".repeat(40) });
      vi.spyOn(service.sandboxes, "account").mockResolvedValue({ website: url, userId: "test", token: "x".repeat(64) });
      vi.spyOn(service.sandboxes, "followsThreads").mockResolvedValue(true);
      vi.spyOn(service.sandboxes, "label").mockImplementation(() => { labelStarted(); return labelGate; });
      const now = new Date().toISOString();
      const rowFor = (project: typeof from) => ({ thread: thread.id, session: "cr_new", project: project.id, project_name: project.name, repository: project.gitRemoteUrl, title: null, state: "open" as const, sandbox: "awake", harness: "codex", model: "test-model", reasoning: "medium", parent: null, parent_state: null, loop: false, pinned_at: null, created_at: now, updated_at: now, woke_at: null });
      let calls = 0;
      vi.spyOn(service.sandboxes, "threads").mockImplementation(async () => {
        calls += 1;
        if (calls === 2) { pageStarted(); await pageGate; }
        return { threads: [rowFor(calls === 3 ? third : from)], next: now, more: false, recheck_ms: 60000, recheck_offline_ms: 60000 };
      });
      const moved = await app.request(`/api/v1/threads/${thread.id}/move`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ projectId: to.id }) });
      expect(moved.status, await moved.clone().text()).toBe(200);
      expect((await moved.json() as { thread: { projectId: string } }).thread.projectId).toBe(to.id);
      expect(getThread(db, thread.id)?.projectId).toBe(to.id);
      await waitFor(() => !copyRunning(thread.id), "project copy");
      expect(clones).toEqual([expect.stringContaining(`'${to.gitRemoteUrl}' '/code/New.cloudroom-clone'`)]);
      // Start a stale page before the label finishes, then finish the label before the page returns.
      const midPageSync = service.sync.run();
      await pageInFlight;
      releaseLabel(true);
      await new Promise((resolve) => setTimeout(resolve, 10));
      releasePage();
      await midPageSync;
      expect(getThread(db, thread.id)?.projectId).toBe(to.id);
      // A subsequent sync after the label landed applies a later remote project move.
      await service.sync.run();
      expect(getThread(db, thread.id)?.projectId).toBe(third.id);
    } finally { releaseLabel(true); releasePage(); service.stop(); core.closeAllConnections(); core.close(); vi.restoreAllMocks(); }
  }));

// A move into a folder getting only `.env` files: only a checkout there before the copy gets the branch (#1370).
it.each([[null, [".env copy"]], ["head", [".env copy", "branch"]], ["fails", [".env copy"]]] as const)("sets a moved thread's branch only on a checkout there before its `.env`-only copy (#1370, head: %s)", async (head, expected) => {
  const mac = await mkdtemp(join(tmpdir(), "cloudroom-move-env-"));
  await writeFile(join(mac, ".env"), "A=1\n");
  for (const big of ["a.bin", "b.bin"]) { await writeFile(join(mac, big), ""); await truncate(join(mac, big), 30 * 1024 * 1024); }
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id, path: mac });
  const thread = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" });
  harness.deps.db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: `sandbox:${thread.id}`, sessionId: "cr_one", startRequestId: "one", model: "test-model", reasoning: "medium" }).run();
  const service = cloudroom(harness.deps) as unknown as { rt: { client: () => Promise<unknown> }; lifecycle: { moveProject: (...args: unknown[]) => Promise<unknown>; restartSession: () => Promise<boolean> }; transfers: { copyInto: (client: unknown, job: { clone: boolean }, done?: () => void) => void; ensureBranch: () => Promise<null> } };
  const client = { sessionWorkspace: async () => { if (head === "fails") throw new Error("lost"); return { path: "/code/new", head }; }, workspace: async (id: string) => ({ id, path: "/code/new" }), runOnVm: async () => ({ code: 0, stdout: "", stderr: "", truncated: false }) };
  const order: string[] = [];
  vi.spyOn(service.rt, "client").mockResolvedValue(client);
  vi.spyOn(service.lifecycle, "restartSession").mockResolvedValue(false);
  vi.spyOn(service.transfers, "copyInto").mockImplementation((_, job, done) => void order.push(`${job.clone ? "clone" : ".env"} copy${done ? ", then branch" : ""}`));
  vi.spyOn(service.transfers, "ensureBranch").mockImplementation(async () => (order.push("branch"), null));
  // The old project's copy was still being planned, so its "Preparing files" notice goes.
  saveProjectCopyProgress(harness.deps.db, thread.id, { phase: "uploading", completed: 0, total: 0, planning: true });
  try {
    await service.lifecycle.moveProject(thread, project.id, async () => () => {});
    expect(order).toEqual(expected);
    expect(projectCopyProgress(harness.deps.db, thread.id)).toEqual({ phase: "complete", completed: 0, total: 0 });
  } finally {
    vi.restoreAllMocks();
    await harness.cleanup();
    await rm(mac, { recursive: true, force: true });
  }
});

it("tells the user to remove forced API login when Codex refuses ChatGPT sign-in", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-forced-api-"));
  const path = process.env.PATH, codexHome = process.env.CODEX_HOME;
  try {
    // Same output and exit code as the real `codex login` with `forced_login_method = "api"`.
    await writeFile(join(dir, "codex"), "#!/bin/sh\necho 'ChatGPT login is disabled. Use API key login instead.' >&2\nexit 1\n", { mode: 0o755 });
    process.env.PATH = `${dir}:${path}`;
    process.env.CODEX_HOME = dir;
    const { macCodexLogin, startMacCodexLogin } = await import("../../src/services/cloudroom/sandboxes.js");
    // Codex is found, so the install deps go unused.
    const run = startMacCodexLogin({} as never);
    await waitFor(() => run.done, "codex login exit");
    expect(run.error).toContain('Remove `forced_login_method = "api"`');
    expect(run.error).toContain(join(dir, "config.toml"));
    macCodexLogin();
  } finally {
    process.env.PATH = path;
    if (codexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = codexHome;
    await rm(dir, { recursive: true, force: true });
  }
});

it.runIf(process.platform !== "win32")("says why a Codex sign-in kept in the Keychain never connects, and Cancel during that check wins (#114)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-keychain-"));
  const path = process.env.PATH, codexHome = process.env.CODEX_HOME;
  try {
    // `codex login` with the login in the Keychain exits 0 and writes no auth.json.
    await writeFile(join(dir, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(join(dir, "config.toml"), 'model = "o3"\ncli_auth_credentials_store = "auto"\n');
    process.env.PATH = `${dir}:${path}`;
    process.env.CODEX_HOME = dir;
    const { cancelMacCodexLogin, macCodexLogin, startMacCodexLogin } = await import("../../src/services/cloudroom/sandboxes.js");
    const hint = expect.stringContaining(`Set \`cli_auth_credentials_store = "file"\` in ${join(dir, "config.toml")}`);
    const cancelled = startMacCodexLogin({} as never);
    // Cancel lands while the check reads config.toml, and the user clicks Connect again.
    let next: ReturnType<typeof startMacCodexLogin> | undefined;
    cancelled.child!.once("exit", () => { cancelMacCodexLogin(); next = startMacCodexLogin({} as never); });
    await waitFor(() => next?.done === true, "codex login exit");
    expect(cancelled).toMatchObject({ stopReason: "cancelled", error: null });
    expect(next).toMatchObject({ errorCode: "login_failed", error: hint });
    expect(macCodexLogin()).toBe(next);
  } finally {
    const { cancelMacCodexLogin } = await import("../../src/services/cloudroom/sandboxes.js");
    cancelMacCodexLogin();
    process.env.PATH = path;
    if (codexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = codexHome;
    await rm(dir, { recursive: true, force: true });
  }
});

it.runIf(process.platform !== "win32")("reads a sign-in link split across chunks, and Cancel stops Codex with no error (#3061)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-cancel-"));
  const path = process.env.PATH, codexHome = process.env.CODEX_HOME;
  let cancel: (() => void) | undefined;
  try {
    // The link arrives in two writes, in color, then Codex waits for the browser.
    await writeFile(join(dir, "codex"), "#!/bin/sh\nprintf '\\033[94mhttps://auth.openai.com/oauth/authorize?a=1'\nsleep 0.3\nprintf '&b=2\\033[0m\\n'\nsleep 30\n", { mode: 0o755 });
    process.env.PATH = `${dir}:${path}`;
    process.env.CODEX_HOME = dir;
    const { cancelMacCodexLogin, codexLoginFailure, macCodexLogin, startMacCodexLogin } = await import("../../src/services/cloudroom/sandboxes.js");
    cancel = cancelMacCodexLogin;
    const run = startMacCodexLogin({} as never);
    await waitFor(() => run.url !== null, "sign-in link");
    expect(run.url).toBe("https://auth.openai.com/oauth/authorize?a=1&b=2");
    expect(macCodexLogin()).toBe(run);
    cancelMacCodexLogin();
    expect(macCodexLogin()).toBeNull();
    expect(run).toMatchObject({ done: true, stopReason: "cancelled", error: null });
    expect(codexLoginFailure("Login cancelled\n")).toContain("cancelled in your browser");
    expect(codexLoginFailure("anything", "timed_out")).toContain("timed out");
  } finally {
    cancel?.();
    process.env.PATH = path;
    if (codexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = codexHome;
    await rm(dir, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "linux")("copies a Linux Cursor login kept in the OS secret store, not only in auth.json (#3304)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cursor-secret-store-"));
  try {
    // What newer Cursor CLIs leave on a Linux desktop: a marker in auth.json, and the login in the Secret Service (fake tokens).
    await mkdir(join(dir, "cursor"));
    await writeFile(join(dir, "secret-tool"), `#!/bin/sh\n[ "$*" = "search --all service cursor-credentials account cursor-user" ] && cat "${dir}/out"\n`, { mode: 0o755 });
    for (const [name, value] of [["PATH", `${dir}:${process.env.PATH}`], ["XDG_CONFIG_HOME", dir]]) vi.stubEnv(name, value);
    const { macCursorLogin } = await import("../../src/services/cloudroom/sandboxes.js");
    const item = (secret: string) => `[/1]\nlabel = Cursor\n${secret ? `secret = ${secret}\n` : ""}`, one = item('{"accessToken":"fake-a","refreshToken":"fake-r"}');
    const copy = async (auth: string, out: string) => { await writeFile(join(dir, "cursor", "auth.json"), auth); await writeFile(join(dir, "out"), out); return JSON.parse(await macCursorLogin() ?? "null"); };
    expect(await copy('{"storedIn":"os-secret-store"}', one)).toEqual({ accessToken: "fake-a", refreshToken: "fake-r" });
    // A file with any sign-in field, or signed out, is the CLI's own answer; malformed, locked, or several items read as none.
    for (const auth of ['{"storedIn":"os-secret-store","accessToken":null}', '{"storedIn":"os-secret-store","refreshToken":"x"}', '{"storedIn":"os-secret-store","signedOut":true}'])
      expect(await copy(auth, one)).toBeNull();
    for (const out of [item("{not json"), item(""), one + one]) expect(await copy('{"storedIn":"os-secret-store"}', out)).toBeNull();
  } finally { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); }
});

it("sleeping cloud threads share one awake-list check per app, and a thread woken elsewhere connects without a wake", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const service = cloudroom(harness.deps);
  const website: string[] = [];
  const streams: string[] = [];
  const macReports: unknown[] = [];
  const awake: string[] = [];
  let awakeFails = false, refuseMac = false;
  let coreUrl = "";
  const coreServer = createServer(async (req, res) => {
    if (req.url?.includes("/stream?")) { streams.push(req.url); res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(); return; }
    if (req.url === "/v1/mac/helper") { macReports.push(await body(req)); res.writeHead(refuseMac ? 409 : 202, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ accepted: true, check: true })); }
    res.writeHead(404, { "Content-Type": "application/json" }); res.end("{}");
  });
  const websiteServer = createServer(async (req, res) => {
    const input = await body(req);
    website.push(input.action ?? input.name);
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url === "/api/desktop/logins") return res.end(JSON.stringify({ claude: false, codex: false, pi: false, github: false }));
    if (input.action === "awake" && awakeFails) { res.statusCode = 503; return res.end(JSON.stringify({ error: "The website is down." })); }
    if (input.action === "awake") return res.end(JSON.stringify({ sandboxes: awake.map(thread => ({ thread, origin: coreUrl, token: "t".repeat(64) })), recheck_ms: 1_000 }));
    res.end(JSON.stringify({ thread: input.thread, state: "asleep", generation: 1, issue: null }));
  });
  coreUrl = await listen(coreServer);
  const websiteUrl = await listen(websiteServer);
  const count = (action: string) => website.filter(call => call === action).length;
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    const threads = Array.from({ length: 5 }, () => createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" }));
    harness.deps.db.insert(cloudroomThreads).values(threads.map((thread, i) => ({ threadId: thread.id, coreUrl: `sandbox:${thread.id}`, sessionId: `cr_${i}`, startRequestId: `start_${i}`, model: "test-model", reasoning: "medium" }))).run();

    const started = Date.now();
    await new Promise(resolve => setTimeout(resolve, 3_200));
    expect(count("register")).toBe(0);
    expect(count("awake")).toBeGreaterThan(0);
    expect(count("awake")).toBeLessThanOrEqual(Math.ceil((Date.now() - started) / 1_000) + 1);
    expect(streams).toEqual([]);

    awake.push(threads[0]!.id);
    await waitFor(() => streams.some(url => url.includes("cr_0")), "stream for the thread woken elsewhere");
    expect(streams.every(url => url.includes("cr_0"))).toBe(true);
    expect(count("wake")).toBe(0);
    expect(count("register")).toBe(0);

    // Cloudroom Dev's helper never pairs with a thread it didn't wake, so Dev doesn't tell that sandbox its Mac access is
    // on: agents there kept hearing "asked the Mac to reconnect" from a Mac that never would (#2927).
    const { dataDir } = harness.deps.config;
    await mkdir(join(dataDir, "cloudroom-preview"), { recursive: true });
    await writeFile(join(dataDir, "cloudroom-mac-access.json"), JSON.stringify({ level: "full" }));
    const macReport = async () => {
      const previews = (service as unknown as { statusPreviews: { macReportDue: number; reportMacAccess: () => Promise<void> } }).statusPreviews;
      previews.macReportDue = 0;
      await previews.reportMacAccess();
      await new Promise(resolve => setTimeout(resolve, 300));
    };
    await macReport();
    expect(macReports).toEqual([]);
    await writeFile(join(dataDir, "cloudroom-preview", "own-threads"), `${threads[0]!.id}\n`);
    await macReport();
    expect(macReports).toEqual([{ access: "full", problem: null }]);
    // A restart that fails after the helper connected says so, never "asked the Mac to reconnect", though the stopped
    // helper's last status is still fresh; never Settings' own text. A refused report (409) lets the next one through (#3281).
    const status = join(dataDir, "cloudroom-preview", "status.json"), beat = new Date(Date.now() - 10_000);
    await writeFile(status, JSON.stringify({ state: "connected", checkedAt: beat.getTime() }));
    await utimes(status, beat, beat);
    Object.assign((service as unknown as { statusPreviews: object }).statusPreviews, { previewIssue: `could not start: ${dataDir}`, previewFailedAt: Date.now() });
    refuseMac = true;
    await macReport();
    refuseMac = false;
    expect(macReports.at(-1)).toEqual({ access: "full", problem: HELPER_NOT_STARTED });
    await writeFile(join(dataDir, "cloudroom-mac-access.json"), JSON.stringify({ level: "off" }));
    await macReport();
    expect(macReports.at(-1)).toEqual({ access: "off", problem: null });
    await writeFile(join(dataDir, "cloudroom-mac-access.json"), JSON.stringify({ level: "full" }));

    // A failed check is a connection problem, not proof of sleep: a running thread keeps its status.
    saveStatus(harness.deps.db, threads[1]!.id, "active");
    awakeFails = true;
    const failedFrom = count("awake");
    await new Promise(resolve => setTimeout(resolve, 2_500));
    expect(getThread(harness.deps.db, threads[1]!.id)?.status).toBe("active");
    expect(count("awake") - failedFrom).toBeGreaterThan(0);
    expect(count("awake") - failedFrom).toBeLessThanOrEqual(3);
    expect(count("register")).toBe(0);

    const deliveries = vi.spyOn((service as unknown as { delivery: { deliverPending: (id: string) => Promise<void> } }).delivery, "deliverPending");
    const failing = count("awake");
    await waitFor(() => count("awake") > failing, "another failed awake check");
    await new Promise(resolve => setTimeout(resolve, 1_600));
    // Active threads keep rechecking on a failed awake check, while idle unwatched sleeping threads do not storm retries.
    expect(deliveries.mock.calls.some(([id]) => id === threads[1]!.id)).toBe(true);
    expect(deliveries.mock.calls.some(([id]) => id === threads[2]!.id)).toBe(false);
  } finally {
    service.stop();
    coreServer.close(); websiteServer.close();
  }
}, 20_000);

it("a sleeping thread costs no delivery work until it wakes, opening it connects without waiting for the awake list, and a refused wake keeps its reason", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const service = cloudroom(harness.deps);
  const streams: import("node:http").ServerResponse[] = [];
  const cursors: number[] = [];
  let coreUrl = "";
  const coreServer = createServer((req, res) => {
    if (req.url === "/v1/sessions/cr_0") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ session: { session_id: "cr_0", harness: "codex", state: "idle", native_id: null, current_request: null, last_sequence: 0, queue: [], receipts: {} } }));
    }
    if (req.url?.includes("/stream?")) {
      cursors.push(Number(new URL(req.url, "http://localhost").searchParams.get("after")));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": connected\n\n");
      streams.push(res);
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" }); res.end("{}");
  });
  const limit = "You used the Free plan's 25 hours. Upgrade at cloudroom.dev/billing, or wait.";
  let refused = "";
  const exits: unknown[] = [];
  const websiteServer = createServer(async (req, res) => {
    const input = await body(req);
    if (input.action === "wake" && input.thread === refused) exits.push(input.trigger);
    res.writeHead(input.action === "wake" && input.thread === refused ? 429 : 200, { "Content-Type": "application/json" });
    if (req.url === "/api/desktop/logins") return res.end(JSON.stringify({ claude: false, codex: false, pi: false, github: false }));
    if (input.action === "awake") return res.end(JSON.stringify({ sandboxes: [], recheck_ms: 60_000 }));
    if (input.action === "wake" && input.thread === refused) return res.end(JSON.stringify({ error: limit, code: "cloud_usage_limit" }));
    if (input.action === "wake") return res.end(JSON.stringify({ thread: input.thread, state: "awake", generation: 1, issue: null, origin: coreUrl, token: "t".repeat(64) }));
    res.end(JSON.stringify({ thread: input.thread, state: "asleep", generation: 1, issue: null }));
  });
  coreUrl = await listen(coreServer);
  const websiteUrl = await listen(websiteServer);
  const cursor = (threadId: string) => harness.deps.db.select().from(cloudroomThreads).all().find(row => row.threadId === threadId)?.cursor;
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    const threads = Array.from({ length: 3 }, () => createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" }));
    harness.deps.db.insert(cloudroomThreads).values(threads.map((thread, i) => ({ threadId: thread.id, coreUrl: `sandbox:${thread.id}`, sessionId: `cr_${i}`, startRequestId: `start_${i}`, model: "test-model", reasoning: "medium" }))).run();
    const deliveries = vi.spyOn((service as unknown as { delivery: { deliverPending: (id: string) => Promise<void> } }).delivery, "deliverPending");

    await new Promise(resolve => setTimeout(resolve, 4_000));
    expect(deliveries.mock.calls).toEqual([]);
    expect(streams).toEqual([]);

    await service.wakeAhead(threads[0]!.id, "thread_view");
    await waitFor(() => streams.length === 1, "stream for the thread opened here");
    streams[0]!.write(`id: 1\nevent: record\ndata: ${JSON.stringify({ sequence: 1, session_id: "cr_0", kind: "state", data: { state: "idle" } })}\n\n`);
    await waitFor(() => cursor(threads[0]!.id) === 1, "the stream's record to be saved");
    const settled = deliveries.mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, 3_200));
    expect(deliveries.mock.calls.length).toBe(settled);
    expect(streams).toHaveLength(1);

    streams[0]!.destroy();
    await waitFor(() => streams.length === 2, "the dropped stream to reconnect");
    expect(cursors).toEqual([0, 1]);

    refused = threads[2]!.id;
    for (let i = 0; i < 2; i++) {
      const run = await harness.app.request("/api/v1/cloudroom/vm/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ command: "true", threadId: refused }) });
      expect([run.status, (await run.json()).message]).toEqual([429, limit]);
    }
    // Work leaving Cloud skips the backoff and asks as an exit, so the website can let it past the limit.
    const asked = exits.length;
    await expect(service.threadClient(refused, true, "teleport_local")).rejects.toThrow(limit);
    expect(exits.slice(asked)).toEqual(["teleport_local"]);
  } finally {
    service.stop();
    coreServer.closeAllConnections(); coreServer.close(); websiteServer.close();
  }
}, 25_000);

// A finished child's woken agent writes only token counts and notices: it stops being woken. Any other record of a
// turn still running (an item, or Codex tool progress saved as a native event) keeps it caught up, as on main.
it.each([{ output: "" }, { output: "item_completed" }, { output: "native_event" }])("a Cloud child shown busy here is caught up while its agent writes output: $output (#4219)", async ({ output }) => {
  const harness = await createTestAppHarness();
  const { project } = seedProjectWithSource(harness.deps, { hostId: seedHostSession(harness.deps).host.id });
  // Resolves once the catch-up has used its 5 tries and stops waking the child.
  let gaveUp = () => {};
  const stopped = new Promise<void>((resolve) => { gaveUp = resolve; });
  const catchUp = CloudChildren.prototype.catchUpForParent;
  const spy = vi.spyOn(CloudChildren.prototype, "catchUpForParent").mockImplementation(function (this: CloudChildren, saved) {
    const woken = catchUp.call(this, saved);
    if (!woken && (this as unknown as { rt: { state: (id: string) => { catchUpTries: number } } }).rt.state(saved.threadId).catchUpTries >= 5) gaveUp();
    return woken;
  });
  const service = cloudroom(harness.deps);
  let asleep = true, sequence = 5, coreUrl = "";
  const wakes: unknown[] = [], streams: import("node:http").ServerResponse[] = [];
  const coreServer = createServer((req, res) => {
    // Asleep, or Core's session can't be read: only the stream answers.
    if (asleep || !req.url?.includes("/stream?")) return req.socket.destroy();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    // Each wake writes token counts and a Codex skills notice, never a turn: these used to reset the 5 tries.
    const record = (kind: string, data: unknown) => `id: ${++sequence}\nevent: record\ndata: ${JSON.stringify({ sequence, session_id: "cr_c", kind, data })}\n\n`;
    res.write(`: connected\n\n${record("usage", {})}${record("native_event", { method: "skills/changed", params: {} })}`);
    if (output) res.write(record(output, output === "native_event" ? { method: "item/mcpToolCall/progress", params: {} } : { harness: "claude-code", request_id: "t1", item_id: `m${sequence}`, item_type: "text", text: "Working" }));
    streams.push(res);
  });
  const websiteServer = createServer(async (req, res) => {
    const input = await body(req);
    res.writeHead(200, { "Content-Type": "application/json" });
    if (input.action !== "wake") return res.end(JSON.stringify(input.action === "awake" ? { sandboxes: [], recheck_ms: 60_000 } : { claude: false, codex: false, pi: false, github: false }));
    wakes.push(input.trigger);
    asleep = false;
    // Its agent has nothing to do, so the sandbox drains and sleeps again.
    setTimeout(() => { asleep = true; for (const open of streams.splice(0)) open.destroy(); }, 1_000);
    res.end(JSON.stringify({ thread: input.thread, state: "awake", generation: wakes.length, issue: null, origin: coreUrl, token: "t".repeat(64) }));
  });
  coreUrl = await listen(coreServer);
  try {
    const parent = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "local", projectId: project.id, providerId: "codex", status: "idle" });
    const child = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "claude-code", status: "active", parentThreadId: parent.id });
    harness.deps.db.insert(cloudroomThreads).values({ threadId: child.id, coreUrl: `sandbox:${child.id}`, sessionId: "cr_c", startRequestId: "start_c", nativeId: "native", model: "test-model", reasoning: "medium", cursor: 3 }).run();
    // Its turn started before this computer slept.
    for (const [sequence, kind, data] of [[4, "receipt", { request_id: "t1", command: "prompt", state: "accepted", input: { text: "go" } }], [5, "state", { state: "starting_turn", request_id: "t1" }]] as const) {
      projectRecord(harness.deps.db, child.id, { sequence, timestamp_ms: Date.now(), session_id: "cr_c", kind, data });
    }
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, await listen(websiteServer), "a".repeat(64));
    await waitFor(() => wakes.length > 0, "the first catch-up wake", 10_000);
    // Without the cap it wakes about every 3 seconds here, without end.
    if (output) await waitFor(() => wakes.length > 5, "a sixth catch-up wake", 30_000);
    else await stopped;
    expect(wakes.length > 5).toBe(Boolean(output));
  } finally {
    spy.mockRestore();
    service.stop();
    coreServer.closeAllConnections(); coreServer.close(); websiteServer.close();
  }
}, 40_000);

it("a thread cut off mid-turn is archived when the website archived its sandbox, as after its agent archived it while this computer slept", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const service = cloudroom(harness.deps);
  const lookups: string[] = [];
  let archived = "";
  const websiteServer = createServer(async (req, res) => {
    const input = await body(req);
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url === "/api/desktop/logins") return res.end(JSON.stringify({ claude: false, codex: false, pi: false, github: false }));
    if (input.action === "awake") return res.end(JSON.stringify({ sandboxes: [], recheck_ms: 60_000 }));
    if (input.action === "lookup") lookups.push(input.thread);
    res.end(JSON.stringify({ thread: input.thread, state: input.thread === archived ? "archived" : "asleep", generation: 1, issue: null }));
  });
  const websiteUrl = await listen(websiteServer);
  try {
    // Three turns were running when this computer went to sleep. All three sandboxes are gone when it wakes.
    const [done, slept, old, idle] = ["active", "active", "active", "idle"].map(status => createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: status as "active" | "idle" }));
    archived = done!.id;
    harness.deps.db.insert(cloudroomThreads).values([done!, slept!, old!, idle!].map((thread, i) => ({ threadId: thread.id, coreUrl: `sandbox:${thread.id}`, sessionId: `cr_${i}`, startRequestId: `start_${i}`, model: "test-model", reasoning: "medium" }))).run();
    harness.deps.db.update(threads).set({ updatedAt: Date.now() - 7 * 86_400_000 }).where(eq(threads.id, old!.id)).run();
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));

    // The one whose sandbox the website archived is archived here too. The one that only sleeps stays, idle.
    await waitFor(() => Boolean(getThread(harness.deps.db, done!.id)?.archivedAt), "the finished thread to be archived");
    await waitFor(() => getThread(harness.deps.db, slept!.id)?.status === "idle" && getThread(harness.deps.db, old!.id)?.status === "idle", "the others to go idle");
    expect(getThread(harness.deps.db, slept!.id)?.archivedAt).toBeNull();
    // Last heard from a week ago, its sandbox may be archived as an old run: it stays, and nothing is asked.
    // A thread that was idle already costs no lookup either.
    await new Promise(resolve => setTimeout(resolve, 3_200));
    expect(lookups.sort()).toEqual([done!.id, slept!.id].sort());
    expect([old!, idle!].map(thread => getThread(harness.deps.db, thread.id)?.archivedAt)).toEqual([null, null]);
  } finally {
    service.stop();
    websiteServer.close();
  }
}, 20_000);

it("Stop clears an active thread when its VPS container is missing, but not when the VPS is offline (#5595)", async () => {
  const harness = await createTestAppHarness();
  const { db, hub } = harness.deps;
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const thread = createThread(db, hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "active" });
  db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: `sandbox:${thread.id}`, sessionId: "cr_one", startRequestId: "start", turnId: "pending", model: "test-model", reasoning: "medium" }).run();
  db.insert(cloudroomCommands).values({ id: "pending", threadId: thread.id, command: "prompt", input: JSON.stringify({ text: "Continue" }), createdAt: Date.now() }).run();
  const connection = vi.spyOn(cloudroom(harness.deps).sandboxes, "connection");
  const stop = () => harness.app.request(`/api/v1/threads/${thread.id}/stop?endProcesses=true`, { method: "POST" });
  const state = () => [getThread(db, thread.id)?.status, binding(db, thread.id)?.queuePaused, command(db, "pending")?.state];
  try {
    connection.mockRejectedValue(new CloudroomError("Offline", 422, "vps_offline"));
    expect((await stop()).status).toBe(503);
    expect(state()).toEqual(["active", false, "sending"]);
    connection.mockRejectedValue(new CloudroomError("Container missing", null, "vps_missing"));
    expect((await stop()).status).toBe(200);
    expect(state()).toEqual(["idle", true, "cancelled"]);
  } finally { connection.mockRestore(); await harness.cleanup(); }
});

it("a message to a stopped thread is saved first, then resumes it once its restoring sandbox wakes (#534)", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const service = cloudroom(harness.deps);
  const core: string[] = [];
  let restoring = true;
  let wakes = 0;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let coreUrl = "";
  const coreServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    core.push(req.url!);
    if (req.url?.includes("/stream?")) { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(); return; }
    // Live Core is newer than the app's saved capabilities: it has a fast tier and queue reordering.
    if (req.url?.startsWith("/v1/capabilities")) return json({ version: 1, repository: "/code", stop: true, resume: true, launch_settings: true, workspaces: true, direct_workspaces: true, queue_reorder: true, harnesses: [{ id: "codex", model: "test-model", service_tier: true }] });
    const input = await body(req);
    const command = req.url?.match(/^\/v1\/sessions\/cr_0\/(prompts|resume|reorder)/)?.[1];
    if (command) return json({ session_id: "cr_0", receipt: { request_id: input.request_id, command: command === "prompts" ? "prompt" : command, input, state: "accepted" }, saving: {} }, 202);
    return json({}, 404);
  });
  const websiteServer = createServer(async (req, res) => {
    const input = await body(req);
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.url === "/api/desktop/logins") return json({ claude: false, codex: false, pi: false, github: false });
    if (input.action === "awake") return json({ sandboxes: [], recheck_ms: 60_000 });
    // Wakes find the big saved copy still restoring until the test says it's done. The first answer waits for the test.
    if (input.action === "wake" && wakes++ === 0) await held;
    if (input.action === "wake" && restoring) return json({ error: "This thread is still coming back from its saved copy. It continues on its own.", code: "sandbox_restoring" }, 429);
    if (input.action === "wake") return json({ thread: input.thread, state: "awake", generation: 1, issue: null, origin: coreUrl, token: "t".repeat(64) });
    json({ thread: input.thread, state: "asleep", generation: 1, issue: null });
  });
  coreUrl = await listen(coreServer);
  const websiteUrl = await listen(websiteServer);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    const thread = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" });
    harness.deps.db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: `sandbox:${thread.id}`, sessionId: "cr_0", startRequestId: "start_0", model: "test-model", reasoning: "medium", queuePaused: true }).run();
    const send = (requestId: string, serviceTier?: "fast") => harness.app.request(`/api/v1/threads/${thread.id}/send`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId, mode: "auto", serviceTier, input: [{ type: "text", text: "Continue", mentions: [] }] }) });
    const sentTo = () => core.filter(path => /\/(prompts|resume|reorder)/.test(path)).map(path => path.split("/").at(-1)!.split("?")[0]);

    // Without saved capabilities the app must ask the sandbox first. Two attempts wait on its slow wake: a first try and a
    // new message.
    const asked = vi.spyOn((service as unknown as { rt: { liveCapabilities: () => Promise<unknown> } }).rt, "liveCapabilities");
    const slow = send("after-stop"), other = send("no-capabilities");
    await waitFor(() => asked.mock.calls.length === 2 && wakes === 1, "both attempts asking the sandbox");
    // Meanwhile a retry of the first, with saved capabilities, saves the message at once.
    await writeFile(join(harness.deps.config.dataDir, "cloudroom-capability-cache.json"), JSON.stringify({ version: 1, repository: "/code", stop: true, resume: true, launch_settings: true, workspaces: true, direct_workspaces: true, harnesses: [{ id: "codex", model: "test-model" }] }));
    const sent = await send("after-stop");
    expect(sent.status, await sent.clone().text()).toBeLessThan(300);
    // The wake is refused: the slow first try says its message is saved, and only the new message says it was not sent.
    release();
    const [first, second] = await Promise.all([slow, other]);
    expect([first.status, (await first.json()).message]).toEqual([503, "This thread is still coming back from its saved copy. It continues on its own. This message is already saved (sending). Retry with the same request ID; don't send it as a new message."]);
    expect([second.status, (await second.json()).message]).toEqual([503, "This thread is still coming back from its saved copy. It continues on its own. Your message was not sent. Send it again in a moment."]);
    expect(core).toEqual([]);
    restoring = false;
    for (let i = 0; i < 60 && !core.some(path => path.startsWith("/v1/sessions/cr_0/resume")); i++) await new Promise(resolve => setTimeout(resolve, 250));
    expect(sentTo()).toEqual(["prompts", "resume"]);

    // The stale saved capabilities reject the fast tier, so the app asks live Core, and uses its answer for the queue too:
    // the new message jumps the prompt still waiting in the paused queue.
    expect((await send("fast", "fast")).status).toBeLessThan(300);
    await waitFor(() => sentTo().length === 5, "fast prompt, reorder and resume");
    expect(sentTo().slice(2)).toEqual(["prompts", "reorder", "resume"]);

    // A retry of that saved message, while the sandbox restores again, must not tell the user to send it as new.
    restoring = true;
    service.sandboxes.forget(thread.id);
    const retried = await send("fast", "fast");
    expect([retried.status, (await retried.json()).message]).toEqual([503, "This thread is still coming back from its saved copy. It continues on its own. This message is already saved (accepted). Retry with the same request ID; don't send it as a new message."]);
  } finally {
    service.stop();
    coreServer.close(); websiteServer.close();
  }
}, 20_000);

it("a saved message that meets a sandbox already gone (404) wakes it again instead of failing (#534)", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const service = cloudroom(harness.deps);
  const core: string[] = [];
  let gone = true;
  let wakes = 0;
  let coreUrl = "";
  const coreServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.url?.includes("/stream?")) { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(); return; }
    const input = await body(req);
    // An unarchive right after an archive: the first wakes get the old box's address, which is gone by the time the prompt lands (twice: #1076).
    if (gone) return json({ error: "preview not found" }, 404);
    core.push(req.url!);
    const command = req.url?.match(/^\/v1\/sessions\/cr_0\/(prompts|resume)/)?.[1];
    if (command) return json({ session_id: "cr_0", receipt: { request_id: input.request_id, command: command === "prompts" ? "prompt" : command, input, state: "accepted" }, saving: {} }, 202);
    return json({}, 404);
  });
  const websiteServer = createServer(async (req, res) => {
    const input = await body(req);
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.url === "/api/desktop/logins") return json({ claude: false, codex: false, pi: false, github: false });
    if (input.action === "awake") return json({ sandboxes: [], recheck_ms: 60_000 });
    if (input.action === "wake") {
      if (++wakes > 2) gone = false;
      return json({ thread: input.thread, state: "awake", generation: wakes, issue: null, origin: coreUrl, token: "t".repeat(64) });
    }
    json({ thread: input.thread, state: "asleep", generation: 1, issue: null });
  });
  coreUrl = await listen(coreServer);
  const websiteUrl = await listen(websiteServer);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    await writeFile(join(harness.deps.config.dataDir, "cloudroom-capability-cache.json"), JSON.stringify({ version: 1, repository: "/code", stop: true, resume: true, launch_settings: true, workspaces: true, direct_workspaces: true, harnesses: [{ id: "codex", model: "test-model" }] }));
    const thread = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" });
    harness.deps.db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: `sandbox:${thread.id}`, sessionId: "cr_0", startRequestId: "start_0", model: "test-model", reasoning: "medium", queuePaused: true }).run();
    const sent = await harness.app.request(`/api/v1/threads/${thread.id}/send`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: "after-unarchive", mode: "auto", input: [{ type: "text", text: "Continue", mentions: [] }] }) });
    expect(sent.status, await sent.clone().text()).toBeLessThan(300);
    // While the sandbox wakes the thread is idle with an empty queue: status says the message is on its way (#4202).
    expect([getThread(harness.deps.db, thread.id)?.status, service.threadStatus(thread.id)?.undelivered]).toEqual(["idle", 1]);
    await waitFor(() => core.some(path => path.startsWith("/v1/sessions/cr_0/resume")), "prompt and resume on the woken sandbox");
    expect(core.map(path => path.split("/").at(-1)!.split("?")[0])).toEqual(["prompts", "resume"]);
    expect(harness.deps.db.select().from(cloudroomCommands).all().find(row => row.id.endsWith("_after-unarchive"))?.state).toBe("accepted");
  } finally {
    service.stop();
    coreServer.close(); websiteServer.close();
  }
}, 20_000);

it("a message sent while the sandbox's server restarts waits and goes out by itself, never fails (2026-12-30)", async () => {
  const harness = await createTestAppHarness();
  const { project } = seedProjectWithSource(harness.deps, { hostId: seedHostSession(harness.deps).host.id });
  const service = cloudroom(harness.deps);
  let restarting = true, prompts = 0, dead = 0, coreUrl = "";
  const serve = (answer: (url: string, input: Record<string, unknown>) => [number, unknown]) => listen(createServer(async (req, res) => {
    const [status, value] = answer(req.url!, await body(req));
    res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value));
  }));
  coreUrl = await serve((url, input) => {
    if (restarting) { dead++; return [404, "No running sandbox at this address."]; }
    if (!url.endsWith("/prompts")) return [404, {}];
    prompts++;
    return [202, { session_id: "cr_0", receipt: { request_id: input.request_id, command: "prompt", input, state: "accepted" }, saving: {} }];
  });
  // The website still lists the thread awake at its old address, yet refuses to wake it: its server restarts.
  const websiteUrl = await serve((url, input) => {
    if (url === "/api/desktop/logins") return [200, { claude: false, codex: false, pi: false, github: false }];
    const live = { thread: input.thread, origin: coreUrl, token: "t".repeat(64) };
    if (input.action === "awake") return [200, { sandboxes: [{ ...live, thread: thread.id }], recheck_ms: 1 }];
    if (input.action === "wake" && restarting) return [429, { error: "The server running this thread is restarting. It continues in a few minutes.", code: "sandbox_restarting" }];
    return [200, { ...live, state: "awake", generation: 1, issue: null }];
  });
  const thread = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    await writeFile(join(harness.deps.config.dataDir, "cloudroom-capability-cache.json"), JSON.stringify({ version: 1, repository: "/code", stop: true, resume: true, launch_settings: true, workspaces: true, direct_workspaces: true, harnesses: [{ id: "codex", model: "test-model" }] }));
    harness.deps.db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: `sandbox:${thread.id}`, sessionId: "cr_0", startRequestId: "start_0", model: "test-model", reasoning: "medium" }).run();
    const sent = await harness.app.request(`/api/v1/threads/${thread.id}/send`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: "mid-restart", mode: "auto", input: [{ type: "text", text: "Continue", mentions: [] }] }) });
    expect(sent.status, await sent.clone().text()).toBeLessThan(300);
    const message = () => harness.deps.db.select().from(cloudroomCommands).all().find(row => row.id.endsWith("_mid-restart"))?.state;
    // The open thread keeps looking its sandbox up, and each try after that meets the dead address.
    const again = async () => {
      vi.setSystemTime(Date.now() + 61_000);
      await service.threadWorkspace(thread.id).catch(() => {});
      await service.retryReconnect(thread.id).catch(() => {});
    };
    while (dead < 12) await again();
    expect([message(), getThread(harness.deps.db, thread.id)?.status, service.threadStatus(thread.id)?.error]).toEqual(["sending", "active", null]);
    restarting = false;
    while (!prompts) await again();
    expect([message(), prompts]).toEqual(["accepted", 1]);
  } finally {
    vi.useRealTimers();
    service.stop();
  }
}, 20_000);

it("a Teleport check whose cached sandbox address stopped answering wakes it again and checks once more; an archived old sandbox says why and stays archived (#1840, #4584)", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const environment = seedEnvironment(harness.deps, { hostId: host.id, projectId: project.id });
  const thread = seedThread(harness.deps, { projectId: project.id, environmentId: environment.id });
  seedThreadRuntimeState(harness.deps, { threadId: thread.id, environmentId: environment.id, providerThreadId: "native-1", model: "test-model" });
  const service = cloudroom(harness.deps);
  // The relay in front of a VPS sandbox, then a hosted one: what the old address answers once the sandbox slept or its Core stopped.
  const answers: [number, string][] = [[502, "cloudroom: tunnel client aborted: Error: connect ECONNREFUSED 127.0.0.1:20042"], [404, "{}"]];
  let [status, text] = answers[0]!, asleep = false, wakeHelps = true, wakes = 0, checks = 0, archived = false, restores = 0;
  const relay = createServer((req, res) => {
    if (asleep) { res.writeHead(status, { "Content-Type": "text/plain" }); return void res.end(text); }
    if (req.url === "/v1/teleports/check") checks++;
    res.writeHead(202, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true }));
  });
  const relayUrl = await listen(relay);
  const websiteServer = createServer(async (req, res) => {
    const input = await body(req);
    if (input.action === "restore") restores++;
    res.writeHead(archived && input.action !== "awake" ? 409 : 200, { "Content-Type": "application/json" });
    if (archived && input.action !== "awake") return res.end(JSON.stringify({ error: "This thread is archived. Restore it to continue.", code: "sandbox_archived" }));
    if (req.url === "/api/desktop/logins") return res.end(JSON.stringify({ claude: false, codex: false, pi: false, github: false }));
    if (input.action === "awake") return res.end(JSON.stringify({ sandboxes: [], recheck_ms: 60_000 }));
    if (input.action === "wake") { wakes++; asleep &&= !wakeHelps; }
    res.end(JSON.stringify({ thread: input.thread, state: "awake", generation: wakes, issue: null, origin: relayUrl, token: "t".repeat(64) }));
  });
  const websiteUrl = await listen(websiteServer);
  const check = async () => {
    const response = harness.app.request(
      `/api/v1/cloudroom/threads/${thread.id}/teleport`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "check" }),
      },
    );
    // The host answers the saved-conversation size query (#2280).
    const sizes = await waitForQueuedCommand(
      harness,
      ({ command }) => command.type === "thread.teleport",
    );
    await reportQueuedCommandSuccess(harness, sizes, { files: [] });
    return response;
  };
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    expect((await check()).status).toBe(200);
    expect({ wakes, checks }).toEqual({ wakes: 1, checks: 1 });
    for (const [i, answer] of answers.entries()) {
      [status, text] = answer; asleep = true;
      const response = await check();
      expect({ status: response.status, wakes, checks }, await response.text()).toEqual({ status: 200, wakes: i + 2, checks: i + 2 });
    }
    // A sandbox that stays unreachable is woken once, not again and again: the check fails as before.
    asleep = true; wakeHelps = false;
    const failed = await check();
    expect({ status: failed.status, wakes }).toEqual({ status: 409, wakes: 4 });
    expect(await failed.text()).toContain("Teleport would not start.");
    // Its old sandbox, archived while the thread was Local (say, from another device): it says so and restores nothing.
    service.sandboxes.forget(thread.id); asleep = false; archived = true;
    const archivedCheck = await check();
    expect({ status: archivedCheck.status, restores }).toEqual({ status: 409, restores: 0 });
    expect(await archivedCheck.json()).toMatchObject({ code: "sandbox_archived", message: expect.stringContaining("Its old Cloud sandbox was archived, so Teleport can't reuse it. Start a new Cloud thread") });
  } finally {
    service.stop();
    relay.close(); websiteServer.close();
  }
}, 20_000);

it("vm run asks for --thread only when no thread was given (#281)", () => withTestHarness(async ({ app, config, db, hub }) => {
  const thread = createThread(db, hub, { executionTarget: "cloud", projectId: PERSONAL_PROJECT_ID, providerId: "codex", status: "idle" });
  db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: "http://127.0.0.1:9840", sessionId: "cr_0", startRequestId: "start_0", model: "test-model", reasoning: "medium" }).run();
  await writeFile(join(config.dataDir, "cloudroom.json"), JSON.stringify({ sandboxToken: "a".repeat(64) }), { mode: 0o600 });
  const run = async (threadId?: string) => {
    const response = await app.request("/api/v1/cloudroom/vm/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ command: "true", threadId }) });
    expect(response.status).toBe(409);
    return response.json();
  };
  expect(await run()).toMatchObject({ code: "cloudroom_vm_run", message: expect.stringContaining("Pass --thread") });
  expect(await run(thread.id)).toMatchObject({ code: "cloudroom_vm_run", message: "This thread's Core is no longer connected." });
}));

it("vm run on a sandbox that slept at its cached address wakes it and runs once, and never sends a command that may have run again (#2958)", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const service = cloudroom(harness.deps);
  // The relay in front of a stopped VPS sandbox: Core's port refused the tunnel, or the tunnel dropped mid-request.
  let reason = "", asleep = false, wakeHelps = true, wakes = 0;
  const paths: string[] = [];
  const relay = createServer((req, res) => {
    if (asleep) { res.writeHead(502, { "Content-Type": "text/plain", "x-cloudroom-tunnel-error": "1" }); return void res.end(`cloudroom: ${reason}\n`); }
    paths.push(req.url!);
    res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ code: 0, stdout: "", stderr: "", truncated: false }));
  });
  const relayUrl = await listen(relay);
  const websiteServer = createServer(async (req, res) => {
    const input = await body(req);
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url === "/api/desktop/logins") return res.end(JSON.stringify({ claude: false, codex: false, pi: false, github: false }));
    if (input.action === "awake") return res.end(JSON.stringify({ sandboxes: [], recheck_ms: 60_000 }));
    if (input.action === "wake") { wakes++; asleep &&= !wakeHelps; }
    res.end(JSON.stringify({ thread: input.thread, state: "awake", generation: wakes, issue: null, origin: relayUrl, token: "t".repeat(64) }));
  });
  const websiteUrl = await listen(websiteServer);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    const thread = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" });
    harness.deps.db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: `sandbox:${thread.id}`, sessionId: "cr_0", startRequestId: "start_0", model: "test-model", reasoning: "medium" }).run();
    const run = async () => {
      const response = await harness.app.request("/api/v1/cloudroom/vm/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ command: "true", threadId: thread.id }) });
      return { status: response.status, message: (await response.json() as { message?: string }).message, wakes, runs: paths.length };
    };
    expect(await run()).toMatchObject({ status: 200, wakes: 1, runs: 1 });
    // Never reached Core: woken and run in the same call.
    [reason, asleep] = ["tunnel client aborted: Error: connect ECONNREFUSED 127.0.0.1:20042", true];
    expect(await run()).toMatchObject({ status: 200, wakes: 2, runs: 2 });
    // May have run: not sent again, but the next command wakes the sandbox first.
    [reason, asleep] = ["tunnel reconnected mid-request", true];
    expect(await run()).toMatchObject({ status: 503, message: expect.stringContaining("The command may have run, so it was not sent again."), wakes: 2, runs: 2 });
    expect(await run()).toMatchObject({ status: 200, wakes: 3, runs: 3 });
    // The caller's own abort says nothing about the address: it is kept.
    await expect(service.runOnVm({ command: "true" }, thread.id, AbortSignal.abort())).rejects.toThrow();
    expect(await run()).toMatchObject({ status: 200, wakes: 3, runs: 4 });
    // Still refused once woken: one wake, and the command did not run.
    [reason, asleep, wakeHelps] = ["tunnel client aborted: Error: connect ECONNREFUSED 127.0.0.1:20042", true, false];
    expect(await run()).toMatchObject({ status: 503, message: "Its cloud sandbox could not be reached, even after waking it again. The command did not run.", wakes: 4, runs: 4 });
    // Only commands reached Core, never an agent turn.
    expect(new Set(paths)).toEqual(new Set(["/v1/vm/run"]));
  } finally {
    service.stop();
    relay.close(); websiteServer.close();
  }
}, 20_000);

// A full disk can stop setup or Core, so the normal clear (through Core) can't run: the website clears the disk before
// setup and wakes it. An older website refuses the action (400), and the first error stays. Not cleared: Core answered
// meanwhile. Its reply lost: it may have run, so it never goes again. Busy: it says so. A refused wake asks no more.
it("clear-disk on a sandbox whose Core can't come up asks the website to clear it before setup (#4442)", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const service = cloudroom(harness.deps);
  let reachable = false, dropped = false, refuse = false, website: "old" | "busy" | "clears" | "answered" | "lost" = "old", wakes = 0, clears = 0, runs = 0;
  const core = createServer((req, res) => {
    if (!reachable || dropped) { res.writeHead(502, { "Content-Type": "text/plain", "x-cloudroom-tunnel-error": "1" }); return void res.end(`cloudroom: ${dropped ? "tunnel reconnected mid-request" : "tunnel client aborted: Error: connect ECONNREFUSED 127.0.0.1:20042"}\n`); }
    if (req.url?.split("?")[0] === "/v1/vm/run") runs++;
    res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ code: 0, stdout: Buffer.from("123\n").toString("hex"), stderr: "", truncated: false }));
  });
  const coreUrl = await listen(core);
  const awake = (thread: unknown) => ({ thread, state: "awake", generation: 2, issue: null, origin: coreUrl, token: "t".repeat(64) });
  const websiteServer = createServer(async (req, res) => {
    const input = await body(req);
    const reply = (status: number, value: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.url === "/api/desktop/logins") return reply(200, { claude: false, codex: false, pi: false, github: false });
    if (input.action === "awake") return reply(200, { sandboxes: [], recheck_ms: 60_000 });
    if (input.action === "wake") { wakes++; return refuse ? reply(403, { error: "This account is not enabled." }) : reply(502, { error: "Could not write /etc/cloudroom/core.env in the sandbox." }); }
    if (input.action === "clear_disk") {
      clears++;
      if (website === "old") return reply(400, { error: "Invalid sandbox request." });
      if (website === "busy") return reply(409, { error: "This sandbox is busy with another operation. Try again in a few seconds.", code: "sandbox_claim_busy" });
      reachable = true;
      return reply(200, { ...awake(input.thread), cleared: website !== "answered", freed_bytes: website === "clears" ? 3e9 : null });
    }
    reply(200, { thread: input.thread, state: "asleep", generation: 1, issue: null });
  });
  const websiteUrl = await listen(websiteServer);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    const thread = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" });
    harness.deps.db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: `sandbox:${thread.id}`, sessionId: "cr_0", startRequestId: "start_0", model: "test-model", reasoning: "medium" }).run();
    const clear = async () => {
      const response = await harness.app.request(`/api/v1/cloudroom/threads/${thread.id}/clear-disk`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      return { status: response.status, body: await response.json() as { freedBytes?: number; message?: string }, wakes, clears, runs };
    };
    // An older website: the wake's own failure, not the website's 400.
    const old = await clear();
    expect(old).toMatchObject({ status: 503, wakes: 1, clears: 1, runs: 0 });
    expect(old.body.message).not.toContain("Invalid sandbox request");
    // Another wake holds it: it says so, and nothing else runs.
    website = "busy";
    const busy = await clear();
    expect(busy).toMatchObject({ wakes: 1, clears: 2, runs: 0 });
    expect(busy.body.message).toContain("busy with another operation");
    // The wake is in its backoff now, so Core can't be reached: the website clears it, and nothing ran through Core.
    website = "clears";
    expect(await clear()).toMatchObject({ status: 200, body: { freedBytes: 3e9 }, wakes: 1, clears: 3, runs: 0 });
    // Its Core answers at the address the website returned: the next clear runs there, with no wake.
    expect(await clear()).toMatchObject({ status: 200, body: { freedBytes: 123 }, wakes: 1, clears: 3, runs: 1 });
    // Core came up meanwhile and nothing was cleared: Core clears it, once.
    [reachable, website] = [false, "answered"];
    expect(await clear()).toMatchObject({ status: 200, body: { freedBytes: 123 }, clears: 4, runs: 2 });
    // The website's clear went, but its reply was lost: never 0 bytes, never through Core again.
    [reachable, website] = [false, "lost"];
    const unknown = await clear();
    expect(unknown).toMatchObject({ status: 503, clears: 5, runs: 2 });
    expect(unknown.body.message).toContain("how much it freed is unknown");
    // Its reply was lost after Core got it: it may have run, so the website never clears it a second time.
    dropped = true;
    const lost = await clear();
    expect(lost).toMatchObject({ status: 503, clears: 5 });
    expect(lost.body.message).toContain("The command may have run, so it was not sent again.");
    // Refused: by the website (a 4xx) or here (another account's thread). Its own error, and nothing more is asked.
    refuse = true;
    const refused = await clear();
    expect(refused).toMatchObject({ status: 503, wakes: lost.wakes + 1, clears: 5 });
    expect(refused.body.message).toContain("This account is not enabled.");
    harness.deps.db.update(cloudroomThreads).set({ accountId: "22222222-2222-4222-8222-222222222222" }).where(eq(cloudroomThreads.threadId, thread.id)).run();
    const other = await clear();
    expect(other).toMatchObject({ wakes: refused.wakes, clears: 5 });
    expect(other.body.message).toContain("Sign in to the account that owns this thread.");
  } finally {
    service.stop();
    core.close(); websiteServer.close();
  }
}, 20_000);

it("Windows MCP paths and %VARIABLES% stay on this PC", async () => {
  const { WINDOWS_LOCAL_PATH } = await import("../../src/services/cloudroom/sandboxes.js");
  for (const local of ["C:\\tools\\server.js", "--root=D:/data", "\\\\server\\share", "%USERPROFILE%\\x", "%ProgramFiles(x86)%\\x", "%MCP_HOME2%"])
    expect(WINDOWS_LOCAL_PATH.test(local), local).toBe(true);
  for (const portable of ["npx", "-y", "@acme/mcp", "https://mcp.example.com/mcp", "50%"])
    expect(WINDOWS_LOCAL_PATH.test(portable), portable).toBe(false);
});

it("Mac-only MCP programs like xcrun stay on this Mac (#1244)", async () => {
  const { macMcpServers } = await import("../../src/services/cloudroom/sandboxes.js");
  const dir = await mkdtemp(join(tmpdir(), "mac-mcp-"));
  const stdio = (command: string, args: string[] = []) => ({ type: "stdio", command, args, env: {} });
  const servers = { xcode: stdio("xcrun", ["mcpbridge"]), build: stdio("xcodebuild"), apple: stdio("osascript", ["-e", "x"]), npx: stdio("npx", ["-y", "@acme/mcp"]), xcrunner: stdio("xcrunner"), remote: { type: "http", url: "https://mcp.example.com/mcp" } };
  await writeFile(join(dir, ".claude.json"), JSON.stringify({ mcpServers: servers }));
  vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
  try {
    const found = Object.fromEntries((await macMcpServers()).filter(({ name }) => name in servers).map(({ name, server }) => [name, !server]));
    expect(found).toEqual({ xcode: true, build: true, apple: true, npx: false, xcrunner: false, remote: false });
  } finally { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); }
});

it("MCP sign-in names the cause when the server has no client registration, like Slack (#2867)", async () => {
  const { startMcpSignIn } =
    await import("../../src/services/cloudroom/mcp-login.js");
  const resource = "https://mcp.slack.com/.well-known/oauth-protected-resource";
  // Slack's published metadata: sign-in and token endpoints, no registration_endpoint.
  const metadata: Record<string, object> = {
    [resource]: {
      resource: "https://mcp.slack.com",
      authorization_servers: ["https://mcp.slack.com"],
    },
    "https://mcp.slack.com/.well-known/oauth-authorization-server": {
      issuer: "https://mcp.slack.com",
      authorization_endpoint: "https://slack.com/oauth/v2_user/authorize",
      token_endpoint: "https://slack.com/api/oauth.v2.user.access",
    },
  };
  const fetched: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    fetched.push(url);
    const response = new Response(JSON.stringify(metadata[url] ?? {}), {
      status: metadata[url] ? 200 : 401,
      headers: { "www-authenticate": `Bearer resource_metadata="${resource}"` },
    });
    Object.defineProperty(response, "url", { value: url });
    return response;
  });
  try {
    await expect(
      startMcpSignIn(
        "slack",
        { type: "http", url: "https://mcp.slack.com/mcp", headers: {} },
        "http://127.0.0.1:1/callback",
        { website: "https://www.cloudroom.dev", userId: "u", token: "t" },
      ),
    ).rejects.toMatchObject({
      status: 400,
      message:
        "slack only lets apps registered with it sign in, so Cloudroom can't sign in to it from the cloud yet. If it takes an API key, give it one instead.",
    });
    expect(fetched).toEqual([
      "https://mcp.slack.com/mcp",
      ...Object.keys(metadata),
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("exposes cloudCapacity in status, keeps concurrent/capacity wait notices, and clears them when capacity reopens, plan upgrades, or another thread sleeps", async () => {
  const harness = await createTestAppHarness();
  const service = cloudroom(harness.deps);
  let mode: Record<string, unknown> = { sandboxes: true, plan: "free", capacity: "paid" };
  let wakeError: { code: string; error: string } | null = { code: "cloud_capacity_reserved", error: "Cloud servers are running low on free capacity right now." };
  let awakeRows: { thread: string; origin: string; token: string }[] = [{ thread: "thr_other", origin: "http://127.0.0.1:1", token: "t".repeat(64) }];
  const website = createServer(async (req, res) => {
    const input = await body(req);
    if (input.action === "mode") { res.writeHead(200, { "Content-Type": "application/json" }); return void res.end(JSON.stringify(mode)); }
    if (input.action === "awake") { res.writeHead(200, { "Content-Type": "application/json" }); return void res.end(JSON.stringify({ sandboxes: awakeRows, recheck_ms: 0 })); }
    if (input.action === "wake" && wakeError) { res.writeHead(429, { "Content-Type": "application/json" }); return void res.end(JSON.stringify(wakeError)); }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ thread: input.thread, state: "awake", generation: 1, issue: null, origin: "http://127.0.0.1:1", token: "t".repeat(64) }));
  });
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, await listen(website), "a".repeat(64));
    await vi.waitFor(async () => expect(await service.status()).toMatchObject({ plan: "free", cloudCapacity: "paid" }));

    const project = { id: "proj_a", repository: null, folder: "a" };
    // Capacity refusal sets waitNotice and clears when mode reports capacity open again.
    await expect(service.sandboxes.connection("thr_wait", project, true)).rejects.toMatchObject({ code: "cloud_capacity_reserved" });
    expect(service.sandboxes.waitNotice("thr_wait")).toContain("low on free capacity");
    mode = { sandboxes: true, plan: "free", capacity: null };
    await service.sandboxes.forNewThreads();
    expect(service.sandboxes.cloudCapacity()).toBeNull();
    expect(service.sandboxes.waitNotice("thr_wait")).toBeNull();

    // Concurrent refusal sets waitNotice and clears immediately when another awake thread goes to sleep.
    await service.sandboxes.connection("thr_probe", project, false, undefined, true);
    wakeError = { code: "cloud_concurrent_limit", error: "You have 5 Cloud threads running at once." };
    await expect(service.sandboxes.connection("thr_conc", project, true)).rejects.toMatchObject({ code: "cloud_concurrent_limit" });
    expect(service.sandboxes.waitNotice("thr_conc")).toContain("5 Cloud threads running at once");
    awakeRows = [];
    await service.sandboxes.connection("thr_probe", project, false, undefined, true);
    expect(service.sandboxes.waitNotice("thr_conc")).toBeNull();

    // Upgrading the plan also clears a concurrent wait notice immediately on the next mode check.
    await expect(service.sandboxes.connection("thr_conc2", project, true)).rejects.toMatchObject({ code: "cloud_concurrent_limit" });
    expect(service.sandboxes.waitNotice("thr_conc2")).toContain("5 Cloud threads running at once");
    mode = { sandboxes: true, plan: "pro", capacity: null };
    await service.sandboxes.forNewThreads();
    // Force a fresh mode check via a capacity refusal reset or status refresh: here plan changed once mode refreshes.
    expect(service.sandboxes.waitNotice("thr_conc2")).not.toBeNull();
    wakeError = { code: "cloud_capacity_reserved", error: "Cloud servers are running low." };
    await expect(service.sandboxes.connection("thr_reset", project, true)).rejects.toMatchObject({ code: "cloud_capacity_reserved" });
    await service.sandboxes.forNewThreads();
    expect(service.sandboxes.currentPlan()).toBe("pro");
    expect(service.sandboxes.waitNotice("thr_conc2")).toBeNull();
  } finally { service.stop(); website.close(); await harness.cleanup(); }
});

it("hides transient sandbox_full waitNotice while a retry wake is in flight and prunes it once stale", async () => {
  const harness = await createTestAppHarness();
  const service = cloudroom(harness.deps);
  let holdWake: (() => void) | null = null;
  let wakes = 0;
  const website = createServer(async (req, res) => {
    const input = await body(req);
    res.setHeader("Content-Type", "application/json");
    if (input.action === "awake") { res.writeHead(200); res.end(JSON.stringify({ sandboxes: [] })); return; }
    if (input.action === "mode") { res.writeHead(200); res.end(JSON.stringify({ sandboxes: true, plan: "ultra" })); return; }
    if (input.action === "wake") {
      wakes++;
      if (wakes === 1) {
        res.writeHead(429);
        res.end(JSON.stringify({ code: "sandbox_full", error: "The server running this thread is full right now. Try again in a minute." }));
        return;
      }
      await new Promise<void>((resolve) => { holdWake = resolve; });
      res.writeHead(200);
      res.end(JSON.stringify({ thread: input.thread, state: "awake", generation: 1, issue: null, origin: "http://127.0.0.1:1", token: "t".repeat(64) }));
      return;
    }
    res.writeHead(200);
    res.end(JSON.stringify({}));
  });
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, await listen(website), "a".repeat(64));
    const project = { id: "proj_a", repository: null, folder: "a" };
    await expect(service.sandboxes.connection("thr_full", project, true)).rejects.toMatchObject({ code: "sandbox_full" });
    expect(service.sandboxes.waitNotice("thr_full")).toContain("full right now");

    // Once cooldown passes and a retry wake is actively in flight, hide the stale full-server pill.
    const backoff = (service.sandboxes as unknown as { backoff: Map<string, { until: number; delay: number; tries: number; refusal: unknown }> }).backoff;
    backoff.get("thr_full")!.until = Date.now() - 1_000;
    const retry = service.sandboxes.connection("thr_full", project, true);
    await vi.waitFor(() => expect(holdWake).not.toBeNull());
    expect(service.sandboxes.isWaking("thr_full")).toBe(true);
    expect(service.sandboxes.waitNotice("thr_full")).toBeNull();
    holdWake!();
    await retry;

    // A stale sandbox_full (>90s past until with no wake in flight) is pruned on read instead of flashing.
    wakes = 0;
    await expect(service.sandboxes.connection("thr_stale", project, true)).rejects.toMatchObject({ code: "sandbox_full" });
    backoff.get("thr_stale")!.until = Date.now() - 95_000;
    expect(service.sandboxes.waitNotice("thr_stale")).toBeNull();
  } finally { service.stop(); website.close(); await harness.cleanup(); }
});

it("recovers from Core 404 session not found on a pruned fresh sandbox by starting a new session and delivering the follow-up prompt", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const service = cloudroom(harness.deps);
  const starts: { request_id: string; workspace?: string; workspace_name?: string; session_id: string; system_prompt?: string }[] = [];
  const prompts: { session: string; text: string }[] = [];
  const labelSwitches: { thread: string; session?: string }[] = [];
  const liveSessions = new Set<string>();
  let coreUrl = "";

  const coreServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.url === "/v1/health") return json({});
    if (req.url === "/v1/ready") return json({ ready: true });
    if (req.url?.startsWith("/v1/capabilities")) return json({ version: 1, repository: "/code", stop: true, resume: true, launch_settings: true, workspaces: true, direct_workspaces: true, root_workspace: true, command_guard: true, system_prompt: true, harnesses: [{ id: "codex", model: "test-model" }] });
    if (req.url === "/v1/sessions" && req.method === "GET") {
      return json({ total: liveSessions.size, sessions: [...liveSessions].map((session_id) => ({ session_id, harness: "codex", state: "idle", last_sequence: 0 })) });
    }
    if (req.url?.includes("/stream?")) {
      const sid = req.url.match(/^\/v1\/sessions\/([^/]+)\/stream/)?.[1];
      if (!sid || !liveSessions.has(sid)) return json({ error: "session not found" }, 404);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`id: 1\nevent: record\ndata: ${JSON.stringify({ sequence: 1, session_id: sid, kind: "state", data: { state: "idle" } })}\n\n`);
      return;
    }
    if (req.method === "GET" && req.url?.match(/^\/v1\/sessions\/[^/]+\/workspace$/)) return json({}, 404);
    const input = await body(req);
    if (req.url === "/v1/sessions" && req.method === "POST") {
      const session_id = `cr_${input.request_id}`;
      liveSessions.add(session_id);
      starts.push({ request_id: input.request_id, workspace: input.workspace, workspace_name: input.workspace_name, session_id, system_prompt: input.system_prompt });
      return json({ session_id, receipt: { request_id: input.request_id, command: "start", input, state: "accepted" }, saving: {} }, 202);
    }
    const promptMatch = req.url?.match(/^\/v1\/sessions\/([^/]+)\/prompts$/);
    if (promptMatch) {
      const sid = promptMatch[1]!;
      if (!liveSessions.has(sid)) return json({ error: "session not found" }, 404);
      prompts.push({ session: sid, text: input.text });
      return json({ session_id: sid, receipt: { request_id: input.request_id, command: "prompt", input, state: "accepted" }, saving: {} }, 202);
    }
    return json({ error: "session not found" }, 404);
  });

  const websiteServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    const input = await body(req);
    if (req.url === "/api/desktop/logins") return json({ claude: false, codex: false, pi: false, github: false });
    if (input.action === "threads") return json({ error: "Invalid sandbox request." }, 400);
    if (input.action === "label") { labelSwitches.push({ thread: input.thread, session: input.session }); return json({ saved: true }); }
    if (input.action === "awake") return json({ sandboxes: [] });
    if (input.action === "wake") return json({ thread: input.thread, state: "awake", generation: 1, issue: null, origin: coreUrl, token: "t".repeat(64) });
    return json({ ok: true });
  });

  coreUrl = await listen(coreServer);
  const websiteUrl = await listen(websiteServer);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));

    // Seed an adopted Cloud loop thread (no local `first_<threadId>` command) pointing at an old pruned session ID.
    const thread = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle", title: "Archived loop" });
    harness.deps.db.insert(cloudroomThreads).values({
      threadId: thread.id, coreUrl: `sandbox:${thread.id}`, startRequestId: "old_req", sessionId: "cr_old_pruned", model: "test-model", reasoning: "medium", cursor: 42,
    }).run();

    // Send a follow-up message: Core returns 404 session not found for cr_old_pruned, so delivery starts a fresh session.
    const reply = await harness.app.request(`/api/v1/threads/${thread.id}/send`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: "after-prune", mode: "auto", input: [{ type: "text", text: "Continue after prune", mentions: [] }] }),
    });
    expect(reply.status).toBe(200);

    await waitFor(() => prompts.length === 1, "recovered prompt delivered");
    const saved = binding(harness.db, thread.id)!;
    expect(saved.sessionId).toBeTruthy();
    expect(saved.sessionId).not.toBe("cr_old_pruned");
    expect(saved.error).toBeNull();
    expect(starts).toHaveLength(1);
    expect(starts[0]!.workspace).toBeTruthy();
    // The rebuilt prompt is a sandbox's, with its virtual desktop (#3106).
    expect(starts[0]!.system_prompt).toContain(cloudroomSystemPrompt(harness.db, "cloud"));
    expect(prompts[0]!.session).toBe(saved.sessionId);
    expect(prompts[0]!.text).toContain("Continue after prune");
    await waitFor(() => labelSwitches.some((l) => l.thread === thread.id && l.session === saved.sessionId), "website label switched to new session");
  } finally { service.stop(); coreServer.close(); websiteServer.close(); await harness.cleanup(); }
});

// The website or another computer started this thread, so this app has no saved first message with its `no_env` choice.
it.each<[string, { keys: string[] | null; environment: string | null; allow_mac: boolean } | undefined, string[]]>([
  ["a Cloud loop's pick without them", { keys: ["SENTRY_TOKEN"], environment: null, allow_mac: false }, ["app.js"]],
  ["a named Cloud environment", { keys: null, environment: "cenv_isolated000001", allow_mac: false }, ["app.js"]],
  ["a sandbox the website doesn't confirm", undefined, ["app.js"]],
  ["a Cloud loop's pick with them", { keys: [".env"], environment: null, allow_mac: false }, [".env", "app.js"]],
  ["every key", { keys: null, environment: null, allow_mac: true }, [".env", "app.js"]],
])("a lost session's new project copy brings .env files only to a sandbox that may hold them (ADR 0342): %s", async (_, reach, expected) => {
  const harness = await createTestAppHarness(), folder = await mkdtemp(join(tmpdir(), "cloudroom-recovered-copy-"));
  await writeFile(join(folder, ".env"), "SECRET=1\n");
  await writeFile(join(folder, "app.js"), "ok\n");
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id, path: folder });
  const service = cloudroom(harness.deps);
  // The files in each uploaded archive.
  const uploaded: string[][] = [];
  let session = "", coreUrl = "";
  const coreServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    const url = req.url!;
    if (url === "/v1/health") return json({});
    if (url === "/v1/ready") return json({ ready: true });
    if (url.startsWith("/v1/capabilities")) return json({ version: 1, repository: "/code", stop: true, resume: true, launch_settings: true, workspaces: true, direct_workspaces: true, harnesses: [{ id: "codex", model: "test-model" }] });
    if (url === "/v1/sessions" && req.method === "GET") return json({ total: 0, sessions: [] });
    if (url.startsWith("/v1/vm/run/raw")) {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
      if (chunks.length) uploaded.push(execFileSync("tar", ["-tz"], { input: Buffer.concat(chunks) }).toString().split("\n").filter(Boolean).sort());
      return json({ code: 0, stdout: "", stderr: "", truncated: false });
    }
    const input = await body(req);
    if (url === "/v1/vm/run") return json({ code: 0, stdout: "", stderr: "", truncated: false });
    const workspace = url.match(/^\/v1\/workspaces\/([^/]+)(\/alive)?$/);
    if (workspace) return json({ id: workspace[1], path: "/code/project" });
    if (url === "/v1/sessions") {
      session = `cr_${input.request_id}`;
      return json({ session_id: session, receipt: { request_id: input.request_id, command: "start", input, state: "accepted" }, saving: {} }, 202);
    }
    if (session && url === `/v1/sessions/${session}/prompts`) return json({ session_id: session, receipt: { request_id: input.request_id, command: "prompt", input, state: "accepted" }, saving: {} }, 202);
    return json({ error: "session not found" }, 404);
  });
  const websiteServer = createServer(async (req, res) => {
    const input = await body(req);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(req.url === "/api/desktop/logins" ? { claude: false, codex: false, pi: false, github: false }
      : input.action === "awake" ? { sandboxes: [] }
      : input.action === "wake" ? { thread: input.thread, state: "awake", generation: 1, issue: null, origin: coreUrl, token: "t".repeat(64), ...(reach ? { reach } : {}) }
      : { ok: true }));
  });
  coreUrl = await listen(coreServer);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, await listen(websiteServer), "a".repeat(64));
    const thread = createThread(harness.db, harness.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" });
    harness.db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: `sandbox:${thread.id}`, startRequestId: "old_req", sessionId: "cr_lost", model: "test-model", reasoning: "medium" }).run();
    const sent = await harness.app.request(`/api/v1/threads/${thread.id}/send`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: "after-loss", mode: "auto", input: [{ type: "text", text: "continue", mentions: [] }] }) });
    expect(sent.status).toBe(200);
    await waitFor(() => uploaded.length > 0, "project copy uploaded", 15_000);
    expect(uploaded).toEqual([expected]);
  } finally {
    service.stop(); coreServer.close(); websiteServer.close(); await harness.cleanup();
    await rm(folder, { recursive: true, force: true });
  }
}, 30_000);

it("keeps a running Cloud thread active across repeated stream 502s and bounds awake rechecks", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const service = cloudroom(harness.deps);
  let awakeCalls = 0, streamHits = 0, coreUrl = "", targetThread = "";

  const coreServer = createServer((req, res) => {
    if (req.url?.includes("/stream?")) {
      streamHits++;
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end("preview: upstream not reachable");
      return;
    }
    res.writeHead(404); res.end();
  });
  const websiteServer = createServer(async (req, res) => {
    const input = await body(req);
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.url === "/api/desktop/logins") return json({ claude: false, codex: false, pi: false, github: false });
    if (input.action === "threads") return json({ error: "Invalid sandbox request." }, 400);
    if (input.action === "awake") {
      awakeCalls++;
      return json({ sandboxes: targetThread ? [{ thread: targetThread, origin: coreUrl, token: "t".repeat(64) }] : [], recheck_ms: 60_000 });
    }
    return json({ ok: true });
  });

  coreUrl = await listen(coreServer);
  const websiteUrl = await listen(websiteServer);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    const thread = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "claude-code", status: "active" });
    targetThread = thread.id;
    harness.deps.db.insert(cloudroomThreads).values({
      threadId: thread.id, coreUrl: `sandbox:${thread.id}`, startRequestId: "start_502", sessionId: "cr_502", model: "claude-fable-5-2", reasoning: "xhigh", cursor: 10,
    }).run();

    await waitFor(() => streamHits >= 1, "initial 502 stream attempt");
    const callsAfterFirst = awakeCalls;
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(getThread(harness.deps.db, thread.id)?.status).toBe("active");
    // Cooldown prevents re-hitting /sandboxes every 1.5 s tick while 502s persist.
    expect(awakeCalls).toBeLessThanOrEqual(callsAfterFirst + 1);
  } finally { service.stop(); coreServer.close(); websiteServer.close(); await harness.cleanup(); }
}, 15_000);

it("throttles awake rechecks to once per 10 s when the website awake call itself fails", async () => {
  const harness = await createTestAppHarness();
  const service = cloudroom(harness.deps);
  let awakeCalls = 0;

  const websiteServer = createServer(async (req, res) => {
    const input = await body(req);
    res.writeHead(input.action === "awake" ? 500 : 200, { "Content-Type": "application/json" });
    if (input.action === "awake") { awakeCalls++; res.end(JSON.stringify({ error: "db overloaded" })); return; }
    res.end(JSON.stringify({ ok: true }));
  });

  const websiteUrl = await listen(websiteServer);
  const project = { id: "proj_a", repository: null, folder: "a" };
  const nowSpy = vi.spyOn(Date, "now");
  let fakeNow = Date.now();
  nowSpy.mockImplementation(() => fakeNow);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    service.stop();
    awakeCalls = 0;
    service.sandboxes.forget("thr_outage");

    await expect(service.sandboxes.connection("thr_outage", project, false)).rejects.toThrow();
    expect(awakeCalls).toBe(1);

    // Repeated ticks within 10 s must not call the failing website again.
    for (let step = 1; step <= 6; step++) {
      fakeNow += 1_500;
      await expect(service.sandboxes.connection("thr_outage", project, false)).rejects.toThrow("Waiting to recheck");
    }
    expect(awakeCalls).toBe(1);

    // Once 10 s have passed, exactly one more attempt is allowed.
    fakeNow += 2_000;
    await expect(service.sandboxes.connection("thr_outage", project, false)).rejects.toThrow();
    expect(awakeCalls).toBe(2);
  } finally { nowSpy.mockRestore(); service.stop(); websiteServer.close(); await harness.cleanup(); }
});

it("clears orphaned stream reconnecting after an awake poll drops a sleeping sandbox, and Retry only clears transient cooldowns", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const service = cloudroom(harness.deps);
  let asleep = false, streamHits = 0, coreUrl = "", targetThread = "";

  const coreServer = createServer((req, res) => {
    if (req.url?.includes("/stream?")) {
      streamHits++;
      res.writeHead(asleep ? 502 : 200, { "Content-Type": asleep ? "text/plain" : "text/event-stream" });
      if (asleep) { res.end("upstream gone"); return; }
      return;
    }
    res.writeHead(404); res.end();
  });
  const websiteServer = createServer(async (req, res) => {
    const input = await body(req);
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.url === "/api/desktop/logins") return json({ claude: false, codex: false, pi: false, github: false });
    if (input.action === "threads") return json({ error: "Invalid sandbox request." }, 400);
    if (input.action === "awake") {
      return json({ sandboxes: !asleep && targetThread ? [{ thread: targetThread, origin: coreUrl, token: "t".repeat(64) }] : [], recheck_ms: 60_000 });
    }
    return json({ ok: true });
  });

  coreUrl = await listen(coreServer);
  const websiteUrl = await listen(websiteServer);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    const thread = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "claude-code", status: "idle" });
    targetThread = thread.id;
    harness.deps.db.insert(cloudroomThreads).values({
      threadId: thread.id, coreUrl: `sandbox:${thread.id}`, startRequestId: "start_sleep", sessionId: "cr_sleep", model: "claude-fable-5-2", reasoning: "high", cursor: 10,
    }).run();

    // Routine discover() marks it awake without stamping the 10 s forced-recheck cooldown.
    const sandboxes = service.sandboxes as unknown as { awakeNext: number; recheckedAt: Map<string, number>; backoff: Map<string, { until: number; delay: number; tries: number; refusal: CloudroomError | null }> };
    await waitFor(() => streamHits >= 1, "initial stream connected");
    expect(sandboxes.recheckedAt.has(thread.id)).toBe(false);

    // Sandbox goes to sleep: stream drops and a routine awake poll drops it from awake/forgotten before the next tick.
    asleep = true;
    coreServer.closeAllConnections();
    await waitFor(() => service.threadStatus(thread.id)?.reconnecting === true, "stream broke on sleep");
    sandboxes.awakeNext = 0;
    await service.sandboxes.discover();
    expect(service.sandboxes.isAwake(thread.id)).toBe(false);
    expect(service.sandboxes.isForgotten(thread.id)).toBe(false);
    await waitFor(() => service.threadStatus(thread.id)?.reconnecting === false, "orphaned stream reconnecting cleared on sleep");

    // Retry clears recheckedAt and transient backoff, but preserves refusal backoff (limits/queue/restore).
    sandboxes.recheckedAt.set(thread.id, Date.now());
    sandboxes.backoff.set(thread.id, { until: Date.now() + 60_000, delay: 60_000, tries: 3, refusal: null });
    const retryRes = await harness.app.request(`/api/v1/cloudroom/threads/${thread.id}/wake`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: "retry" }),
    });
    expect(retryRes.status).toBe(202);
    expect(sandboxes.recheckedAt.has(thread.id)).toBe(false);
    expect(sandboxes.backoff.has(thread.id)).toBe(false);

    sandboxes.backoff.set(thread.id, { until: Date.now() + 60_000, delay: 60_000, tries: 1, refusal: new CloudroomError("Out of credits", 402, "cloud_usage_limit") });
    service.sandboxes.retryNow(thread.id);
    expect(sandboxes.backoff.has(thread.id)).toBe(true);

    // A missing VPS container is held with no timer, so only Retry re-checks it.
    sandboxes.backoff.set(thread.id, { until: Infinity, delay: 300_000, tries: 1, refusal: new CloudroomError("Container missing", null, "vps_missing") });
    expect(service.sandboxes.waitNotice(thread.id)).toBe("Container missing");
    service.sandboxes.retryNow(thread.id);
    expect(sandboxes.backoff.has(thread.id)).toBe(false);
  } finally { service.stop(); coreServer.close(); websiteServer.close(); await harness.cleanup(); }
}, 15_000);

it("restores active status when a sandbox stream reconnects mid-turn after asleep(), while keeping resuming wakes idle", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const service = cloudroom(harness.deps);
  let awakeList: string[] = [];
  let coreUrl = "";
  const sessionStates = new Map<string, string>();
  const streams = new Set<import("node:http").ServerResponse>();

  const coreServer = createServer((req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    const sessionMatch = req.url?.match(/^\/v1\/sessions\/([^/?]+)$/);
    if (req.method === "GET" && sessionMatch) {
      const sid = sessionMatch[1]!;
      return json({ session: { session_id: sid, harness: "claude-code", state: sessionStates.get(sid) ?? "idle", native_id: null, current_request: "req_1", last_sequence: 5, queue: sid === "cr_resuming" ? ["waits"] : [], receipts: {} } });
    }
    if (req.url?.includes("/stream?")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.flushHeaders();
      streams.add(res);
      res.on("close", () => streams.delete(res));
      return;
    }
    return json({}, 404);
  });
  const websiteServer = createServer(async (req, res) => {
    const input = await body(req);
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.url === "/api/desktop/logins") return json({ claude: false, codex: false, pi: false, github: false });
    if (input.action === "threads") return json({ error: "Invalid sandbox request." }, 400);
    if (input.action === "awake") {
      return json({ sandboxes: awakeList.map((thread) => ({ thread, origin: coreUrl, token: "t".repeat(64) })), recheck_ms: 1_000 });
    }
    return json({ ok: true });
  });

  coreUrl = await listen(coreServer);
  const websiteUrl = await listen(websiteServer);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));
    const runningThread = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "claude-code", status: "active" });
    const resumingThread = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "claude-code", status: "active" });
    sessionStates.set("cr_running", "running");
    sessionStates.set("cr_resuming", "resuming");
    harness.deps.db.insert(cloudroomThreads).values([
      { threadId: runningThread.id, coreUrl: `sandbox:${runningThread.id}`, startRequestId: "s1", sessionId: "cr_running", model: "claude-fable-5-2", reasoning: "xhigh", cursor: 5 },
      { threadId: resumingThread.id, coreUrl: `sandbox:${resumingThread.id}`, startRequestId: "s2", sessionId: "cr_resuming", model: "claude-fable-5-2", reasoning: "xhigh", cursor: 5 },
    ]).run();

    // Core took both messages before this app lost touch, and ran only the first since.
    harness.deps.db.insert(cloudroomCommands).values(["ran", "waits"].map((id, at) => ({ id, threadId: resumingThread.id, command: "prompt" as const, input: JSON.stringify({ text: id }), state: "accepted", createdAt: at }))).run();
    const known = () => service.listedQueue(resumingThread.id).filter((message) => !message.mayHaveRun).map((message) => message.id);

    // Website briefly reports neither awake: asleep() flips both to idle and flags needsStatusSync.
    await waitFor(() => getThread(harness.deps.db, runningThread.id)?.status === "idle" && getThread(harness.deps.db, resumingThread.id)?.status === "idle", "both marked idle while absent from awake list");
    expect(known()).toEqual([]);

    // Both sandboxes reappear awake and reconnect mid-turn without emitting new state records.
    awakeList = [runningThread.id, resumingThread.id];
    await waitFor(() => getThread(harness.deps.db, runningThread.id)?.status === "active", "running thread restored to active on reconnect");
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(getThread(harness.deps.db, resumingThread.id)?.status).toBe("idle");
    expect(known()).toEqual(["waits"]);
  } finally {
    for (const res of streams) res.end();
    service.stop(); coreServer.close(); websiteServer.close(); await harness.cleanup();
  }
}, 15_000);

it("uploads selected skills even when tar defaults to an unavailable device (#4944)", async () => {
  const home = await mkdtemp(join(tmpdir(), "cloudroom-skills-tar-"));
  const directory = new SandboxDirectory(async () => ({ website: "https://example.test", userId: "u", token: "test" }));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("TAPE", join(home, "missing", "tape"));
  let uploaded: Buffer = Buffer.alloc(0);
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    if (Buffer.isBuffer(init.body)) uploaded = init.body;
    return Response.json({ url: "https://example.test/config.tgz" });
  });
  try {
    for (const name of ["included", "excluded"]) {
      const path = join(home, ".agents/skills", name);
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "SKILL.md"), name);
    }
    await directory.copyMacConfig(name => name === "included", true);
    const files = execFileSync("tar", ["-tzf", "-"], { input: uploaded, encoding: "utf8" });
    expect(files).toContain(".agents/skills/included/SKILL.md");
    expect(files).not.toContain("excluded");
  } finally {
    directory.reset();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it("backs off repeated skills upload timeouts unless files change or a sync is forced (#6214)", async () => {
  const home = await mkdtemp(join(tmpdir(), "cloudroom-skills-retry-"));
  const directory = new SandboxDirectory(async () => ({ website: "https://example.test", userId: "u", token: "test" }));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.useFakeTimers({ toFake: ["Date"] });
  let puts = 0;
  const upload = "https://example.test/config.tgz";
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "https://example.test/api/desktop/config") return Response.json({ url: upload });
    if (url !== upload || init.method !== "PUT") return Response.json({});
    puts++;
    if (puts === 4) return new Response();
    vi.setSystemTime(Date.now() + 120_000);
    throw new DOMException("Upload timed out", "TimeoutError");
  });
  try {
    await mkdir(join(home, ".agents/skills/demo"), { recursive: true });
    const skill = join(home, ".agents/skills/demo/SKILL.md");
    await writeFile(skill, "demo");
    const sync = (force = false) => directory.copyMacConfig(() => true, force);
    const minutes = (n: number) => vi.setSystemTime(Date.now() + n * 60_000);
    await expect(sync()).rejects.toMatchObject({ name: "TimeoutError" });
    minutes(1);
    await sync();
    expect(puts).toBe(1);
    minutes(1);
    await expect(sync()).rejects.toMatchObject({ name: "TimeoutError" });
    minutes(2);
    await sync();
    expect(puts).toBe(2);
    await writeFile(skill, "changed");
    minutes(1);
    await expect(sync()).rejects.toMatchObject({ name: "TimeoutError" });
    await sync(true);
    expect(puts).toBe(4);
  } finally {
    directory.reset();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it("skips skills upload when another computer owns Cloud skills, stops retrying, exposes skillsOwnedBy, and transfers ownership cleanly on claim", async () => {
  const home = await mkdtemp(join(tmpdir(), "cloudroom-skills-owner-"));
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  await mkdir(join(home, ".agents/skills/demo"), { recursive: true });
  await writeFile(join(home, ".agents/skills/demo/SKILL.md"), "---\nname: demo\ndescription: Demo skill\n---\nHello\n");
  const harness = await createTestAppHarness();
  const service = cloudroom(harness.deps);
  let owner = { id: "b".repeat(12), name: "David's MacBook Pro" };
  let failPush = false;
  const calls: { action: string; computer?: { id: string; name: string }; claim?: boolean }[] = [];
  let puts = 0;
  let websiteUrl = "";
  const websiteServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.method === "PUT" && req.url === "/r2/config.tgz") {
      for await (const _chunk of req) { /* drain */ }
      puts += 1;
      res.writeHead(200);
      res.end();
      return;
    }
    const input = await body(req);
    if (req.url === "/api/desktop/config") {
      calls.push({ action: input.action, computer: input.computer, claim: input.claim });
      if (input.action === "push") return failPush ? json({ error: "sandbox busy" }, 503) : json({ ok: true });
      if (input.claim === true && input.computer) {
        owner = input.computer;
        return json({ url: `${websiteUrl}/r2/config.tgz`, owner });
      }
      if (input.computer?.id !== owner.id) return json({ skipped: true, owner });
      return json({ url: `${websiteUrl}/r2/config.tgz`, owner });
    }
    if (req.url === "/api/desktop/logins") return json({ claude: false, codex: false, pi: false, github: false });
    if (input.action === "threads") return json({ error: "Invalid sandbox request." }, 400);
    if (input.action === "awake") return json({ sandboxes: [] });
    return json({ ok: true });
  });
  websiteUrl = await listen(websiteServer);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "owner@example.com" }, undefined, websiteUrl, "a".repeat(64));
    await service.sandboxes.copyMacConfig(() => true, true);
    expect(puts).toBe(0);
    expect(calls.map((c) => c.action)).toEqual(["upload"]);
    expect(service.sandboxes.configOwner).toEqual(owner);
    expect(service.sandboxes.configIssue).toBeNull();
    const skippedStatus = (await (await harness.app.request("/api/v1/cloudroom/account")).json()) as { skillsOwnedBy: { id: string; name: string } | null };
    expect(skippedStatus.skillsOwnedBy).toEqual(owner);

    // Subsequent upload attempt short-circuits locally without calling the website again.
    await service.sandboxes.copyMacConfig(() => true, true);
    expect(calls.length).toBe(1);
    expect(puts).toBe(0);

    // Explicit claim transfers ownership and uploads; even if awake push fails, route returns 200 with owner + issue.
    failPush = true;
    const claimed = await harness.app.request("/api/v1/cloudroom/account/skills", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ claim: true }),
    });
    expect(claimed.status).toBe(200);
    const payload = (await claimed.json()) as { owner: { id: string; name: string } | null; computerId: string | null; devBlocked: boolean; issue: string | null };
    expect(payload.computerId).toMatch(/^[a-f0-9]{12}$/);
    expect(payload.owner?.id).toBe(payload.computerId);
    expect(payload.devBlocked).toBe(false);
    expect(payload.issue).toContain("awake sandboxes could not get them yet");
    expect(puts).toBe(1);
    expect(calls.slice(1).map((c) => ({ action: c.action, claim: c.claim }))).toEqual([
      { action: "upload", claim: true },
      { action: "push", claim: undefined },
    ]);
    const ownedStatus = (await (await harness.app.request("/api/v1/cloudroom/account")).json()) as { skillsOwnedBy: { id: string; name: string } | null };
    expect(ownedStatus.skillsOwnedBy).toBeNull();
  } finally {
    service.stop();
    websiteServer.close();
    await harness.cleanup();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    await rm(home, { recursive: true, force: true });
  }
});

it("falls back once to legacy upload when an older website rejects computer identity with 400", async () => {
  const home = await mkdtemp(join(tmpdir(), "cloudroom-skills-legacy-"));
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  await mkdir(join(home, ".agents/skills/demo"), { recursive: true });
  await writeFile(join(home, ".agents/skills/demo/SKILL.md"), "---\nname: demo\ndescription: Demo skill\n---\nHello\n");
  const harness = await createTestAppHarness();
  const service = cloudroom(harness.deps);
  const configBodies: Record<string, unknown>[] = [];
  let puts = 0;
  let websiteUrl = "";
  const websiteServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.method === "PUT" && req.url === "/r2/config.tgz") {
      for await (const _chunk of req) { /* drain */ }
      puts += 1;
      res.writeHead(200);
      res.end();
      return;
    }
    const input = await body(req);
    if (req.url === "/api/desktop/config") {
      configBodies.push(input);
      if (input.action === "push") return json({ ok: true });
      if (Object.keys(input).length !== 1) return json({ error: "Invalid config request." }, 400);
      return json({ url: `${websiteUrl}/r2/config.tgz` });
    }
    if (req.url === "/api/desktop/logins") return json({ claude: false, codex: false, pi: false, github: false });
    if (input.action === "threads") return json({ error: "Invalid sandbox request." }, 400);
    if (input.action === "awake") return json({ sandboxes: [] });
    return json({ ok: true });
  });
  websiteUrl = await listen(websiteServer);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "legacy@example.com" }, undefined, websiteUrl, "a".repeat(64));
    await service.sandboxes.copyMacConfig(() => true, true);
    expect(puts).toBe(1);
    expect(configBodies.map((entry) => Object.keys(entry).sort())).toEqual([
      ["action", "computer"],
      ["action"],
      ["action"],
    ]);
  } finally {
    service.stop();
    websiteServer.close();
    await harness.cleanup();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    await rm(home, { recursive: true, force: true });
  }
});

it("copies Claude Code's org skills to Cloud as plain .claude/skills, where a personal or earlier org skill of the same name wins (#4053)", async () => {
  const home = await mkdtemp(join(tmpdir(), "cloudroom-org-skills-"));
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  const skill = async (path: string, text = path) => {
    await mkdir(join(home, path), { recursive: true });
    await writeFile(
      join(home, path, "SKILL.md"),
      `---\ndescription: ${text}\n---\n`,
    );
  };
  const account = "0f1e2d3c-4b5a-4968-8776-655443322110";
  // Over ustar's 100-byte name both before and after the move, so the header's prefix field moves too.
  const deep =
    "pdf/ooxml/schemas/ISO-IEC29500-4_2016/microsoft-office-extended-properties-v2";
  await skill(".claude/skills/mine");
  await skill(`.claude/skills/synced/${account}/mine`);
  await skill(`.claude/skills/synced/${account}/pdf`, "first org");
  await skill(".claude/skills/synced/zz-org/pdf", "second org");
  await skill(`.claude/skills/synced/${account}/${deep}`);
  const harness = await createTestAppHarness();
  const service = cloudroom(harness.deps);
  const out = await mkdtemp(join(tmpdir(), "cloudroom-org-skills-out-"));
  let uploaded = Buffer.alloc(0);
  let websiteUrl = "";
  const websiteServer = createServer(async (req, res) => {
    const json = (value: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.method === "PUT") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      uploaded = Buffer.concat(chunks);
      res.writeHead(200);
      res.end();
      return;
    }
    const input = await body(req);
    if (req.url === "/api/desktop/config")
      return json(
        input.action === "upload"
          ? { url: `${websiteUrl}/r2/config.tgz` }
          : { ok: true },
      );
    if (req.url === "/api/desktop/logins")
      return json({ claude: false, codex: false, pi: false, github: false });
    return json(input.action === "awake" ? { sandboxes: [] } : { ok: true });
  });
  websiteUrl = await listen(websiteServer);
  try {
    expect((await macSkills()).map(({ name, paths }) => [name, paths])).toEqual(
      [
        ["mine", [".claude/skills/mine"]],
        ["pdf", [`.claude/skills/synced/${account}/pdf`]],
      ],
    );
    await service.configure(
      null,
      { id: "11111111-1111-4111-8111-111111111111", email: "org@example.com" },
      undefined,
      websiteUrl,
      "a".repeat(64),
    );
    await service.sandboxes.copyMacConfig(() => true, true);
    // GNU tar checks every header's checksum while listing.
    execFileSync("tar", ["-xzf", "-", "-C", out], { input: uploaded });
    expect(
      execFileSync("tar", ["-tzf", "-"], { input: uploaded, encoding: "utf8" })
        .split("\n")
        .filter(Boolean)
        .sort(),
    ).toEqual([
      ".claude/skills/mine/",
      ".claude/skills/mine/SKILL.md",
      ".claude/skills/pdf/",
      ".claude/skills/pdf/SKILL.md",
      ".claude/skills/pdf/ooxml/",
      ".claude/skills/pdf/ooxml/schemas/",
      ".claude/skills/pdf/ooxml/schemas/ISO-IEC29500-4_2016/",
      `.claude/skills/${deep}/`,
      `.claude/skills/${deep}/SKILL.md`,
    ]);
    expect(
      await readFile(join(out, ".claude/skills/pdf/SKILL.md"), "utf8"),
    ).toContain("first org");
  } finally {
    service.stop();
    websiteServer.close();
    await harness.cleanup();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    await rm(home, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

it("preserves cached harness models when a sandbox capabilities poll returns models: null", async () => {
  const base = { version: 1, repository: "/code", stop: true, resume: true, launch_settings: true, workspaces: true, direct_workspaces: true };
  const full = capabilitiesSchema.parse({
    ...base,
    harnesses: [
      { id: "codex", model: "gpt-6-astra", models: [{ model: "gpt-6-astra", reasoning_levels: ["low", "high", "xhigh"] }] },
      { id: "claude-code", model: "claude-opus-5-5", models: [{ model: "claude-opus-5-5", reasoning_levels: ["low", "high", "xhigh"] }] },
      { id: "antigravity", model: "default", prompt_reasoning: true, models: [{ model: "gemini-4-neon", reasoning_levels: ["low", "medium", "high", "xhigh"] }] },
    ],
  });
  const degraded = capabilitiesSchema.parse({
    ...base,
    queue_reorder: true,
    harnesses: [
      { id: "codex", model: "gpt-6-astra", models: null },
      { id: "claude-code", model: "claude-opus-5-5", models: null },
      { id: "antigravity", model: "default", prompt_reasoning: true, models: null },
    ],
  });
  const refreshed = capabilitiesSchema.parse({
    ...base,
    harnesses: [
      { id: "antigravity", model: "default", prompt_reasoning: true, models: [{ model: "gemini-4-neon", reasoning_levels: ["low", "medium", "high", "xhigh"] }, { model: "gemini-4-carbon", reasoning_levels: ["low", "medium", "high"] }] },
    ],
  });

  // Switch-time merge keeps live null so failed probes still surface; cache merge preserves known models and accepts fresh lists.
  expect(mergeKnownHarnessModels(degraded, full).harnesses.map((h) => h.models)).toEqual([null, null, null]);
  expect(mergeKnownHarnessModels(degraded, full, true).harnesses.map((h) => h.models?.length)).toEqual([1, 1, 1]);
  expect(mergeKnownHarnessModels(refreshed, full, true).harnesses[0]?.models?.length).toBe(2);

  // End-to-end: rememberCapabilities via status() keeps cached models across a degraded sandbox poll.
  const harness = await createTestAppHarness();
  const service = cloudroom(harness.deps);
  const websiteServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    const input = await body(req);
    if (req.url === "/api/desktop/logins") return json({ claude: false, codex: false, pi: false, github: false });
    if (input.action === "capabilities") return json({ capabilities: degraded });
    if (input.action === "awake") return json({ sandboxes: [] });
    return json({ ok: true });
  });
  const websiteUrl = await listen(websiteServer);
  const cachePath = join(harness.deps.config.dataDir, "cloudroom-capability-cache.json");
  try {
    await writeFile(cachePath, JSON.stringify(full));
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "cache@example.com" }, undefined, websiteUrl, "a".repeat(64));
    let latest = await service.status();
    await vi.waitFor(async () => {
      latest = await service.status();
      expect(latest.queue_reorder).toBe(true);
      // Status can see the new capabilities before the background write finishes.
      const onDisk = JSON.parse(await readFile(cachePath, "utf8")) as { queue_reorder?: boolean; harnesses: { id: string; models?: unknown[] }[] };
      expect(onDisk.queue_reorder).toBe(true);
      expect(onDisk.harnesses.find((h) => h.id === "antigravity")?.models).toHaveLength(1);
    }, { timeout: 5_000 });
    expect(latest.harnesses?.find((h) => h.id === "antigravity")?.models).toEqual([{ model: "gemini-4-neon", reasoning_levels: ["low", "medium", "high", "xhigh"] }]);
    expect(latest.harnesses?.find((h) => h.id === "codex")?.models).toEqual([{ model: "gpt-6-astra", reasoning_levels: ["low", "high", "xhigh"] }]);
    expect(latest.harnesses?.find((h) => h.id === "claude-code")?.models).toEqual([{ model: "claude-opus-5-5", reasoning_levels: ["low", "high", "xhigh"] }]);
  } finally {
    service.stop();
    websiteServer.close();
    await harness.cleanup();
  }
});

it("out of credits, a transfer to Local survives an overlapping thread view wake and gets its own refusal text", async () => {
  const { SandboxDirectory } = await import("../../src/services/cloudroom/sandboxes.js");
  const account = "You are out of Cloud Credits.", transfer = "This thread already used its out-of-credits transfer window.";
  const triggers: unknown[] = [];
  const signal = () => { let resolve = () => {}; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
  let release = () => {}, passes = true, arrived = signal();
  const website = createServer(async (req, res) => {
    const input = await body(req);
    if (input.action !== "wake") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end("{}"); }
    triggers.push(input.trigger);
    const held = new Promise<void>(resolve => { release = resolve; });
    arrived.resolve();
    await held;
    const exit = input.trigger === "teleport_local";
    res.writeHead(exit && passes ? 200 : 429, { "Content-Type": "application/json" });
    res.end(JSON.stringify(exit && passes
      ? { thread: input.thread, state: "awake", generation: 1, issue: null, origin: "http://127.0.0.1:1", token: "t".repeat(64) }
      : { error: account, code: "cloud_usage_limit", ...(exit ? { transferMessage: transfer } : {}) }));
  });
  const url = await listen(website);
  // No agent CLIs here: their version checks would only slow each wake.
  const dir = await mkdtemp(join(tmpdir(), "exit-wake-"));
  for (const name of ["PATH", "HOME"]) vi.stubEnv(name, dir);
  const directory = new SandboxDirectory(async () => ({ website: url, userId: "u", token: "u".repeat(64) }));
  const project = { id: "p", repository: null, folder: "/tmp" };
  const asked = async () => { await arrived.promise; arrived = signal(); };
  try {
    // A view's ordinary wake is refused while a transfer waits on it: the transfer asks again as an exit and gets out.
    const view = directory.connection("thr_a", project, true, "thread_view");
    await asked();
    const exit = directory.connection("thr_a", project, true, "teleport_local");
    release();
    await expect(view).rejects.toThrow(account);
    await asked();
    release();
    await expect(exit).resolves.toEqual({ url: "http://127.0.0.1:1", token: "t".repeat(64) });
    expect(triggers).toEqual(["thread_view", "teleport_local"]);

    // A refused transfer shows its own advice; a view sharing that wake keeps the account message and asks nothing more.
    passes = false; triggers.length = 0;
    const refusedExit = directory.connection("thr_b", project, true, "teleport_local");
    await asked();
    const sharedView = directory.connection("thr_b", project, true, "thread_view");
    release();
    await expect(refusedExit).rejects.toThrow(transfer);
    await expect(sharedView).rejects.toThrow(account);
    expect(triggers).toEqual(["teleport_local"]);
  } finally {
    directory.reset();
    vi.unstubAllEnvs();
    website.closeAllConnections(); website.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

it("a transfer to Local retries a busy claim once, never a busy wake that started, and stops when its thread changes", async () => {
  const wakes: string[] = [];
  let answers: { status: number; code?: string }[] = [];
  let held = () => {};
  const arrived = new Promise<void>(resolve => { held = resolve; });
  const website = createServer(async (req, res) => {
    const input = await body(req);
    if (input.action !== "wake") return res.end("{}");
    wakes.push(input.thread);
    const answer = answers.shift() ?? { status: 200 };
    if (answer.status === 0) return held(); // Held until the test closes it.
    res.writeHead(answer.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(answer.status === 200
      ? { thread: input.thread, state: "awake", generation: 1, issue: null, origin: "http://127.0.0.1:1", token: "t".repeat(64) }
      : { error: "This sandbox is busy with another operation. Try again in a few seconds.", code: answer.code }));
  });
  const url = await listen(website);
  const dir = await mkdtemp(join(tmpdir(), "busy-exit-"));
  for (const name of ["PATH", "HOME"]) vi.stubEnv(name, dir);
  const directory = new SandboxDirectory(async () => ({ website: url, userId: "u", token: "u".repeat(64) }));
  const project = { id: "p", repository: null, folder: "/tmp" };
  try {
    answers = [{ status: 409, code: "sandbox_claim_busy" }];
    await expect(directory.connection("thr_a", project, true, "teleport_local")).resolves.toEqual({ url: "http://127.0.0.1:1", token: "t".repeat(64) });
    expect(wakes).toEqual(["thr_a", "thr_a"]);

    // Busy after the claim may have started work, so the transfer stops with the website's answer.
    wakes.length = 0; answers = [{ status: 409, code: "sandbox_busy" }];
    await expect(directory.connection("thr_b", project, true, "teleport_local")).rejects.toThrow(/busy/);
    expect(wakes).toEqual(["thr_b"]);

    wakes.length = 0; answers = [{ status: 0 }];
    const waiting = directory.connection("thr_c", project, true, "teleport_local");
    await arrived;
    directory.cancelTransferWake("thr_c");
    await expect(waiting).rejects.toMatchObject({ code: "transfer_changed" });
  } finally {
    directory.reset();
    vi.unstubAllEnvs();
    website.closeAllConnections(); website.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

it("Uncensored re-asks 10 minutes after a 'not eligible' answer, so bought credits unlock it the same day (#4164)", async () => {
  const harness = await createTestAppHarness();
  const service = cloudroom(harness.deps);
  let eligible = false, calls = 0;
  const websiteServer = createServer(async (req, res) => {
    await body(req);
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url !== "/api/desktop/uncensored") return res.end("{}");
    calls++;
    res.end(JSON.stringify(eligible ? { eligible, accepted: true, token: "fake-token", expiresAt: Date.now() + 86_400_000 } : { eligible }));
  });
  const nowSpy = vi.spyOn(Date, "now");
  let fakeNow = Date.now();
  nowSpy.mockImplementation(() => fakeNow);
  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, await listen(websiteServer), "a".repeat(64));
    service.stop();
    expect(await service.sandboxes.uncensored()).toEqual({ eligible: false });
    eligible = true; // Credits bought.
    fakeNow += 599_000;
    expect(await service.sandboxes.uncensored()).toEqual({ eligible: false });
    fakeNow += 2_000;
    expect(await service.sandboxes.uncensored()).toMatchObject({ token: "fake-token" });
    fakeNow += 3_600_000;
    expect(await service.sandboxes.uncensored()).toMatchObject({ token: "fake-token" });
    expect(calls).toBe(2);
  } finally { nowSpy.mockRestore(); service.stop(); websiteServer.close(); await harness.cleanup(); }
});

it.each(["CLI", "desktop"])("rechecks a denied Uncensored turn when %s usage shows a top-up (#5309)", async (source) => {
  let extra = 100, checks = 0;
  const website = createServer(async (req, res) => {
    const input = await body(req);
    res.writeHead(200, { "Content-Type": "application/json" });
    if (input.action === "mode") return res.end(JSON.stringify({ sandboxes: true, plan: "free" }));
    if (input.action === "usage" || input.action === "usage_view")
      return res.end(JSON.stringify({ plan: "free", credits: 0, credits_limit: 1000, extra_credits: extra }));
    checks++;
    res.end(JSON.stringify(extra >= 10_000 ? { eligible: true, accepted: true, token: "fake-token", expiresAt: Date.now() + 60_000,
      models: [{ id: "test" }], baseUrl: "http://localhost" } : { eligible: false }));
  });
  const url = await listen(website);
  const directory = new SandboxDirectory(async () => ({ website: url, userId: "u", token: "u".repeat(64) }));
  const usage = () => source === "CLI" ? directory.usageView() : directory.refreshUsageNow();
  const now = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    await usage();
    await expect(directory.uncensoredForTurn()).rejects.toMatchObject({ status: 403 });
    clock.mockReturnValue(now + 30_000);
    await usage();
    await expect(directory.uncensoredForTurn()).rejects.toMatchObject({ status: 403 });
    expect(checks).toBe(1);
    extra += 10_000;
    clock.mockReturnValue(now + 60_000);
    await usage();
    await expect(directory.uncensoredForTurn()).resolves.toMatchObject({ token: "fake-token" });
  } finally { clock.mockRestore(); directory.reset(); website.close(); }
});

it("a spawn that lands on the account's own idle VPS skips a cached Cloud credits refusal, and its wake keeps the credits notice (#4424)", async () => {
  const account = "You used your Free plan's 1,000 Cloud Credits.";
  let vps: Record<string, unknown> = { connected: true, useForCloud: true, health: {}, busy: null };
  const website = createServer(async (req, res) => {
    const input = await body(req), refused = input.action === "wake" && input.thread !== "thr_vps";
    res.writeHead(refused ? 429 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(req.url === "/api/desktop/vps" ? vps : refused ? { error: account, code: "cloud_usage_limit" }
      : input.action === "wake" ? { thread: input.thread, state: "awake", generation: 1, issue: null, origin: "http://127.0.0.1:1", token: "t".repeat(64), vps: true } : { sandboxes: true, limited: true }));
  });
  const dir = await mkdtemp(join(tmpdir(), "vps-refusal-"));
  for (const name of ["PATH", "HOME"]) vi.stubEnv(name, dir);
  const url = await listen(website), directory = new SandboxDirectory(async () => ({ website: url, userId: "u", token: "u".repeat(64) }));
  const project = { id: "p", repository: null, folder: "/tmp" };
  try {
    // Just restarted, no VPS status read yet. An older Cloud thread's wake is refused for credits.
    await expect(directory.connection("thr_old", project, true, "thread_view")).rejects.toThrow(account);
    expect([await directory.startRefusal(), await directory.startRefusal("cloud")]).toEqual([null, account]);
    // The spawned thread wakes on the VPS: the blocked Cloud thread still shows it is out of credits.
    await directory.connection("thr_vps", project, true, "thread_view");
    expect(directory.usageLimited()).toBe(true);
    vps = { ...vps, busy: "disk full" };
    expect(await directory.startRefusal()).toBe(account);
    vps = { ...vps, busy: null, useForCloud: false };
    expect([await directory.startRefusal(), await directory.startRefusal("vps")]).toEqual([account, null]);
  } finally { directory.reset(); vi.unstubAllEnvs(); website.closeAllConnections(); website.close(); await rm(dir, { recursive: true, force: true }); }
}, 20_000);

it("blocks Cloud spawns only until the rolling thread cap resets (#6132)", async () => {
  const reset = Date.parse("2026-12-31T21:27:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(reset - 60_000);
  const versions = vi.spyOn(await import("../../src/services/cloudroom/harness-versions.js"), "macHarnessVersions").mockResolvedValue({});
  const directory = new SandboxDirectory(async () => ({ website: "https://example.test", userId: "u", token: "test" }));
  const error = "You started 5 new Cloud threads in the last hour. The next one can start at Dec 31, 21:27 UTC.";
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) =>
    JSON.parse(String(init.body)).action === "wake"
      ? Response.json({ code: "cloud_thread_limit", error }, { status: 429 })
      : Response.json({ sandboxes: true, plan: "free" }));
  try {
    await expect(directory.connection("thr_old", { id: "p", repository: null, folder: "/tmp" }, true)).rejects.toThrow(error);
    clock.mockReturnValue(reset - 1);
    expect(await directory.startRefusal("cloud")).toBe(error);
    clock.mockReturnValue(reset);
    expect(await directory.startRefusal("cloud")).toBeNull();
  } finally { directory.reset(); clock.mockRestore(); versions.mockRestore(); vi.unstubAllGlobals(); }
});

it("caps new starts at a minute offline and keeps the deadline when an early retry finds a busy lock", async () => {
  const versions = vi.spyOn(await import("../../src/services/cloudroom/harness-versions.js"), "macHarnessVersions").mockResolvedValue({});
  let now = Date.now(), online = false;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const directory = new SandboxDirectory(async () => ({ website: "https://example.test", userId: "u", token: "test" }));
  const thread = "thr_offline", project = { id: "p", repository: null, folder: "/tmp" };
  const wake = () => directory.connection(thread, project, true);
  const retries: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    if (!online) throw new TypeError("offline");
    const request = JSON.parse(String(init.body));
    if (request.action === "awake") return Response.json({ sandboxes: [] });
    retries.push(request.trigger);
    if (retries.length === 1) return Response.json({ code: "sandbox_claim_busy", error: "busy" }, { status: 409 });
    return Response.json({ thread, state: "awake", generation: 1, issue: null, origin: "http://127.0.0.1:1", token: "t".repeat(64) });
  });
  try {
    directory.firstWakeHints(thread, { harness: "codex" });
    for (const seconds of [2, 2, 2, 5, 10, 20, 40]) {
      await expect(wake()).rejects.toThrow("offline");
      now += seconds * 1000;
    }
    await expect(wake()).rejects.toThrow("offline");
    await expect(wake()).rejects.toThrow("Retrying in 60 seconds");
    expect(directory.reconnectReason(thread)).toBe("Could not connect to Cloudroom. Retrying automatically.");
    await directory.discover();
    now += 10_000;
    online = true;
    await directory.discover();
    await expect(wake()).rejects.toThrow("busy");
    await expect(wake()).rejects.toThrow("Retrying in 50 seconds");
    now += 50_000;
    await expect(wake()).resolves.toMatchObject({ url: "http://127.0.0.1:1" });
    expect(retries).toEqual(["retry", "retry"]);
    expect(directory.reconnectReason(thread)).toBeUndefined();
  } finally { clock.mockRestore(); versions.mockRestore(); vi.unstubAllGlobals(); }
});

it("local wake caps 10-minute idle backoff to 60 s and noteRemoteAwake survives in-flight polls and failed preloads", async () => {
  let awakeCalls = 0, holdAwake = false, awakeList: unknown[] = [];
  const gate = { release: () => {}, entered: () => {} };
  const inAwake = new Promise<void>(resolve => { gate.entered = resolve; });
  const website = createServer(async (req, res) => {
    const input = await body(req);
    if (input.action === "awake") {
      awakeCalls++;
      if (holdAwake) { gate.entered(); await new Promise<void>(resolve => { gate.release = resolve; }); }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ sandboxes: awakeList, runs: [], recheck_ms: 600_000 }));
    }
    if (input.action === "wake" && input.thread === "thr_bad_preload") {
      res.writeHead(503, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "unavailable" }));
    }
    if (input.action === "wake") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ thread: input.thread, state: "awake", generation: 1, issue: null, origin: "http://127.0.0.1:1", token: "t".repeat(64) }));
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });
  const dir = await mkdtemp(join(tmpdir(), "awake-backoff-"));
  for (const name of ["PATH", "HOME"]) vi.stubEnv(name, dir);
  const nowSpy = vi.spyOn(Date, "now");
  let fakeNow = Date.now();
  nowSpy.mockImplementation(() => fakeNow);
  const url = await listen(website), directory = new SandboxDirectory(async () => ({ website: url, userId: "u", token: "u".repeat(64) }));
  let remoteNudges = 0;
  directory.onRemoteAwake = () => { remoteNudges++; };
  const project = { id: "p", repository: null, folder: "/tmp" };
  try {
    // Pre-seed remote wake still nudges immediately.
    directory.noteRemoteAwake(["thr_preseed"]);
    expect(remoteNudges).toBe(1);
    // Idle poll sets 10 min backoff; local wake pulls awakeNext in to <= 60 s so awakeSandboxes() stays fresh past 120 s.
    await directory.discover();
    expect(awakeCalls).toBe(1);
    await directory.connection("thr_local", project, true, "thread_view");
    awakeList = [{ thread: "thr_local", origin: "http://127.0.0.1:1", token: "t".repeat(64) }];
    fakeNow += 61_000;
    await directory.discover();
    expect(awakeCalls).toBe(2);
    fakeNow += 130_000;
    expect(directory.awakeSandboxes().map(s => s.thread)).toEqual(["thr_local"]);
    // Failed preload does not suppress a remote wake for that thread, and noteRemoteAwake beats an in-flight awake poll.
    await expect(directory.connection("thr_bad_preload", project, true, "thread_view")).rejects.toThrow();
    awakeList = [];
    holdAwake = true;
    fakeNow += 601_000;
    const inflight = directory.discover();
    await inAwake;
    directory.noteRemoteAwake(["thr_bad_preload"]);
    expect(remoteNudges).toBe(2);
    gate.release();
    await inflight;
    holdAwake = false;
    await directory.discover();
    expect(awakeCalls).toBe(4);
  } finally { nowSpy.mockRestore(); directory.reset(); vi.unstubAllEnvs(); website.closeAllConnections(); website.close(); await rm(dir, { recursive: true, force: true }); }
}, 20_000);

it("gates Organization system prompts on confirmed Default sandbox reach for new, forked, and recovered threads (#5280)", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  setProjectGitRemoteUrlIfMissing(harness.db, harness.deps.hub, project.id, "https://github.com/acme/widgets.git");
  const service = cloudroom(harness.deps);

  const ORG_RULE = "ORG_SECRET_TEAM_RULE_5280";
  const DIRECTOR_RULE = "DIRECTOR_RULE_5280";
  const orgExcluded = new Set<string>();
  setPluginAgentContributions({
    listInstructionContributions: () => [
      {
        pluginId: "organization",
        provider: ({ threadId }: { threadId: string }) =>
          orgExcluded.has(threadId) ? null : `Your team's organization, Acme, has these rules for acme/widgets:\n${ORG_RULE}`,
      },
      { pluginId: DIRECTOR_PLUGIN_ID, provider: () => DIRECTOR_RULE },
    ],
  } as never);

  type ReachMode =
    | { wakeReach: { keys: string[] | null; environment: string | null; allow_mac: boolean } }
    | { wakeReach: undefined; secrets: Record<string, unknown> };
  const modes = new Map<string, ReachMode>();
  let nextMode: ReachMode = { wakeReach: { keys: null, environment: "cenv_isolated000001", allow_mac: false } };
  const secretCalls: string[] = [];
  const starts: { thread_id?: string; system_prompt?: string }[] = [];
  const teleports: { thread_id?: string; system_prompt?: string }[] = [];
  const liveSessions = new Set<string>(["cr_source_named"]);
  let coreUrl = "";

  const coreServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.url === "/v1/health") return json({});
    if (req.url === "/v1/ready") return json({ ready: true });
    if (req.url?.startsWith("/v1/capabilities")) {
      return json({
        version: 1, repository: "/code", stop: true, resume: true, launch_settings: true,
        workspaces: true, direct_workspaces: true, root_workspace: true, command_guard: true,
        system_prompt: true, room_ids: true, fork: true, harnesses: [{ id: "claude-code", model: "test-model" }],
      });
    }
    if (req.url === "/v1/sessions" && req.method === "GET") {
      return json({ total: liveSessions.size, sessions: [...liveSessions].map((session_id) => ({ session_id, harness: "claude-code", state: "idle", last_sequence: 0 })) });
    }
    const sessionGet = req.url?.match(/^\/v1\/sessions\/([^/]+)$/);
    if (req.method === "GET" && sessionGet) {
      return json({ session_id: sessionGet[1], harness: "claude-code", state: "idle", current_request: null, last_sequence: 0, receipts: {} });
    }
    const wsGet = req.url?.match(/^\/v1\/sessions\/([^/]+)\/workspace$/);
    if (req.method === "GET" && wsGet) {
      if (wsGet[1] === "cr_source_named") return json({ path: "/code/source", branch: "main", head: null });
      return json({}, 404);
    }
    if (req.url?.includes("/stream?")) {
      const sid = req.url.match(/^\/v1\/sessions\/([^/]+)\/stream/)?.[1];
      if (!sid || !liveSessions.has(sid)) return json({ error: "session not found" }, 404);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`id: 1\nevent: record\ndata: ${JSON.stringify({ sequence: 1, session_id: sid, kind: "state", data: { state: "idle" } })}\n\n`);
      return;
    }
    if (req.url === "/v1/vm/run" && req.method === "POST") {
      const input = await body(req) as { command?: string };
      const cmd = input.command ?? "";
      const nativeLine = Buffer.from(JSON.stringify({ type: "assistant", uuid: "a1", message: { role: "assistant", content: "ok" } }) + "\n");
      if (cmd.includes(".claude/projects") && cmd.startsWith("find ")) {
        return json({ code: 0, stdout: Buffer.from("/home/user/.claude/projects/p/native-src.jsonl\n").toString("hex"), stderr: "", truncated: false });
      }
      if (cmd.includes("wc -c") && cmd.includes("native-src.jsonl")) {
        return json({ code: 0, stdout: Buffer.from(`${nativeLine.length}\n`).toString("hex"), stderr: "", truncated: false });
      }
      if (cmd.includes("tail -c") && cmd.includes("native-src.jsonl")) {
        return json({ code: 0, stdout: nativeLine.toString("hex"), stderr: "", truncated: false });
      }
      return json({ code: 0, stdout: "", stderr: "", truncated: false });
    }
    if (req.url === "/v1/teleports" && req.method === "POST") {
      const input = await body(req) as { request_id: string; thread_id?: string; system_prompt?: string };
      teleports.push({ thread_id: input.thread_id, system_prompt: input.system_prompt });
      return json({ id: input.request_id, state: "uploading" }, 202);
    }
    if (req.url?.match(/^\/v1\/teleports\/[^/]+\/files\//) && req.method === "POST") {
      for await (const _chunk of req) { /* drain */ }
      return json({ state: "uploading" }, 200);
    }
    const activateMatch = req.url?.match(/^\/v1\/teleports\/([^/]+)\/activate$/);
    if (activateMatch && req.method === "POST") {
      await body(req);
      const session_id = `cr_${activateMatch[1]}`;
      liveSessions.add(session_id);
      return json({ id: activateMatch[1], state: "activated", session_id }, 200);
    }
    const input = await body(req) as { request_id?: string; thread_id?: string; system_prompt?: string };
    if (req.url === "/v1/sessions" && req.method === "POST") {
      const session_id = `cr_${input.request_id}`;
      liveSessions.add(session_id);
      starts.push({ thread_id: input.thread_id, system_prompt: input.system_prompt });
      return json({ session_id, receipt: { request_id: input.request_id, command: "start", input, state: "accepted" }, saving: {} }, 202);
    }
    const promptMatch = req.url?.match(/^\/v1\/sessions\/([^/]+)\/(prompts|rewind)$/);
    if (promptMatch) {
      const sid = promptMatch[1]!;
      if (!liveSessions.has(sid)) return json({ error: "session not found" }, 404);
      return json({ session_id: sid, receipt: { request_id: input.request_id, command: promptMatch[2] === "rewind" ? "rewind" : "prompt", input, state: "accepted" }, saving: {} }, 202);
    }
    return json({ error: "session not found" }, 404);
  });

  const websiteServer = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    const input = await body(req) as { action?: string; thread?: string };
    if (req.url === "/api/desktop/logins") return json({ claude: false, codex: false, pi: false, github: false });
    if (input.action === "threads") return json({ error: "Invalid sandbox request." }, 400);
    if (input.action === "label") return json({ saved: true });
    if (input.action === "awake") return json({ sandboxes: [] });
    if (input.action === "secrets") {
      const id = input.thread ?? "";
      secretCalls.push(id);
      const mode = modes.get(id) ?? nextMode;
      if ("secrets" in mode) return json(mode.secrets);
      const { environment, keys, allow_mac } = mode.wakeReach;
      return json({ secrets: environment ? [] : keys, keys, allow_mac, found: true, environment });
    }
    if (input.action === "wake") {
      const id = input.thread ?? "";
      const mode = modes.get(id) ?? nextMode;
      if (!modes.has(id)) modes.set(id, mode);
      return json({
        thread: id, state: "awake", generation: 1, issue: null, origin: coreUrl, token: "t".repeat(64),
        ...(mode.wakeReach ? { reach: mode.wakeReach } : {}),
      });
    }
    return json({ ok: true });
  });

  coreUrl = await listen(coreServer);
  const websiteUrl = await listen(websiteServer);
  const post = (path: string, value: unknown) => harness.app.request(`/api/v1${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
  });
  const baseRequest = {
    executionTarget: "cloud" as const, projectId: project.id, providerId: "claude-code", origin: "app" as const,
    model: "test-model", reasoningLevel: "medium" as const, environment: { type: "project-default" as const },
    input: [{ type: "text" as const, text: "hello", mentions: [] }],
  };

  try {
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "org@example.com" }, undefined, websiteUrl, "a".repeat(64));

    // 1. New Cloud thread auto-matched to a Named Cloud Environment on wake (no cloudEnvironmentId passed, brand-new thread not in org excluded).
    nextMode = { wakeReach: { keys: null, environment: "cenv_isolated000001", allow_mac: false } };
    const namedRes = await post("/threads", { ...baseRequest, requestId: "new-named" });
    expect(namedRes.status, await namedRes.clone().text()).toBe(201);
    const namedThread = await namedRes.json() as { id: string };
    await waitFor(() => starts.some((s) => s.thread_id === namedThread.id), "named start", 15_000);
    expect(JSON.parse(command(harness.db, `first_${namedThread.id}`)!.input).system_prompt ?? "").not.toContain(ORG_RULE);
    const namedStart = starts.find((s) => s.thread_id === namedThread.id)!;
    expect(namedStart.system_prompt).not.toContain(ORG_RULE);
    expect(namedStart.system_prompt).toContain(DIRECTOR_RULE);

    // 2. New Cloud thread confirmed in Default environment receives Organization rules without extra secrets calls.
    nextMode = { wakeReach: { keys: null, environment: null, allow_mac: true } };
    const defaultRes = await post("/threads", { ...baseRequest, requestId: "new-default" });
    expect(defaultRes.status).toBe(201);
    const defaultThread = await defaultRes.json() as { id: string };
    await waitFor(() => starts.some((s) => s.thread_id === defaultThread.id), "default start");
    const defaultStart = starts.find((s) => s.thread_id === defaultThread.id)!;
    expect(defaultStart.system_prompt).toContain(ORG_RULE);
    expect(defaultStart.system_prompt).toContain(DIRECTOR_RULE);
    expect(secretCalls).toEqual([]);

    // 3. Fail-closed when environment cannot be confirmed (wake omits reach and secrets omits environment).
    nextMode = { wakeReach: undefined, secrets: { secrets: null, found: true } };
    const unconfirmedRes = await post("/threads", { ...baseRequest, requestId: "new-unconfirmed" });
    expect(unconfirmedRes.status).toBe(201);
    const unconfirmedThread = await unconfirmedRes.json() as { id: string };
    await waitFor(() => starts.some((s) => s.thread_id === unconfirmedThread.id), "unconfirmed start");
    const unconfirmedStart = starts.find((s) => s.thread_id === unconfirmedThread.id)!;
    expect(unconfirmedStart.system_prompt).not.toContain(ORG_RULE);
    expect(unconfirmedStart.system_prompt).toContain(DIRECTOR_RULE);
    expect(secretCalls).toContain(unconfirmedThread.id);

    // A missing sandbox row is not confirmation, even when the response defaults environment to null.
    nextMode = { wakeReach: undefined, secrets: { secrets: null, found: false, environment: null } };
    const missingRes = await post("/threads", { ...baseRequest, requestId: "missing-sandbox" });
    expect(missingRes.status).toBe(201);
    const missing = await missingRes.json() as { id: string };
    await waitFor(() => starts.some((s) => s.thread_id === missing.id), "missing sandbox start");
    const missingStart = starts.find((s) => s.thread_id === missing.id)!;
    expect(missingStart.system_prompt).not.toContain(ORG_RULE);
    expect(missingStart.system_prompt).toContain(DIRECTOR_RULE);

    // 4. Fallback via action: "secrets" when wake omits reach: confirmed Default gets org rules; confirmed Named does not.
    nextMode = { wakeReach: undefined, secrets: { secrets: null, keys: null, allow_mac: true, found: true, environment: null } };
    const fallbackDefaultRes = await post("/threads", { ...baseRequest, requestId: "fallback-default" });
    expect(fallbackDefaultRes.status).toBe(201);
    const fallbackDefault = await fallbackDefaultRes.json() as { id: string };
    await waitFor(() => starts.some((s) => s.thread_id === fallbackDefault.id), "fallback default start");
    expect(starts.find((s) => s.thread_id === fallbackDefault.id)!.system_prompt).toContain(ORG_RULE);

    nextMode = { wakeReach: undefined, secrets: { secrets: [], keys: null, allow_mac: false, found: true, environment: "cenv_isolated000001" } };
    const fallbackNamedRes = await post("/threads", { ...baseRequest, requestId: "fallback-named", cloudEnvironmentId: "cenv_isolated000001" });
    expect(fallbackNamedRes.status).toBe(201);
    const fallbackNamed = await fallbackNamedRes.json() as { id: string };
    await waitFor(() => starts.some((s) => s.thread_id === fallbackNamed.id), "fallback named start");
    expect(starts.find((s) => s.thread_id === fallbackNamed.id)!.system_prompt).not.toContain(ORG_RULE);
    expect(starts.find((s) => s.thread_id === fallbackNamed.id)!.system_prompt).toContain(DIRECTOR_RULE);

    // 5. Forking an already-excluded Named Cloud Environment thread must not inject Organization rules into the new fork.
    const source = createThread(harness.db, harness.hub, { projectId: project.id, executionTarget: "cloud", providerId: "claude-code", status: "idle" });
    orgExcluded.add(source.id);
    modes.set(source.id, { wakeReach: { keys: null, environment: "cenv_isolated000001", allow_mac: false } });
    harness.db.insert(cloudroomThreads).values({
      threadId: source.id, coreUrl: `sandbox:${source.id}`, sessionId: "cr_source_named", nativeId: "native-src",
      startRequestId: "src_req", model: "test-model", reasoning: "medium",
    }).run();
    seedTurnStarted(harness.deps, { threadId: source.id, turnId: "turn-1", sequence: 1 });
    seedEvent(harness.deps, {
      threadId: source.id, environmentId: null, providerThreadId: "native-src", sequence: 2,
      type: "turn/completed", scope: turnScope("turn-1"), data: { providerThreadId: "native-src", status: "completed" },
    });
    nextMode = { wakeReach: { keys: null, environment: "cenv_isolated000001", allow_mac: false } };
    const forkRes = await post("/threads", { ...baseRequest, requestId: "fork-named", originKind: "fork", sourceThreadId: source.id });
    expect(forkRes.status, await forkRes.clone().text()).toBe(201);
    const forkThread = await forkRes.json() as { id: string };
    await waitFor(() => teleports.some((t) => t.thread_id === forkThread.id), "fork teleport prepared");
    expect(JSON.parse(command(harness.db, `first_${forkThread.id}`)!.input).system_prompt ?? "").not.toContain(ORG_RULE);
    const forkManifest = teleports.find((t) => t.thread_id === forkThread.id)!;
    expect(forkManifest.system_prompt).not.toContain(ORG_RULE);
    expect(forkManifest.system_prompt).toContain(DIRECTOR_RULE);

    // 5b. Forking into a confirmed Default environment still receives Organization rules.
    nextMode = { wakeReach: { keys: null, environment: null, allow_mac: true } };
    const defaultForkRes = await post("/threads", { ...baseRequest, requestId: "fork-default", originKind: "fork", sourceThreadId: source.id });
    expect(defaultForkRes.status, await defaultForkRes.clone().text()).toBe(201);
    const defaultFork = await defaultForkRes.json() as { id: string };
    await waitFor(() => teleports.some((t) => t.thread_id === defaultFork.id), "default fork teleport prepared");
    expect(teleports.find((t) => t.thread_id === defaultFork.id)!.system_prompt).toContain(ORG_RULE);

    // 6. Session recovery on an adopted Named Cloud Environment thread (no first_<id>, not in org excluded) omits org rules.
    const adopted = createThread(harness.db, harness.hub, { projectId: project.id, executionTarget: "cloud", providerId: "claude-code", status: "idle" });
    modes.set(adopted.id, { wakeReach: { keys: null, environment: "cenv_isolated000001", allow_mac: false } });
    harness.db.insert(cloudroomThreads).values({
      threadId: adopted.id, coreUrl: `sandbox:${adopted.id}`, startRequestId: "old_adopted", sessionId: "cr_pruned_named",
      model: "test-model", reasoning: "medium", cursor: 5,
    }).run();
    const recoverRes = await post(`/threads/${adopted.id}/send`, { requestId: "recover-named", mode: "auto", input: [{ type: "text", text: "resume", mentions: [] }] });
    expect(recoverRes.status).toBe(200);
    await waitFor(() => starts.some((s) => s.thread_id === adopted.id), "recovered named start");
    expect(starts.find((s) => s.thread_id === adopted.id)!.system_prompt).not.toContain(ORG_RULE);
    expect(starts.find((s) => s.thread_id === adopted.id)!.system_prompt).toContain(DIRECTOR_RULE);

    // 7. Legacy pre-fix first_<id> row with baked Organization rules is rebuilt without them on a Named Cloud Environment.
    const legacy = createThread(harness.db, harness.hub, { projectId: project.id, executionTarget: "cloud", providerId: "claude-code", status: "idle" });
    modes.set(legacy.id, { wakeReach: { keys: null, environment: "cenv_isolated000001", allow_mac: false } });
    harness.db.insert(cloudroomThreads).values({
      threadId: legacy.id, coreUrl: `sandbox:${legacy.id}`, startRequestId: "old_legacy", sessionId: "cr_pruned_legacy",
      model: "test-model", reasoning: "medium", cursor: 5,
    }).run();
    harness.db.insert(cloudroomCommands).values({
      id: `first_${legacy.id}`, threadId: legacy.id, command: "prompt", state: "completed", createdAt: Date.now(),
      input: JSON.stringify({
        text: "first", secrets: "SENTRY_TOKEN",
        system_prompt: `Base\n\nThe following instructions come from the Cloudroom plugin "organization":\n${ORG_RULE}\n\n## Limited access`,
      }),
    }).run();
    const legacyRes = await post(`/threads/${legacy.id}/send`, { requestId: "recover-legacy", mode: "auto", input: [{ type: "text", text: "resume", mentions: [] }] });
    expect(legacyRes.status).toBe(200);
    await waitFor(() => starts.some((s) => s.thread_id === legacy.id), "recovered legacy start");
    const legacyStart = starts.find((s) => s.thread_id === legacy.id)!;
    expect(legacyStart.system_prompt).not.toContain(ORG_RULE);
    expect(legacyStart.system_prompt).toContain(DIRECTOR_RULE);
    expect(legacyStart.system_prompt).toContain("## Limited access");
  } finally {
    setPluginAgentContributions(undefined);
    service.stop();
    coreServer.closeAllConnections(); coreServer.close();
    websiteServer.closeAllConnections(); websiteServer.close();
    await harness.cleanup();
  }
}, 30_000);
