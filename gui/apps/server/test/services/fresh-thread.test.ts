import { once } from "node:events";
import { createServer } from "node:http";
import { cloudroomThreads, createThread, getThread } from "@cloudroom/db";
import { expect, it } from "vitest";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { seedEnvironment, seedHostSession, seedProjectWithSource, seedThread } from "../helpers/seed.js";
import { createTestAppHarness } from "../helpers/test-app.js";

it("moves the open subagents to a fresh thread, which the website starts for a Cloud one", async () => {
  const harness = await createTestAppHarness(), service = cloudroom(harness.deps);
  const asked: Record<string, unknown>[] = [], now = new Date().toISOString();
  let listed: object[] = [];
  const website = createServer(async (req, res) => {
    let text = ""; for await (const chunk of req) text += chunk;
    const input = text ? JSON.parse(text) : {};
    // A slow start: first its boot is still running, then its files still land.
    const busy = input.action === "fresh" && asked.push(input) === 1;
    res.writeHead(busy ? 409 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(busy ? { error: "This sandbox is busy with another operation." } : input.action === "fresh" ? { id: "thr_234567frsh", started: asked.length > 2 } : input.action === "threads" ? { threads: listed, next: `${now}~`, more: false } : {}));
  });
  website.listen(0, "127.0.0.1"); await once(website, "listening");
  const address = website.address(); if (!address || typeof address === "string") throw new Error("fixture did not listen");
  try {
    const { host } = seedHostSession(harness.deps);
    const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
    const environment = seedEnvironment(harness.deps, { hostId: host.id, projectId: project.id });
    const parentOf = (id: string) => getThread(harness.db, id)?.parentThreadId;
    const fresh = (from: string, extra: object) => harness.app.request("/api/v1/threads", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ origin: "app", projectId: project.id, continuesThreadId: from, requestId: "click-1", providerId: "codex", model: "gpt-5", title: "Fix login", input: [{ type: "text", text: "Continue" }], ...extra }) });

    const old = seedThread(harness.deps, { projectId: project.id, environmentId: environment.id }), child = seedThread(harness.deps, { projectId: project.id, parentThreadId: old.id });
    const local = await fresh(old.id, { environment: { type: "reuse", environmentId: environment.id } });
    expect(local.status, await local.clone().text()).toBe(201);
    expect(parentOf(child.id)).toBe((await local.json() as { id: string }).id);

    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "fresh@example.com" }, undefined, `http://127.0.0.1:${address.port}`, "a".repeat(64));
    const cloud = (id: string, session: string, parentThreadId?: string) => {
      createThread(harness.db, harness.hub, { id, projectId: project.id, parentThreadId, executionTarget: "cloud", providerId: "codex", status: "idle" });
      harness.db.insert(cloudroomThreads).values({ threadId: id, coreUrl: `sandbox:${id}`, sessionId: session, startRequestId: session.slice(3), model: "gpt-5", reasoning: "medium" }).run();
    };
    cloud("thr_234567pqrs", "cr_old"); cloud("thr_234567kdkd", "cr_sub_kid", "thr_234567pqrs");
    const onMac = seedThread(harness.deps, { projectId: project.id, parentThreadId: "thr_234567pqrs" });
    // The list shows the new thread, but not yet that the subagent moved.
    listed = [{ thread: "thr_234567frsh", session: "cr_fresh_1", project: project.id, project_name: "app", repository: null, title: "Fix login", state: "open", sandbox: "asleep", harness: "codex", model: "gpt-5", reasoning: "medium", parent: null, parent_state: null, loop: false, created_at: now, woke_at: now, updated_at: now }];
    const done = await fresh("thr_234567pqrs", { executionTarget: "cloud", environment: { type: "project-default" } });
    expect(await done.json()).toMatchObject({ id: "thr_234567frsh", title: "Fix login", executionTarget: "cloud", parentThreadId: null });
    expect([parentOf("thr_234567kdkd"), parentOf(onMac.id)]).toEqual(["thr_234567frsh", "thr_234567frsh"]);
    expect(asked).toEqual([asked[0], asked[0], asked[0]]);
    expect(asked[0]).toMatchObject({ thread: "thr_234567pqrs", request_id: "click-1", title: "Fix login", harness: "codex", model: "gpt-5", prompt: expect.stringContaining("Continue") });
  } finally { service.stop(); website.close(); await harness.cleanup(); }
}, 20_000);
