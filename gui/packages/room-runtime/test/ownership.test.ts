import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VerifiedProcessOps } from "@cloudroom/config/verified-process-stop";
import {
  acquireRoomRuntimeOwnership,
  formatOwnershipBlockedError,
  formatPortInUseError,
  formatRuntimeLockPath,
  formatRuntimeRecordPath,
  formatStopCommand,
  probeServerPort,
  readRoomRuntimeRecord,
  stopRoomRuntime,
  type RoomRuntimeRecord,
  type RuntimeHealthProbe,
} from "../src/ownership.js";
import { runApp } from "../src/start.js";

const tempDirs: string[] = [];
const STARTED_AT = new Date(Date.now() - 5_000).toISOString();

function createDataDir(): string {
  const dataDir = mkdtempSync(join(tmpdir(), "cloudroom-ownership-"));
  tempDirs.push(dataDir);
  return dataDir;
}

function recordFor(
  dataDir: string,
  overrides: Partial<RoomRuntimeRecord> = {},
): RoomRuntimeRecord {
  const launchId = overrides.launchId ?? "launch-owner";
  return {
    channel: "nightly",
    entryPath: "/opt/cloudroom/room-runtime.js",
    launchId,
    pid: 4_242,
    serverUrl: "http://127.0.0.1:42886",
    startedAt: STARTED_AT,
    surface: "web",
    updatedAt: STARTED_AT,
    version: "0.1.2-nightly.1",
    ...overrides,
  };
}

function createOps(
  overrides: Partial<VerifiedProcessOps> = {},
): VerifiedProcessOps {
  return {
    isRunning: vi.fn(() => true),
    kill: vi.fn(),
    readCommand: vi.fn(async () => "node /opt/cloudroom/room-runtime.js start"),
    readElapsedSeconds: vi.fn(async () => 5),
    waitForExit: vi.fn(async () => true),
    ...overrides,
  };
}

function healthFor(
  record: RoomRuntimeRecord,
): () => Promise<RuntimeHealthProbe> {
  return async () => ({
    kind: "cloudroom",
    launchId: record.launchId ?? "launch-owner",
  });
}

function writeRawRecord(dataDir: string, value: unknown): void {
  writeFileSync(formatRuntimeRecordPath(dataDir), JSON.stringify(value));
}

function writeRawLock(dataDir: string, value: unknown): void {
  writeFileSync(formatRuntimeLockPath(dataDir), JSON.stringify(value));
}

function ageFile(path: string): void {
  const old = new Date(0);
  utimesSync(path, old, old);
}

afterEach(() => {
  for (const dataDir of tempDirs.splice(0)) {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

describe("acquireRoomRuntimeOwnership", () => {
  it("writes the lock and runtime record before a server starts", async () => {
    const dataDir = createDataDir();
    const record = recordFor(dataDir);

    const result = await acquireRoomRuntimeOwnership({
      dataDir,
      record,
      processOps: createOps(),
    });

    expect(result.kind).toBe("acquired");
    expect(existsSync(formatRuntimeLockPath(dataDir))).toBe(true);
    expect(
      JSON.parse(readFileSync(formatRuntimeRecordPath(dataDir), "utf8")),
    ).toMatchObject({
      launchId: "launch-owner",
      pid: 4_242,
      serverUrl: "http://127.0.0.1:42886",
      version: "0.1.2-nightly.1",
    });
    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
    expect(statSync(formatRuntimeLockPath(dataDir)).mode & 0o777).toBe(0o600);
    expect(statSync(formatRuntimeRecordPath(dataDir)).mode & 0o777).toBe(0o600);
  });

  it("refuses a re-run while the recorded server answers with its launch id and leaves the record untouched", async () => {
    const dataDir = createDataDir();
    const owner = recordFor(dataDir);
    writeRawLock(dataDir, owner);
    writeRawRecord(dataDir, owner);
    const before = readFileSync(formatRuntimeRecordPath(dataDir), "utf8");

    const result = await acquireRoomRuntimeOwnership({
      dataDir,
      processOps: createOps(),
      probeHealth: healthFor(owner),
      record: recordFor(dataDir, { launchId: "launch-second", pid: 5_555 }),
    });

    expect(result).toMatchObject({
      kind: "blocked",
      owner: { launchId: "launch-owner", pid: 4_242 },
    });
    expect(readFileSync(formatRuntimeRecordPath(dataDir), "utf8")).toBe(before);
    if (result.kind !== "blocked")
      throw new Error("expected the owner to be blocked");
    const message = formatOwnershipBlockedError(result);
    expect(message).toContain(
      "Another Cloudroom already runs on this data directory",
    );
    expect(message).toContain(`record: ${formatRuntimeRecordPath(dataDir)}`);
    expect(message).toContain("pid: 4242");
    expect(message).toContain(owner.serverUrl);
    expect(message).toContain(
      `Run '${formatStopCommand("nightly")}' to stop it.`,
    );
  });

  it("blocks a second instance on the same data folder even while the owner is still starting", async () => {
    const dataDir = createDataDir();
    const owner = recordFor(dataDir, { updatedAt: new Date().toISOString() });
    writeRawLock(dataDir, owner);
    writeRawRecord(dataDir, owner);

    const result = await acquireRoomRuntimeOwnership({
      dataDir,
      processOps: createOps(),
      probeHealth: async () => ({ kind: "unreachable" }),
      record: recordFor(dataDir, { launchId: "launch-second", pid: 5_555 }),
    });

    expect(result).toMatchObject({ kind: "blocked", owner: { pid: 4_242 } });
  });

  it("refreshes the launch id for a restart and releases only its own files", async () => {
    const dataDir = createDataDir();
    const ops = createOps();
    const acquired = await acquireRoomRuntimeOwnership({
      dataDir,
      processOps: ops,
      record: recordFor(dataDir, { launchId: "launch-first" }),
    });
    if (acquired.kind !== "acquired") throw new Error("expected ownership");

    const refreshed = await acquired.ownership.refresh({
      launchId: "launch-restart",
    });
    expect(refreshed).toMatchObject({ launchId: "launch-restart", pid: 4_242 });
    await expect(readRoomRuntimeRecord(dataDir)).resolves.toMatchObject({
      launchId: "launch-restart",
    });
    await acquired.ownership.touch();

    const second = await acquireRoomRuntimeOwnership({
      dataDir,
      probeHealth: healthFor(refreshed),
      processOps: ops,
      record: recordFor(dataDir, { launchId: "launch-second", pid: 5_555 }),
    });
    expect(second).toMatchObject({
      kind: "blocked",
      owner: { launchId: "launch-restart", pid: 4_242 },
    });

    await expect(acquired.ownership.release()).resolves.toBe(true);
    expect(existsSync(formatRuntimeLockPath(dataDir))).toBe(false);
    expect(existsSync(formatRuntimeRecordPath(dataDir))).toBe(false);
  });

  it("allows a second instance with its own data folder, database, and ports", async () => {
    const firstDir = createDataDir();
    const secondDir = createDataDir();
    const ops = createOps();

    const first = await acquireRoomRuntimeOwnership({
      dataDir: firstDir,
      processOps: ops,
      record: recordFor(firstDir, {
        pid: 1_111,
        serverUrl: "http://127.0.0.1:42886",
      }),
    });
    const second = await acquireRoomRuntimeOwnership({
      dataDir: secondDir,
      processOps: ops,
      record: recordFor(secondDir, {
        pid: 2_222,
        serverUrl: "http://127.0.0.1:43886",
      }),
    });

    expect(first.kind).toBe("acquired");
    expect(second.kind).toBe("acquired");
    await expect(readRoomRuntimeRecord(firstDir)).resolves.toMatchObject({
      pid: 1_111,
    });
    await expect(readRoomRuntimeRecord(secondDir)).resolves.toMatchObject({
      pid: 2_222,
    });
  });

  it("reclaims a lock whose owner is gone without signalling anything", async () => {
    const dataDir = createDataDir();
    const dead = recordFor(dataDir, { pid: 9_999 });
    writeRawLock(dataDir, dead);
    writeRawRecord(dataDir, dead);
    const ops = createOps({ isRunning: vi.fn(() => false) });

    const result = await acquireRoomRuntimeOwnership({
      dataDir,
      processOps: ops,
      record: recordFor(dataDir, { launchId: "launch-new", pid: 5_555 }),
    });

    expect(result.kind).toBe("acquired");
    await expect(readRoomRuntimeRecord(dataDir)).resolves.toMatchObject({
      launchId: "launch-new",
      pid: 5_555,
    });
    expect(ops.kill).not.toHaveBeenCalled();
  });

  it("reclaims the records of a real SIGKILLed owner", async () => {
    const dataDir = createDataDir();
    const marker = "ownership-real-sigkill-marker";
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)", marker],
      { stdio: "ignore" },
    );
    const pid = child.pid ?? 0;
    try {
      const dead = recordFor(dataDir, {
        entryPath: marker,
        pid,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      writeRawLock(dataDir, dead);
      writeRawRecord(dataDir, dead);
      child.kill("SIGKILL");
      await waitForProcessGone(pid);

      const result = await acquireRoomRuntimeOwnership({
        dataDir,
        record: recordFor(dataDir, { launchId: "launch-new", pid: 5_555 }),
      });

      expect(result.kind).toBe("acquired");
      await expect(readRoomRuntimeRecord(dataDir)).resolves.toMatchObject({
        launchId: "launch-new",
        pid: 5_555,
      });
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
    }
  });

  it("reclaims a record holding a reused unrelated pid without killing it", async () => {
    const dataDir = createDataDir();
    const stale = recordFor(dataDir, { pid: 7_777 });
    writeRawLock(dataDir, stale);
    writeRawRecord(dataDir, stale);
    const ops = createOps({
      readCommand: vi.fn(async () => "/usr/bin/mail --check"),
    });

    const result = await acquireRoomRuntimeOwnership({
      dataDir,
      processOps: ops,
      record: recordFor(dataDir, { launchId: "launch-new", pid: 5_555 }),
    });

    expect(result.kind).toBe("acquired");
    expect(ops.kill).not.toHaveBeenCalled();
  });

  it("reclaims an old record whose health answers with another launch id", async () => {
    const dataDir = createDataDir();
    const stale = recordFor(dataDir, {
      launchId: "launch-old",
      startedAt: new Date(Date.now() - 3_600_000).toISOString(),
      updatedAt: new Date(Date.now() - 3_600_000).toISOString(),
    });
    writeRawLock(dataDir, stale);
    writeRawRecord(dataDir, stale);

    const result = await acquireRoomRuntimeOwnership({
      dataDir,
      processOps: createOps({ readElapsedSeconds: vi.fn(async () => 3_600) }),
      probeHealth: async () => ({
        kind: "cloudroom",
        launchId: "launch-other",
      }),
      record: recordFor(dataDir, { launchId: "launch-new", pid: 5_555 }),
    });

    expect(result.kind).toBe("acquired");
    await expect(readRoomRuntimeRecord(dataDir)).resolves.toMatchObject({
      launchId: "launch-new",
    });
  });

  it("reclaims corrupt and legacy records safely when their process is gone", async () => {
    const dataDir = createDataDir();
    writeRawLock(dataDir, "{not json");
    ageFile(formatRuntimeLockPath(dataDir));
    writeRawRecord(dataDir, { pid: 4_242 });
    writeFileSync(
      join(dataDir, "bb-app-runtime.json"),
      JSON.stringify({ ...recordFor(dataDir), launchId: undefined }),
    );

    const result = await acquireRoomRuntimeOwnership({
      dataDir,
      processOps: createOps({ isRunning: vi.fn(() => false) }),
      record: recordFor(dataDir, { launchId: "launch-new", pid: 5_555 }),
    });

    expect(result.kind).toBe("acquired");
    expect(existsSync(join(dataDir, "bb-app-runtime.json"))).toBe(false);
  });

  it("does not treat a fresh corrupt lock as stale while another start is writing it", async () => {
    const dataDir = createDataDir();
    writeRawLock(dataDir, "");

    const result = await acquireRoomRuntimeOwnership({
      dataDir,
      processOps: createOps(),
      record: recordFor(dataDir, { launchId: "launch-second", pid: 5_555 }),
    });

    expect(result).toMatchObject({
      kind: "blocked",
      owner: null,
      reason: "corrupt",
    });
  });

  it("blocks on a verified legacy record rather than reclaiming a live process", async () => {
    const dataDir = createDataDir();
    const legacy = recordFor(dataDir, {
      launchId: undefined,
      channel: undefined,
    });
    writeFileSync(join(dataDir, "bb-app-runtime.json"), JSON.stringify(legacy));

    const result = await acquireRoomRuntimeOwnership({
      dataDir,
      processOps: createOps(),
      record: recordFor(dataDir, { launchId: "launch-second", pid: 5_555 }),
    });

    expect(result).toMatchObject({
      kind: "blocked",
      owner: { pid: 4_242 },
      recordPath: join(dataDir, "bb-app-runtime.json"),
    });
    if (result.kind !== "blocked") throw new Error("expected a blocked start");
    expect(formatOwnershipBlockedError(result)).toContain(
      `record: ${join(dataDir, "bb-app-runtime.json")}`,
    );
  });
});

interface CapturedRun {
  exitCode: number | string | null | undefined;
  stderr: string;
  stdout: string;
}

async function runAppCaptured(args: string[]): Promise<CapturedRun> {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((
    chunk: string | Uint8Array,
  ) => {
    stdoutChunks.push(String(chunk));
    return true;
  }) as never);
  const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((
    chunk: string | Uint8Array,
  ) => {
    stderrChunks.push(String(chunk));
    return true;
  }) as never);
  const previousExitCode = process.exitCode;
  const savedEnv = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith("ROOM_") && !key.startsWith("BB_")) continue;
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  try {
    await runApp(args);
    return {
      exitCode: process.exitCode,
      stderr: stderrChunks.join(""),
      stdout: stdoutChunks.join(""),
    };
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    process.exitCode = previousExitCode;
    for (const [key, value] of savedEnv) {
      if (value !== undefined) process.env[key] = value;
    }
  }
}

async function reserveFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("expected a TCP port");
  await new Promise<void>((resolvePromise) =>
    server.close(() => resolvePromise()),
  );
  return address.port;
}

describe("runApp ownership guard", () => {
  it("refuses a re-run before the port bind and leaves the record untouched", async () => {
    const dataDir = createDataDir();
    const port = await reserveFreePort();
    const marker = "ownership-runapp-marker";
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)", marker],
      {
        stdio: "ignore",
      },
    );
    const pid = child.pid ?? 0;
    try {
      const owner = recordFor(dataDir, {
        entryPath: marker,
        pid,
        serverUrl: `http://127.0.0.1:${port}`,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      writeRawLock(dataDir, owner);
      writeRawRecord(dataDir, owner);
      const before = readFileSync(formatRuntimeRecordPath(dataDir), "utf8");

      const run = await runAppCaptured([
        "--data-dir",
        dataDir,
        "--server-port",
        String(port),
      ]);

      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain(
        "Another Cloudroom already runs on this data directory",
      );
      expect(run.stderr).toContain(
        `record: ${formatRuntimeRecordPath(dataDir)}`,
      );
      expect(run.stderr).toContain(
        `Run '${formatStopCommand("nightly")}' to stop it.`,
      );
      expect(readFileSync(formatRuntimeRecordPath(dataDir), "utf8")).toBe(
        before,
      );
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("reports an unrelated process on the port, releases the lock, and starts no child", async () => {
    const dataDir = createDataDir();
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("not cloudroom");
    });
    await new Promise<void>((resolvePromise, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolvePromise);
    });
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("expected a TCP port");
    try {
      const run = await runAppCaptured([
        "--data-dir",
        dataDir,
        "--server-port",
        String(address.port),
      ]);

      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain(
        "already in use by another process, not Cloudroom",
      );
      expect(existsSync(formatRuntimeLockPath(dataDir))).toBe(false);
      expect(existsSync(formatRuntimeRecordPath(dataDir))).toBe(false);
    } finally {
      await new Promise<void>((resolvePromise) =>
        server.close(() => resolvePromise()),
      );
    }
  });

  it("stops a verified owner through the room-runtime stop command", async () => {
    const dataDir = createDataDir();
    const marker = "ownership-stop-command-marker";
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)", marker],
      {
        stdio: "ignore",
      },
    );
    const pid = child.pid ?? 0;
    try {
      const record = recordFor(dataDir, {
        entryPath: marker,
        pid,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      writeRawLock(dataDir, record);
      writeRawRecord(dataDir, record);

      const run = await runAppCaptured(["--data-dir", dataDir, "stop"]);

      expect(run.exitCode).toBe(0);
      expect(run.stdout).toContain(`Cloudroom stopped (pid ${pid})`);
      expect(existsSync(formatRuntimeRecordPath(dataDir))).toBe(false);
      expect(existsSync(formatRuntimeLockPath(dataDir))).toBe(false);
      await waitForProcessGone(pid);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("reports another Cloudroom on the port before spawning", async () => {
    const dataDir = createDataDir();
    const server = createServer((request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        request.url === "/health"
          ? JSON.stringify({ ok: true, launchId: "foreign-launch" })
          : JSON.stringify({ ok: true }),
      );
    });
    await new Promise<void>((resolvePromise, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolvePromise);
    });
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("expected a TCP port");
    try {
      const run = await runAppCaptured([
        "--data-dir",
        dataDir,
        "--server-port",
        String(address.port),
      ]);

      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain("Another Cloudroom is already serving");
      expect(run.stderr).toContain("foreign-launch");
      expect(existsSync(formatRuntimeLockPath(dataDir))).toBe(false);
    } finally {
      await new Promise<void>((resolvePromise) =>
        server.close(() => resolvePromise()),
      );
    }
  });
});

describe("stopRoomRuntime", () => {
  it("reports not running when no record exists", async () => {
    const dataDir = createDataDir();

    await expect(
      stopRoomRuntime({ dataDir, processOps: createOps() }),
    ).resolves.toMatchObject({
      kind: "not-running",
    });
  });

  it("terminates the verified owner with SIGTERM and removes the record and lock", async () => {
    const dataDir = createDataDir();
    const record = recordFor(dataDir);
    writeRawLock(dataDir, record);
    writeRawRecord(dataDir, record);
    const ops = createOps();

    const result = await stopRoomRuntime({ dataDir, processOps: ops });

    expect(result).toMatchObject({
      kind: "stopped",
      pid: 4_242,
      usedKill: false,
    });
    expect(ops.kill).toHaveBeenCalledTimes(1);
    expect(ops.kill).toHaveBeenCalledWith(4_242, "SIGTERM");
    expect(existsSync(formatRuntimeRecordPath(dataDir))).toBe(false);
    expect(existsSync(formatRuntimeLockPath(dataDir))).toBe(false);
  });

  it("escalates to SIGKILL when SIGTERM does not stop the owner", async () => {
    const dataDir = createDataDir();
    const record = recordFor(dataDir);
    writeRawLock(dataDir, record);
    writeRawRecord(dataDir, record);
    const waitForExit = vi
      .fn<VerifiedProcessOps["waitForExit"]>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const ops = createOps({ waitForExit });

    const result = await stopRoomRuntime({ dataDir, processOps: ops });

    expect(result).toMatchObject({ kind: "stopped", usedKill: true });
    expect(ops.kill).toHaveBeenNthCalledWith(1, 4_242, "SIGTERM");
    expect(ops.kill).toHaveBeenNthCalledWith(2, 4_242, "SIGKILL");
  });

  it("refuses an unrelated reused pid and keeps the record for diagnosis", async () => {
    const dataDir = createDataDir();
    const record = recordFor(dataDir);
    writeRawLock(dataDir, record);
    writeRawRecord(dataDir, record);
    const ops = createOps({
      readCommand: vi.fn(async () => "/usr/bin/mail --check"),
    });

    const result = await stopRoomRuntime({ dataDir, processOps: ops });

    expect(result).toMatchObject({
      kind: "unverified",
      pid: 4_242,
      reason: "command",
    });
    expect(ops.kill).not.toHaveBeenCalled();
    expect(existsSync(formatRuntimeRecordPath(dataDir))).toBe(true);
  });

  it("keeps the record when the owner survives SIGKILL", async () => {
    const dataDir = createDataDir();
    const record = recordFor(dataDir);
    writeRawLock(dataDir, record);
    writeRawRecord(dataDir, record);
    const ops = createOps({ waitForExit: vi.fn(async () => false) });

    const result = await stopRoomRuntime({ dataDir, processOps: ops });

    expect(result).toMatchObject({ kind: "still-running", pid: 4_242 });
    expect(existsSync(formatRuntimeRecordPath(dataDir))).toBe(true);
  });

  it("cleans a stale record when its process already exited", async () => {
    const dataDir = createDataDir();
    const record = recordFor(dataDir);
    writeRawLock(dataDir, record);
    writeRawRecord(dataDir, record);

    const result = await stopRoomRuntime({
      dataDir,
      processOps: createOps({ isRunning: vi.fn(() => false) }),
    });

    expect(result.kind).toBe("not-running");
    expect(existsSync(formatRuntimeRecordPath(dataDir))).toBe(false);
    expect(existsSync(formatRuntimeLockPath(dataDir))).toBe(false);
  });

  it("stops a verified owner recorded by the legacy runtime file", async () => {
    const dataDir = createDataDir();
    const legacyPath = join(dataDir, "bb-app-runtime.json");
    writeFileSync(
      legacyPath,
      JSON.stringify(
        recordFor(dataDir, { launchId: undefined, channel: undefined }),
      ),
    );
    const ops = createOps();

    const result = await stopRoomRuntime({ dataDir, processOps: ops });

    expect(result).toMatchObject({
      kind: "stopped",
      pid: 4_242,
      recordPath: legacyPath,
    });
    expect(ops.kill).toHaveBeenCalledWith(4_242, "SIGTERM");
    expect(existsSync(legacyPath)).toBe(false);
  });

  it("refuses to signal anything when the runtime record is unreadable", async () => {
    const dataDir = createDataDir();
    writeRawRecord(dataDir, "{not json");
    const ops = createOps();

    const result = await stopRoomRuntime({ dataDir, processOps: ops });

    expect(result.kind).toBe("unreadable");
    expect(ops.kill).not.toHaveBeenCalled();
    expect(existsSync(formatRuntimeRecordPath(dataDir))).toBe(true);
  });
});

describe("probeServerPort", () => {
  it("reports a free port", async () => {
    const server = createServer();
    await new Promise<void>((resolvePromise, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolvePromise);
    });
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("expected a TCP port");
    await new Promise<void>((resolvePromise) =>
      server.close(() => resolvePromise()),
    );

    await expect(
      probeServerPort(`http://127.0.0.1:${address.port}`),
    ).resolves.toEqual({ kind: "free" });
  });

  it("identifies another Cloudroom by its launch id", async () => {
    const server = createServer((request, response) => {
      if (request.url === "/health") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, launchId: "foreign-launch" }));
        return;
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((resolvePromise, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolvePromise);
    });
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("expected a TCP port");

    try {
      await expect(
        probeServerPort(`http://127.0.0.1:${address.port}`),
      ).resolves.toEqual({
        kind: "cloudroom",
        launchId: "foreign-launch",
      });
    } finally {
      await new Promise<void>((resolvePromise) =>
        server.close(() => resolvePromise()),
      );
    }
  });

  it("identifies an unrelated process that does not answer Cloudroom health", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("hello");
    });
    await new Promise<void>((resolvePromise, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolvePromise);
    });
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("expected a TCP port");

    try {
      await expect(
        probeServerPort(`http://127.0.0.1:${address.port}`),
      ).resolves.toEqual({ kind: "other" });
    } finally {
      await new Promise<void>((resolvePromise) =>
        server.close(() => resolvePromise()),
      );
    }
  });

  it("names Cloudroom separately from an unrelated process in the error", async () => {
    expect(
      formatPortInUseError({
        serverUrl: "http://127.0.0.1:42886",
        probe: { kind: "cloudroom", launchId: "foreign-launch" },
      }),
    ).toContain("Another Cloudroom is already serving http://127.0.0.1:42886");
    expect(
      formatPortInUseError({
        serverUrl: "http://127.0.0.1:42886",
        probe: { kind: "other" },
      }),
    ).toContain("already in use by another process, not Cloudroom");
  });
});

describe("stopRoomRuntime with a real child process", () => {
  it("stops the verified process, closes its socket, and removes the runtime files", async () => {
    const dataDir = createDataDir();
    const port = await new Promise<number>((resolvePromise, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (address === null || typeof address === "string") {
          reject(new Error("expected a TCP port"));
          return;
        }
        const chosen = address.port;
        server.close(() => resolvePromise(chosen));
      });
    });
    const script = join(dataDir, "fake-cloudroom.mjs");
    writeFileSync(
      script,
      `import { createServer } from "node:http";
const server = createServer((request, response) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ ok: true, launchId: process.env.ROOM_SERVER_LAUNCH_ID }));
});
server.listen(Number(process.argv[2]), "127.0.0.1");
`,
    );
    const child = spawn(process.execPath, [script, String(port)], {
      env: { ...process.env, ROOM_SERVER_LAUNCH_ID: "launch-real" },
      stdio: "ignore",
    });
    const pid = child.pid ?? 0;
    try {
      await waitForTcp(port);
      const record = recordFor(dataDir, {
        entryPath: script,
        launchId: "launch-real",
        pid,
        serverUrl: `http://127.0.0.1:${port}`,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await acquireRoomRuntimeOwnership({ dataDir, record });
      expect(existsSync(formatRuntimeRecordPath(dataDir))).toBe(true);
      expect(basename(script)).toBe("fake-cloudroom.mjs");

      const result = await stopRoomRuntime({
        dataDir,
        timeoutMs: 5_000,
        killTimeoutMs: 5_000,
      });

      expect(result).toMatchObject({ kind: "stopped", pid });
      expect(existsSync(formatRuntimeRecordPath(dataDir))).toBe(false);
      expect(existsSync(formatRuntimeLockPath(dataDir))).toBe(false);
      expect(await canConnect(port)).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
    }
  }, 30_000);
});

async function waitForProcessGone(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() <= deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`Process ${pid} was still running`);
}

async function waitForTcp(port: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() <= deadline) {
    if (await canConnect(port)) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`Timed out waiting for 127.0.0.1:${port}`);
}

async function canConnect(port: number): Promise<boolean> {
  return new Promise<boolean>((resolvePromise) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const done = (value: boolean): void => {
      socket.destroy();
      resolvePromise(value);
    };
    socket.setTimeout(500, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}
