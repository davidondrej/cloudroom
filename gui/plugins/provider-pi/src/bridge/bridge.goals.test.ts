import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { experimental_sessionStatsForTests } from "./bridge.js";
import { createExtensionUiCoordinator } from "./extension-ui.js";
import * as localProviders from "./local-providers.js";
import { ROOM_PI_EXTENSION_SOURCE } from "./room-pi-extension.js";
import { ThreadSessionRegistry } from "./session-registry.js";
import {
  FULL_PERMISSION_OPTIONS,
  type FakePiBridgeHarness,
  startFakePiBridge,
} from "./test-support.js";

let harness: FakePiBridgeHarness;
let reqId = 5000;

beforeEach(async () => {
  harness = await startFakePiBridge({
    prefix: "room-pi-goals-",
    initialize: true,
    processLog: true,
  });
}, 60_000);

afterEach(async () => {
  await harness.teardown();
}, 60_000);

function readCommandLog(logPath: string): string[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8").split("\n").filter(Boolean);
}

describe("Goal 1: single catalog read per model/list request", () => {
  it("sends exactly one get_available_models command and one local discovery per cold and warm model/list request", async () => {
    const commandLog = join(harness.workspaceDir, "commands.log");
    vi.stubEnv("FAKE_PI_COMMAND_LOG", commandLog);
    const discoverySpy = vi.spyOn(localProviders, "buildPiLocalProvidersEnv");

    const cold = await harness.request((reqId += 1), "model/list", {
      cwd: harness.workspaceDir,
    });
    expect(cold.error).toBeUndefined();
    expect(cold.result).toMatchObject({
      models: expect.arrayContaining([
        expect.objectContaining({ id: "fake-provider/fake-model" }),
        expect.objectContaining({ id: "fake-provider/fake-mini" }),
      ]),
    });

    const afterCold = readCommandLog(commandLog).filter(
      (cmd) => cmd === "get_available_models",
    );
    expect(afterCold).toHaveLength(1);
    expect(discoverySpy).toHaveBeenCalledTimes(1);

    const warm = await harness.request((reqId += 1), "model/list", {
      cwd: harness.workspaceDir,
    });
    expect(warm.error).toBeUndefined();

    const afterWarm = readCommandLog(commandLog).filter(
      (cmd) => cmd === "get_available_models",
    );
    expect(afterWarm).toHaveLength(2);
    expect(discoverySpy).toHaveBeenCalledTimes(2);
    discoverySpy.mockRestore();
  }, 60_000);
});

function validClientRequestId(tag: string, index: number): string {
  const digits = String(index)
    .padStart(4, "0")
    .replaceAll("0", "a")
    .replaceAll("1", "b");
  return `creq_${tag}${digits}xyz`;
}

describe("Goal 2: session-owned state, cleanup, and generation fencing", () => {
  it("retains zero closed-thread translation entries after 100 distinct thread lifecycles while keeping an anchor active", async () => {
    const anchorId = "thr_goal2_anchor";
    const anchorStart = await harness.startThread(anchorId);
    const anchorProviderId = String(
      (anchorStart.result as { providerThreadId?: unknown }).providerThreadId,
    );
    const anchorTurn1 = await harness.request((reqId += 1), "turn/start", {
      threadId: anchorId,
      providerThreadId: anchorProviderId,
      clientRequestId: validClientRequestId("anc", 1),
      input: [{ type: "text", text: "anchor turn 1", mentions: [] }],
      options: FULL_PERMISSION_OPTIONS,
    });
    expect(anchorTurn1.error).toBeUndefined();
    const anchorSeen = await harness.waitForTurnBoundary(anchorId, 0);
    expect(experimental_sessionStatsForTests()).toEqual({
      activeSessions: 1,
      retainedTranslatorThreads: 1,
    });

    const totalThreads = 100;
    const batchSize = 2;
    for (let base = 0; base < totalThreads; base += batchSize) {
      await Promise.all(
        Array.from({ length: batchSize }, async (_, offset) => {
          const idx = base + offset;
          const threadId = `thr_goal2_churn_${idx}`;
          const started = await harness.startThread(threadId);
          const providerThreadId = String(
            (started.result as { providerThreadId?: unknown }).providerThreadId,
          );
          const turnRes = await harness.request((reqId += 1), "turn/start", {
            threadId,
            providerThreadId,
            clientRequestId: validClientRequestId("chn", idx),
            input: [{ type: "text", text: `hello ${idx}`, mentions: [] }],
            options: FULL_PERMISSION_OPTIONS,
          });
          expect(turnRes.error).toBeUndefined();
          await harness.waitForTurnBoundary(threadId, 0);
          const stopRes = await harness.request((reqId += 1), "thread/stop", {
            threadId,
            providerThreadId,
            intent: "release",
            activeTurnId: null,
          });
          expect(stopRes.result).toMatchObject({ ok: true });
        }),
      );
    }

    // Only the still-active anchor thread should remain in memory.
    expect(experimental_sessionStatsForTests()).toEqual({
      activeSessions: 1,
      retainedTranslatorThreads: 1,
    });

    // Anchor session remains fully functional with cumulative usage preserved.
    const anchorTurn2 = await harness.request((reqId += 1), "turn/start", {
      threadId: anchorId,
      providerThreadId: anchorProviderId,
      clientRequestId: validClientRequestId("anc", 2),
      input: [{ type: "text", text: "anchor turn 2", mentions: [] }],
      options: FULL_PERMISSION_OPTIONS,
    });
    expect(anchorTurn2.error).toBeUndefined();
    await harness.waitForTurnBoundary(anchorId, anchorSeen);
    const usageDeltas = harness
      .deltasOf(anchorId)
      .filter((d) => d.kind === "usage");
    expect(usageDeltas.length).toBeGreaterThanOrEqual(2);
    const firstTotal = (usageDeltas[0]?.total as { totalTokens: number })
      .totalTokens;
    const secondTotal = (usageDeltas.at(-1)?.total as { totalTokens: number })
      .totalTokens;
    expect(secondTotal).toBeGreaterThan(firstTotal);

    // Every closed thread's child process must have exited (100 closed, 1 anchor still running).
    const log = harness.readProcessLog();
    expect(log.spawned).toHaveLength(totalThreads + 1);
    expect(log.exited).toHaveLength(totalThreads);
  }, 180_000);

  it("blocks late deltas, tool forwarding, extension UI, and errors from a retired child after replacement", async () => {
    const notifications: Array<{
      method: string;
      params: Record<string, unknown>;
    }> = [];
    const forwardedTools: Array<{ threadId: string; toolName: string }> = [];
    const uiRequests: unknown[] = [];

    const extensionUi = createExtensionUiCoordinator({
      sendInteractionRequest: (req) => uiRequests.push(req),
    });

    const reg = new ThreadSessionRegistry({
      sendNotification: (n) => notifications.push(n),
      forwardToolCall: async (args) => {
        forwardedTools.push({
          threadId: args.threadId,
          toolName: args.toolName,
        });
        return { content: "ok", isError: false };
      },
      resolvePendingToolCalls: () => undefined,
      extensionUi,
      resolveContextWindow: () => 200_000,
      onLiveModelDiscovered: () => undefined,
    });

    const scratchDir = join(harness.workspaceDir, "reg-scratch");
    mkdirSync(scratchDir, { recursive: true });
    const extensionPath = join(scratchDir, "room-pi-extension.mjs");
    writeFileSync(extensionPath, ROOM_PI_EXTENSION_SOURCE, "utf8");

    const threadId = "thr_goal2_fence";
    const providerThreadId = "pi_goal2_fence";
    const baseOpts = {
      cwd: harness.workspaceDir,
      sessionFilePath: join(harness.sessionDir, `${providerThreadId}.jsonl`),
      sessionDir: harness.sessionDir,
      scratchDir,
      extensionPath,
      recordThreadId: threadId,
    };

    try {
      const ticket = reg.claimOperationTicket(threadId);
      const owner = await reg.openFreshSession({
        threadId,
        providerThreadId,
        cwd: harness.workspaceDir,
        params: { cwd: harness.workspaceDir, shellEnvOverrides: {} },
        sessionOptions: baseOpts,
        operationTicket: ticket,
      });
      const retiredGen = owner.active;

      const replacementGen = await reg.replaceGeneration({
        owner,
        expectedActive: retiredGen,
        cwd: harness.workspaceDir,
        params: { cwd: harness.workspaceDir, shellEnvOverrides: {} },
        sessionOptions: {
          ...baseOpts,
          model: { provider: "fake-provider", id: "fake-mini" },
        },
      });
      expect(owner.active).toBe(replacementGen);

      const beforeNotifications = notifications.length;
      type SessionInternals = {
        onEvent: (event: Record<string, unknown>) => void;
        forwardToolCall: (
          name: string,
          args: Record<string, unknown>,
        ) => Promise<{ content: string; isError?: boolean }>;
        onDone: (err?: unknown) => void;
        options: {
          onExtensionUiRequest?: (req: Record<string, unknown>) => void;
        };
      };
      const retiredInternals =
        retiredGen.session as unknown as SessionInternals;

      // Late stdout event from retired child must not emit deltas.
      retiredInternals.onEvent({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "stale text" },
      });
      expect(notifications.length).toBe(beforeNotifications);

      // Late tool call from retired child must NOT forward through replacement.
      const toolResult = await retiredInternals.forwardToolCall("bb_probe", {
        value: "stale",
      });
      expect(toolResult).toEqual({
        content: "Thread session not found",
        isError: true,
      });
      expect(forwardedTools).toHaveLength(0);

      // Late extension UI request from retired child must NOT reach runtime.
      retiredInternals.options.onExtensionUiRequest?.({
        id: "late-ui-1",
        method: "confirm",
        title: "Stale dialog",
      });
      expect(uiRequests).toHaveLength(0);

      // Late error from retired child must NOT disturb replacement.
      retiredInternals.onDone(new Error("late crash from retired child"));
      expect(notifications.length).toBe(beforeNotifications);
      expect(owner.active).toBe(replacementGen);
      expect(owner.phase).toBe("active");

      // Replacement's own tool forwarding still works normally.
      const liveInternals =
        replacementGen.session as unknown as SessionInternals;
      const liveResult = await liveInternals.forwardToolCall("bb_probe", {
        value: "fresh",
      });
      expect(liveResult).toEqual({ content: "ok", isError: false });
      expect(forwardedTools).toEqual([{ threadId, toolName: "bb_probe" }]);

      // Failed replacement preserves the previous working session intact.
      vi.stubEnv("FAKE_PI_EXIT_BEFORE_FIRST_RESPONSE", "1");
      await expect(
        reg.replaceGeneration({
          owner,
          expectedActive: replacementGen,
          cwd: harness.workspaceDir,
          params: { cwd: harness.workspaceDir, shellEnvOverrides: {} },
          sessionOptions: {
            ...baseOpts,
            model: { provider: "fake-provider", id: "fake-model" },
          },
        }),
      ).rejects.toThrow();
      vi.stubEnv("FAKE_PI_EXIT_BEFORE_FIRST_RESPONSE", "");
      expect(owner.active).toBe(replacementGen);
      expect(owner.phase).toBe("active");
      expect(owner.pendingReplacement).toBeNull();
      const postFailureResult = await liveInternals.forwardToolCall(
        "bb_probe",
        { value: "still-alive" },
      );
      expect(postFailureResult).toEqual({ content: "ok", isError: false });
      expect(forwardedTools).toHaveLength(2);
    } finally {
      await reg.closeAll("test cleanup");
    }
  }, 60_000);
});
