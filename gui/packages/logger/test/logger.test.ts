import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const LOGGER_IMPORT_SPECIFIER = "@cloudroom/logger";

const tempDirs: string[] = [];

function createTempDir(): string {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-logger-"));
  tempDirs.push(tempDir);
  return tempDir;
}

async function importFreshLogger() {
  vi.resetModules();
  return import("../src/index.js");
}

interface SubprocessLoggerResult {
  exitCode: number | null;
  stderr: string;
  stdout: string;
}

async function runLoggerInSubprocess(args: {
  dataDir: string;
  component: string;
  message: string;
  timestampMs: number;
  timezone: string;
}): Promise<SubprocessLoggerResult> {
  const script = `
    (async () => {
      const { createLogger } = await import(${JSON.stringify(LOGGER_IMPORT_SPECIFIER)});
      const logger = createLogger({ component: ${JSON.stringify(args.component)} });
      Date.now = () => ${JSON.stringify(args.timestampMs)};
      logger.info({ marker: ${JSON.stringify(args.message)} }, ${JSON.stringify(args.message)});
      process.exit(0);
    })().catch((error) => {
      console.error(error);
      process.exit(1);
    });
  `;

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ROOM_DATA_DIR: args.dataDir,
    TZ: args.timezone,
  };
  delete childEnv.VITEST;

  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--conditions=source", "--import", "tsx", "-e", script],
      {
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (exitCode) => {
      resolve({ exitCode, stderr, stdout });
    });
  });
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for logger output");
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function getComponentLogFiles(logDir: string, component: string): string[] {
  if (!fs.existsSync(logDir)) {
    return [];
  }

  return fs
    .readdirSync(logDir)
    .filter(
      (entry) => entry.startsWith(`${component}.`) && entry.endsWith(".log"),
    )
    .sort((left, right) => {
      const leftIndex = Number.parseInt(
        left.match(/\.(\d+)\.log$/u)?.[1] ?? "0",
        10,
      );
      const rightIndex = Number.parseInt(
        right.match(/\.(\d+)\.log$/u)?.[1] ?? "0",
        10,
      );
      return leftIndex - rightIndex;
    });
}

function readComponentLogLines(
  logDir: string,
  component: string,
): Array<Record<string, unknown>> {
  return getComponentLogFiles(logDir, component).flatMap((entry) => {
    const contents = fs.readFileSync(path.join(logDir, entry), "utf8").trim();
    if (!contents) {
      return [];
    }

    return contents
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  });
}

afterEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 250));
  for (const tempDir of tempDirs.splice(0)) {
    fs.rmSync(tempDir, { force: true, recursive: true });
  }
});

describe("createLogger", () => {
  it("writes structured JSON to the component log file", async () => {
    const dataDir = createTempDir();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ROOM_DATA_DIR", dataDir);

    const { createLogger } = await importFreshLogger();
    const logger = createLogger({ component: "server" });
    const logDir = path.join(dataDir, "logs");

    logger.info({ requestId: "req_1" }, "booted");
    await waitFor(() => readComponentLogLines(logDir, "server").length === 1);

    const entries = readComponentLogLines(logDir, "server");
    expect(entries[0]).toMatchObject({
      component: "server",
      level: 30,
      msg: "booted",
      requestId: "req_1",
    });
  });

  it("redacts caller tokens, proof claims, and proof URLs", async () => {
    const dataDir = createTempDir();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ROOM_DATA_DIR", dataDir);

    const { createLogger } = await importFreshLogger();
    const logger = createLogger({ component: "server" });
    const logDir = path.join(dataDir, "logs");
    const token = "caller-token-secret-123";
    const claim = "proof-claim-secret-456";
    const proofUrl = `http://127.0.0.1:41886/auth/browser?id=abc&claim=${claim}`;
    const header = `x-cloudroom-caller: ${token}`;

    logger.info(
      {
        callerToken: token,
        cookie: `cloudroom_caller=${token}`,
        header,
        proofUrl,
      },
      `opened ${proofUrl} with ${header}`,
    );
    await waitFor(() => readComponentLogLines(logDir, "server").length === 1);

    const output = JSON.stringify(readComponentLogLines(logDir, "server"));
    expect(output).not.toContain(token);
    expect(output).not.toContain(claim);
    expect(output).not.toContain(proofUrl);
    expect(output).toContain("[redacted]");
  });

  it("keeps parent context on child loggers", async () => {
    const dataDir = createTempDir();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ROOM_DATA_DIR", dataDir);

    const { createLogger } = await importFreshLogger();
    const logger = createLogger({ component: "host-daemon" });
    const logDir = path.join(dataDir, "logs");

    logger.child({ threadId: "thr_123" }).info("turn started");
    await waitFor(
      () => readComponentLogLines(logDir, "host-daemon").length === 1,
    );

    const entries = readComponentLogLines(logDir, "host-daemon");
    expect(entries[0]).toMatchObject({
      component: "host-daemon",
      threadId: "thr_123",
      msg: "turn started",
    });
  });

  it("rotates files when the active log exceeds the configured size", async () => {
    const dataDir = createTempDir();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ROOM_DATA_DIR", dataDir);

    const { createLogger } = await importFreshLogger();
    const logger = createLogger({ component: "server" });
    const logDir = path.join(dataDir, "logs");
    const payload = "x".repeat(11 * 1024 * 1024);

    logger.info({ payload }, "rotate");
    logger.info({ payload }, "rotate again");

    await waitFor(
      () => getComponentLogFiles(logDir, "server").length > 1,
      10_000,
    );

    expect(getComponentLogFiles(logDir, "server").length).toBeGreaterThan(1);
  });

  it("delivers log lines to both the file and the process stdout outside Vitest", async () => {
    const dataDir = createTempDir();
    const logDir = path.join(dataDir, "logs");
    const message = `stdout-behavior-${Date.now()}`;
    const timestampMs = Date.parse("2026-08-08T02:53:23.000Z");

    const result = await runLoggerInSubprocess({
      component: "behavior-check",
      dataDir,
      message,
      timestampMs,
      timezone: "America/Los_Angeles",
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(message);
    expect(result.stdout).toContain("[19:53:23]");
    const entries = readComponentLogLines(logDir, "behavior-check");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      component: "behavior-check",
      level: 30,
      marker: message,
      msg: message,
      time: timestampMs,
    });
  });

  it("uses an explicit data directory when provided", async () => {
    const envDataDir = createTempDir();
    const explicitDataDir = createTempDir();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ROOM_DATA_DIR", envDataDir);

    const { createLogger } = await importFreshLogger();
    const logger = createLogger({
      component: "host-daemon",
      dataDir: explicitDataDir,
    });

    logger.info({ requestId: "req_explicit" }, "explicit data dir");

    const explicitLogDir = path.join(explicitDataDir, "logs");
    await waitFor(
      () => readComponentLogLines(explicitLogDir, "host-daemon").length === 1,
    );

    expect(
      readComponentLogLines(path.join(envDataDir, "logs"), "host-daemon"),
    ).toHaveLength(0);
    expect(
      readComponentLogLines(explicitLogDir, "host-daemon")[0],
    ).toMatchObject({
      component: "host-daemon",
      msg: "explicit data dir",
      requestId: "req_explicit",
    });
  });

  it("serializes nested error causes", async () => {
    const dataDir = createTempDir();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ROOM_DATA_DIR", dataDir);

    const { createLogger } = await importFreshLogger();
    const logger = createLogger({ component: "server" });
    const logDir = path.join(dataDir, "logs");
    const error = new Error("outer", { cause: new Error("inner") });

    logger.error({ err: error }, "request failed");
    await waitFor(() => readComponentLogLines(logDir, "server").length === 1);

    const entries = readComponentLogLines(logDir, "server");
    expect(entries[0]).toMatchObject({
      msg: "request failed",
      err: {
        message: "outer",
        cause: {
          message: "inner",
        },
      },
    });
  });
});
