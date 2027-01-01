// Child processes: start with captured logs, wait until healthy, stop cleanly, and enroll the host daemon.
import type { ChildProcess } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { freemem, totalmem } from "node:os";
import { join } from "node:path";
import { createCallerProofFetch, createServerProofFetch } from "@cloudroom/config/caller-proof";
import {
  HOST_DAEMON_EXIT_FILE,
  hasProcessExited,
  waitForProcessExit,
  waitForProcessExitWithTimeout,
  type ChildProcessExitResult,
  type HostDaemonExit,
} from "@cloudroom/config/child-process-exit";
import { ROOM_LOOPBACK_HOST } from "@cloudroom/config/runtime";
import { toOptionalString } from "@cloudroom/config/strings";
import { z } from "zod";
import type { AppContext } from "./context.js";
import { log, dim, yellow } from "./launcher-output.js";
import { readProcessLogTail, spawnLoggedProcess } from "./logged-process.js";

export type ProcessExitResult = ChildProcessExitResult;
export type ManagedProcessName = "daemon" | "server";

export interface NamedProcessExitResult {
  processName: ManagedProcessName;
  result: ProcessExitResult;
}

export interface ManagedProcessRun {
  exit: Promise<NamedProcessExitResult>;
  terminate(signal: NodeJS.Signals): Promise<void>;
  /** A healthy host daemon's: notes how it died, when it wasn't stopped on purpose. */
  noteUnexpectedExit?(result: ProcessExitResult): void;
}

export interface ChildProcessRun extends ManagedProcessRun {
  childProcess: ChildProcess;
  getSpawnError(): Error | null;
}

// As long as the desktop app waits (STARTUP_TIMEOUT_MS): a first start after an update can take minutes on Windows.
const HEALTH_TIMEOUT_MS = 180_000;
const HEALTH_POLL_MS = 100;
const HEALTH_REQUEST_TIMEOUT_MS = 1_000;
const STOP_TIMEOUT_MS = 5_000;
const KILL_TIMEOUT_MS = 1_000;
// Node's clocks keep running while a Mac sleeps. A gap far longer than one poll means the Mac
// slept mid-startup, so that gap does not count toward the startup timeout.
const MAX_AWAKE_POLL_GAP_MS = 10_000;
export const HOST_AUTH_FILE = "auth.json";
const HOST_ID_FILE = "host-id";

const serverFetch = createCallerProofFetch((input, init) => fetch(input, init));
// Our own server shares the data folder, so its replies must prove it before a proof file is written for it (#4456).
const ownServerFetch = (dataDir: string): typeof fetch => createCallerProofFetch(createServerProofFetch(() => dataDir));

export const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const processLabel = (name: ManagedProcessName): string => (name === "server" ? "server" : "host daemon");
const logName = (name: ManagedProcessName): "server" | "host-daemon" => (name === "server" ? "server" : "host-daemon");

export function describeExit(result: ProcessExitResult): string {
  if (result.code !== null) return `code ${result.code}`;
  return result.signal !== null ? `signal ${result.signal}` : "no exit code or signal";
}

export function toExitCode(result: ProcessExitResult): number {
  if (result.code !== null) return result.code;
  return result.signal === null ? 1 : 128;
}

/** SIGTERM (or the given signal), then SIGKILL if the process is still alive after 5 s. */
export async function stopProcess(childProcess: ChildProcess, name: string, signal: NodeJS.Signals): Promise<void> {
  if (hasProcessExited(childProcess) || childProcess.pid === undefined) return;
  childProcess.kill(signal);
  if ((await waitForProcessExitWithTimeout({ childProcess, timeoutMs: STOP_TIMEOUT_MS })) === "exited") return;
  log(yellow("!"), `${name} did not stop after ${STOP_TIMEOUT_MS}ms - sending SIGKILL`);
  if (!hasProcessExited(childProcess)) childProcess.kill("SIGKILL");
  await waitForProcessExitWithTimeout({ childProcess, timeoutMs: KILL_TIMEOUT_MS });
}

// Bounds V8 young generations so boot allocations don't leave huge empty nurseries pinned in RSS.
const MANAGED_PROCESS_NODE_EXEC_ARGS: Record<
  ManagedProcessName,
  readonly string[]
> = {
  server: ["--max-semi-space-size=8"],
  daemon: ["--max-semi-space-size=8"],
};

export function spawnManaged(args: {
  processName: ManagedProcessName;
  entry: string;
  env: NodeJS.ProcessEnv;
  logDir: string;
}): ChildProcessRun {
  const execArgs = MANAGED_PROCESS_NODE_EXEC_ARGS[args.processName];
  const childProcess = spawnLoggedProcess({
    command: process.execPath,
    args: [...execArgs, args.entry],
    env: args.env,
    logDir: args.logDir,
    logName: logName(args.processName),
  });
  let spawnError: Error | null = null;
  const spawnFailed = new Promise<ProcessExitResult>((resolve) => {
    childProcess.on("error", (error) => {
      // Only a pre-spawn error (no pid) means the child never started; keep listening so later signal errors stay handled.
      if (childProcess.pid === undefined && spawnError === null) {
        spawnError = error;
        resolve({ code: 1, signal: null });
      }
    });
  });
  return {
    childProcess,
    getSpawnError: () => spawnError,
    exit: Promise.race([waitForProcessExit(childProcess), spawnFailed]).then((result) => ({
      processName: args.processName,
      result,
    })),
    terminate: (signal) => stopProcess(childProcess, args.processName, signal),
  };
}

const UNCAUGHT_REPORT_PREFIX = "process-host-daemon-uncaughtException-";
const daemonLog = (logDir: string): string =>
  join(logDir, "host-daemon-stdio.log");

/** The host daemon log's size: taken at a spawn, where that daemon's own output starts. */
export function daemonLogSize(logDir: string): number {
  try {
    return statSync(daemonLog(logDir)).size;
  } catch {
    return 0;
  }
}

/**
 * Notes how a host daemon that was up died, for the server to add to the turns the next one interrupts (#2742): its
 * exit code or signal, uptime, this computer's free and total memory, and the last reason it left. Never throws.
 */
export function noteDaemonExit(args: {
  logDir: string;
  hostId: string;
  pid: number | undefined;
  startedAt: number;
  logOffset: number;
  result: ProcessExitResult;
}): void {
  try {
    const exitedAt = Date.now();
    const exit: HostDaemonExit = {
      hostId: args.hostId,
      exitedAt,
      code: args.result.code,
      signal: args.result.signal,
      reason: daemonExitReason(args),
      uptimeS: Math.max(0, Math.round((exitedAt - args.startedAt) / 1_000)),
      freeMb: Math.round(freemem() / 2 ** 20),
      totalMb: Math.round(totalmem() / 2 ** 20),
    };
    // Never through a symlink someone left at its name.
    const fd = openSync(
      join(args.logDir, HOST_DAEMON_EXIT_FILE),
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_TRUNC |
        (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      writeFileSync(fd, JSON.stringify(exit));
    } finally {
      closeSync(fd);
    }
  } catch {}
}

/**
 * Only what this daemon left itself: an uncaught exception report with its PID, V8's out-of-memory line before its
 * abort, or the reason it logged for shutting down. Null beats another daemon's reason.
 */
function daemonExitReason(args: {
  logDir: string;
  pid: number | undefined;
  startedAt: number;
  logOffset: number;
  result: ProcessExitResult;
}): string | null {
  const { code, signal } = args.result;
  const since = `${UNCAUGHT_REPORT_PREFIX}${new Date(args.startedAt).toISOString().replace(/[:.]/g, "-")}`;
  const reportPid = (name: string): unknown => {
    try {
      return (
        JSON.parse(readFileSync(join(args.logDir, name), "utf8")) as {
          pid?: unknown;
        }
      ).pid;
    } catch {
      return null;
    }
  };
  if (
    code !== null &&
    code !== 0 &&
    readdirSync(args.logDir).some(
      (name) =>
        name.startsWith(UNCAUGHT_REPORT_PREFIX) &&
        name >= since &&
        reportPid(name) === args.pid,
    )
  )
    return "uncaughtException";
  // Only what it appended after it started, or all of it once a rotation emptied the log: never an older daemon's.
  const size = daemonLogSize(args.logDir);
  const own = readProcessLogTail(
    daemonLog(args.logDir),
    Math.min(262_144, size - (size < args.logOffset ? 0 : args.logOffset)),
    Infinity,
  );
  // Node aborts on a heap OOM: SIGABRT, or exit code 134 on Windows.
  if (
    (signal === "SIGABRT" || code === 134) &&
    /^FATAL ERROR:.*JavaScript heap out of memory/mu.test(own)
  )
    return "memory";
  const shutdowns = own.matchAll(
    /\[host-daemon\] Shutting down host daemon.*"reason":"([\w:.-]{1,40})"/gu,
  );
  return [...shutdowns].at(-1)?.[1] ?? null;
}

/** After a failed start: where the logs are, and their last lines. */
export function logStartupFailure(context: AppContext, processName: ManagedProcessName): void {
  const logPath = join(context.logDir, `${logName(processName)}-stdio.log`);
  log(" ", dim(`logs: ${logPath}`));
  const tail = readProcessLogTail(logPath);
  if (tail) {
    log(" ", "Recent service output:");
    process.stdout.write(`${tail}\n`);
  }
}

function awakeTimeout(timeoutMs: number): () => boolean {
  let awakeMs = 0;
  let last = performance.now();
  return () => {
    const now = performance.now();
    const gap = now - last;
    last = now;
    if (gap <= MAX_AWAKE_POLL_GAP_MS) awakeMs += gap;
    return awakeMs > timeoutMs;
  };
}

const healthSchema = z.object({ ok: z.boolean(), launchId: z.string().min(1).optional() }).passthrough();

/** null when nothing healthy answers; {} when something answers without JSON. */
async function getJson(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS) });
  if (!response.ok) return null;
  return response.json().catch(() => ({}));
}

/** True when any healthy server answers at this URL, ours or not. */
export async function isHealthyServerAnswering(url: string): Promise<boolean> {
  try {
    return healthSchema.safeParse(await getJson(url)).data?.ok === true;
  } catch {
    return false;
  }
}

/**
 * Waits for our own server: its /health must echo this launch's ID. Another app already on the
 * port answers too, and is reported instead of being mistaken for ours.
 */
export async function waitForServerHealth(args: {
  url: string;
  expectedLaunchId: string;
  childProcess?: ChildProcess | null;
  getSpawnError?: () => Error | null;
  timeoutMs?: number;
}): Promise<void> {
  const timedOut = awakeTimeout(args.timeoutMs ?? HEALTH_TIMEOUT_MS);
  let foreign = false;
  const fail = (reason: string): Error =>
    new Error(foreign ? `${reason}: another server is already answering at ${args.url}` : reason);
  while (!timedOut()) {
    const spawnError = args.getSpawnError?.();
    if (spawnError) throw spawnError;
    if (args.childProcess && hasProcessExited(args.childProcess)) throw fail("Process exited before becoming healthy");
    try {
      const body = await getJson(args.url);
      if (body !== null) {
        if (healthSchema.safeParse(body).data?.launchId === args.expectedLaunchId) return;
        foreign = true;
      }
    } catch {}
    await delay(HEALTH_POLL_MS);
  }
  throw fail(`Timed out waiting for health at ${args.url}`);
}

const sameServer = (url: string): string => {
  const parsed = new URL(url);
  if (parsed.hostname === "localhost") parsed.hostname = ROOM_LOOPBACK_HOST;
  return parsed.href.replace(/\/$/u, "");
};

const daemonStatusSchema = z.object({ connected: z.boolean(), hostId: z.string().min(1), serverUrl: z.string().min(1) }).passthrough();

/** Waits until the host daemon is connected, as the expected host, to the expected server. */
export async function waitForHostDaemonStatus(args: {
  port: number;
  expectedHostId: string;
  expectedServerUrl: string;
  childProcess?: ChildProcess | null;
  getSpawnError?: () => Error | null;
  timeoutMs?: number;
}): Promise<void> {
  const timedOut = awakeTimeout(args.timeoutMs ?? HEALTH_TIMEOUT_MS);
  const expectedServer = sameServer(args.expectedServerUrl);
  const statusUrl = `http://${ROOM_LOOPBACK_HOST}:${args.port}/status`;
  while (!timedOut()) {
    const spawnError = args.getSpawnError?.();
    if (spawnError) throw spawnError;
    if (args.childProcess && hasProcessExited(args.childProcess)) throw new Error("Host daemon exited before becoming ready");
    try {
      const status = daemonStatusSchema.safeParse(await getJson(statusUrl)).data;
      if (status?.connected && status.hostId === args.expectedHostId && sameServer(status.serverUrl) === expectedServer) return;
    } catch {}
    await delay(HEALTH_POLL_MS);
  }
  throw new Error(`Timed out waiting for host daemon ${args.expectedHostId} to connect to ${expectedServer} at ${statusUrl}`);
}

async function readTrimmed(path: string): Promise<string | null> {
  try {
    const value = (await readFile(path, "utf8")).trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/** The host ID this data folder already has, from host-id or auth.json. */
export async function readSavedHostId(dataDir: string, includeAuth = false): Promise<string | null> {
  const hostId = await readTrimmed(join(dataDir, HOST_ID_FILE));
  if (hostId !== null || !includeAuth) return hostId;
  try {
    return z.object({ hostId: z.string().min(1) }).parse(JSON.parse((await readTrimmed(join(dataDir, HOST_AUTH_FILE))) ?? "")).hostId;
  } catch {
    return null;
  }
}

export async function expectedHostId(dataDir: string, env: NodeJS.ProcessEnv): Promise<string> {
  const hostId = toOptionalString(env.ROOM_HOST_ID) ?? (await readSavedHostId(dataDir, true));
  if (hostId === null) throw new Error("Could not resolve the expected host daemon ID");
  return hostId;
}

/** Asks the server for a one-time enroll key, keeping the host ID this machine already has. `ownDataDir`: the server is ours. */
export async function requestEnrollKey(
  serverUrl: string,
  hostId: string | null,
  ownDataDir?: string,
): Promise<{ enrollKey: string; hostId: string }> {
  const fetchImpl = ownDataDir === undefined ? serverFetch : ownServerFetch(ownDataDir);
  const response = await fetchImpl(`${serverUrl}/internal/hosts/enroll-key`, {
    body: JSON.stringify(hostId === null ? {} : { hostId }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  if (response.status !== 201) {
    const detail = await response.text();
    throw new Error(`Failed to request host enroll key: ${response.status} ${response.statusText}${detail ? ` - ${detail}` : ""}`);
  }
  const key = z.object({ enrollKey: z.string().min(1), hostId: z.string().min(1) }).passthrough().parse(await response.json());
  if (hostId !== null && key.hostId !== hostId) {
    throw new Error(`Enroll key response host ID ${key.hostId} does not match persisted host ID ${hostId}`);
  }
  return key;
}

/** A fresh data folder enrolls its own host daemon with the local server on first start. */
export async function withAutoJoin(dataDir: string, serverUrl: string, env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  if (toOptionalString(env.ROOM_HOST_ENROLL_KEY) !== undefined || existsSync(join(dataDir, HOST_AUTH_FILE))) return env;
  const key = await requestEnrollKey(serverUrl, toOptionalString(env.ROOM_HOST_ID) ?? (await readSavedHostId(dataDir)), dataDir);
  return { ...env, ROOM_HOST_ENROLL_KEY: key.enrollKey, ROOM_HOST_ID: key.hostId };
}

export function forwardTerminationSignals(callback: (signal: NodeJS.Signals) => void): () => void {
  const onInt = (): void => callback("SIGINT");
  const onTerm = (): void => callback("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  return () => {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  };
}
