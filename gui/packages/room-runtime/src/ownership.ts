// One owner per data folder: an exclusive lock and an atomic runtime record, verified
// by process identity and the server's launch id before a second start or a stop acts.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { roomAppRuntimeVerifyTokens } from "@cloudroom/config/app-runtime-file";
import {
  createNodeVerifiedProcessOps,
  stopVerifiedProcess,
  verifyRecordedProcess,
  type VerifiedProcessOps,
} from "@cloudroom/config/verified-process-stop";
import { z } from "zod";

export const RUNTIME_RECORD_FILE_NAME = "room-runtime.json";
export const RUNTIME_LOCK_FILE_NAME = "room-runtime.lock";
export const LEGACY_RUNTIME_RECORD_FILE_NAME = "bb-app-runtime.json";

// A process that is alive but has not answered health yet may still be starting.
// The launcher's own health timeout is 180 s, so a fresh record wins over a failed probe.
const STARTUP_GRACE_MS = 180_000;
// A lock file written but not yet filled (or filled partially) is not stale until
// the writer has had time to finish.
const CORRUPT_LOCK_GRACE_MS = 10_000;
const HEALTH_TIMEOUT_MS = 1_000;
const STOP_TIMEOUT_MS = 10_000;
const KILL_TIMEOUT_MS = 5_000;

const runtimeChannelSchema = z.enum(["stable", "nightly"]);
export type RuntimeChannel = z.infer<typeof runtimeChannelSchema>;

const runtimeRecordSchema = z
  .object({
    callerAuthMode: z.enum(["local", "required"]).optional(),
    channel: runtimeChannelSchema.optional(),
    daemonPort: z.number().int().min(1).max(65_535).optional(),
    entryPath: z.string().min(1),
    launchId: z.string().min(1).optional(),
    pid: z.number().int().positive(),
    serverPort: z.number().int().min(1).max(65_535).optional(),
    serverUrl: z.string().min(1),
    startedAt: z.string().min(1),
    surface: z.string().min(1).optional(),
    updatedAt: z.string().min(1).optional(),
    version: z.string().min(1),
  })
  .passthrough();

export type RoomRuntimeRecord = z.infer<typeof runtimeRecordSchema>;

const healthSchema = z
  .object({ launchId: z.string().min(1).optional(), ok: z.boolean() })
  .passthrough();

export type RuntimeHealthProbe =
  | { kind: "cloudroom"; launchId: string }
  | { kind: "unhealthy" }
  | { kind: "unreachable" };

export type ServerPortProbe =
  | { kind: "free" }
  | { kind: "cloudroom"; launchId: string }
  | { kind: "other" };

export type AcquireRoomRuntimeOwnershipResult =
  | {
      kind: "blocked";
      lockPath: string;
      owner: RoomRuntimeRecord | null;
      reason: "corrupt" | "live";
      recordPath: string;
    }
  | { kind: "acquired"; ownership: RoomRuntimeOwnership };

export type StopRoomRuntimeResult =
  | { kind: "not-running"; recordPath: string }
  | {
      command: string | null;
      kind: "unverified";
      pid: number;
      reason: "command" | "start-time";
      recordPath: string;
    }
  | { kind: "still-running"; pid: number; recordPath: string }
  | { kind: "stopped"; pid: number; recordPath: string; usedKill: boolean }
  | { kind: "unreadable"; recordPath: string };

export type LiveRoomRuntimeResult =
  | {
      kind: "running";
      launchId: string;
      record: RoomRuntimeRecord;
      url: string;
    }
  | { kind: "not-running"; recordPath: string }
  | {
      kind: "stale";
      pid: number;
      recordPath: string;
      reason: "process" | "server";
    }
  | { kind: "unreadable"; recordPath: string };

/** `status` keeps the record too, so stale instances stay diagnosable. */
export type RoomRuntimeStatus =
  | {
      kind: "running";
      launchId: string;
      record: RoomRuntimeRecord;
      recordPath: string;
      url: string;
    }
  | {
      kind: "stale";
      pid: number;
      reason: "process" | "server";
      record: RoomRuntimeRecord;
      recordPath: string;
    }
  | { kind: "stopped"; recordPath: string }
  | { kind: "unreadable"; recordPath: string };

interface RuntimeRecordFileResult {
  kind: "none" | "corrupt" | "valid";
  path: string;
  record?: RoomRuntimeRecord;
}

interface RuntimeRecordSource {
  kind: "none" | "corrupt" | "valid";
  path: string;
  record?: RoomRuntimeRecord;
}

interface InspectOwnerArgs {
  now: number;
  processOps: VerifiedProcessOps;
  probeHealth: (serverUrl: string) => Promise<RuntimeHealthProbe>;
  startupGraceMs: number;
}

interface AcquireRoomRuntimeOwnershipArgs {
  dataDir: string;
  now?: number;
  probeHealth?: (serverUrl: string) => Promise<RuntimeHealthProbe>;
  processOps?: VerifiedProcessOps;
  record: RoomRuntimeRecord;
  startupGraceMs?: number;
}

interface StopRoomRuntimeArgs {
  dataDir: string;
  killTimeoutMs?: number;
  processOps?: VerifiedProcessOps;
  timeoutMs?: number;
}

interface RefreshRoomRuntimeOwnershipArgs {
  launchId: string;
}

export interface RoomRuntimeOwnership {
  readonly lockPath: string;
  readonly recordPath: string;
  current(): RoomRuntimeRecord;
  refresh(args: RefreshRoomRuntimeOwnershipArgs): Promise<RoomRuntimeRecord>;
  release(): Promise<boolean>;
  /** Marks the record fresh while a supervised server is between launches. */
  touch(): Promise<RoomRuntimeRecord>;
}

export function formatRuntimeRecordPath(dataDir: string): string {
  return join(dataDir, RUNTIME_RECORD_FILE_NAME);
}

export function formatRuntimeLockPath(dataDir: string): string {
  return join(dataDir, RUNTIME_LOCK_FILE_NAME);
}

export function channelFromVersion(version: string): RuntimeChannel {
  return version.includes("-nightly.") ? "nightly" : "stable";
}

export function formatStopCommand(channel: RuntimeChannel = "stable"): string {
  return channel === "nightly"
    ? "npx cloudroom-npx@nightly stop"
    : "npx cloudroom-npx stop";
}

async function prepareDataDir(dataDir: string): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  const info = await stat(dataDir);
  if (info.uid !== process.getuid?.()) {
    throw new Error(`${dataDir} must be owned by this account`);
  }
  if ((info.mode & 0o077) !== 0) await chmod(dataDir, 0o700);
}

function parseRuntimeRecord(raw: string): RoomRuntimeRecord | null {
  try {
    const parsed = runtimeRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function readRuntimeRecordFile(
  path: string,
): Promise<RuntimeRecordFileResult> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { kind: "none", path };
    return { kind: "corrupt", path };
  }
  const record = parseRuntimeRecord(raw);
  return record === null
    ? { kind: "corrupt", path }
    : { kind: "valid", path, record };
}

async function readRuntimeRecordSource(
  dataDir: string,
): Promise<RuntimeRecordSource> {
  const corruptPaths: string[] = [];
  for (const path of [
    formatRuntimeRecordPath(dataDir),
    join(dataDir, LEGACY_RUNTIME_RECORD_FILE_NAME),
  ]) {
    const result = await readRuntimeRecordFile(path);
    if (result.kind === "valid") {
      return { kind: "valid", path, record: result.record };
    }
    if (result.kind === "corrupt") corruptPaths.push(path);
  }
  return corruptPaths.length > 0
    ? {
        kind: "corrupt",
        path: corruptPaths[0] ?? formatRuntimeRecordPath(dataDir),
      }
    : { kind: "none", path: formatRuntimeRecordPath(dataDir) };
}

export async function readRoomRuntimeRecord(
  dataDir: string,
): Promise<RoomRuntimeRecord | null> {
  const source = await readRuntimeRecordSource(dataDir);
  return source.kind === "valid" ? (source.record ?? null) : null;
}

/**
 * The record is only useful when its process still looks like Cloudroom and its server answers
 * with the recorded launch id. This is the read-only counterpart of `stop`: no files change.
 */
export async function readLiveRoomRuntime(args: {
  dataDir: string;
  probeHealth?: (serverUrl: string) => Promise<RuntimeHealthProbe>;
  processOps?: VerifiedProcessOps;
}): Promise<LiveRoomRuntimeResult> {
  const source = await readRuntimeRecordSource(args.dataDir);
  if (source.kind === "none") {
    return { kind: "not-running", recordPath: source.path };
  }
  if (source.kind === "corrupt" || source.record === undefined) {
    return { kind: "unreadable", recordPath: source.path };
  }
  const record = source.record;
  const identity = await verifyRecordedProcess({
    pid: record.pid,
    processOps: args.processOps,
    startedAt: record.startedAt,
    verifyTokens: roomAppRuntimeVerifyTokens(record.entryPath),
  });
  if (identity.kind === "not-running") {
    return { kind: "not-running", recordPath: source.path };
  }
  if (identity.kind === "unverified") {
    return {
      kind: "stale",
      pid: record.pid,
      reason: "process",
      recordPath: source.path,
    };
  }

  const health = await (args.probeHealth ?? probeRuntimeHealth)(
    record.serverUrl,
  );
  if (health.kind !== "cloudroom") {
    return {
      kind: "stale",
      pid: record.pid,
      reason: "server",
      recordPath: source.path,
    };
  }
  // Older records have no launch id to compare; the live server's id is the best identity available.
  if (record.launchId !== undefined && health.launchId !== record.launchId) {
    return {
      kind: "stale",
      pid: record.pid,
      reason: "server",
      recordPath: source.path,
    };
  }
  return {
    kind: "running",
    launchId: health.launchId,
    record,
    url: record.serverUrl,
  };
}

/**
 * Read-only runtime status. A record with no live process is `stale` (kept for
 * diagnosis), no record is `stopped`, and a corrupt record is `unreadable`.
 */
export async function readRoomRuntimeStatus(args: {
  dataDir: string;
  probeHealth?: (serverUrl: string) => Promise<RuntimeHealthProbe>;
  processOps?: VerifiedProcessOps;
}): Promise<RoomRuntimeStatus> {
  const source = await readRuntimeRecordSource(args.dataDir);
  if (source.kind === "none") {
    return { kind: "stopped", recordPath: source.path };
  }
  if (source.kind === "corrupt" || source.record === undefined) {
    return { kind: "unreadable", recordPath: source.path };
  }
  const record = source.record;
  const live = await readLiveRoomRuntime(args);
  switch (live.kind) {
    case "running":
      return {
        kind: "running",
        launchId: live.launchId,
        record,
        recordPath: source.path,
        url: live.url,
      };
    case "stale":
      return {
        kind: "stale",
        pid: live.pid,
        reason: live.reason,
        record,
        recordPath: source.path,
      };
    case "not-running":
      return {
        kind: "stale",
        pid: record.pid,
        reason: "process",
        record,
        recordPath: source.path,
      };
    case "unreadable":
      return { kind: "unreadable", recordPath: source.path };
  }
}

export async function probeRuntimeHealth(
  serverUrl: string,
  timeoutMs = HEALTH_TIMEOUT_MS,
): Promise<RuntimeHealthProbe> {
  let target: URL;
  try {
    target = new URL("/health", serverUrl);
  } catch {
    return { kind: "unreachable" };
  }
  try {
    const response = await fetch(target, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body: unknown = await response.json().catch(() => null);
    const health = healthSchema.safeParse(body).data;
    if (response.ok && health?.ok === true && health.launchId !== undefined) {
      return { kind: "cloudroom", launchId: health.launchId };
    }
    return { kind: "unhealthy" };
  } catch {
    return { kind: "unreachable" };
  }
}

async function portAnswers(
  serverUrl: string,
  timeoutMs: number,
): Promise<boolean> {
  let target: URL;
  try {
    target = new URL(serverUrl);
  } catch {
    return false;
  }
  const host = target.hostname.replace(/^\[(.*)\]$/u, "$1");
  const port = Number(
    target.port || (target.protocol === "https:" ? "443" : "80"),
  );
  return new Promise<boolean>((resolvePromise) => {
    const socket = createConnection({ host, port });
    let settled = false;
    const finish = (answers: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolvePromise(answers);
    };
    socket.setTimeout(timeoutMs, () => finish(true));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/** Distinguishes a free port, another Cloudroom (launch id), and an unrelated listener. */
export async function probeServerPort(
  serverUrl: string,
  timeoutMs = HEALTH_TIMEOUT_MS,
): Promise<ServerPortProbe> {
  const health = await probeRuntimeHealth(serverUrl, timeoutMs);
  if (health.kind === "cloudroom") return health;
  if (health.kind === "unhealthy") return { kind: "other" };
  return (await portAnswers(serverUrl, timeoutMs))
    ? { kind: "other" }
    : { kind: "free" };
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(tempPath, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tempPath, path);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

async function createExclusiveJson(
  path: string,
  value: unknown,
): Promise<"created" | "exists"> {
  let handle;
  try {
    handle = await open(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return "exists";
    throw error;
  }
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(path, { force: true });
    throw error;
  }
  await handle.close();
  return "created";
}

function sameOwner(left: RoomRuntimeRecord, right: RoomRuntimeRecord): boolean {
  return left.pid === right.pid && left.startedAt === right.startedAt;
}

function latestTimestamp(record: RoomRuntimeRecord): number {
  const started = Date.parse(record.startedAt);
  const updated =
    record.updatedAt === undefined ? Number.NaN : Date.parse(record.updatedAt);
  if (Number.isNaN(updated)) return started;
  if (Number.isNaN(started)) return updated;
  return Math.max(started, updated);
}

function isFresh(
  record: RoomRuntimeRecord,
  now: number,
  graceMs: number,
): boolean {
  const latest = latestTimestamp(record);
  return !Number.isNaN(latest) && now - latest < graceMs;
}

async function isRecordLive(
  record: RoomRuntimeRecord,
  args: InspectOwnerArgs,
): Promise<boolean> {
  const identity = await verifyRecordedProcess({
    pid: record.pid,
    processOps: args.processOps,
    startedAt: record.startedAt,
    verifyTokens: roomAppRuntimeVerifyTokens(record.entryPath),
  });
  if (identity.kind !== "verified") return false;
  // Older records have no launch id to compare. A verified process is still the owner.
  if (record.launchId === undefined) return true;

  const health = await args.probeHealth(record.serverUrl);
  if (health.kind === "cloudroom" && health.launchId === record.launchId) {
    return true;
  }
  // Starting or just restarting: the process is ours, but health is not up yet.
  return isFresh(record, args.now, args.startupGraceMs);
}

function blockedResult(args: {
  dataDir: string;
  owner: RoomRuntimeRecord | null;
  reason: "corrupt" | "live";
  recordPath?: string;
}): AcquireRoomRuntimeOwnershipResult {
  return {
    kind: "blocked",
    lockPath: formatRuntimeLockPath(args.dataDir),
    owner: args.owner,
    reason: args.reason,
    recordPath: args.recordPath ?? formatRuntimeRecordPath(args.dataDir),
  };
}

async function removeRuntimeRecordFiles(dataDir: string): Promise<void> {
  await rm(formatRuntimeRecordPath(dataDir), { force: true });
  await rm(join(dataDir, LEGACY_RUNTIME_RECORD_FILE_NAME), { force: true });
}

function createOwnership(args: {
  dataDir: string;
  record: RoomRuntimeRecord;
}): RoomRuntimeOwnership {
  let current = { ...args.record };
  const lockPath = formatRuntimeLockPath(args.dataDir);
  const recordPath = formatRuntimeRecordPath(args.dataDir);
  const assertStillOwner = async (): Promise<void> => {
    const lock = await readRuntimeRecordFile(lockPath);
    if (
      lock.kind !== "valid" ||
      lock.record === undefined ||
      !sameOwner(lock.record, current)
    ) {
      throw new Error(`Cloudroom lost ownership of ${lockPath}`);
    }
  };
  const writeCurrent = async (): Promise<RoomRuntimeRecord> => {
    await writeJsonAtomic(recordPath, current);
    await writeJsonAtomic(lockPath, current);
    return current;
  };
  return {
    lockPath,
    recordPath,
    current: () => current,
    async refresh({ launchId }) {
      await assertStillOwner();
      current = {
        ...current,
        launchId,
        updatedAt: new Date().toISOString(),
      };
      return await writeCurrent();
    },
    async touch() {
      await assertStillOwner();
      current = { ...current, updatedAt: new Date().toISOString() };
      return await writeCurrent();
    },
    async release() {
      let removed = false;
      const lock = await readRuntimeRecordFile(lockPath);
      if (
        lock.kind === "valid" &&
        lock.record !== undefined &&
        sameOwner(lock.record, current)
      ) {
        await rm(lockPath, { force: true });
        removed = true;
      }
      const record = await readRuntimeRecordFile(recordPath);
      if (
        record.kind === "valid" &&
        record.record !== undefined &&
        sameOwner(record.record, current)
      ) {
        await rm(recordPath, { force: true });
        removed = true;
      }
      return removed;
    },
  };
}

export async function acquireRoomRuntimeOwnership(
  args: AcquireRoomRuntimeOwnershipArgs,
): Promise<AcquireRoomRuntimeOwnershipResult> {
  const processOps = args.processOps ?? createNodeVerifiedProcessOps();
  const probeHealth =
    args.probeHealth ?? ((serverUrl: string) => probeRuntimeHealth(serverUrl));
  const now = args.now ?? Date.now();
  const inspectArgs: InspectOwnerArgs = {
    now,
    probeHealth,
    processOps,
    startupGraceMs: args.startupGraceMs ?? STARTUP_GRACE_MS,
  };
  const lockPath = formatRuntimeLockPath(args.dataDir);
  await prepareDataDir(args.dataDir);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const created = await createExclusiveJson(lockPath, args.record);
    if (created === "created") {
      const existing = await readRuntimeRecordSource(args.dataDir);
      if (
        existing.kind === "valid" &&
        existing.record !== undefined &&
        (await isRecordLive(existing.record, inspectArgs))
      ) {
        await rm(lockPath, { force: true });
        return blockedResult({
          dataDir: args.dataDir,
          owner: existing.record,
          reason: "live",
          recordPath: existing.path,
        });
      }
      await removeRuntimeRecordFiles(args.dataDir);
      await writeJsonAtomic(formatRuntimeRecordPath(args.dataDir), args.record);
      return {
        kind: "acquired",
        ownership: createOwnership({
          dataDir: args.dataDir,
          record: args.record,
        }),
      };
    }

    const runtimeFile = await readRuntimeRecordSource(args.dataDir);
    if (
      runtimeFile.kind === "valid" &&
      runtimeFile.record !== undefined &&
      (await isRecordLive(runtimeFile.record, inspectArgs))
    ) {
      return blockedResult({
        dataDir: args.dataDir,
        owner: runtimeFile.record,
        reason: "live",
        recordPath: runtimeFile.path,
      });
    }

    const lock = await readRuntimeRecordFile(lockPath);
    if (lock.kind === "valid" && lock.record !== undefined) {
      if (await isRecordLive(lock.record, inspectArgs)) {
        return blockedResult({
          dataDir: args.dataDir,
          owner: lock.record,
          reason: "live",
          recordPath: lock.path,
        });
      }
      await rm(lockPath, { force: true });
      await removeRuntimeRecordFiles(args.dataDir);
      continue;
    }

    if (lock.kind === "corrupt") {
      const info = await stat(lockPath).catch(() => null);
      const age = info === null ? Number.POSITIVE_INFINITY : now - info.mtimeMs;
      if (age < CORRUPT_LOCK_GRACE_MS) {
        return blockedResult({
          dataDir: args.dataDir,
          owner: null,
          reason: "corrupt",
        });
      }
      await rm(lockPath, { force: true });
      await removeRuntimeRecordFiles(args.dataDir);
      continue;
    }

    // The lock disappeared between our create attempt and read: try again.
  }

  return blockedResult({
    dataDir: args.dataDir,
    owner: null,
    reason: "corrupt",
  });
}

export function formatOwnershipBlockedError(
  result: Extract<AcquireRoomRuntimeOwnershipResult, { kind: "blocked" }>,
  options: { channel?: RuntimeChannel } = {},
): string {
  const owner = result.owner;
  const title =
    result.reason === "corrupt"
      ? "Another Cloudroom is starting on this data directory"
      : "Another Cloudroom already runs on this data directory";
  const lines = [title, `  record: ${result.recordPath}`];
  if (owner !== null) {
    lines.push(`  pid: ${owner.pid}`, `  url: ${owner.serverUrl}`);
    if (owner.channel !== undefined) lines.push(`  channel: ${owner.channel}`);
  }
  lines.push(
    `Run '${formatStopCommand(owner?.channel ?? options.channel ?? "stable")}' to stop it.`,
  );
  if (owner !== null) {
    lines.push(
      `Cloudroom already serves ${owner.serverUrl} from this data directory.`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function formatPortInUseError(args: {
  probe: ServerPortProbe;
  serverUrl: string;
}): string {
  let port = "";
  try {
    port = new URL(args.serverUrl).port;
  } catch {}
  if (args.probe.kind === "cloudroom") {
    return [
      `Another Cloudroom is already serving ${args.serverUrl} (launch ${args.probe.launchId}).`,
      "Cloudroom did not start in this data folder.",
      "Stop that instance or set BB_SERVER_PORT to a free port.",
    ].join("\n");
  }
  return [
    `Port ${port === "" ? args.serverUrl : port} is already in use by another process, not Cloudroom (${args.serverUrl}).`,
    "Cloudroom did not start.",
    "Stop that process or set BB_SERVER_PORT to a free port.",
  ].join("\n");
}

async function readStopSource(dataDir: string): Promise<RuntimeRecordSource> {
  const source = await readRuntimeRecordSource(dataDir);
  if (source.kind === "valid") return source;
  const lock = await readRuntimeRecordFile(formatRuntimeLockPath(dataDir));
  if (lock.kind === "valid" && lock.record !== undefined) {
    return {
      kind: "valid",
      path: lock.path,
      record: lock.record,
    };
  }
  return source;
}

async function clearRecordFileIfOwner(
  path: string,
  owner: RoomRuntimeRecord,
): Promise<void> {
  const result = await readRuntimeRecordFile(path);
  if (
    result.kind === "valid" &&
    result.record !== undefined &&
    sameOwner(result.record, owner)
  ) {
    await rm(path, { force: true });
  }
}

async function clearOwnedRuntimeFiles(
  dataDir: string,
  owner: RoomRuntimeRecord,
): Promise<void> {
  await clearRecordFileIfOwner(formatRuntimeRecordPath(dataDir), owner);
  await clearRecordFileIfOwner(
    join(dataDir, LEGACY_RUNTIME_RECORD_FILE_NAME),
    owner,
  );
  await clearRecordFileIfOwner(formatRuntimeLockPath(dataDir), owner);
}

export async function stopRoomRuntime(
  args: StopRoomRuntimeArgs,
): Promise<StopRoomRuntimeResult> {
  const source = await readStopSource(args.dataDir);
  if (source.kind === "none") {
    return {
      kind: "not-running",
      recordPath: formatRuntimeRecordPath(args.dataDir),
    };
  }
  const recordPath = source.path;
  if (source.kind === "corrupt" || source.record === undefined) {
    return { kind: "unreadable", recordPath };
  }

  const record = source.record;
  const result = await stopVerifiedProcess({
    killTimeoutMs: args.killTimeoutMs ?? KILL_TIMEOUT_MS,
    pid: record.pid,
    processOps: args.processOps,
    signal: "SIGTERM",
    startedAt: record.startedAt,
    timeoutMs: args.timeoutMs ?? STOP_TIMEOUT_MS,
    verifyTokens: roomAppRuntimeVerifyTokens(record.entryPath),
  });

  if (result.kind === "not-running") {
    await clearOwnedRuntimeFiles(args.dataDir, record);
    return { kind: "not-running", recordPath };
  }
  if (result.kind === "unverified") {
    return {
      command: result.command,
      kind: "unverified",
      pid: record.pid,
      reason: result.reason,
      recordPath,
    };
  }
  if (result.kind === "still-running") {
    return { kind: "still-running", pid: record.pid, recordPath };
  }

  await clearOwnedRuntimeFiles(args.dataDir, record);
  return {
    kind: "stopped",
    pid: record.pid,
    recordPath,
    usedKill: result.usedKill,
  };
}

export function formatStopResult(result: StopRoomRuntimeResult): {
  exitCode: number;
  message: string;
} {
  switch (result.kind) {
    case "not-running":
      return {
        exitCode: 1,
        message: `Cloudroom is not running for this data directory.\n  record: ${result.recordPath}\n`,
      };
    case "stopped":
      return {
        exitCode: 0,
        message: `Cloudroom stopped (pid ${result.pid}${result.usedKill ? ", forced" : ""}).\n`,
      };
    case "unverified":
      return {
        exitCode: 1,
        message: [
          `Cloudroom did not stop: process ${result.pid} does not look like the recorded Cloudroom (${result.reason}).`,
          "No process was signalled.",
          `  record: ${result.recordPath}`,
          result.command === null ? "" : `  command: ${result.command}`,
        ]
          .filter((line) => line !== "")
          .join("\n")
          .concat("\n"),
      };
    case "still-running":
      return {
        exitCode: 1,
        message: `Cloudroom is still running (pid ${result.pid}) after SIGKILL.\n  record: ${result.recordPath}\n`,
      };
    case "unreadable":
      return {
        exitCode: 1,
        message: `Cloudroom runtime record is unreadable; no process was stopped.\n  record: ${result.recordPath}\n`,
      };
  }
}
