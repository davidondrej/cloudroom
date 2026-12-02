import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ThreadEvent } from "@cloudroom/domain";
import {
  experimental_assembleCapturedThreadEvents as assembleCapturedThreadEvents,
  experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness,
} from "@cloudroom/plugin-sdk/provider-bridge/testing";
import type { BridgeJsonRpcTestHarness } from "@cloudroom/plugin-sdk/provider-bridge/testing";

import { handleLine } from "./bridge.js";
import {
  FULL_ACCESS_SESSION_OPTIONS,
  stubFakeCodexAppServer,
} from "./fake-codex-app-server-harness.js";

const THREAD_ID = "thr_zero_work_1";

let harness: BridgeJsonRpcTestHarness;
let workspaceDir: string;

function threadEvents(): ThreadEvent[] {
  return assembleCapturedThreadEvents(harness.messages, "codex");
}

async function waitForEvents(
  predicate: (events: ThreadEvent[]) => boolean,
): Promise<ThreadEvent[]> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const events = threadEvents();
    if (predicate(events)) return events;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for thread events");
}

async function startSession(): Promise<string> {
  harness.sendRequest(1, "thread/start", {
    threadId: THREAD_ID,
    cwd: workspaceDir,
    instructionMode: "append",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  const response = await harness.waitForResponse(1);
  const providerThreadId = (
    response.result as { providerThreadId: string } | undefined
  )?.providerThreadId;
  if (typeof providerThreadId !== "string") {
    throw new Error(`thread/start failed: ${JSON.stringify(response)}`);
  }
  return providerThreadId;
}

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "bb-codex-zero-work-ws-"));
  stubFakeCodexAppServer();
  harness = createBridgeJsonRpcTestHarness(handleLine);
});

afterEach(async () => {
  const cleanupId = 993_001;
  harness.sendRequest(cleanupId, "thread/stop", {
    threadId: THREAD_ID,
    providerThreadId: "zero-work-cleanup",
    intent: "release",
    activeTurnId: null,
  });
  await harness.waitForResponse(cleanupId).catch(() => undefined);
  harness.restore();
  vi.unstubAllEnvs();
  rmSync(workspaceDir, { recursive: true, force: true });
});

it("settles a prompt the app-server accepts without any turn activity", async () => {
  const providerThreadId = await startSession();
  harness.sendRequest(2, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    input: [{ type: "text", text: "/clear", mentions: [] }],
    clientRequestId: "creq_zerwrk2345",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  await harness.waitForResponse(2);

  const events = await waitForEvents((all) =>
    all.some((event) => event.type === "turn/completed"),
  );
  const started = events.filter((event) => event.type === "turn/started");
  const completed = events.filter((event) => event.type === "turn/completed");
  expect(started).toHaveLength(1);
  expect(completed).toHaveLength(1);
  const turnId =
    started[0]?.scope.kind === "turn" ? started[0].scope.turnId : "";
  expect(turnId).not.toBe("");
  expect(completed[0]).toMatchObject({
    status: "completed",
    scope: { kind: "turn", turnId },
  });
  expect(completed[0]).not.toHaveProperty("providerCheckpointId");
  expect(
    events.filter((event) => event.type === "turn/input/accepted"),
  ).toEqual([
    expect.objectContaining({
      clientRequestId: "creq_zerwrk2345",
      scope: { kind: "turn", turnId },
    }),
  ]);
}, 30_000);

it("shows a /review on one turn, though Codex announces it under another turn ID", async () => {
  const providerThreadId = await startSession();
  harness.sendRequest(2, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    input: [{ type: "text", text: "/review README only", mentions: [] }],
    clientRequestId: "creq_review2345",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  await harness.waitForResponse(2);

  const events = await waitForEvents((all) =>
    all.some((event) => event.type === "turn/completed"),
  );
  const turnIds = new Set(
    events.flatMap((event) => (event.scope.kind === "turn" ? [event.scope.turnId] : [])),
  );
  expect(turnIds.size).toBe(1);
  const texts = events.flatMap((event) =>
    event.type === "item/completed" && event.item.type === "agentMessage" ? [event.item.text] : [],
  );
  expect(texts).toEqual(["Looks fine."]);
}, 30_000);

it("preserves the native checkpoint when thread/stop interrupts a turn", async () => {
  const providerThreadId = await startSession();
  harness.sendRequest(2, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    input: [{ type: "text", text: "/wait-for-interrupt", mentions: [] }],
    clientRequestId: "creq_a2b3c4d5e6",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  await harness.waitForResponse(2);
  await waitForEvents((events) =>
    events.some((event) => event.type === "turn/started"),
  );

  harness.sendRequest(3, "thread/stop", {
    threadId: THREAD_ID,
    providerThreadId,
    intent: "interrupt",
    activeTurnId: "turn-fx-1",
  });
  await harness.waitForResponse(3);

  const events = await waitForEvents((all) =>
    all.some(
      (event) =>
        event.type === "turn/completed" && event.status === "interrupted",
    ),
  );
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "turn/completed",
      status: "interrupted",
      providerCheckpointId: "turn-fx-1",
    }),
  );
}, 30_000);

it("a keep-session stop interrupts the turn and keeps Codex for the next one", async () => {
  const providerThreadId = await startSession();
  harness.sendRequest(2, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    input: [{ type: "text", text: "/wait-for-interrupt", mentions: [] }],
    clientRequestId: "creq_a2b3c4d5e7",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  await harness.waitForResponse(2);
  await waitForEvents((events) =>
    events.some((event) => event.type === "turn/started"),
  );

  harness.sendRequest(3, "thread/stop", {
    threadId: THREAD_ID,
    providerThreadId,
    intent: "interrupt",
    activeTurnId: "turn-fx-1",
    keepSession: true,
  });
  expect((await harness.waitForResponse(3)).result).toEqual({
    ok: true,
    sessionKept: true,
  });

  // A released session would refuse this turn.
  harness.sendRequest(4, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    input: [{ type: "text", text: "/clear", mentions: [] }],
    clientRequestId: "creq_a2b3c4d5e8",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  expect((await harness.waitForResponse(4)).error).toBeUndefined();
  const events = await waitForEvents(
    (all) => all.filter((event) => event.type === "turn/completed").length === 2,
  );
  expect(
    events.flatMap((event) =>
      event.type === "turn/completed" ? [event.status] : [],
    ),
  ).toEqual(["interrupted", "completed"]);
}, 30_000);

it("lets a turn/started that lands after the turn/start response win the race", async () => {
  const providerThreadId = await startSession();
  harness.sendRequest(2, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    input: [{ type: "text", text: "/late-start", mentions: [] }],
    clientRequestId: "creq_atestart23",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  await harness.waitForResponse(2);

  const events = await waitForEvents((all) =>
    all.some((event) => event.type === "turn/completed"),
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  const settledEvents = threadEvents();

  expect(
    settledEvents.filter((event) => event.type === "turn/started"),
  ).toHaveLength(1);
  expect(
    settledEvents.filter((event) => event.type === "turn/completed"),
  ).toHaveLength(1);
  expect(
    settledEvents.some((event) => event.type === "item/agentMessage/delta"),
  ).toBe(true);
  expect(
    settledEvents.filter((event) => event.type === "turn/input/accepted"),
  ).toHaveLength(1);
  expect(events.length).toBeGreaterThan(0);
}, 30_000);

it("waits for a named turn that starts after the zero-work grace", async () => {
  const providerThreadId = await startSession();
  harness.sendRequest(2, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    input: [{ type: "text", text: "/slow-start", mentions: [] }],
    clientRequestId: "creq_swstartxyz",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  await harness.waitForResponse(2);

  const events = await waitForEvents((all) =>
    all.some((event) => event.type === "turn/completed"),
  );
  expect(events.filter((event) => event.type === "turn/started")).toHaveLength(
    1,
  );
  expect(
    events.filter((event) => event.type === "turn/completed"),
  ).toHaveLength(1);
  expect(events.some((event) => event.type === "item/agentMessage/delta")).toBe(
    true,
  );
}, 30_000);
