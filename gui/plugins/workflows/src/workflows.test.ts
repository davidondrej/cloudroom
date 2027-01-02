import { createHash } from "node:crypto";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@cloudroom/plugin-sdk/testing";
import { DEFAULT_SETTINGS, type WorkflowRunView } from "./contract.js";
import { computeWorkflowCallCacheKey } from "./engine.js";
import { parseWorkflowScript, runInSandbox, validateJsonSchema } from "./sandbox.js";
import registerWorkflowsPlugin from "./server.js";
import { V175_MIGRATION_HASHES, WORKFLOW_MIGRATIONS, WorkflowStore } from "./store.js";

const SAMPLE_SCRIPT = `
export const meta = {
  name: "Demo Flow",
  description: "Two-step test flow",
  phases: ["Gather", "Synthesize"]
};
phase("Gather");
log("starting", args.topic);
const parts = await parallel([
  () => agent("First prompt for " + args.topic, { title: "Worker A" }),
  () => agent("Second prompt for " + args.topic, { label: "Worker B" }),
]);
phase("Synthesize");
return { combined: parts.join("|"), snap: budget() };
`;

describe("workflows sandbox & parser", () => {
  it("validates meta headers, argsSchema/resultSchema, and blocks forbidden globals and imports", () => {
    const parsed = parseWorkflowScript(SAMPLE_SCRIPT);
    expect(parsed.meta.name).toBe("Demo Flow");
    expect(parsed.meta.phases).toHaveLength(2);

    const withSchemas = parseWorkflowScript(`
      export const meta = {
        name: "Typed",
        description: "",
        phases: ["Run"],
        argsSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        resultSchema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } }
      };
      return { ok: true };
    `);
    expect(withSchemas.meta.argsSchema).toBeDefined();
    expect(withSchemas.meta.resultSchema).toBeDefined();

    expect(() => parseWorkflowScript(`const x = 1;`)).toThrow(/export const meta/);
    expect(() => parseWorkflowScript(`export const meta = { name: "bad" }; eval("1");`)).toThrow(/Forbidden/);
    expect(() => parseWorkflowScript(`export const meta = { name: "bad" }; import "fs";`)).toThrow(/imports/);
  });

  it("rejects unsafe JSON schema keywords and excessive depth/size before ajv.compile", () => {
    expect(() => validateJsonSchema({ type: "string", pattern: "(a+)+$" })).toThrow(/Unsupported JSON schema keyword "pattern"/);
    expect(() => validateJsonSchema({ $ref: "#/definitions/x" })).toThrow(/Unsupported JSON schema keyword "\$ref"/);
    expect(() => validateJsonSchema({ allOf: [{ type: "string" }] })).toThrow(/Unsupported JSON schema keyword "allOf"/);

    let deep: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 40; i++) deep = { type: "object", properties: { next: deep } };
    expect(() => validateJsonSchema(deep as never)).toThrow(/maximum depth/i);
  });

  it("executes parallel/phase/log/budget/nested workflow inside QuickJS and blocks depth > 1 and non-determinism", async () => {
    const parsed = parseWorkflowScript(SAMPLE_SCRIPT);
    const phases: string[] = [];
    const logs: string[] = [];
    const seenLabels: Array<string | undefined> = [];
    let calls = 0;

    const output = await runInSandbox({
      body: parsed.body,
      args: { topic: "routing" },
      signal: new AbortController().signal,
      maxConcurrentAgents: 4,
      capabilities: {
        phase: (t) => phases.push(t),
        log: (m) => logs.push(m),
        budget: (live) => ({
          agentCalls: calls,
          activeAgents: live.activeAgents,
          queuedAgents: live.queuedAgents,
          maxAgentCalls: 10,
          maxConcurrentAgents: 4,
          totalTokens: null,
        }),
        agent: async (prompt, opts) => {
          calls += 1;
          seenLabels.push(opts.label);
          return `ans:${prompt}`;
        },
      },
    });

    expect(phases).toEqual(["Gather", "Synthesize"]);
    expect(logs).toEqual(["starting routing"]);
    expect(seenLabels).toEqual(["Worker A", "Worker B"]);
    expect(output).toEqual({
      combined: "ans:First prompt for routing|ans:Second prompt for routing",
      snap: {
        agentCalls: 2,
        activeAgents: 0,
        queuedAgents: 0,
        maxAgentCalls: 10,
        maxConcurrentAgents: 4,
        totalTokens: null,
      },
    });

    // Nested workflow succeeds at depth 0 and rejects depth > 1
    const nested = await runInSandbox({
      body: `return await workflow("child-flow", { x: 1 });`,
      args: null,
      signal: new AbortController().signal,
      maxConcurrentAgents: 2,
      nestingDepth: 0,
      capabilities: {
        phase: () => {},
        budget: () => ({ agentCalls: 0, activeAgents: 0, queuedAgents: 0, maxAgentCalls: 5, maxConcurrentAgents: 2, totalTokens: null }),
        agent: async () => "",
        workflow: async (ref, childArgs) => ({ ref, childArgs }),
      },
    });
    expect(nested).toEqual({ ref: "child-flow", childArgs: { x: 1 } });

    await expect(
      runInSandbox({
        body: `return await workflow("grandchild", null);`,
        args: null,
        signal: new AbortController().signal,
        maxConcurrentAgents: 1,
        nestingDepth: 1,
        capabilities: {
          phase: () => {},
          budget: () => ({ agentCalls: 0, activeAgents: 0, queuedAgents: 0, maxAgentCalls: 5, maxConcurrentAgents: 1, totalTokens: null }),
          agent: async () => "",
          workflow: async () => "nope",
        },
      }),
    ).rejects.toThrow(/depth limit/i);

    await expect(
      runInSandbox({
        body: `return Math.random();`,
        args: null,
        signal: new AbortController().signal,
        maxConcurrentAgents: 1,
        capabilities: {
          phase: () => {},
          budget: () => ({ agentCalls: 0, activeAgents: 0, queuedAgents: 0, maxAgentCalls: 1, maxConcurrentAgents: 1, totalTokens: null }),
          agent: async () => "",
        },
      }),
    ).rejects.toThrow(/disabled/);
  });

  it("aborts and drains unawaited agent() promises before disposing QuickJS", async () => {
    let aborted = false;
    let settledAfterAbort = false;

    const result = await runInSandbox({
      body: `agent("fire and forget"); const fast = await agent("fast"); return fast;`,
      args: null,
      signal: new AbortController().signal,
      maxConcurrentAgents: 2,
      capabilities: {
        phase: () => {},
        budget: () => ({ agentCalls: 0, activeAgents: 0, queuedAgents: 0, maxAgentCalls: 5, maxConcurrentAgents: 2, totalTokens: null }),
        agent: (prompt, _opts, signal) => {
          if (prompt === "fast") return new Promise<string>((r) => setTimeout(() => r("fast-done"), 15));
          return new Promise<string>((resolve) => {
            if (signal.aborted) {
              aborted = true;
              settledAfterAbort = true;
              resolve("already-aborted");
              return;
            }
            signal.addEventListener(
              "abort",
              () => {
                aborted = true;
                setTimeout(() => {
                  settledAfterAbort = true;
                  resolve("late");
                }, 10);
              },
              { once: true },
            );
          });
        },
      },
    });

    expect(result).toBe("fast-done");
    expect(aborted).toBe(true);
    expect(settledAfterAbort).toBe(true);

    // Also verify immediate return without awaiting never leaks or hangs
    const immediate = await runInSandbox({
      body: `agent("never awaited"); return "instant";`,
      args: null,
      signal: new AbortController().signal,
      maxConcurrentAgents: 1,
      capabilities: {
        phase: () => {},
        budget: () => ({ agentCalls: 0, activeAgents: 0, queuedAgents: 0, maxAgentCalls: 5, maxConcurrentAgents: 1, totalTokens: null }),
        agent: () => new Promise<string>(() => {}),
      },
    });
    expect(immediate).toBe("instant");
  });

  it("matches baseline workflow-call-cache-v1 SHA-256 key derivation", () => {
    const key = computeWorkflowCallCacheKey({
      previousCacheKey: null,
      prompt: "Summarize repo",
      selection: {
        providerId: "claude-code",
        model: "sonnet",
        reasoningLevel: "high",
        permissionMode: "full",
      },
      outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    });
    const expectedCanonical =
      '{"executionSemantics":{"maxRepairAttempts":2,"resultProtocolVersion":"workflow-result-protocol-v1","workerPromptVersion":"workflow-worker-prompt-v2"},"outputSchema":{"properties":{"ok":{"type":"boolean"}},"required":["ok"],"type":"object"},"previousCacheKey":null,"prompt":"Summarize repo","selection":{"model":"sonnet","permissionMode":"full","providerId":"claude-code","reasoningLevel":"high"},"version":"workflow-call-cache-v1"}';
    expect(key).toBe(createHash("sha256").update(expectedCanonical, "utf8").digest("hex"));
  });
});

describe("workflows plugin server, store & CLI", () => {
  it("uses the workspace path style for named workflows on a Windows primary", async ({ onTestFinished }) => {
    vi.resetModules();
    vi.doMock("node:path", () => ({ default: path.win32 }));
    onTestFinished(() => {
      vi.doUnmock("node:path");
      vi.resetModules();
    });
    const { default: register } = await import("./server.js");
    const read = vi.fn(async ({ path: file }: { path: string }) => {
      if (!path.posix.isAbsolute(file)) throw new Error("Path must be absolute");
      return { contentEncoding: "utf8", content: SAMPLE_SCRIPT };
    });
    const { bb, harness } = createFakePluginHost({
      pluginId: "workflows",
      sdk: {
        system: { config: async () => ({ primaryHostId: "windows" }) },
        threads: { get: async () => ({ environmentId: "env_1" }) },
        environments: { get: async () => ({ path: "/home/user/repo", hostId: "linux" }) },
        files: { read },
      },
    });
    await register(bb);
    const ctx = { projectId: "proj_1", threadId: "thr_origin" };
    const valid = await harness.runCli(["validate", "--name", "deploy"], ctx);
    expect(valid.exitCode, valid.stderr).toBe(0);
    expect(read).toHaveBeenCalledWith({
      path: "/home/user/repo/.cloudroom/workflows/deploy.js",
      rootPath: "/home/user/repo",
      hostId: "linux",
    });
    const outside = await harness.runCli(["validate", "--file", "/home/user/repo-other/deploy.js"], ctx);
    expect(outside.stderr).toMatch(/must stay inside the workspace root/);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("enforces project isolation on CLI commands, formats list/stop/history, and passes rootPath + hostId on file reads", async () => {
    const readMock = vi.fn(async () => ({
      contentEncoding: "utf8" as const,
      content: `export const meta = { name: "NamedFlow", description: "from disk", phases: ["Run"] }; return "ok";`,
    }));

    const { bb, harness } = createFakePluginHost({
      pluginId: "workflows",
      sdk: {
        system: {
          config: vi.fn(async () => ({ primaryHostId: "host_local" })),
        },
        environments: {
          get: vi.fn(async () => ({ id: "env_1", path: "/workspace/repo", hostId: "host_remote" })),
        },
        files: {
          read: readMock,
        },
        threads: {
          get: vi.fn(async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            environmentId: "env_1",
            providerId: "claude-code",
          })),
          defaultExecutionOptions: vi.fn(async () => ({
            model: "sonnet",
            reasoningLevel: "high",
            permissionMode: "full",
            serviceTier: "default",
            source: "client/thread/start",
          })),
          spawn: vi.fn(async () => ({ id: "thr_worker_1" })),
          send: vi.fn(async () => ({ id: "msg_1" })),
          stop: vi.fn(async () => ({ ok: true })),
        },
      },
    });

    await registerWorkflowsPlugin(bb);

    // Reject path traversal in --name
    const evil = await harness.runCli(["validate", "--name", "../escape"], { projectId: "proj_1", threadId: "thr_origin" });
    expect(evil.exitCode).toBe(1);
    expect(evil.stderr).toMatch(/Invalid workflow name/);

    // Valid --name passes rootPath + hostId to sdk.files.read
    const valid = await harness.runCli(["validate", "--name", "deploy-check"], { projectId: "proj_1", threadId: "thr_origin" });
    expect(valid.exitCode).toBe(0);
    expect(readMock).toHaveBeenCalledWith({
      path: "/workspace/repo/.cloudroom/workflows/deploy-check.js",
      rootPath: "/workspace/repo",
      hostId: "host_remote",
    });

    const cliRun = await harness.runCli(
      ["run", "--script", `export const meta = { name: "Single", description: "", phases: ["Run"] }; phase("Run"); return await agent("do work");`],
      { projectId: "proj_1", threadId: "thr_origin" },
    );
    expect(cliRun.exitCode).toBe(0);
    const { runId } = JSON.parse(cliRun.stdout ?? "{}") as { runId: string };

    // Cross-thread RPC and cross-project CLI must both be rejected
    await expect(harness.callRpc("workflowRunView", { threadId: "thr_other", runId })).rejects.toThrow(/different thread/);
    const otherStatus = await harness.runCli(["status", runId], { projectId: "proj_2", threadId: "thr_other" });
    expect(otherStatus.exitCode).toBe(1);
    const otherHistory = await harness.runCli(["history", runId], { projectId: "proj_2", threadId: "thr_other" });
    expect(otherHistory.exitCode).toBe(1);
    const otherStop = await harness.runCli(["stop", runId], { projectId: "proj_2", threadId: "thr_other" });
    expect(otherStop.exitCode).toBe(1);
    expect(otherStop.stderr).toBe(`Unknown workflow run ${runId}\n`);
    // A native Claude Code Workflow ID points at its thread (#1899).
    const native = await harness.runCli(["stop", "task-native"], { projectId: "proj_1", threadId: "thr_origin" });
    expect(native.exitCode).toBe(1);
    expect(native.stderr).toContain("room-cli thread show <thread-id> --json counts it in thread.activeWorkflowCount");
    expect(native.stderr).toContain("room-cli thread stop <thread-id>");

    // list returns a bare JSON array
    const listOut = await harness.runCli(["list"], { projectId: "proj_1", threadId: "thr_origin" });
    expect(listOut.exitCode).toBe(0);
    const listParsed = JSON.parse(listOut.stdout ?? "null");
    expect(Array.isArray(listParsed)).toBe(true);
    expect(listParsed).toHaveLength(1);
    expect(listParsed[0]).toMatchObject({ id: runId, runId, name: "Single" });

    // history returns versioned JSONL starting with type: "run" and ending with type: "page"
    const historyOut = await harness.runCli(["history", runId], { projectId: "proj_1", threadId: "thr_origin" });
    expect(historyOut.exitCode).toBe(0);
    const lines = (historyOut.stdout ?? "").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({ type: "run", logVersion: 1, id: runId, name: "Single" });
    expect(lines[lines.length - 1]).toMatchObject({ type: "page", logVersion: 1, runId, totalCalls: 0, hasMore: false });

    // stop returns runId + stopped + status
    const stopOut = await harness.runCli(["stop", runId], { projectId: "proj_1", threadId: "thr_origin" });
    expect(stopOut.exitCode).toBe(0);
    expect(JSON.parse(stopOut.stdout ?? "{}")).toMatchObject({ runId, stopped: true, status: "cancelled" });
  });

  it("passes reasoningLevel/permissionMode/schema to workers, retries transient notifications, and preserves FK-referenced runs during pruning", async () => {
    let seq = 0;
    const spawnCalls: Array<Record<string, unknown>> = [];
    let sendAttempts = 0;
    const sendMock = vi.fn(async () => {
      sendAttempts += 1;
      if (sendAttempts === 1) throw new Error("transient disconnect");
      return { delivery: "sent", ok: true };
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "workflows",
      sdk: {
        threads: {
          get: vi.fn(async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            environmentId: "env_1",
            providerId: "claude-code",
          })),
          defaultExecutionOptions: vi.fn(async () => ({
            model: "sonnet",
            reasoningLevel: "high",
            permissionMode: "accept-edits",
            serviceTier: "default",
            source: "client/thread/start",
          })),
          spawn: vi.fn(async (input: unknown) => {
            spawnCalls.push(input as Record<string, unknown>);
            return { id: `thr_worker_${++seq}` };
          }),
          send: sendMock,
          stop: vi.fn(async () => ({ ok: true })),
        },
      },
    });

    await registerWorkflowsPlugin(bb);

    // Seed an expired parent run referenced by a child run via resumed_from_run_id
    const db = bb.storage.database();
    const store = new WorkflowStore(db);
    const oldParent = store.insertRun({
      projectId: "proj_1",
      originThreadId: "thr_origin",
      environmentId: "env_1",
      originProvider: "claude-code",
      originModel: "sonnet",
      originReasoningLevel: "high",
      originPermissionMode: "full",
      name: "OldParent",
      source: `export const meta = { name: "OldParent", description: "", phases: [] }; return 1;`,
      sourceHash: "h1",
      argsJson: "null",
      resumedFromRunId: null,
      settings: { ...DEFAULT_SETTINGS, retentionDays: 1 },
    });
    store.finishRun(oldParent.id, "succeeded", "1", null);
    db.prepare("UPDATE workflow_runs SET finished_at = ?, notification_sent = 1 WHERE id = ?").run(Date.now() - 10 * 86_400_000, oldParent.id);

    const childResume = store.insertRun({
      projectId: "proj_1",
      originThreadId: "thr_origin",
      environmentId: "env_1",
      originProvider: "claude-code",
      originModel: "sonnet",
      originReasoningLevel: "high",
      originPermissionMode: "full",
      name: "ChildResume",
      source: `export const meta = { name: "ChildResume", description: "", phases: [] }; return 1;`,
      sourceHash: "h2",
      argsJson: "null",
      resumedFromRunId: oldParent.id,
      settings: { ...DEFAULT_SETTINGS, retentionDays: 30 },
    });
    store.finishRun(childResume.id, "succeeded", "1", null);
    db.prepare("UPDATE workflow_runs SET notification_sent = 1 WHERE id = ?").run(childResume.id);

    // Pruning must skip FK-referenced parent without throwing
    expect(() => store.pruneExpired(1)).not.toThrow();
    expect(store.getRun(oldParent.id)).not.toBeNull();

    // Start worker service and run a structured workflow
    const service = harness.runService("workflow-worker");
    const script = [
      `export const meta = { name: "Struct", description: "structured", phases: [{ title: "Score" }] };`,
      `return await agent("score it", { phase: "Score", schema: { type: "object", required: ["score"], properties: { score: { type: "number" } } } });`,
    ].join("\n");

    const toolRes = await harness.callAgentTool("room_workflow_run", { script }, { projectId: "proj_1", threadId: "thr_origin" });
    const { runId } = JSON.parse(toolRes as string) as { runId: string };

    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    expect(spawnCalls[0]).toMatchObject({
      reasoningLevel: "high",
      permissionMode: "accept-edits",
    });
    expect(String(spawnCalls[0]?.prompt)).toContain("room_workflow_result");
    expect(String(spawnCalls[0]?.prompt)).toContain('"score"');

    const bad = await harness.callAgentTool(
      "room_workflow_result",
      { value: { score: "not-a-number" } },
      { projectId: "proj_1", threadId: "thr_worker_1" },
    );
    expect(bad).toMatchObject({ isError: true });

    const good = JSON.parse(
      (await harness.callAgentTool("room_workflow_result", { value: { score: 99 } }, { projectId: "proj_1", threadId: "thr_worker_1" })) as string,
    );
    expect(good.accepted).toBe(true);
    await harness.emitThreadEvent("thread.idle", { thread: { id: "thr_worker_1" } as never, lastAssistantText: "done" });

    // Wait for first failed send + retry sweep to succeed
    await vi.waitFor(() => expect(sendMock).toHaveBeenCalledTimes(2), { timeout: 5000 });
    const updatedRun = store.getRun(runId);
    expect(updatedRun?.notification_sent).toBe(1);
    expect(updatedRun?.notification_outcome).toBe("delivered");

    service.controller.abort();
    await service.done;
  });

  it("stops a failed worker to cancel provider retries but leaves a deleted worker alone", async ({ onTestFinished }) => {
    const spawn = vi.fn().mockResolvedValueOnce({ id: "thr_deleted" }).mockResolvedValueOnce({ id: "thr_failed" });
    const stop = vi.fn(async () => ({ ok: true, cancelledRetries: 1 }));
    const threads = {
      get: async () => ({ environmentId: "env_1", providerId: "codex" }),
      defaultExecutionOptions: async () => null,
      send: async () => ({ ok: true }),
      spawn,
      stop,
    };
    const { bb, harness } = createFakePluginHost({ pluginId: "workflows", sdk: { threads } });
    await registerWorkflowsPlugin(bb);
    const store = new WorkflowStore(bb.storage.database());
    const service = harness.runService("workflow-worker");
    onTestFinished(() => {
      service.controller.abort();
      return service.done;
    });
    const script = `
      export const meta = { name: "Fallback", description: "", phases: [] };
      try { return await agent("first"); } catch { return await agent("fallback"); }
    `;
    await harness.callAgentTool("room_workflow_run", { script }, { projectId: "proj_1", threadId: "thr_origin" });
    await vi.waitFor(() => expect(store.getCallByThread("thr_deleted")?.status).toBe("running"));
    await harness.emitThreadEvent("thread.deleted", { thread: makeThreadResponse({ id: "thr_deleted" }) });
    const thread = makeThreadResponse({ id: "thr_failed", status: "error" });
    await vi.waitFor(() => expect(store.getCallByThread(thread.id)?.status).toBe("running"));
    await harness.emitThreadEvent("thread.failed", { thread, error: "Provider overloaded" });
    expect(store.getCallByThread(thread.id)?.status).toBe("failed");
    expect(stop).toHaveBeenCalledExactlyOnceWith({ threadId: thread.id });
  });

  it("recovers interrupted running runs on startup by requeuing and stopping orphaned child threads", async () => {
    const stopMock = vi.fn(async () => ({ ok: true }));
    const { bb, harness } = createFakePluginHost({
      pluginId: "workflows",
      sdk: {
        threads: {
          get: vi.fn(async ({ threadId }: { threadId: string }) => ({ id: threadId, environmentId: "env_1", providerId: "claude-code" })),
          spawn: vi.fn(async () => ({ id: "thr_new_worker" })),
          send: vi.fn(async () => ({ delivery: "sent", ok: true })),
          stop: stopMock,
        },
      },
    });

    await registerWorkflowsPlugin(bb);
    const db = bb.storage.database();
    const store = new WorkflowStore(db);

    const run = store.insertRun({
      projectId: "proj_1",
      originThreadId: "thr_origin",
      environmentId: "env_1",
      originProvider: "claude-code",
      originModel: "sonnet",
      originReasoningLevel: "medium",
      originPermissionMode: "full",
      name: "Interrupted",
      source: `export const meta = { name: "Interrupted", description: "", phases: [] }; return "recovered";`,
      sourceHash: "h3",
      argsJson: "null",
      resumedFromRunId: null,
      settings: DEFAULT_SETTINGS,
    });
    // Simulate mid-execution crash: run = running, call = running with child_thread_id
    db.prepare("UPDATE workflow_runs SET status = 'running', started_at = ? WHERE id = ?").run(Date.now(), run.id);
    const call = store.insertCall({
      runId: run.id,
      callIndex: 0,
      cacheKey: "k0",
      prompt: "old call",
      optionsJson: "{}",
      provider: "claude-code",
      model: "sonnet",
      reasoningLevel: "medium",
      permissionMode: "full",
      status: "queued",
    });
    store.attachThread(call.id, "thr_orphan_99");

    const service = harness.runService("workflow-worker");
    await vi.waitFor(() => expect(store.getRun(run.id)?.status).toBe("succeeded"));

    expect(stopMock).toHaveBeenCalledWith({ threadId: "thr_orphan_99" });
    expect(store.getRun(run.id)?.status).toBe("succeeded");

    service.controller.abort();
    await service.done;
  });

  it("keeps all 8 migration definitions intact", () => {
    expect(WORKFLOW_MIGRATIONS).toHaveLength(8);
  });

  it("loads a v175 database: cancels unfinished runs, stops their workers, delivers pending notices", async () => {
    const send = vi.fn(async (_: unknown) => ({ delivery: "sent", ok: true }));
    const spawn = vi.fn(async () => ({ id: "thr_new" }));
    const stop = vi.fn(async (_: { threadId: string }) => ({ ok: true, cancelledRetries: 0 }));
    stop.mockRejectedValueOnce(new Error("host offline"));
    const get = vi.fn(async () => ({ id: "thr_done", environmentId: "env_1", providerId: "claude-code" }));
    const defaultExecutionOptions = vi.fn(async () => null);
    const threads = { send, spawn, stop, get, defaultExecutionOptions };
    const { bb, harness } = createFakePluginHost({ pluginId: "workflows", sdk: { threads } as never });
    const db = bb.storage.database();
    db.exec("CREATE TABLE _bb_migrations (id INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, statement_hash TEXT)");
    for (const sql of WORKFLOW_MIGRATIONS) db.exec(sql);
    V175_MIGRATION_HASHES.forEach((hash, id) => db.prepare("INSERT INTO _bb_migrations VALUES (?, 0, ?)").run(id, hash));
    const run = db.prepare(`INSERT INTO workflow_runs (id, project_id, origin_thread_id, environment_id, origin_provider, origin_model,
      origin_reasoning_level, origin_permission_mode, name, source, source_hash, args_json, status, settings_json, created_at, finished_at, notification_sent)
      VALUES (?, 'proj_1', ?, 'env_1', 'claude-code', 'sonnet', 'high', 'full', 'Old', ?, 'h', 'null', ?, '{}', 1, ?, ?)`);
    const call = db.prepare(`INSERT INTO workflow_calls (id, run_id, call_index, cache_key, prompt, options_json, resolved_provider,
      resolved_model, resolved_reasoning_level, resolved_permission_mode, child_thread_id, status, result_json, created_at)
      VALUES (?, ?, ?, 'k', 'a', '{}', 'claude-code', 'sonnet', 'high', 'full', ?, ?, '1', 1)`);
    run.run("wfr_done", "thr_done", SAMPLE_SCRIPT, "succeeded", Date.now(), 1);
    call.run("wfc_done", "wfr_done", 0, "thr_w1", "succeeded");
    call.run("wfc_superseded", "wfr_done", -1_000_000, "thr_w0", "failed");
    call.run("wfc_cancelled", "wfr_done", 1, "thr_w3", "cancelled");
    run.run("wfr_queued", "thr_queued", SAMPLE_SCRIPT, "queued", null, 0);
    run.run("wfr_running", "thr_running", SAMPLE_SCRIPT, "running", null, 0);
    call.run("wfc_running", "wfr_running", 0, "thr_w2", "running");
    run.run("wfr_expired", "thr_expired", SAMPLE_SCRIPT, "succeeded", Date.now() - 40 * 86_400_000, 0);
    db.prepare("UPDATE workflow_runs SET notification_attempt_count = 5 WHERE id = 'wfr_expired'").run();
    const workers = (handle = db) => handle.prepare("SELECT child_thread_id FROM workflow_calls WHERE status = 'cancelled' AND child_thread_id IS NOT NULL").all();

    await registerWorkflowsPlugin(bb);
    const service = harness.runService("workflow-worker");
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledTimes(3);
      expect(stop).toHaveBeenCalledTimes(2);
    });
    service.controller.abort();
    await service.done;

    expect(spawn).not.toHaveBeenCalled();
    expect(JSON.stringify(send.mock.calls)).toContain("wfr_expired");
    expect(send.mock.calls.every(([arg]) => JSON.stringify(arg).includes('"visibility":"agent-only"'))).toBe(true);
    const resume = await harness.callAgentTool("room_workflow_run", { script: SAMPLE_SCRIPT, resumeRunId: "wfr_done" }, { projectId: "proj_1", threadId: "thr_done" });
    expect(JSON.stringify(resume)).toContain("Started on v175; run it again");
    expect(workers()).toHaveLength(1); // the failed stop keeps its thread id
    const view = async (threadId: string) => ((await harness.callRpc("workflowRunView", { threadId })) as { run: WorkflowRunView }).run;
    expect((await view("thr_done")).unphasedCalls.map((c) => c.index)).toEqual([0, 1]);
    for (const threadId of ["thr_queued", "thr_running"]) {
      expect(await view(threadId)).toMatchObject({ status: "cancelled", error: "Started on v175; run it again" });
    }

    const restarted = await harness.lifecycle.reload(registerWorkflowsPlugin);
    const again = restarted.harness.runService("workflow-worker");
    await vi.waitFor(() => expect(workers(restarted.bb.storage.database())).toHaveLength(0));
    again.controller.abort();
    await again.done;
    expect(stop).toHaveBeenCalledTimes(3);
    expect(stop.mock.calls.map(([arg]) => arg.threadId)).toEqual(expect.arrayContaining(["thr_w2", "thr_w3"]));
  });
});
