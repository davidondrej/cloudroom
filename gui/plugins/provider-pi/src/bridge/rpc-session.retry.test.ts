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
