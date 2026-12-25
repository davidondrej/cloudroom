import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoomRuntimeRecord } from "../src/ownership.js";
import {
  formatRuntimeRecordPath,
  formatRuntimeLockPath,
} from "../src/ownership.js";
import { runApp } from "../src/start.js";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageVersion: string = JSON.parse(
  readFileSync(join(packageRoot, "package.json"), "utf8"),
).version;

const tempDirs: string[] = [];
const children: Array<ReturnType<typeof spawn>> = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolvePromise) =>
            server.close(() => resolvePromise()),
          ),
      ),
  );
  for (const dataDir of tempDirs.splice(0)) {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

function createDataDir(): string {
  const dataDir = mkdtempSync(join(tmpdir(), "cloudroom-command-contract-"));
  tempDirs.push(dataDir);
  return dataDir;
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

interface HealthServer {
  close(): Promise<void>;
  launchId(value: string): void;
  port: number;
}

async function startHealthServer(
  initialLaunchId: string,
): Promise<HealthServer> {
  let launchId = initialLaunchId;
  const server = createServer((request, response) => {
    if (request.url !== "/health") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ launchId, ok: true }));
  });
  servers.push(server);
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected a TCP port");
  }
  return {
    close: () =>
      new Promise<void>((resolvePromise) =>
        server.close(() => resolvePromise()),
      ),
    launchId: (value) => {
      launchId = value;
    },
    port: address.port,
  };
}

function recordFor(
  overrides: Partial<RoomRuntimeRecord> = {},
): RoomRuntimeRecord {
  return {
    callerAuthMode: "local",
    channel: "nightly",
    entryPath: "/opt/cloudroom/room-runtime.js",
    launchId: "launch-command",
    pid: 4_242,
    serverUrl: "http://127.0.0.1:42886",
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    version: "0.1.2-nightly.1",
    ...overrides,
  };
}

function writeRecord(
  dataDir: string,
  overrides: Partial<RoomRuntimeRecord> = {},
): RoomRuntimeRecord {
  const record = recordFor(overrides);
  writeFileSync(formatRuntimeRecordPath(dataDir), JSON.stringify(record));
  writeFileSync(formatRuntimeLockPath(dataDir), JSON.stringify(record));
  return record;
}

interface CapturedRun {
  exitCode: number | string | null | undefined;
  stderr: string;
  stdout: string;
}

async function runAppCaptured(
  args: string[],
  envOverrides: NodeJS.ProcessEnv = {},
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
  process.exitCode = undefined;
  Object.assign(process.env, envOverrides);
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

describe("launcher command contract", () => {
  it.each([
    ["version", ["version"]],
    ["--version", ["--version"]],
  ])(
    "%s ignores an empty data folder and invalid ports",
    async (_label, args) => {
      const run = await runAppCaptured(args, {
        BB_SERVER_BIND_HOST: "0.0.0.0",
        BB_SERVER_PORT: "not-a-port",
        ROOM_DATA_DIR: "",
      });

      expect(run.exitCode ?? 0).toBe(0);
      expect(run.stdout).toBe(`${packageVersion} (stable)\n`);
      expect(run.stderr).toBe("");
    },
  );

  it.each([
    ["help", ["help"]],
    ["--help", ["--help"]],
  ])("%s prints usage without resolving config", async (_label, args) => {
    const run = await runAppCaptured(args, {
      BB_SERVER_BIND_HOST: "0.0.0.0",
      BB_SERVER_PORT: "not-a-port",
      ROOM_DATA_DIR: "",
    });

    expect(run.exitCode ?? 0).toBe(0);
    expect(run.stderr).toBe("");
    expect(run.stdout).toContain("room-runtime status [--json]");
    expect(run.stdout).toContain("room-runtime version");
    expect(run.stdout).not.toContain("room-runtime host-daemon");
  });

  it("reports a running instance in the documented JSON shape", async () => {
    const dataDir = createDataDir();
    const marker = "command-status-running-marker";
    const pid = startMarkerChild(marker);
    const health = await startHealthServer("launch-status");
    const serverUrl = `http://127.0.0.1:${health.port}`;
    writeRecord(dataDir, {
      entryPath: marker,
      launchId: "launch-status",
      pid,
      serverPort: health.port,
      daemonPort: 38887,
      serverUrl,
    });

    const json = await runAppCaptured([
      "status",
      "--json",
      "--data-dir",
      dataDir,
    ]);

    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toEqual({
      authMode: "local",
      channel: "nightly",
      daemonPort: 38887,
      dataDir,
      launchId: "launch-status",
      pid,
      recordPath: formatRuntimeRecordPath(dataDir),
      serverPort: health.port,
      state: "running",
      url: serverUrl,
      version: "0.1.2-nightly.1",
    });

    const human = await runAppCaptured(["status", "--data-dir", dataDir]);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("Cloudroom runtime");
    expect(human.stdout).toMatch(/state:\s+running/u);
    expect(human.stdout).toContain(`version:   0.1.2-nightly.1`);
    expect(human.stdout).toContain(`data:      ${dataDir}`);
    expect(human.stdout).toMatch(new RegExp(`server:\\s+${health.port}`, "u"));
    expect(human.stdout).toContain("daemon:    38887");
    expect(human.stdout).toContain("auth:      local");
    expect(human.stdout).toContain(`pid:       ${pid}`);
    expect(human.stdout).toContain("launchId:  launch-status");
  });

  it("reports stopped with null runtime fields", async () => {
    const dataDir = createDataDir();

    const run = await runAppCaptured([
      "status",
      "--json",
      "--data-dir",
      dataDir,
    ]);

    expect(run.exitCode).toBe(1);
    expect(JSON.parse(run.stdout)).toEqual({
      authMode: null,
      channel: "stable",
      daemonPort: null,
      dataDir,
      launchId: null,
      pid: null,
      recordPath: formatRuntimeRecordPath(dataDir),
      serverPort: null,
      state: "stopped",
      url: null,
      version: packageVersion,
    });
  });

  it("reports stale when the recorded server answers with another launch id", async () => {
    const dataDir = createDataDir();
    const marker = "command-status-stale-marker";
    const pid = startMarkerChild(marker);
    const health = await startHealthServer("launch-other");
    const serverUrl = `http://127.0.0.1:${health.port}`;
    writeRecord(dataDir, {
      entryPath: marker,
      launchId: "launch-recorded",
      pid,
      serverUrl,
    });

    const run = await runAppCaptured([
      "status",
      "--json",
      "--data-dir",
      dataDir,
    ]);

    expect(run.exitCode).toBe(1);
    expect(JSON.parse(run.stdout)).toMatchObject({
      launchId: "launch-recorded",
      pid,
      state: "stale",
      url: serverUrl,
      version: "0.1.2-nightly.1",
    });
  });

  it("reports unreadable without touching the record", async () => {
    const dataDir = createDataDir();
    writeFileSync(formatRuntimeRecordPath(dataDir), "{not json");

    const run = await runAppCaptured([
      "status",
      "--json",
      "--data-dir",
      dataDir,
    ]);

    expect(run.exitCode).toBe(1);
    expect(JSON.parse(run.stdout)).toMatchObject({
      dataDir,
      pid: null,
      state: "unreadable",
      url: null,
      version: packageVersion,
    });
    expect(readFileSync(formatRuntimeRecordPath(dataDir), "utf8")).toBe(
      "{not json",
    );
  });

  it("status and url ignore colliding and invalid port settings", async () => {
    const dataDir = createDataDir();
    const marker = "command-url-colliding-ports-marker";
    const pid = startMarkerChild(marker);
    const health = await startHealthServer("launch-url");
    const serverUrl = `http://127.0.0.1:${health.port}`;
    writeRecord(dataDir, {
      entryPath: marker,
      launchId: "launch-url",
      pid,
      serverUrl,
    });
    const env = {
      BB_HOST_DAEMON_PORT: "41886",
      BB_SERVER_BIND_HOST: "0.0.0.0",
      BB_SERVER_PORT: "not-a-port",
    };

    const status = await runAppCaptured(
      ["status", "--json", "--data-dir", dataDir],
      env,
    );
    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ state: "running" });

    const url = await runAppCaptured(["url", "--data-dir", dataDir], env);
    expect(url.exitCode ?? 0).toBe(0);
    expect(url.stdout.trim()).toBe(serverUrl);
    expect(url.stderr).toBe("");
  });

  it("stop works with colliding port settings and removes the record", async () => {
    const dataDir = createDataDir();
    const marker = "command-stop-colliding-ports-marker";
    const pid = startMarkerChild(marker);
    writeRecord(dataDir, { entryPath: marker, pid });

    const run = await runAppCaptured(["stop", "--data-dir", dataDir], {
      BB_HOST_DAEMON_PORT: "41886",
      BB_SERVER_BIND_HOST: "0.0.0.0",
      BB_SERVER_PORT: "not-a-port",
    });

    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain(`Cloudroom stopped (pid ${pid})`);
    expect(run.stderr).toBe("");
  });

  it("stop refuses an unverified PID and keeps the record", async () => {
    const dataDir = createDataDir();
    const marker = "command-stop-unverified-marker";
    const pid = startMarkerChild(marker);
    writeRecord(dataDir, {
      entryPath: `${marker}-not-the-command`,
      pid,
    });

    const run = await runAppCaptured(["stop", "--data-dir", dataDir]);

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("does not look like the recorded Cloudroom");
    expect(run.stderr).toContain("No process was signalled.");
    expect(readFileSync(formatRuntimeRecordPath(dataDir), "utf8")).toContain(
      `"pid":${pid}`,
    );
  });

  it("stop exits non-zero when nothing is running", async () => {
    const dataDir = createDataDir();

    const run = await runAppCaptured(["stop", "--data-dir", dataDir]);

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("Cloudroom is not running");
    expect(run.stdout).toBe("");
  });
});
