import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BRIDGE_NOTIFICATION_METHODS } from "@cloudroom/provider-bridge-protocol";
import { experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness } from "@cloudroom/plugin-sdk/provider-bridge/testing";
import type { BridgeJsonRpcTestHarness } from "@cloudroom/plugin-sdk/provider-bridge/testing";
import { handleLine } from "./bridge.js";
import {
  FULL_ACCESS_SESSION_OPTIONS,
  stubFakeCodexAppServer,
} from "./fake-codex-app-server-harness.js";

const THREAD_ID = "thr_codex_recovery_1";
const PROVIDER_THREAD_ID = "codex-recovery-session";

const UNAUTHORIZED_TURN = [
  {
    method: "turn/started",
    params: { threadId: "x", turn: { id: "turn-401", status: "inProgress" } },
  },
  {
    method: "error",
    params: {
      threadId: "x",
      turnId: "turn-401",
      error: {
        message: "unexpected status 401 Unauthorized: Missing bearer",
        codexErrorInfo: "unauthorized",
      },
      willRetry: false,
    },
  },
  {
    method: "turn/completed",
    params: { threadId: "x", turn: { id: "turn-401", status: "failed" } },
  },
];

const OK_TURN = [
  {
    method: "turn/started",
    params: { threadId: "x", turn: { id: "turn-ok", status: "inProgress" } },
  },
  {
    method: "item/completed",
    params: {
      threadId: "x",
      turnId: "turn-ok",
      item: { type: "agentMessage", id: "item-ok", text: "after reauth" },
    },
  },
  {
    method: "turn/completed",
    params: { threadId: "x", turn: { id: "turn-ok", status: "completed" } },
  },
];

let harness: BridgeJsonRpcTestHarness;
let workspaceDir: string;

function stubFakeAppServer(script: Record<string, unknown>): void {
  const scriptPath = join(workspaceDir, "fake-codex-script.json");
  writeFileSync(scriptPath, JSON.stringify(script), "utf8");
  stubFakeCodexAppServer(scriptPath);
}

function notifications(method: string): unknown[] {
  return harness.messages
    .filter((message) => message.method === method)
    .map((message) => message.params);
}

async function waitForNotification(
  method: string,
  predicate: (params: unknown) => boolean,
): Promise<unknown> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const found = notifications(method).find(predicate);
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `Timed out waiting for ${method}; saw ${JSON.stringify(notifications(method))}`,
  );
}

function threadDeltas(): unknown[] {
  return notifications("thread/delta").flatMap((params) => {
    const deltas = (params as { deltas?: unknown[] } | undefined)?.deltas;
    return Array.isArray(deltas) ? deltas : [];
  });
}

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "bb-codex-recovery-ws-"));
});

afterEach(async () => {
  const cleanupId = 993_001;
  harness.sendRequest(cleanupId, "thread/stop", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    intent: "release",
    activeTurnId: null,
  });
  await harness.waitForResponse(cleanupId).catch(() => undefined);
  harness.restore();
  vi.unstubAllEnvs();
  rmSync(workspaceDir, { recursive: true, force: true });
});

it("raises authRequired on a terminal 401 and rebuilds the child before the next turn", async () => {
  stubFakeAppServer({
    turns: [UNAUTHORIZED_TURN, OK_TURN],
    turnCursorPath: join(workspaceDir, "turn-cursor"),
  });
  harness = createBridgeJsonRpcTestHarness(handleLine);

  harness.sendRequest(1, "thread/resume", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    cwd: workspaceDir,
    instructionMode: "append",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  expect((await harness.waitForResponse(1)).error).toBeUndefined();

  harness.sendRequest(2, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    clientRequestId: "creq_cdxrcvry22",
    input: [{ type: "text", text: "first", mentions: [] }],
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  expect((await harness.waitForResponse(2)).error).toBeUndefined();

  const hint = await waitForNotification(
    BRIDGE_NOTIFICATION_METHODS.providerRecovery,
    () => true,
  );
  expect(hint).toEqual({
    threadId: THREAD_ID,
    kind: "authRequired",
    message: expect.stringContaining("401 Unauthorized"),
    retryable: false,
  });
  expect(
    threadDeltas().filter(
      (delta) => (delta as { kind?: string }).kind === "provider.error",
    ),
  ).toHaveLength(1);
  expect(notifications(BRIDGE_NOTIFICATION_METHODS.sessionReplaced)).toEqual(
    [],
  );

  harness.sendRequest(3, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    clientRequestId: "creq_cdxrcvry23",
    input: [{ type: "text", text: "after reauth", mentions: [] }],
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  expect((await harness.waitForResponse(3)).error).toBeUndefined();

  const replaced = notifications(BRIDGE_NOTIFICATION_METHODS.sessionReplaced);
  expect(replaced).toEqual([
    expect.objectContaining({
      threadId: THREAD_ID,
      providerThreadId: PROVIDER_THREAD_ID,
      reason: expect.stringContaining("authentication failure"),
      contextLost: false,
    }),
  ]);
  await waitForNotification("thread/delta", (params) => {
    const deltas = (params as { deltas?: unknown[] }).deltas ?? [];
    return deltas.some(
      (delta) =>
        (delta as { kind?: string; status?: string }).kind ===
          "turn.boundary" &&
        (delta as { status?: string }).status === "completed",
    );
  });
  expect(
    notifications(BRIDGE_NOTIFICATION_METHODS.providerRecovery),
  ).toHaveLength(1);
}, 30_000);

it.each([
  {
    name: "restarts Codex once before the next turn when its code-mode host is missing (#4331)",
    lone: false,
    outcomes: ["completed", "failed", "completed"],
    fix: "Reinstall Codex, then retry.",
  },
  {
    name: "fails the first turn when the installed codex has no code-mode host at all",
    lone: true,
    outcomes: ["failed", "failed", "completed"],
    fix: "Update Codex, then retry.",
  },
])(
  "$name",
  async ({ lone, outcomes, fix }) => {
    // The codex Cloudroom would start: npm's small launcher, or a bare download of the big program.
    const codex = join(
      workspaceDir,
      process.platform === "win32" ? "codex.exe" : "codex",
    );
    writeFileSync(codex, "#!/bin/sh\n", { mode: 0o755 });
    if (lone) truncateSync(codex, 20_000_000);
    vi.stubEnv("CODEX_HOME", workspaceDir);
    vi.stubEnv("PATH", `${workspaceDir}${delimiter}${process.env.PATH ?? ""}`);
    const missingHostTurn = (id: string) => [
      {
        method: "turn/started",
        params: { threadId: "x", turn: { id, status: "inProgress" } },
      },
      {
        method: "warning",
        params: {
          threadId: "x",
          message:
            "Code Mode is unavailable because failed to spawn code-mode host /opt/homebrew/Caskroom/codex/0.177.1/bin/codex-code-mode-host: host executable was not found. Code mode will fail closed; enable `features.code_mode_host` and install `codex-code-mode-host`.",
        },
      },
      {
        method: "turn/completed",
        params: { threadId: "x", turn: { id, status: "completed" } },
      },
    ];
    stubFakeAppServer({
      turns: [missingHostTurn("turn-1"), missingHostTurn("turn-2"), OK_TURN],
      turnCursorPath: join(workspaceDir, "turn-cursor"),
    });
    harness = createBridgeJsonRpcTestHarness(handleLine);
    harness.sendRequest(1, "thread/resume", {
      threadId: THREAD_ID,
      providerThreadId: PROVIDER_THREAD_ID,
      cwd: workspaceDir,
      instructionMode: "append",
      options: { ...FULL_ACCESS_SESSION_OPTIONS },
    });
    expect((await harness.waitForResponse(1)).error).toBeUndefined();
    const turnOutcomes = () =>
      threadDeltas()
        .filter(
          (delta) => (delta as { kind?: string }).kind === "turn.boundary",
        )
        .map((delta) => (delta as { status?: string }).status);
    for (const [id, turn] of [2, 3, 4].entries()) {
      harness.sendRequest(turn, "turn/start", {
        threadId: THREAD_ID,
        providerThreadId: PROVIDER_THREAD_ID,
        clientRequestId: `creq_cdxhstmis${turn}`,
        input: [{ type: "text", text: "pwd", mentions: [] }],
        options: { ...FULL_ACCESS_SESSION_OPTIONS },
      });
      expect((await harness.waitForResponse(turn)).error).toBeUndefined();
      await vi.waitFor(() => expect(turnOutcomes()).toHaveLength(id + 1), {
        timeout: 10_000,
      });
    }

    expect(turnOutcomes()).toEqual(outcomes);
    // Each broken turn gets a fresh Codex next, so a repaired install works at once.
    expect(notifications(BRIDGE_NOTIFICATION_METHODS.sessionReplaced)).toEqual(
      Array(2).fill(
        expect.objectContaining({
          threadId: THREAD_ID,
          reason: expect.stringContaining("code-mode host"),
        }),
      ),
    );
    const summaries = (kind: string) =>
      threadDeltas()
        .filter((delta) => (delta as { kind?: string }).kind === kind)
        .map((delta) => {
          const { summary, message } = delta as Record<string, string>;
          return summary ?? message;
        });
    expect(summaries("provider.warning")[0]).toMatch(
      lone ? /^Code Mode is unavailable/u : /Cloudroom starts a fresh Codex/u,
    );
    expect(summaries("provider.error")).toEqual(
      Array(lone ? 2 : 1).fill(
        `Codex can't run commands on this machine: its helper program is missing (/opt/homebrew/Caskroom/codex/0.177.1/bin/codex-code-mode-host). ${fix}`,
      ),
    );
  },
  30_000,
);

it("retries a resume on the same app-server while another Codex app holds the thread", async () => {
  const processLogPath = join(workspaceDir, "app-server-processes.log");
  stubFakeAppServer({ resumeActiveWriterFailures: 2, processLogPath });
  harness = createBridgeJsonRpcTestHarness(handleLine);

  harness.sendRequest(1, "thread/resume", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    cwd: workspaceDir,
    instructionMode: "append",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  expect((await harness.waitForResponse(1)).result).toMatchObject({
    providerThreadId: PROVIDER_THREAD_ID,
  });
  const spawns = readFileSync(processLogPath, "utf8").match(/^spawn:/gm);
  expect(spawns).toHaveLength(1);
}, 30_000);

it("drops the resume retry at once when a Stop waits, so no turn starts", async () => {
  const requestLogPath = join(workspaceDir, "requests.log");
  stubFakeAppServer({ resumeActiveWriterFailures: 99, requestLogPath });
  harness = createBridgeJsonRpcTestHarness(handleLine);
  harness.sendRequest(1, "thread/resume", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    cwd: workspaceDir,
    instructionMode: "append",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  const requests = () =>
    existsSync(requestLogPath) ? readFileSync(requestLogPath, "utf8") : "";
  await vi.waitFor(() => expect(requests()).toContain('"thread/resume"'));

  const stopAt = Date.now();
  handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "thread/stopRequested",
      params: { threadId: THREAD_ID },
    }),
  );
  const response = await harness.waitForResponse(1);
  expect(Date.now() - stopAt).toBeLessThan(1_000);
  expect(response.error?.message).toMatch(/already has an active writer/);
  expect(requests().match(/"thread\/resume"/g)).toHaveLength(1);
  expect(requests()).not.toContain('"turn/start"');
}, 30_000);

it("ends turns Codex ended, so a steer becomes a stale turn", async () => {
  const started = (id: string) => ({
    method: "turn/started",
    params: { threadId: "x", turn: { id, status: "inProgress" } },
  });
  stubFakeAppServer({
    steerFindsEndedTurn: true,
    turns: [
      // A turn/completed Cloudroom can't parse still ends its turn.
      [
        started("turn-a"),
        {
          method: "turn/completed",
          params: { threadId: "x", turn: { id: "turn-a", status: "unknown" } },
        },
      ],
      // Open until the steer; its turn/completed lands after the refusal.
      [started("turn-b")],
    ],
  });
  harness = createBridgeJsonRpcTestHarness(handleLine);
  harness.sendRequest(1, "thread/resume", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    cwd: workspaceDir,
    instructionMode: "append",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  expect((await harness.waitForResponse(1)).error).toBeUndefined();
  for (const [id, clientRequestId] of [
    [2, "creq_cdxrcvry24"],
    [3, "creq_cdxrcvry26"],
  ] as const) {
    harness.sendRequest(id, "turn/start", {
      threadId: THREAD_ID,
      providerThreadId: PROVIDER_THREAD_ID,
      clientRequestId,
      input: [{ type: "text", text: "task", mentions: [] }],
      options: { ...FULL_ACCESS_SESSION_OPTIONS },
    });
    expect((await harness.waitForResponse(id)).error).toBeUndefined();
  }

  harness.sendRequest(4, "turn/steer", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    expectedTurnId: "turn-b",
    clientRequestId: "creq_cdxrcvry25",
    input: [{ type: "text", text: "follow-up", mentions: [] }],
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  expect((await harness.waitForResponse(4)).error).toMatchObject({
    code: -32001,
    data: { recovery: { kind: "staleTurn", retryable: false } },
  });
  expect(
    threadDeltas().filter(
      (delta) => (delta as { kind?: string }).kind === "turn.boundary",
    ),
  ).toEqual([
    expect.objectContaining({ providerTurnId: "turn-a", status: "failed" }),
    expect.objectContaining({ providerTurnId: "turn-b", status: "completed" }),
  ]);
}, 30_000);

it("waits for a non-steerable compact turn to finish before returning staleTurn", async () => {
  stubFakeAppServer({
    steerRefusalMessage: "cannot steer a compact turn",
    turns: [
      [
        {
          method: "turn/started",
          params: {
            threadId: "x",
            turn: { id: "turn-compact", status: "inProgress" },
          },
        },
      ],
    ],
  });
  harness = createBridgeJsonRpcTestHarness(handleLine);
  harness.sendRequest(1, "thread/resume", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    cwd: workspaceDir,
    instructionMode: "append",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  expect((await harness.waitForResponse(1)).error).toBeUndefined();
  harness.sendRequest(2, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    clientRequestId: "creq_cdxcmpct22",
    input: [{ type: "text", text: "/compact", mentions: [] }],
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  expect((await harness.waitForResponse(2)).error).toBeUndefined();

  harness.sendRequest(3, "turn/steer", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    expectedTurnId: "turn-compact",
    clientRequestId: "creq_cdxcmpct23",
    input: [{ type: "text", text: "follow-up", mentions: [] }],
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  expect((await harness.waitForResponse(3)).error).toMatchObject({
    code: -32001,
    data: { recovery: { kind: "staleTurn", retryable: false } },
  });
  expect(
    threadDeltas().filter(
      (delta) => (delta as { kind?: string }).kind === "turn.boundary",
    ),
  ).toEqual([
    expect.objectContaining({
      providerTurnId: "turn-compact",
      status: "completed",
    }),
  ]);
}, 30_000);

it("retries a rename inside the bridge while the rollout is not ready", async () => {
  stubFakeAppServer({ renameEmptyRolloutFailures: 2 });
  harness = createBridgeJsonRpcTestHarness(handleLine);

  harness.sendRequest(1, "thread/resume", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    cwd: workspaceDir,
    instructionMode: "append",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  expect((await harness.waitForResponse(1)).error).toBeUndefined();

  harness.sendRequest(2, "thread/name/set", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    title: "renamed while flushing",
  });
  const response = await harness.waitForResponse(2);
  expect(response.error).toBeUndefined();
  expect(response.result).toEqual({ ok: true });
}, 30_000);

it("fails a rename with a plain error once the ladder is exhausted", async () => {
  stubFakeAppServer({ renameEmptyRolloutFailures: 3 });
  harness = createBridgeJsonRpcTestHarness(handleLine);

  harness.sendRequest(1, "thread/resume", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    cwd: workspaceDir,
    instructionMode: "append",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  expect((await harness.waitForResponse(1)).error).toBeUndefined();

  harness.sendRequest(2, "thread/name/set", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    title: "never flushed",
  });
  const response = await harness.waitForResponse(2);
  expect(response.error?.message).toMatch(/rollout at .+ is empty/);
  expect(response.error?.data).toBeUndefined();
}, 30_000);

it("keeps an exec that outlives its turn open as background work until it exits (#1774)", async () => {
  // Codex sends the exec's item/completed only when its process exits. An
  // approval-gated exec starts without a processId.
  const exec = (
    id: string,
    processId: string | null,
    exitCode: number | null,
  ) => ({
    type: "commandExecution",
    id,
    command: "TOKEN=secret sleep 60",
    cwd: "/",
    processId,
    source: "unifiedExecStartup",
    status: exitCode === null ? "inProgress" : "completed",
    commandActions: [],
    aggregatedOutput: null,
    exitCode,
    durationMs: 1,
  });
  const exited = (id: string, exitCode: number) => ({
    method: "item/completed",
    params: { threadId: "x", turnId: id, item: exec(id, "41", exitCode) },
  });
  const run = (
    id: string,
    status: string,
    processId: string | null,
    exitCode?: number,
  ) => {
    const turn = (turnStatus: string) => ({
      method: turnStatus === "inProgress" ? "turn/started" : "turn/completed",
      params: { threadId: "x", turn: { id, status: turnStatus } },
    });
    return [
      turn("inProgress"),
      {
        method: "item/started",
        params: { threadId: "x", turnId: id, item: exec(id, processId, null) },
      },
      turn(status),
      ...(exitCode === undefined ? [] : [exited(id, exitCode)]),
    ];
  };
  const [devStarted, ...devRest] = run("dev", "completed", null);
  stubFakeAppServer({
    turns: [
      [
        // Interrupted while waiting for approval: it never sends item/completed.
        ...run("stopped", "interrupted", null),
        ...run("bg", "completed", "41", 0),
        // Approved, then failed to start (no such cwd): no item/completed.
        ...run("noCwd", "completed", null),
        // Approved, unlisted, then polled by the next turn before that lookup
        // settles: Codex runs it, so that turn shows it (#3366).
        ...run("poll", "completed", null),
        devStarted,
        {
          method: "item/commandExecution/terminalInteraction",
          params: { threadId: "x", turnId: "dev", itemId: "poll" },
        },
        { kind: "pause" },
        ...devRest,
      ],
    ],
    // What Codex still runs: the approved dev server.
    backgroundTerminals: ["dev"],
    // More pages: no proof the polled command ended, so its row stays (#3905).
    backgroundTerminalsNextCursor: "page-2",
    // Stop's cleanup ends the dev server.
    cleanNotifications: [exited("dev", -1)],
  });
  harness = createBridgeJsonRpcTestHarness(handleLine);
  harness.sendRequest(1, "thread/resume", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    cwd: workspaceDir,
    instructionMode: "append",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  expect((await harness.waitForResponse(1)).error).toBeUndefined();
  const send = (id: number, text: string) => {
    harness.sendRequest(id, "turn/start", {
      threadId: THREAD_ID,
      providerThreadId: PROVIDER_THREAD_ID,
      clientRequestId: `creq_cdxrcvry2${id}`,
      input: [{ type: "text", text, mentions: [] }],
      options: { ...FULL_ACCESS_SESSION_OPTIONS },
    });
    return harness.waitForResponse(id);
  };
  expect((await send(2, "run it")).error).toBeUndefined();

  type Delta = {
    kind: string;
    item?: { type: string; taskStatus?: string; description?: string };
  };
  const steps = () =>
    (threadDeltas() as Delta[]).flatMap((delta) =>
      delta.kind === "turn.boundary"
        ? ["turn.boundary"]
        : delta.item?.type === "backgroundTask"
          ? [`${delta.kind}:${delta.item.taskStatus}`]
          : [],
    );
  // Open background work keeps the idle reaper from ending its app-server.
  const ran = [
    "turn.boundary",
    "item.open:running",
    "turn.boundary",
    "item.close:completed",
    "turn.boundary",
    "turn.boundary",
    "item.open:running",
    "turn.boundary",
    // The approved dev server, once Codex lists it.
    "item.open:running",
  ];
  await vi.waitFor(() => expect(steps()).toEqual(ran));
  // A parent's notice quotes it: a fixed label, never the command line.
  expect(
    (threadDeltas() as Delta[]).find((d) => d.item?.type === "backgroundTask")
      ?.item?.description,
  ).toBe("background command");

  // A Stop that keeps Codex ends the dev server as stopped, not failed.
  expect((await send(3, "/wait-for-interrupt")).error).toBeUndefined();
  harness.sendRequest(4, "thread/stop", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    intent: "interrupt",
    activeTurnId: "turn-fx-1",
    keepSession: true,
  });
  expect((await harness.waitForResponse(4)).result).toEqual({
    ok: true,
    sessionKept: true,
  });
  expect(steps()).toEqual([
    ...ran,
    "turn.boundary",
    "item.close:stopped",
    "item.close:stopped",
  ]);
});

it("ends a command's row once Codex's full list leaves it out (#3905)", async () => {
  const turn = (method: string, status: string) => ({
    method,
    params: { threadId: "x", turn: { id: "t", status } },
  });
  const started = (id: string) => ({
    method: "item/started",
    params: {
      threadId: "x",
      turnId: "t",
      item: { type: "commandExecution", id, processId: "41", exitCode: null },
    },
  });
  stubFakeAppServer({
    // Parallel commands: Codex lost "lost"'s item/completed; "dev" still runs.
    turns: [
      [
        turn("turn/started", "inProgress"),
        started("lost"),
        started("dev"),
        turn("turn/completed", "completed"),
      ],
    ],
    backgroundTerminals: ["dev"],
  });
  harness = createBridgeJsonRpcTestHarness(handleLine);
  harness.sendRequest(1, "thread/resume", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    cwd: workspaceDir,
    instructionMode: "append",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  expect((await harness.waitForResponse(1)).error).toBeUndefined();
  harness.sendRequest(2, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    clientRequestId: "creq_cdxmissexc",
    input: [{ type: "text", text: "run them", mentions: [] }],
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  expect((await harness.waitForResponse(2)).error).toBeUndefined();
  type Delta = {
    kind: string;
    key?: { providerItemId?: string };
    item?: { type: string; taskStatus?: string };
  };
  const rows = () =>
    (threadDeltas() as Delta[])
      .filter((delta) => delta.item?.type === "backgroundTask")
      .map((d) => `${d.key?.providerItemId}:${d.item?.taskStatus}`);
  await vi.waitFor(() =>
    expect(rows()).toEqual([
      "lost:background:running",
      "dev:background:running",
      "lost:background:completed",
    ]),
  );
});

it("names each startup step's time when thread/start never answers (#2881)", async () => {
  const requestLogPath = join(workspaceDir, "requests.jsonl");
  stubFakeAppServer({ stallThreadStart: true, requestLogPath });
  harness = createBridgeJsonRpcTestHarness(handleLine);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    harness.sendRequest(1, "thread/start", {
      threadId: THREAD_ID,
      cwd: workspaceDir,
      instructionMode: "append",
      options: { ...FULL_ACCESS_SESSION_OPTIONS },
    });
    await vi.waitFor(() => {
      expect(readFileSync(requestLogPath, "utf8")).toContain('"thread/start"');
    });
    await vi.advanceTimersByTimeAsync(110_000);
  } finally {
    vi.useRealTimers();
  }
  const response = await harness.waitForResponse(1);
  expect(response.error?.message).toMatch(
    /did not answer thread\/start within \d+ms \(startup steps: spawn \d+\.\ds, initialize \d+\.\ds, setup \d+\.\ds, thread\/start 1\d\d\.\ds\)$/,
  );
}, 30_000);
