import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPiDeltaTranslator } from "../delta-translation.js";
import { piExtensionUiRequestSchema } from "../extension-ui-contract.js";
import { experimental_sessionStatsForTests } from "./bridge.js";
import {
  closeAllPiCatalogs,
  createLiveContextWindowResolver,
  getPiCatalog,
} from "./catalog.js";
import { createExtensionUiCoordinator } from "./extension-ui.js";
import { ROOM_PI_EXTENSION_SOURCE } from "./room-pi-extension.js";
import {
  PI_BRIDGE_ARGS_ENV,
  PI_BRIDGE_COMMAND_ENV,
  PiRpcChild,
} from "./rpc-child.js";
import { PiRpcSession } from "./rpc-session.js";
import { PiSessionEventSequencer } from "./session-event-sequencer.js";
import { PiSessionInputTracker } from "./session-input-tracker.js";
import { resolvePiSessionFilePath } from "./session-paths.js";
import { ThreadSessionRegistry } from "./session-registry.js";
import {
  FULL_PERMISSION_OPTIONS,
  fakePiPath,
  startFakePiBridge,
} from "./test-support.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await closeAllPiCatalogs();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Review 2 blockers & edge-case regressions", () => {
  it("Blocker 1: fences old child exit during replacement without emitting error notifications", async () => {
    const harness = await startFakePiBridge({
      prefix: "room-pi-r2-b1-",
      initialize: true,
      processLog: true,
    });
    const notifications: Array<{
      method: string;
      params: Record<string, unknown>;
    }> = [];
    const extensionUi = createExtensionUiCoordinator({
      sendInteractionRequest: () => undefined,
    });
    const reg = new ThreadSessionRegistry({
      sendNotification: (n) => notifications.push(n),
      forwardToolCall: async () => ({ content: "ok", isError: false }),
      resolvePendingToolCalls: () => undefined,
      extensionUi,
      resolveContextWindow: () => 200_000,
      onLiveModelDiscovered: () => undefined,
    });

    const scratchDir = join(harness.workspaceDir, "b1-scratch");
    mkdirSync(scratchDir, { recursive: true });
    const extensionPath = join(scratchDir, "room-pi-extension.mjs");
    writeFileSync(extensionPath, ROOM_PI_EXTENSION_SOURCE, "utf8");

    const threadId = "thr_b1_fence";
    const providerThreadId = "pi_b1_fence";
    const baseOpts = {
      cwd: harness.workspaceDir,
      sessionFilePath: join(harness.sessionDir, `${providerThreadId}.jsonl`),
      sessionDir: harness.sessionDir,
      scratchDir,
      extensionPath,
      recordThreadId: threadId,
    };

    try {
      const owner = await reg.openFreshSession({
        threadId,
        providerThreadId,
        cwd: harness.workspaceDir,
        params: { cwd: harness.workspaceDir, shellEnvOverrides: {} },
        sessionOptions: baseOpts,
        operationTicket: reg.claimOperationTicket(threadId),
      });
      const oldGen = owner.active;

      const replacePromise = reg.replaceGeneration({
        owner,
        expectedActive: oldGen,
        cwd: harness.workspaceDir,
        params: { cwd: harness.workspaceDir, shellEnvOverrides: {} },
        sessionOptions: {
          ...baseOpts,
          model: { provider: "fake-provider", id: "fake-mini" },
        },
      });

      // Exit the old generation while the replacement is still starting.
      oldGen.session.kill();
      const newGen = await replacePromise;

      expect(owner.active).toBe(newGen);
      expect(owner.phase).toBe("active");
      expect(notifications.some((n) => n.method === "error")).toBe(false);
      const hasProviderError = notifications.some(
        (n) =>
          n.method === "thread/delta" &&
          Array.isArray(n.params["deltas"]) &&
          (n.params["deltas"] as Array<{ kind?: string }>).some(
            (d) => d.kind === "provider.error",
          ),
      );
      expect(hasProviderError).toBe(false);
    } finally {
      await reg.closeAll("test cleanup");
      await harness.teardown();
    }
  }, 60_000);

  it("Blocker 2: release waits for a failed startup retry child that ignores SIGTERM", async () => {
    const harness = await startFakePiBridge({
      prefix: "room-pi-r2-b2-",
      initialize: true,
      processLog: true,
    });
    try {
      const counterPath = join(harness.workspaceDir, "spawn-counter.txt");
      vi.stubEnv("FAKE_PI_SPAWN_COUNTER_FILE", counterPath);
      vi.stubEnv("FAKE_PI_MISMATCH_FIRST_SPAWN", "1");
      vi.stubEnv("FAKE_PI_HANG_ON_CLOSE", "1");

      const threadId = "thr_b2_retry_hang";
      const started = await harness.startThread(threadId, {
        options: {
          ...FULL_PERMISSION_OPTIONS,
          model: "fake-provider/fake-mini",
        },
      });
      expect(started.result).toMatchObject({
        providerThreadId: expect.stringMatching(/^pi_/u),
      });
      const providerThreadId = String(
        (started.result as { providerThreadId?: unknown }).providerThreadId,
      );

      // Two children spawned: attempt 1 (model mismatch, ignores SIGTERM until SIGKILL) and attempt 2.
      expect(harness.readProcessLog().spawned).toHaveLength(2);

      const stopRes = await harness.request(9001, "thread/stop", {
        threadId,
        providerThreadId,
        intent: "release",
        activeTurnId: null,
      });
      expect(stopRes.result).toMatchObject({ ok: true });

      // Both the failed attempt #1 AND the winning attempt #2 must be dead before stop returns.
      const finalLog = harness.readProcessLog();
      for (const pid of finalLog.spawned) {
        let alive = true;
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      }
    } finally {
      await harness.teardown();
    }
  }, 60_000);

  it("Blocker 3: stale operation ticket from a delayed start cannot overwrite a newer session", async () => {
    const harness = await startFakePiBridge({
      prefix: "room-pi-r2-b3-",
      initialize: true,
      processLog: true,
    });
    const extensionUi = createExtensionUiCoordinator({
      sendInteractionRequest: () => undefined,
    });
    const reg = new ThreadSessionRegistry({
      sendNotification: () => undefined,
      forwardToolCall: async () => ({ content: "ok", isError: false }),
      resolvePendingToolCalls: () => undefined,
      extensionUi,
      resolveContextWindow: () => 200_000,
      onLiveModelDiscovered: () => undefined,
    });

    const scratchDir = join(harness.workspaceDir, "b3-scratch");
    mkdirSync(scratchDir, { recursive: true });
    const extensionPath = join(scratchDir, "room-pi-extension.mjs");
    writeFileSync(extensionPath, ROOM_PI_EXTENSION_SOURCE, "utf8");
    const threadId = "thr_b3_ticket";

    try {
      const staleTicket = reg.claimOperationTicket(threadId);
      // Stop and a newer start arrive before the stale start registers.
      await reg.closeThread({ threadId, message: "stopped" });
      const freshTicket = reg.claimOperationTicket(threadId);
      const liveOwner = await reg.openFreshSession({
        threadId,
        providerThreadId: "pi_b3_new",
        cwd: harness.workspaceDir,
        params: { cwd: harness.workspaceDir, shellEnvOverrides: {} },
        sessionOptions: {
          cwd: harness.workspaceDir,
          sessionFilePath: join(harness.sessionDir, "pi_b3_new.jsonl"),
          sessionDir: harness.sessionDir,
          scratchDir,
          extensionPath,
          recordThreadId: threadId,
        },
        operationTicket: freshTicket,
      });

      // Stale start resumes with its old ticket: must reject without disturbing liveOwner.
      await expect(
        reg.openFreshSession({
          threadId,
          providerThreadId: "pi_b3_old",
          cwd: harness.workspaceDir,
          params: { cwd: harness.workspaceDir, shellEnvOverrides: {} },
          sessionOptions: {
            cwd: harness.workspaceDir,
            sessionFilePath: join(harness.sessionDir, "pi_b3_old.jsonl"),
            sessionDir: harness.sessionDir,
            scratchDir,
            extensionPath,
            recordThreadId: threadId,
          },
          operationTicket: staleTicket,
        }),
      ).rejects.toThrow("Pi session stopped");

      expect(reg.getActive(threadId)).toBe(liveOwner);
      expect(liveOwner.active.providerThreadId).toBe("pi_b3_new");
    } finally {
      await reg.closeAll("test cleanup");
      await harness.teardown();
    }
  }, 60_000);

  it("Blocker 4: unexpected child exit immediately evicts owner, releases translator, and preserves native no_active_session recovery", async () => {
    const harness = await startFakePiBridge({
      prefix: "room-pi-r2-b4-",
      initialize: true,
      processLog: true,
    });
    try {
      const threadId = "thr_b4_crash";
      const started = await harness.startThread(threadId);
      const providerThreadId = String(
        (started.result as { providerThreadId?: unknown }).providerThreadId,
      );

      // Run a turn that crashes the child mid-run (`/die`).
      void harness.request(9101, "turn/start", {
        threadId,
        providerThreadId,
        clientRequestId: "creq_b4die23456",
        input: [{ type: "text", text: "/die", mentions: [] }],
        options: FULL_PERMISSION_OPTIONS,
      });
      await harness.waitForDelta(
        threadId,
        (d) => d.kind === "turn.boundary" && d.status === "failed",
      );

      // Dead child must retain zero active sessions and zero translator state.
      expect(experimental_sessionStatsForTests()).toEqual({
        activeSessions: 0,
        retainedTranslatorThreads: 0,
      });

      // Next turn/start still receives native Pi's `no_active_session` recovery signal.
      const nextTurn = await harness.request(9102, "turn/start", {
        threadId,
        providerThreadId,
        clientRequestId: "creq_b4rec23456",
        input: [{ type: "text", text: "after crash", mentions: [] }],
        options: FULL_PERMISSION_OPTIONS,
      });
      expect(nextTurn.error).toMatchObject({
        message: "Pi exited",
        data: { reason: "no_active_session" },
      });
    } finally {
      await harness.teardown();
    }
  }, 60_000);

  it("Blocker 5: prompt auth retry stops immediately on closeGracefully without re-sending prompt", async () => {
    const workspace = makeTempDir("room-pi-r2-b5-");
    const scriptPath = join(workspace, "auth-retry-child.mjs");
    const logPath = join(workspace, "commands.log");
    writeFileSync(
      scriptPath,
      `
import { appendFileSync, createWriteStream } from "node:fs";
const fd3 = createWriteStream(null, { fd: 3 });
fd3.write(JSON.stringify({ kind: "ready" }) + "\\n");
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (;;) {
    const nl = buf.indexOf("\\n");
    if (nl === -1) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    appendFileSync(${JSON.stringify(logPath)}, msg.type + "\\n");
    if (msg.type === "get_state") {
      process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "get_state", success: true, data: { model: { provider: "fake", id: "m1" }, isStreaming: false, isCompacting: false } }) + "\\n");
    } else if (msg.type === "prompt") {
      process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: false, error: "No API key found for fake" }) + "\\n");
    } else if (msg.type === "abort") {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "abort", success: true, data: {} }) + "\\n");
      }, 60);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
      "utf8",
    );

    vi.stubEnv(PI_BRIDGE_COMMAND_ENV, process.execPath);
    vi.stubEnv(PI_BRIDGE_ARGS_ENV, JSON.stringify([scriptPath]));

    const session = new PiRpcSession(
      {
        cwd: workspace,
        sessionFilePath: join(workspace, "s.jsonl"),
        sessionDir: workspace,
        scratchDir: workspace,
        extensionPath: join(workspace, "ext.mjs"),
        recordThreadId: "thr_b5",
        noSession: true,
      },
      async () => ({ content: "ok", isError: false }),
      () => undefined,
      () => undefined,
    );

    await session.start();
    const dispatch = session.prompt("hello");
    // Give the first prompt time to fail with transient auth error and enter retry backoff.
    await new Promise((r) => setTimeout(r, 80));
    await session.closeGracefully(2_000);
    await dispatch.settled;
    await session.waitForExit(2_000);

    const commands = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
    expect(commands.filter((c) => c === "prompt")).toHaveLength(1);
  }, 30_000);

  it("Blocker 6: failed thread/fork does not delete an existing transcript at the destination path", async () => {
    const harness = await startFakePiBridge({
      prefix: "room-pi-r2-b6-",
      initialize: true,
      processLog: false,
    });
    try {
      const sourceThreadId = "thr_b6_src";
      const started = await harness.startThread(sourceThreadId);
      const sourceProviderId = String(
        (started.result as { providerThreadId?: unknown }).providerThreadId,
      );

      // Pre-populate an existing transcript at the target fork destination.
      const targetThreadId = "thr_b6_dst";
      const existingDest = resolvePiSessionFilePath({
        env: process.env,
        threadId: targetThreadId,
      });
      writeFileSync(existingDest, '{"preserved":true}\n', "utf8");

      // Make the fork helper crash during startup.
      vi.stubEnv("FAKE_PI_EXIT_BEFORE_FIRST_RESPONSE", "1");
      const forkRes = await harness.request(9201, "thread/fork", {
        threadId: targetThreadId,
        sourceProviderThreadId: sourceProviderId,
        cwd: harness.workspaceDir,
        options: FULL_PERMISSION_OPTIONS,
      });
      expect(forkRes.error).toBeDefined();

      // Existing destination transcript MUST remain untouched.
      expect(existsSync(existingDest)).toBe(true);
      expect(readFileSync(existingDest, "utf8")).toBe('{"preserved":true}\n');
    } finally {
      await harness.teardown();
    }
  }, 60_000);

  it("S3.1: late checkpoint report after timeout is discarded instead of attaching to the next turn", () => {
    vi.useFakeTimers();
    const delivered: Array<{ type: string; leaf: string | null }> = [];
    const seq = new PiSessionEventSequencer((event, leafId) => {
      delivered.push({ type: event.type, leaf: leafId });
    });

    // Turn 1 agent_end arrives without leaf report; 5s timeout fires.
    seq.acceptStdoutEvent({ type: "agent_end", messages: [] });
    vi.advanceTimersByTime(5_001);
    expect(delivered).toEqual([{ type: "agent_end", leaf: null }]);

    // Late leaf report for Turn 1 arrives — must be discarded.
    seq.acceptLeafReport({ leafId: "stale-turn-1-leaf", continuing: false });

    // Turn 2 agent_end + its own leaf report arrive.
    seq.acceptStdoutEvent({ type: "agent_end", messages: [] });
    seq.acceptLeafReport({ leafId: "fresh-turn-2-leaf", continuing: false });
    expect(delivered).toEqual([
      { type: "agent_end", leaf: null },
      { type: "agent_end", leaf: "fresh-turn-2-leaf" },
    ]);
  });

  it("S3.2: repeated kill() calls preserve the first SIGKILL escalation deadline", async () => {
    const workspace = makeTempDir("room-pi-r2-s32-");
    const script = `
      process.on("SIGTERM", () => {});
      process.stdin.resume();
      setInterval(() => {}, 1000);
    `;
    vi.stubEnv(PI_BRIDGE_COMMAND_ENV, process.execPath);
    vi.stubEnv(PI_BRIDGE_ARGS_ENV, JSON.stringify(["-e", script]));

    const child = new PiRpcChild({
      cwd: workspace,
      env: process.env,
      args: [],
      recordThreadId: null,
      onEvent: () => undefined,
      onChannelMessage: () => undefined,
      onExit: () => undefined,
    });

    const startedAt = Date.now();
    child.kill();
    await new Promise((r) => setTimeout(r, 1_500));
    // Second kill() must NOT push SIGKILL out by another 4s.
    child.kill();
    await child.waitForExit();
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeLessThan(6_500);
  }, 15_000);

  it("S3.3 & S3.4: catalog shutdown cancels unfinished startup immediately and catalog retries ELOCKED", async () => {
    const workspace = makeTempDir("room-pi-r2-s33-");
    const extPath = join(workspace, "ext.mjs");
    writeFileSync(extPath, ROOM_PI_EXTENSION_SOURCE, "utf8");

    // S3.3: unfinished slow startup cancels immediately on closeAllPiCatalogs().
    vi.stubEnv(PI_BRIDGE_COMMAND_ENV, process.execPath);
    vi.stubEnv(
      PI_BRIDGE_ARGS_ENV,
      JSON.stringify([
        "-e",
        "process.stdin.resume(); setInterval(() => {}, 1000);",
      ]),
    );
    vi.stubEnv("ROOM_PI_BRIDGE_READINESS_TIMEOUT_MS", "20000");

    const pendingInit = getPiCatalog(workspace, extPath);
    const closedAt = Date.now();
    await closeAllPiCatalogs();
    await expect(pendingInit).rejects.toThrow();
    expect(Date.now() - closedAt).toBeLessThan(3_000);

    // S3.4: catalog recovers from transient ELOCKED lock contention.
    vi.stubEnv(PI_BRIDGE_ARGS_ENV, JSON.stringify([fakePiPath]));
    vi.stubEnv("ROOM_PI_BRIDGE_READINESS_TIMEOUT_MS", "15000");
    const lockDir = join(workspace, "catalog.lock");
    mkdirSync(lockDir);
    setTimeout(() => rmSync(lockDir, { recursive: true, force: true }), 250);
    vi.stubEnv("FAKE_PI_LOCK_DIR", lockDir);

    const catalog = await getPiCatalog(workspace, extPath);
    const snapshot = await catalog.fetchSnapshot();
    expect(snapshot.raw.length).toBeGreaterThan(0);
  }, 30_000);

  it("S3.7, S3.9, S3.10, S3.11: refreshes context window, clears unmatched overflow, scopes steer probe, rejects empty UI id", async () => {
    // S3.7: context window cache updates when limit changes.
    const resolver = createLiveContextWindowResolver();
    resolver.learn([{ provider: "fake", id: "m1", contextWindow: 200 }]);
    expect(
      resolver.resolve({
        role: "assistant",
        provider: "fake",
        model: "m1",
        content: [],
      }),
    ).toBe(200);
    resolver.learn([{ provider: "fake", id: "m1", contextWindow: 800 }]);
    expect(
      resolver.resolve({
        role: "assistant",
        provider: "fake",
        model: "m1",
        content: [],
      }),
    ).toBe(800);

    // S3.9: unmatched overflow compaction_end clears overflow flag so later length cutoff fails.
    const translator = createPiDeltaTranslator({
      resolveModelContextWindow: () => 200_000,
    });
    translator.translate(
      { type: "compaction_start", reason: "overflow" },
      { threadId: "thr_s39" },
    );
    translator.translate(
      {
        type: "compaction_end",
        reason: "overflow",
        aborted: false,
        willRetry: false,
      },
      { threadId: "thr_s39" },
    );
    const endDeltas = translator.translate(
      {
        type: "agent_end",
        willRetry: false,
        messages: [
          {
            role: "assistant",
            provider: "fake",
            content: [{ type: "text", text: "cut off" }],
            stopReason: "length",
            usage: { output: 500 },
          },
        ],
      },
      { threadId: "thr_s39" },
    );
    expect(endDeltas).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "provider.error",
          message: "Output limit reached",
        }),
        expect.objectContaining({ kind: "turn.boundary", status: "failed" }),
      ]),
    );

    // S3.10: delayed streaming probe from turn 1 does not reject turn 2's queued steer.
    let resolveProbe!: (streaming: boolean) => void;
    const tracker = new PiSessionInputTracker(
      () =>
        new Promise<boolean>((res) => {
          resolveProbe = res;
        }),
    );
    tracker.observeEvent({ type: "agent_start" });
    const turn1Steer = tracker.register("steering");
    tracker.observeEvent({ type: "agent_end", willRetry: false });
    // Before probe resolves, turn 2 starts and registers a new steer.
    tracker.observeEvent({ type: "agent_start" });
    const turn2Steer = tracker.register("steering");
    let turn2Rejected = false;
    void turn2Steer.promise.catch(() => {
      turn2Rejected = true;
    });
    resolveProbe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(turn2Rejected).toBe(false);
    tracker.resolveItem(turn1Steer.item);
    tracker.resolveItem(turn2Steer.item);

    // S3.11: empty extension UI dialog id fails schema validation instead of throwing later.
    const emptyId = piExtensionUiRequestSchema.safeParse({
      id: "",
      method: "confirm",
      title: "Proceed?",
    });
    expect(emptyId.success).toBe(false);
  });

  it("S3.8: model/list honors fresh: true and env overrides", async () => {
    const harness = await startFakePiBridge({
      prefix: "room-pi-r2-s38-",
      initialize: true,
      processLog: true,
    });
    try {
      const envLog = join(harness.workspaceDir, "env.log");
      vi.stubEnv("FAKE_PI_ENV_LOG", envLog);
      vi.stubEnv("FAKE_PI_ENV_MARKER", "initial");

      const first = await harness.request(9301, "model/list", {
        cwd: harness.workspaceDir,
      });
      expect(first.error).toBeUndefined();
      expect(readFileSync(envLog, "utf8").trim().split("\n")).toEqual([
        "initial",
      ]);

      // Passing fresh: true respawns the catalog child even with identical env.
      const refreshed = await harness.request(9302, "model/list", {
        cwd: harness.workspaceDir,
        fresh: true,
      });
      expect(refreshed.error).toBeUndefined();
      expect(readFileSync(envLog, "utf8").trim().split("\n")).toEqual([
        "initial",
        "initial",
      ]);

      // Passing env override respawns with that override; empty string unsets it.
      const overridden = await harness.request(9303, "model/list", {
        cwd: harness.workspaceDir,
        env: { FAKE_PI_ENV_MARKER: "custom-override" },
      });
      expect(overridden.error).toBeUndefined();
      const unset = await harness.request(9304, "model/list", {
        cwd: harness.workspaceDir,
        env: { FAKE_PI_ENV_MARKER: "" },
      });
      expect(unset.error).toBeUndefined();
      expect(readFileSync(envLog, "utf8").split("\n").slice(0, 4)).toEqual([
        "initial",
        "initial",
        "custom-override",
        "",
      ]);
    } finally {
      await harness.teardown();
    }
  }, 60_000);

  it("S3.6: model-switching turn with warm catalog resolves the model once (1 get_available_models RPC)", async () => {
    const harness = await startFakePiBridge({
      prefix: "room-pi-r2-s36-",
      initialize: true,
      processLog: false,
    });
    try {
      const commandLog = join(harness.workspaceDir, "commands.log");
      vi.stubEnv("FAKE_PI_COMMAND_LOG", commandLog);

      // Warm up the catalog with one model/list call.
      const listed = await harness.request(9401, "model/list", {
        cwd: harness.workspaceDir,
      });
      expect(listed.error).toBeUndefined();
      const before = readFileSync(commandLog, "utf8")
        .split("\n")
        .filter((c) => c === "get_available_models").length;
      expect(before).toBe(1);

      // Start thread on default model, then switch model on turn/start.
      const threadId = "thr_s36_switch";
      const started = await harness.startThread(threadId);
      const providerThreadId = String(
        (started.result as { providerThreadId?: unknown }).providerThreadId,
      );
      const turn = await harness.request(9402, "turn/start", {
        threadId,
        providerThreadId,
        clientRequestId: "creq_s36sw23456",
        input: [{ type: "text", text: "switch model", mentions: [] }],
        options: {
          ...FULL_PERMISSION_OPTIONS,
          model: "fake-provider/fake-mini",
        },
      });
      expect(turn.error).toBeUndefined();
      await harness.waitForTurnBoundary(threadId, 0);

      const after = readFileSync(commandLog, "utf8")
        .split("\n")
        .filter((c) => c === "get_available_models").length;
      expect(after - before).toBe(1);
    } finally {
      await harness.teardown();
    }
  }, 60_000);
});
