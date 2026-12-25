import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../src/context.js";
import {
  acquireRoomRuntimeOwnership,
  formatRuntimeRecordPath,
  readLiveRoomRuntime,
  type RoomRuntimeRecord,
} from "../src/ownership.js";
import type {
  ManagedProcessRun,
  NamedProcessExitResult,
  ProcessExitResult,
} from "../src/processes.js";
import { logStartupFailure } from "../src/processes.js";
import {
  formatReadyOutput,
  runApp,
  runLauncherEntry,
  stopAll,
  supervise,
  type Processes,
} from "../src/start.js";

const tempDirs: string[] = [];
const children: Array<ReturnType<typeof spawn>> = [];
const servers: Array<{ close(): Promise<void> }> = [];

function createDataDir(): string {
  const dataDir = mkdtempSync(join(tmpdir(), "cloudroom-ready-url-"));
  tempDirs.push(dataDir);
  return dataDir;
}

function createContext(dataDir = "/tmp/bb-app-test"): AppContext {
  return {
    appDistDir: `${dataDir}/app/dist`,
    appVersion: "0.0.0-test",
    daemonBundleDir: `${dataDir}/host-daemon/dist`,
    daemonEntry: `${dataDir}/host-daemon/dist/daemon-bundle.mjs`,
    daemonLockDir: `${dataDir}/daemon.lock.lock`,
    daemonLockFile: `${dataDir}/daemon.lock`,
    daemonPort: 38887,
    dataDir,
    dbPath: `${dataDir}/bb.db`,
    envFile: `${dataDir}/env.json`,
    logDir: `${dataDir}/logs`,
    serverEntry: `${dataDir}/server/dist/index.js`,
    serverPort: 38886,
    serverUrl: "http://127.0.0.1:38886",
  };
}

function plain(value: string): string {
  return value.replace(/\u001B\[[0-9;]*m/gu, "");
}

interface CapturedRun {
  exitCode: number | string | null | undefined;
  stderr: string;
  stdout: string;
}

async function runAppCaptured(
  args: string[],
  options: Parameters<typeof runApp>[1] = {},
): Promise<CapturedRun> {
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
    await runApp(args, options);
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

interface HealthServer {
  close(): Promise<void>;
  launchId(): string;
  port: number;
  proofRequests(): number;
  setLaunchId(value: string): void;
}

async function startHealthServer(args: {
  launchId: string;
  proofDirectory?: string;
}): Promise<HealthServer> {
  let launchId = args.launchId;
  let proofRequests = 0;
  const server = createServer((request, response) => {
    if (request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ launchId, ok: true }));
      return;
    }
    if (
      request.method === "POST" &&
      request.url === "/api/v1/caller-proofs" &&
      args.proofDirectory !== undefined
    ) {
      proofRequests += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          claim: "proof-claim-secret",
          directory: args.proofDirectory,
          id: `${Date.now().toString(16).padStart(12, "0")}-${"a".repeat(32)}`,
        }),
      );
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected the test server to have a TCP address");
  }
  const entry = {
    close: () =>
      new Promise<void>((resolvePromise, reject) => {
        server.close((error) => (error ? reject(error) : resolvePromise()));
      }),
    launchId: () => launchId,
    port: address.port,
    proofRequests: () => proofRequests,
    setLaunchId(value: string) {
      launchId = value;
    },
  };
  servers.push(entry);
  return entry;
}

function startMarkerChild(marker: string): number {
  const child = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)", marker],
    { stdio: "ignore" },
  );
  children.push(child);
  return child.pid ?? 0;
}

function makeRecord(
  overrides: Partial<RoomRuntimeRecord> = {},
): RoomRuntimeRecord {
  return {
    callerAuthMode: "local",
    channel: "nightly",
    entryPath: "/opt/cloudroom/room-runtime.js",
    launchId: "launch-one",
    pid: 4_242,
    serverUrl: "http://127.0.0.1:42886",
    startedAt: new Date().toISOString(),
    surface: "web",
    updatedAt: new Date().toISOString(),
    version: "0.1.2-nightly.1",
    ...overrides,
  };
}

function writeRecord(
  dataDir: string,
  overrides: Partial<RoomRuntimeRecord> = {},
): RoomRuntimeRecord {
  const record = makeRecord(overrides);
  writeFileSync(formatRuntimeRecordPath(dataDir), JSON.stringify(record));
  return record;
}

class FakeRun implements ManagedProcessRun {
  readonly exit: Promise<NamedProcessExitResult>;
  readonly processName: "daemon" | "server";
  private resolveExit: (result: NamedProcessExitResult) => void = () => {};
  running = true;

  constructor(processName: "daemon" | "server") {
    this.processName = processName;
    this.exit = new Promise<NamedProcessExitResult>((resolvePromise) => {
      this.resolveExit = resolvePromise;
    });
  }

  exitWith(result: ProcessExitResult): void {
    if (!this.running) return;
    this.running = false;
    this.resolveExit({ processName: this.processName, result });
  }

  async terminate(): Promise<void> {
    this.exitWith({ code: null, signal: "SIGTERM" });
  }
}

async function waitForReplacement(
  current: () => ManagedProcessRun | null,
  previous: ManagedProcessRun,
): Promise<ManagedProcessRun> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const run = current();
    if (run !== null && run !== previous) return run;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1));
  }
  throw new Error("Timed out waiting for a replacement process");
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  for (const server of servers.splice(0)) {
    await server.close().catch(() => {});
  }
  for (const dataDir of tempDirs.splice(0)) {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

describe("ready block", () => {
  it("prints every lifecycle field and keeps proof URLs out of local mode", () => {
    const context = createContext();
    const listenerUrl = "http://127.0.0.1:42886";
    const openUrl = `${listenerUrl}/auth/browser?id=proof-id&claim=proof-claim`;
    const ready = plain(
      formatReadyOutput({
        callerAuthMode: "required",
        context,
        launchId: "launch-abc",
        listenerUrl,
        openUrl,
        version: "0.1.2-nightly.1",
      }),
    );

    expect(ready).toContain("Cloudroom is ready");
    for (const expected of [
      "app",
      listenerUrl,
      "open",
      openUrl,
      "daemon",
      "38887",
      "data",
      context.dataDir,
      "db",
      context.dbPath,
      "logs",
      `${context.logDir}/`,
      "lock",
      context.daemonLockFile,
      "version",
      "0.1.2-nightly.1",
      "channel",
      "nightly",
      "auth mode",
      "required",
      "launchId",
      "launch-abc",
      "Press Ctrl+C to stop",
    ]) {
      expect(ready).toContain(expected);
    }

    const local = plain(
      formatReadyOutput({
        callerAuthMode: "local",
        context,
        launchId: "launch-local",
        listenerUrl,
        version: "0.1.2-nightly.1",
      }),
    );
    expect(local).toContain("auth mode");
    expect(local).toContain("local");
    expect(local).toContain("launch-local");
    expect(local).not.toContain("open");
    expect(local).not.toMatch(/[?&]claim=/u);
  });
});

describe("supervisor restart", () => {
  it("updates the runtime record and prints a new ready block with the new launch id", async () => {
    const dataDir = createDataDir();
    const context = createContext(dataDir);
    const ownership = await acquireRoomRuntimeOwnership({
      dataDir,
      processOps: {
        isRunning: () => true,
        kill: () => {},
        readCommand: async () => "node /opt/cloudroom/room-runtime.js",
        readElapsedSeconds: async () => 0,
        waitForExit: async () => true,
      },
      record: makeRecord({ launchId: "launch-one" }),
    });
    if (ownership.kind !== "acquired") throw new Error("expected ownership");

    const oldServer = new FakeRun("server");
    const oldDaemon = new FakeRun("daemon");
    const processes: Processes = { daemon: oldDaemon, server: oldServer };
    const blocks: string[] = [];
    let shuttingDown = false;
    const startServer = async (): Promise<ManagedProcessRun> => {
      await ownership.ownership.refresh({ launchId: "launch-restart" });
      const run = new FakeRun("server");
      processes.server = run;
      return run;
    };
    const supervision = supervise({
      context,
      isServerAnswering: async () => false,
      isShuttingDown: () => shuttingDown,
      wait: async () => {},
      onRestart: (name) => {
        if (name === "server") {
          blocks.push(
            plain(
              formatReadyOutput({
                callerAuthMode: "local",
                context,
                launchId: ownership.ownership.current().launchId ?? "",
                listenerUrl: context.serverUrl,
                version: context.appVersion,
              }),
            ),
          );
        }
      },
      processes,
      startDaemon: async () => oldDaemon,
      startServer,
    });

    oldServer.exitWith({ code: 1, signal: null });
    const newServer = await waitForReplacement(
      () => processes.server,
      oldServer,
    );
    expect(newServer).not.toBe(oldServer);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain("launch-restart");
    expect(ownership.ownership.current().launchId).toBe("launch-restart");

    shuttingDown = true;
    await stopAll(processes, "SIGTERM");
    await expect(supervision).resolves.toBe("shutdown");
    await ownership.ownership.release();
  });
});

describe("url and open commands", () => {
  it("prints the live URL before and after a server restart", async () => {
    const dataDir = createDataDir();
    const marker = "ready-url-restart-marker";
    const pid = startMarkerChild(marker);
    const health = await startHealthServer({ launchId: "launch-one" });
    const serverUrl = `http://127.0.0.1:${health.port}`;
    writeRecord(dataDir, {
      entryPath: marker,
      launchId: "launch-one",
      pid,
      serverUrl,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const first = await runAppCaptured(["url", "--data-dir", dataDir]);
    expect(first.exitCode).toBeUndefined();
    expect(first.stdout.trim()).toBe(serverUrl);

    health.setLaunchId("launch-two");
    writeRecord(dataDir, {
      entryPath: marker,
      launchId: "launch-two",
      pid,
      serverUrl,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const second = await runAppCaptured(["url", "--data-dir", dataDir]);
    expect(second.exitCode).toBeUndefined();
    expect(second.stdout.trim()).toBe(serverUrl);
    await expect(readLiveRoomRuntime({ dataDir })).resolves.toMatchObject({
      kind: "running",
      launchId: "launch-two",
    });
  });

  it("refuses a record whose server answers with another launch id", async () => {
    const dataDir = createDataDir();
    const marker = "ready-url-stale-marker";
    const pid = startMarkerChild(marker);
    const health = await startHealthServer({ launchId: "launch-other" });
    writeRecord(dataDir, {
      entryPath: marker,
      launchId: "launch-recorded",
      pid,
      serverUrl: `http://127.0.0.1:${health.port}`,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const run = await runAppCaptured(["url", "--data-dir", dataDir]);

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("not answering with its launch id");
    expect(run.stdout).toBe("");
  });

  it("prints a fresh proof URL in required mode", async () => {
    const dataDir = createDataDir();
    const proofDirectory = join(dataDir, "caller-proofs");
    mkdirSync(proofDirectory, { mode: 0o700 });
    const marker = "ready-url-proof-marker";
    const pid = startMarkerChild(marker);
    const health = await startHealthServer({
      launchId: "launch-proof",
      proofDirectory,
    });
    const serverUrl = `http://127.0.0.1:${health.port}`;
    writeRecord(dataDir, {
      callerAuthMode: "required",
      entryPath: marker,
      launchId: "launch-proof",
      pid,
      serverUrl,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const run = await runAppCaptured(["url", "--data-dir", dataDir]);
    expect(run.exitCode).toBeUndefined();
    expect(run.stdout).toContain(`${serverUrl}/auth/browser?id=`);
    expect(run.stdout).toContain("claim=proof-claim-secret");
    expect(run.stderr).toBe("");
    expect(health.proofRequests()).toBe(1);
  });

  it("opens the current URL through the injected opener", async () => {
    const dataDir = createDataDir();
    const marker = "ready-url-open-marker";
    const pid = startMarkerChild(marker);
    const health = await startHealthServer({ launchId: "launch-open" });
    const serverUrl = `http://127.0.0.1:${health.port}`;
    writeRecord(dataDir, {
      entryPath: marker,
      launchId: "launch-open",
      pid,
      serverUrl,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const opened: string[] = [];

    const run = await runAppCaptured(["open", "--data-dir", dataDir], {
      openExternal: async (url) => {
        opened.push(url);
      },
    });

    expect(run.exitCode).toBeUndefined();
    expect(run.stdout.trim()).toBe(serverUrl);
    expect(opened).toEqual([serverUrl]);
  });

  it("prints the URL and reports an opener failure", async () => {
    const dataDir = createDataDir();
    const marker = "ready-url-open-failure-marker";
    const pid = startMarkerChild(marker);
    const health = await startHealthServer({ launchId: "launch-open-fail" });
    const serverUrl = `http://127.0.0.1:${health.port}`;
    writeRecord(dataDir, {
      entryPath: marker,
      launchId: "launch-open-fail",
      pid,
      serverUrl,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const run = await runAppCaptured(["open", "--data-dir", dataDir], {
      openExternal: async () => {
        throw new Error("no browser opener");
      },
    });

    expect(run.stdout.trim()).toBe(serverUrl);
    expect(run.stderr).toContain("Could not open the browser");
    expect(run.exitCode).toBe(1);
  });

  it("reports a clear not-running error and exits non-zero", async () => {
    const dataDir = createDataDir();

    const run = await runAppCaptured(["url", "--data-dir", dataDir]);

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("Cloudroom is not running");
    expect(run.stderr).toContain(formatRuntimeRecordPath(dataDir));
    expect(run.stdout).toBe("");
  });
});

describe("startup failure and redaction", () => {
  it("prints the failure and the service log path", () => {
    const dataDir = createDataDir();
    const context = createContext(dataDir);
    mkdirSync(context.logDir, { recursive: true });
    writeFileSync(
      join(context.logDir, "server-stdio.log"),
      "exact startup failure\n",
    );
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((() => true) as never);
    try {
      logStartupFailure(context, "server");
      const output = plain(
        stdoutSpy.mock.calls.map((call) => String(call[0])).join(""),
      );
      expect(output).toContain("exact startup failure");
      expect(output).toContain(
        `logs: ${join(context.logDir, "server-stdio.log")}`,
      );
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it("redacts tokens, claims, and proof URLs from launcher errors", async () => {
    const stderrChunks: string[] = [];
    let resolveWritten: (value: string) => void = () => {};
    const written = new Promise<string>((resolvePromise) => {
      resolveWritten = resolvePromise;
    });
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((
      chunk: string | Uint8Array,
    ) => {
      stderrChunks.push(String(chunk));
      if (String(chunk).includes("\n")) resolveWritten(stderrChunks.join(""));
      return true;
    }) as never);
    const previousExitCode = process.exitCode;
    try {
      runLauncherEntry(async () => {
        throw new Error(
          "failed https://127.0.0.1:42886/auth/browser?id=abc&claim=proof-claim-secret cloudroom_caller=caller-token-secret",
        );
      });
      const output = plain(await written);
      expect(output).toContain("[redacted]");
      expect(output).not.toContain("proof-claim-secret");
      expect(output).not.toContain("caller-token-secret");
      expect(output).not.toContain("/auth/browser");
    } finally {
      stderrSpy.mockRestore();
      process.exitCode = previousExitCode;
    }
  });
});
