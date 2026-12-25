import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ThreadEvent } from "@cloudroom/domain";
import { createAgentRuntime } from "./runtime.js";
import {
  createScriptedEchoLaunch,
  createScriptedEchoRuntime,
  fullRuntimeOptions,
  wait,
  withBridgeLaunch,
  type LaunchBoundAgentRuntime,
} from "./test/runtime-test-harness.js";
import { promptTextInput } from "./test/prompt-input.js";

describe("turn-start watchdog", () => {
  let tmpDir: string;
  let runtime: LaunchBoundAgentRuntime | null = null;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "bb-runtime-watchdog-"));
  });

  afterEach(async () => {
    await runtime?.shutdown();
    runtime = null;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function waitFor<T>(
    resolve: () => T | undefined,
    timeoutMs = 3_000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = resolve();
      if (value !== undefined) {
        return value;
      }
      if (Date.now() > deadline) {
        throw new Error("timed out waiting");
      }
      await wait(15);
    }
  }

  it("surfaces a visible error when an accepted turn never starts", async () => {
    const events: ThreadEvent[] = [];
    runtime = createScriptedEchoRuntime({
      runtime: {
        workspacePath: tmpDir,
        onEvent: (event) => events.push(event),
        turnStartWatchdog: {
          thresholdMs: 120,
          intervalMs: 25,
          stopAfterMs: 400,
        },
      },
      launch: { scripted: { swallowTurnStart: true } },
    });

    await runtime.startThread({
      environmentId: "env-1",
      threadId: "t1",
      projectId: "p1",
      providerId: "fake",
      options: fullRuntimeOptions,
    });
    await runtime.runTurn({
      clientRequestId: "creq_222222222w",
      threadId: "t1",
      input: [promptTextInput({ text: "hello" })],
      options: fullRuntimeOptions,
    });

    const watchdogEvent = await waitFor(() =>
      events.find(
        (event) =>
          event.type === "system/error" &&
          event.code === "provider_turn_start_timeout",
      ),
    );
    expect(watchdogEvent.threadId).toBe("t1");
    expect(watchdogEvent).toMatchObject({
      message: expect.stringContaining(
        "It accepted the turn, then sent nothing and gave no reason.",
      ),
    });
    expect(events.some((event) => event.type === "turn/started")).toBe(false);

    await wait(120);
    expect(
      events.filter(
        (event) =>
          event.type === "system/error" &&
          event.code === "provider_turn_start_timeout",
      ),
    ).toHaveLength(1);

    // Much later the runtime stops the thread, then fails the turn (#1364).
    await waitFor(() =>
      events.find(
        (event) =>
          event.type === "system/error" &&
          event.code === "provider_turn_start_failed",
      ),
    );
    expect(runtime.hasThread("t1")).toBe(false);
  });

  it("stays silent when the turn starts within the threshold", async () => {
    const events: ThreadEvent[] = [];
    runtime = createScriptedEchoRuntime({
      runtime: {
        workspacePath: tmpDir,
        onEvent: (event) => events.push(event),
        turnStartWatchdog: { thresholdMs: 150, intervalMs: 25 },
      },
    });

    await runtime.startThread({
      environmentId: "env-1",
      threadId: "t1",
      projectId: "p1",
      providerId: "fake",
      options: fullRuntimeOptions,
    });
    await runtime.runTurn({
      clientRequestId: "creq_222222222x",
      threadId: "t1",
      input: [promptTextInput({ text: "hello" })],
      options: fullRuntimeOptions,
    });

    await waitFor(() => events.find((event) => event.type === "turn/started"));
    await wait(250);
    expect(
      events.some(
        (event) =>
          event.type === "system/error" &&
          event.code === "provider_turn_start_timeout",
      ),
    ).toBe(false);
  });

  it.each([
    { prompt: "hold_turn", warnings: 1, says: "has sent nothing" },
    { prompt: "bg_task hold_turn", warnings: 0, says: "" },
    // Claude's Read, WebFetch, or compaction is a real wait too (#3600).
    { prompt: "web_fetch hold_turn", warnings: 0, says: "" },
    // A running tool's heartbeat is progress (#3600).
    { prompt: "heartbeat_turn", warnings: 0, says: "" },
    // Compaction waits on the model service, which can stall; Pi never closes it (#3600).
    { prompt: "compaction hold_turn", warnings: 1, says: "has sent nothing" },
    // Transport retries are not progress (#1853).
    {
      prompt: "retry_turn",
      warnings: 1,
      says: "retries (last: Reconnecting...",
    },
  ])("warns once when an open turn goes silent: $prompt", async (row) => {
    const events: ThreadEvent[] = [];
    runtime = createScriptedEchoRuntime({
      runtime: {
        workspacePath: tmpDir,
        onEvent: (event) => events.push(event),
        turnStartWatchdog: { intervalMs: 25 },
        turnSilenceWatchdog: { thresholdMs: 100 },
      },
    });
    await runtime.startThread({
      environmentId: "env-1",
      threadId: "t1",
      projectId: "p1",
      providerId: "fake",
      options: fullRuntimeOptions,
    });
    await runtime.runTurn({
      clientRequestId: "creq_222222222y",
      threadId: "t1",
      input: [promptTextInput({ text: row.prompt })],
      options: fullRuntimeOptions,
    });

    await wait(400);
    const warnings = events.filter(
      (event) =>
        event.type === "system/error" && event.code === "provider_turn_silent",
    );
    expect(warnings).toHaveLength(row.warnings);
    if (warnings[0]?.type === "system/error") {
      expect(warnings[0].message).toContain(row.says);
      expect(warnings[0].scope).toEqual({
        kind: "turn",
        turnId: runtime.getActiveTurnId("t1"),
      });
    }
    // The warning never ends the turn: a slow provider may still answer.
    expect(runtime.getActiveTurnId("t1")).not.toBeNull();
  });

  it("does not drift across repeated short sleep/DarkWake cycles", async () => {
    const events: ThreadEvent[] = [];
    runtime = createScriptedEchoRuntime({
      runtime: {
        workspacePath: tmpDir,
        onEvent: (event) => events.push(event),
        turnStartWatchdog: { intervalMs: 30 },
        turnSilenceWatchdog: { thresholdMs: 100 },
      },
    });
    await runtime.startThread({
      environmentId: "env-1",
      threadId: "t1",
      projectId: "p1",
      providerId: "fake",
      options: fullRuntimeOptions,
    });
    await runtime.runTurn({
      clientRequestId: "creq_222222222w",
      threadId: "t1",
      input: [promptTextInput({ text: "hold_turn" })],
      options: fullRuntimeOptions,
    });
    await waitFor(() => events.find((event) => event.type === "turn/started"));
    for (let i = 0; i < 5; i += 1) {
      await new Promise<void>((resolve) =>
        setImmediate(() => {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
          resolve();
        }),
      );
      await wait(5);
    }
    expect(
      events.some(
        (event) =>
          event.type === "system/error" &&
          event.code === "provider_turn_silent",
      ),
    ).toBe(false);
  });

  it("does not count a freeze of this process toward an open turn's silence (#4495)", async () => {
    const events: ThreadEvent[] = [];
    runtime = createScriptedEchoRuntime({
      runtime: {
        workspacePath: tmpDir,
        onEvent: (event) => events.push(event),
        turnStartWatchdog: { intervalMs: 25 },
        turnSilenceWatchdog: { thresholdMs: 400 },
      },
    });
    await runtime.startThread({
      environmentId: "env-1",
      threadId: "t1",
      projectId: "p1",
      providerId: "fake",
      options: fullRuntimeOptions,
    });
    await runtime.runTurn({
      clientRequestId: "creq_222222222v",
      threadId: "t1",
      input: [promptTextInput({ text: "heartbeat_turn" })],
      options: fullRuntimeOptions,
    });
    await wait(100);
    // Frozen in an immediate, as by sleep or a stalled loop: the next loop turn runs timers before it reads
    // the heartbeats the bridge kept writing.
    await new Promise<void>((resolve) =>
      setImmediate(() => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
        resolve();
      }),
    );
    await wait(50);
    expect(
      events.some(
        (event) =>
          event.type === "system/error" &&
          event.code === "provider_turn_silent",
      ),
    ).toBe(false);
  });

  const threadDelta = (delta: Record<string, unknown>) => ({
    method: "thread/delta",
    params: { threadId: "t1", deltas: [delta] },
  });
  it.each([
    ...["turn-1", "other-turn"].map((providerTurnId) => ({
      name: `checks silence with a deferred command close for ${providerTurnId} (#3718)`,
      afterStart: [
        threadDelta({ kind: "turn.open", providerTurnId: "other-turn" }),
        threadDelta({
          kind: "turn.boundary",
          providerTurnId: "other-turn",
          status: "completed",
        }),
        threadDelta({ kind: "turn.open", providerTurnId: "turn-1" }),
        threadDelta({
          kind: "item.open",
          key: { providerItemId: "cmd" },
          providerTurnId: "turn-1",
          item: { type: "command", command: "echo hi", cwd: "/repo" },
        }),
        {
          method: "thread/delta",
          params: {
            threadId: "t1",
            deltas: [],
            completedCommand: { providerTurnId, providerItemId: "cmd" },
          },
        },
      ],
      failed: null,
      silent: providerTurnId === "turn-1",
    })),
    {
      name: "fails a pending turn start when the bridge reports the session failed",
      // As ACP and Pi do: a settling error before any turn opened, then the bridge's own `error`.
      afterStart: [
        threadDelta({
          kind: "provider.error",
          message: "Provider error",
          detail: "You've hit your weekly limit",
          settlesTurn: true,
        }),
        {
          method: "error",
          params: {
            threadId: "t1",
            providerThreadId: "prov-1",
            message: "You've hit your weekly limit",
          },
        },
      ],
      failed: { detail: "You've hit your weekly limit" },
    },
    {
      name: "names the provider's last retry when a pending turn start times out (#3202)",
      afterStart: [
        threadDelta({
          kind: "provider.error",
          message: "Provider error",
          detail: "API retry 3/10: HTTP 529\noverloaded",
          willRetry: true,
          threadScoped: true,
        }),
      ],
      failed: {
        message: expect.stringContaining(
          "Its last error: API retry 3/10: HTTP 529: overloaded.",
        ),
      },
    },
    {
      name: "says when the provider never acknowledged a turn that timed out (#3202)",
      noAck: true,
      afterStart: [],
      failed: {
        message: expect.stringContaining(
          "It never acknowledged the turn request and gave no reason.",
        ),
      },
    },
    {
      name: "keeps a pending turn start through a thread error that does not end it",
      // Pi's failed auto-compaction while the prompt waits to start (#2690).
      afterStart: [
        threadDelta({
          kind: "provider.error",
          message: "Context compaction failed",
          detail: "compaction boom",
        }),
        threadDelta({ kind: "turn.open" }),
      ],
      failed: null,
    },
  ] as {
    name: string;
    noAck?: true;
    silent?: boolean;
    afterStart: Record<string, unknown>[];
    failed: Record<string, unknown> | null;
  }[])("$name", async (row) => {
    const bridgePath = join(tmpDir, "pending-turn-error-bridge.mjs");
    writeFileSync(
      bridgePath,
      [
        "const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\\n`);",
        "export const experimental_providerBridge = {",
        "  experimental_apiVersion: 1,",
        "  handleLine(line) {",
        "    const req = JSON.parse(line);",
        '    if (req.method === "initialize") {',
        '      send({ jsonrpc: "2.0", id: req.id, result: { ok: true, protocolVersion: 2, capabilities: { sessionRestore: false, threadArchive: false, threadRename: false, threadGoalClear: false, threadGoalSet: false, fork: "none", approvalEnforcedBy: "runtime", grammarVersions: [3, 3], steerMode: "queue", stopsUnopenedTurns: false } } });',
        '    } else if (req.method === "thread/start") {',
        '      send({ jsonrpc: "2.0", method: "thread/identity", params: { threadId: req.params.threadId, providerThreadId: "prov-1" } });',
        '      send({ jsonrpc: "2.0", id: req.id, result: { providerThreadId: "prov-1", sessionRestorable: false } });',
        '    } else if (req.method === "turn/start") {',
        row.noAck
          ? ""
          : '      send({ jsonrpc: "2.0", id: req.id, result: {} });',
        ...row.afterStart.map(
          (message) =>
            `      send(${JSON.stringify({ jsonrpc: "2.0", ...message })});`,
        ),
        "    } else if (req.id !== undefined) {",
        '      send({ jsonrpc: "2.0", id: req.id, result: { ok: true } });',
        "    }",
        "  },",
        "};",
      ].join("\n"),
    );

    const events: ThreadEvent[] = [];
    runtime = withBridgeLaunch(
      createAgentRuntime({
        workspacePath: tmpDir,
        onEvent: (event) => events.push(event),
        onToolCall: async () => ({ contentItems: [], success: true }),
        turnStartWatchdog: { intervalMs: 25, stopAfterMs: 300 },
        turnSilenceWatchdog: { thresholdMs: 100 },
      }),
      createScriptedEchoLaunch({
        pluginId: "provider-pending-error",
        digest: "pending-error-v1",
        modulePath: bridgePath,
      }),
    );

    await runtime.startThread({
      environmentId: "env-1",
      threadId: "t1",
      projectId: "p1",
      providerId: "fake",
      options: fullRuntimeOptions,
    });
    const turn = runtime.runTurn({
      clientRequestId: "creq_222222222z",
      threadId: "t1",
      input: [promptTextInput({ text: "hello" })],
      options: fullRuntimeOptions,
    });
    if (row.noAck) turn.catch(() => {});
    else await turn;

    const isStartFailure = (event: ThreadEvent) =>
      event.type === "system/error" &&
      event.code === "provider_turn_start_failed";
    await waitFor(() =>
      events.find(
        row.failed ? isStartFailure : (event) => event.type === "turn/started",
      ),
    );
    if (row.silent !== undefined) {
      await wait(400);
      expect(
        events.filter(
          (event) =>
            event.type === "system/error" &&
            event.code === "provider_turn_silent",
        ),
      ).toHaveLength(row.silent ? 1 : 0);
    } else {
      expect(events.some((event) => event.type === "provider/error")).toBe(
        row.afterStart.length > 0,
      );
    }
    if (row.failed) {
      expect(events.filter(isStartFailure)).toEqual([
        expect.objectContaining(row.failed),
      ]);
    } else {
      expect(events.some(isStartFailure)).toBe(false);
      expect(runtime.getActiveTurnId("t1")).not.toBeNull();
    }
  });
  it("fails, never requeues, a Pi start the watchdog stopped after the prompt went out", async () => {
    const bridgePath = join(tmpDir, "pi-stalled-start-bridge.mjs");
    writeFileSync(
      bridgePath,
      [
        "const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\\n`);",
        "let pendingTurn;",
        "export const experimental_providerBridge = {",
        "  experimental_apiVersion: 1,",
        "  handleLine(line) {",
        "    const req = JSON.parse(line);",
        '    if (req.method === "initialize") {',
        '      send({ jsonrpc: "2.0", id: req.id, result: { ok: true, protocolVersion: 2, capabilities: { sessionRestore: false, threadArchive: false, threadRename: false, threadGoalClear: false, threadGoalSet: false, fork: "none", approvalEnforcedBy: "runtime", grammarVersions: [3, 3], steerMode: "queue", stopsUnopenedTurns: true } } });',
        '    } else if (req.method === "thread/start") {',
        '      send({ jsonrpc: "2.0", method: "thread/identity", params: { threadId: req.params.threadId, providerThreadId: "prov-1" } });',
        '      send({ jsonrpc: "2.0", id: req.id, result: { providerThreadId: "prov-1", sessionRestorable: false } });',
        '    } else if (req.method === "turn/start") {',
        "      pendingTurn = req.id;",
        '    } else if (req.method === "thread/stop") {',
        "      // Pi's bridge answers a closing session's start this way.",
        '      if (pendingTurn !== undefined) send({ jsonrpc: "2.0", id: pendingTurn, error: { code: -32000, message: "Stopped before message was sent.", data: { reason: "stopped_before_send" } } });',
        '      send({ jsonrpc: "2.0", id: req.id, result: {} });',
        "    } else if (req.id !== undefined) {",
        '      send({ jsonrpc: "2.0", id: req.id, result: { ok: true } });',
        "    }",
        "  },",
        "};",
      ].join("\n"),
    );
    const events: ThreadEvent[] = [];
    runtime = withBridgeLaunch(
      createAgentRuntime({
        workspacePath: tmpDir,
        onEvent: (event) => events.push(event),
        onToolCall: async () => ({ contentItems: [], success: true }),
        turnStartWatchdog: { intervalMs: 25, stopAfterMs: 300 },
      }),
      createScriptedEchoLaunch({
        pluginId: "provider-pi-stalled-start",
        digest: "pi-stalled-start-v1",
        modulePath: bridgePath,
      }),
    );
    await runtime.startThread({
      environmentId: "env-1",
      threadId: "t1",
      projectId: "p1",
      providerId: "pi",
      options: fullRuntimeOptions,
    });
    await expect(
      runtime.runTurn({
        clientRequestId: "creq_222222223a",
        threadId: "t1",
        input: [promptTextInput({ text: "hello" })],
        options: fullRuntimeOptions,
      }),
    ).rejects.toMatchObject({ code: "provider_turn_start_failed" });
  });
});
