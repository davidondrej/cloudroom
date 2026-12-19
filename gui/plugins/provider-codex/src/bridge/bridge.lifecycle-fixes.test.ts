import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRIDGE_JSON_RPC_ERRORS,
  type ProviderRuntimeEvent,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness } from "@cloudroom/plugin-sdk/provider-bridge/testing";
import type { BridgeJsonRpcTestHarness } from "@cloudroom/plugin-sdk/provider-bridge/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCodexEventTranslator } from "../translator.js";
import { experimental_killAllChildrenForTests, handleLine } from "./bridge.js";
import { FULL_ACCESS_SESSION_OPTIONS } from "./fake-codex-app-server-harness.js";

const MOCK_SERVER_SOURCE = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import readline from "node:readline";

const cfg = JSON.parse(readFileSync(process.argv[2], "utf8"));
const logPath = process.argv[3];
const firstMarkerPath = process.argv[4];
let isFirstChild = false;
try {
  writeFileSync(firstMarkerPath, String(process.pid), { flag: "wx" });
  isFirstChild = true;
} catch {}
let threadSeq = 0;
let turnSeq = 0;
const openTurns = new Map();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function logEvent(entry) {
  appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params = {} } = msg;

  switch (method) {
    case "initialize":
      send({ jsonrpc: "2.0", id, result: { userAgent: "bb/0.170.0 (test)" } });
      return;
    case "account/rateLimits/read":
    case "config/read":
    case "configRequirements/read":
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    case "thread/goal/get":
      send({ jsonrpc: "2.0", id, result: { goal: null } });
      return;
    case "thread/start": {
      threadSeq += 1;
      const tid = "codex-mock-" + process.pid + "-" + threadSeq;
      send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: tid } } });
      send({ jsonrpc: "2.0", id, result: { thread: { id: tid }, model: "gpt-5.4" } });
      return;
    }
    case "turn/start": {
      turnSeq += 1;
      const turnId = "turn-mock-" + turnSeq;
      openTurns.set(params.threadId, turnId);
      send({
        jsonrpc: "2.0",
        method: "turn/started",
        params: { threadId: params.threadId, turn: { id: turnId, status: "inProgress" } },
      });
      send({ jsonrpc: "2.0", id, result: { turn: { id: turnId, status: "inProgress" } } });
      return;
    }
    case "turn/interrupt":
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: "interrupt failed" } });
      return;
    case "thread/archive":
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: "archive busy" } });
      return;
    case "turn/steer": {
      const turnId = openTurns.get(params.threadId) ?? params.expectedTurnId;
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "cannot steer a compact turn" },
      });
      setTimeout(() => {
        openTurns.delete(params.threadId);
        send({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: { threadId: params.threadId, turn: { id: turnId, status: "completed" } },
        });
      }, 60);
      return;
    }
    case "skills/extraRoots/set": {
      logEvent({ method, extraRoots: params.extraRoots, isFirstChild });
      if (cfg.failFirstSkillsConfigure && isFirstChild) {
        send({ jsonrpc: "2.0", id, error: { code: -32603, message: "first session failed" } });
        return;
      }
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    default:
      send({ jsonrpc: "2.0", id, result: {} });
  }
});
`;

describe("provider-codex Goal 2 lifecycle fixes", () => {
  let workspaceDir: string;
  let logPath: string;
  let harness: BridgeJsonRpcTestHarness;

  function setupMockAppServer(config: Record<string, unknown> = {}): void {
    const scriptPath = join(workspaceDir, "mock-codex-server.mjs");
    const cfgPath = join(workspaceDir, "mock-config.json");
    const firstMarkerPath = join(workspaceDir, "first-child.pid");
    logPath = join(workspaceDir, "events.jsonl");
    writeFileSync(scriptPath, MOCK_SERVER_SOURCE, "utf8");
    writeFileSync(cfgPath, JSON.stringify(config), "utf8");
    vi.stubEnv("ROOM_CODEX_BRIDGE_APP_SERVER_COMMAND", process.execPath);
    vi.stubEnv(
      "ROOM_CODEX_BRIDGE_APP_SERVER_ARGS",
      JSON.stringify([scriptPath, cfgPath, logPath, firstMarkerPath]),
    );
  }

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "codex-goal2-"));
    harness = createBridgeJsonRpcTestHarness(handleLine);
  });

  afterEach(async () => {
    await experimental_killAllChildrenForTests();
    harness.restore();
    vi.unstubAllEnvs();
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  async function startThreadAndOpenTurn(
    threadId: string,
    baseReqId: number,
    clientRequestId: string,
  ) {
    harness.sendRequest(baseReqId, "thread/start", {
      threadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: { ...FULL_ACCESS_SESSION_OPTIONS },
    });
    const started = await harness.waitForResponse(baseReqId);
    expect(started.error).toBeUndefined();
    const providerThreadId = (started.result as { providerThreadId: string })
      .providerThreadId;

    harness.sendRequest(baseReqId + 1, "turn/start", {
      threadId,
      providerThreadId,
      clientRequestId,
      input: [{ type: "text", text: "work", mentions: [] }],
      options: { ...FULL_ACCESS_SESSION_OPTIONS },
    });
    expect(
      (await harness.waitForResponse(baseReqId + 1)).error,
    ).toBeUndefined();

    // Wait for turn.open delta so openCodexTurnIds contains turn-mock-1.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const opened = harness.messages.some(
        (m) =>
          m.method === "thread/delta" &&
          Array.isArray((m.params as { deltas?: unknown[] })?.deltas) &&
          (m.params as { deltas: Array<{ kind?: string }> }).deltas.some(
            (d) => d.kind === "turn.open",
          ),
      );
      if (opened) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    return { providerThreadId, turnId: "turn-mock-1" };
  }

  it("resets stopRequested after a failed turn/interrupt so later steers wait for staleTurn", async () => {
    setupMockAppServer();
    const threadId = "thr_goal2_stop_fail";
    const { providerThreadId, turnId } = await startThreadAndOpenTurn(
      threadId,
      10,
      "creq_g2turnaa22",
    );

    // Notify stopRequested then fail turn/interrupt (session stays alive).
    handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "thread/stopRequested",
        params: { threadId },
      }),
    );
    harness.sendRequest(20, "thread/stop", {
      threadId,
      providerThreadId,
      intent: "interrupt",
      activeTurnId: turnId,
    });
    const stopRes = await harness.waitForResponse(20);
    expect(stopRes.error?.message).toContain("interrupt failed");

    // Steer into a non-steerable turn: must wait for turn/completed and return staleTurn.
    harness.sendRequest(21, "turn/steer", {
      threadId,
      providerThreadId,
      expectedTurnId: turnId,
      clientRequestId: "creq_g2steeraa2",
      input: [{ type: "text", text: "follow up", mentions: [] }],
      options: { ...FULL_ACCESS_SESSION_OPTIONS },
    });
    const steerRes = await harness.waitForResponse(21);
    expect(steerRes.error?.code).toBe(BRIDGE_JSON_RPC_ERRORS.NO_ACTIVE_TURN);
    expect(steerRes.error?.data).toMatchObject({
      recovery: { kind: "staleTurn", retryable: false },
    });
  });

  it("resets stopRequested after a failed thread/archive so later steers wait for staleTurn", async () => {
    setupMockAppServer();
    const threadId = "thr_goal2_archive_fail";
    const { providerThreadId, turnId } = await startThreadAndOpenTurn(
      threadId,
      30,
      "creq_g2turnbb33",
    );

    handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "thread/stopRequested",
        params: { threadId },
      }),
    );
    harness.sendRequest(40, "thread/archive", {
      threadId,
      providerThreadId,
    });
    const archiveRes = await harness.waitForResponse(40);
    expect(archiveRes.error?.message).toContain("archive busy");

    harness.sendRequest(41, "turn/steer", {
      threadId,
      providerThreadId,
      expectedTurnId: turnId,
      clientRequestId: "creq_g2steerbb2",
      input: [{ type: "text", text: "follow up", mentions: [] }],
      options: { ...FULL_ACCESS_SESSION_OPTIONS },
    });
    const steerRes = await harness.waitForResponse(41);
    expect(steerRes.error?.code).toBe(BRIDGE_JSON_RPC_ERRORS.NO_ACTIVE_TURN);
    expect(steerRes.error?.data).toMatchObject({
      recovery: { kind: "staleTurn", retryable: false },
    });
  });

  it("propagates skills/configure to every live session even when the first session fails", async () => {
    setupMockAppServer({ failFirstSkillsConfigure: true });

    harness.sendRequest(50, "thread/start", {
      threadId: "thr_skills_1",
      cwd: workspaceDir,
      instructionMode: "append",
      options: { ...FULL_ACCESS_SESSION_OPTIONS },
    });
    expect((await harness.waitForResponse(50)).error).toBeUndefined();

    harness.sendRequest(51, "thread/start", {
      threadId: "thr_skills_2",
      cwd: workspaceDir,
      instructionMode: "append",
      options: { ...FULL_ACCESS_SESSION_OPTIONS },
    });
    expect((await harness.waitForResponse(51)).error).toBeUndefined();

    harness.sendRequest(52, "skills/configure", {
      roots: [{ id: "root-1", path: "/tmp/extra-skills", skills: [] }],
    });
    const res = await harness.waitForResponse(52);
    expect(res.error?.message).toContain("first session failed");

    const entries = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            pid: number;
            extraRoots: string[];
            isFirstChild: boolean;
          },
      );
    expect(entries).toHaveLength(2);
    expect(new Set(entries.map((e) => e.pid)).size).toBe(2);
    expect(entries.find((e) => !e.isFirstChild)?.extraRoots).toEqual([
      "/tmp/extra-skills",
    ]);
  });

  it("prunes processedSubAgentInteractionIds when thread state is cleared", () => {
    const translator = createCodexEventTranslator({
      additionalWorkspaceWriteRoots: [],
    });

    const followupCall = {
      jsonrpc: "2.0",
      method: "rawResponseItem/completed",
      params: {
        threadId: "codex-parent-1",
        turnId: "turn-1",
        item: {
          type: "function_call",
          name: "followup_task",
          arguments: "{}",
          call_id: "interaction-1",
        },
      },
    } as ProviderRuntimeEvent;

    const activityEvent = {
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "codex-parent-1",
        turnId: "turn-1",
        item: {
          type: "subAgentActivity",
          id: "interaction-1",
          kind: "interacted",
          agentThreadId: "codex-child-1",
          agentPath: "reviewer",
        },
      },
    } as ProviderRuntimeEvent;

    // First interaction opens the subagent; duplicate with same id is ignored.
    translator.translateEvent(followupCall);
    expect(translator.translateEvent(activityEvent)).toHaveLength(1);
    expect(translator.translateEvent(activityEvent)).toEqual([]);

    // Clearing the thread prunes the processed id so a fresh interaction with the same id is accepted.
    translator.translateEvent({
      jsonrpc: "2.0",
      method: "thread/closed",
      params: { threadId: "codex-parent-1" },
    } as ProviderRuntimeEvent);

    translator.translateEvent(followupCall);
    expect(translator.translateEvent(activityEvent)).toHaveLength(1);
  });
});
