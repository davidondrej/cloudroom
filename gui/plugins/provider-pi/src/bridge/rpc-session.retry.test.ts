import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  PI_BRIDGE_ARGS_ENV,
  PI_BRIDGE_COMMAND_ENV,
  piReadinessTimeoutMs,
} from "./rpc-child.js";
import {
  PiRpcSession,
  isPiLockContention,
  runPiTransientAuthConstruction,
} from "./rpc-session.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("exhausts the initial construction and eight transient-auth retries deterministically", async () => {
  const errors = Array.from(
    { length: 9 },
    (_, index) => new Error(`mismatch ${index + 1}`),
  );
  const attempt = vi.fn(async () => ({
    ok: false as const,
    error: errors[attempt.mock.calls.length - 1]!,
  }));
  const discardFailedAttempt = vi.fn();
  const waitBeforeRetry = vi.fn(async () => undefined);

  await expect(
    runPiTransientAuthConstruction({
      attempt,
      discardFailedAttempt,
      isClosed: () => false,
      waitBeforeRetry,
    }),
  ).rejects.toBe(errors[8]);

  expect(attempt).toHaveBeenCalledTimes(9);
  expect(discardFailedAttempt).toHaveBeenCalledTimes(8);
  expect(waitBeforeRetry).toHaveBeenCalledTimes(8);
});

it("never spawns again for a session closed during the retry wait", async () => {
  let closed = false;
  const error = new Error("locked");
  const attempt = vi.fn(async () => ({ ok: false as const, error }));
  await expect(
    runPiTransientAuthConstruction({
      attempt,
      discardFailedAttempt: () => undefined,
      isClosed: () => closed,
      waitBeforeRetry: async () => {
        closed = true;
      },
    }),
  ).rejects.toBe(error);
  expect(attempt).toHaveBeenCalledTimes(1);
});

it("sees Pi's lock crash through colored stderr", () => {
  expect(isPiLockContention("{\n  code: \u001b[32m'ELOCKED'\u001b[39m\n}")).toBe(true);
  expect(isPiLockContention("Error: EACCES")).toBe(false);
});

it("defaults Pi readiness budget to 100s and applies it to initial get_state with a PI_TIMING=1 hint (#183)", async () => {
  vi.stubEnv("ROOM_PI_BRIDGE_READINESS_TIMEOUT_MS", "");
  expect(piReadinessTimeoutMs()).toBe(100_000);

  const dir = mkdtempSync(join(tmpdir(), "room-pi-slow-start-"));
  const script = `
    process.stderr.write("loading slow-ext...\\n");
    process.stdin.resume();
    process.stdin.on("end", () => process.exit(0));
  `;
  vi.stubEnv(PI_BRIDGE_COMMAND_ENV, process.execPath);
  vi.stubEnv(PI_BRIDGE_ARGS_ENV, JSON.stringify(["-e", script, "--"]));
  vi.stubEnv("ROOM_PI_BRIDGE_READINESS_TIMEOUT_MS", "1500");
  const session = new PiRpcSession(
    {
      cwd: dir,
      sessionFilePath: join(dir, "session.jsonl"),
      sessionDir: dir,
      scratchDir: dir,
      extensionPath: join(dir, "extension.mjs"),
      recordThreadId: "thr_slow_start",
      noSession: true,
    },
    async () => ({ content: "", isError: true }),
    () => undefined,
    () => undefined,
  );
  try {
    await expect(session.start()).rejects.toThrow(
      /Pi took more than 2 s to start\..*PI_TIMING=1.*loading slow-ext\.\.\./su,
    );
  } finally {
    session.kill();
    await session.waitForExit(2_000);
    rmSync(dir, { recursive: true, force: true });
  }
});

it("pairs agent_end with a delayed FD 3 agent-end-leaf before handling continuation agent_start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "room-pi-pipe-race-"));
  const script = `
    const { writeSync } = require("node:fs");
    const sendFd3 = (obj) => writeSync(3, JSON.stringify(obj) + "\\n");
    const sendOut = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    sendFd3({ kind: "ready" });
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.type === "get_state") {
          sendOut({ id: msg.id, type: "response", command: "get_state", success: true, data: { isStreaming: false, isCompacting: false } });
        } else if (msg.type === "prompt") {
          sendOut({ id: msg.id, type: "response", command: "prompt", success: true });
          sendOut({ type: "agent_start" });
          sendOut({
            type: "agent_end",
            messages: [{ role: "assistant", content: [{ type: "text", text: "Part 1" }], stopReason: "length", usage: { output: 16384 } }],
          });
          // Continuation starts on stdout BEFORE FD 3 delivers agent-end-leaf.
          sendOut({ type: "agent_start" });
          setTimeout(() => {
            sendFd3({ kind: "agent-end-leaf", leafId: "leaf-1", continuing: true });
            setTimeout(() => {
              sendFd3({ kind: "agent-end-leaf", leafId: "leaf-2" });
              sendOut({
                type: "agent_end",
                messages: [{ role: "assistant", content: [{ type: "text", text: "Part 2" }], stopReason: "stop", usage: { output: 20 } }],
              });
            }, 20);
          }, 30);
        }
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `;
  vi.stubEnv(PI_BRIDGE_COMMAND_ENV, process.execPath);
  vi.stubEnv(PI_BRIDGE_ARGS_ENV, JSON.stringify(["-e", script, "--"]));
  const events: Array<Record<string, unknown>> = [];
  const session = new PiRpcSession(
    {
      cwd: dir,
      sessionFilePath: join(dir, "session.jsonl"),
      sessionDir: dir,
      scratchDir: dir,
      extensionPath: join(dir, "extension.mjs"),
      recordThreadId: "thr_pipe_race",
      noSession: true,
    },
    async () => ({ content: "", isError: true }),
    (event) => events.push(event),
    () => undefined,
  );
  try {
    await session.start();
    const dispatch = await session.prompt("hello");
    const outcome = await dispatch.settled;
    expect(outcome).toEqual({});
    expect(events.map((e) => e.type)).toEqual([
      "agent_start",
      "agent_end",
      "agent_start",
      "agent_end",
    ]);
    expect(events[1]).toMatchObject({
      type: "agent_end",
      willRetry: true,
      providerCheckpointId: "leaf-1",
    });
    expect(events[3]).toMatchObject({
      type: "agent_end",
      providerCheckpointId: "leaf-2",
    });
    expect(events[3]?.willRetry).toBeUndefined();
    expect(
      (session as unknown as { isProcessing: boolean }).isProcessing,
    ).toBe(false);
  } finally {
    session.kill();
    await session.waitForExit(2_000);
    rmSync(dir, { recursive: true, force: true });
  }
});
