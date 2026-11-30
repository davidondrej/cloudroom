import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { HOST_ARTIFACT_MAX_BYTES } from "@cloudroom/host-daemon-contract";
import type { HostDaemonLogger } from "./logger.js";
import { ServerResponseError } from "./server-client.js";
import { sha256Hex } from "./sha256-hex.js";

const DIGEST_PATTERN = /^[a-f0-9]{64}$/u;
const TRANSIENT_ARTIFACT_FETCH_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPROTO",
  "ERR_SOCKET_CLOSED",
  "ERR_STREAM_PREMATURE_CLOSE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_DESTROYED",
  "UND_ERR_ABORTED",
]);

const retryableArtifactFetchErrors = new WeakSet<object>();

function hasTransientFetchErrorCode(error: unknown): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 4 && typeof current === "object" && current !== null;
    depth += 1
  ) {
    const code = Reflect.get(current, "code");
    if (
      typeof code === "string" &&
      TRANSIENT_ARTIFACT_FETCH_ERROR_CODES.has(code)
    ) {
      return true;
    }
    current = Reflect.get(current, "cause");
  }
  return false;
}

function isTransientArtifactFetchError(error: unknown): boolean {
  if (error instanceof ServerResponseError) {
    return error.status === 429 || error.status >= 500;
  }
  if (typeof error === "object" && error !== null) {
    const status = Reflect.get(error, "status");
    if (typeof status === "number") {
      return status === 429 || status >= 500;
    }
  }
  if (error instanceof TypeError) {
    // A malformed response (e.g. `Content-Length: invalid`) is a mismatch, not a network blip.
    if (
      error.cause instanceof Error &&
      error.cause.name === "HTTPParserError"
    ) {
      return false;
    }
    return error.message === "fetch failed" || error.message === "terminated";
  }
  if (error instanceof Error && error.name === "TimeoutError") {
    return true;
  }
  return hasTransientFetchErrorCode(error);
}

export function isRetryableArtifactFetchError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    retryableArtifactFetchErrors.has(error)
  );
}

type FetchNodeArtifact = (args: {
  digest: string;
  byteLength: number;
}) => Promise<Uint8Array>;

interface EnsureCachedNodeArtifactArgs {
  cacheDir: string;
  digest: string;
  byteLength: number;
  fileName: string;
  legacyFileNames?: readonly string[];
  fetchArtifact: FetchNodeArtifact;
  logger: Pick<HostDaemonLogger, "debug" | "warn">;
}

const pendingPulls = new Map<string, Promise<string>>();

function describeMismatch(
  digest: string,
  byteLength: number,
  bytes: Uint8Array,
): string | null {
  if (bytes.byteLength !== byteLength) {
    return `expected ${byteLength} bytes, received ${bytes.byteLength}`;
  }
  const actual = sha256Hex(bytes);
  if (actual !== digest) {
    return `expected sha256 ${digest}, received ${actual}`;
  }
  return null;
}

export async function ensureCachedNodeArtifact(
  args: EnsureCachedNodeArtifactArgs,
): Promise<string> {
  if (!DIGEST_PATTERN.test(args.digest)) {
    throw new Error(`Invalid artifact digest: "${args.digest}"`);
  }
  if (args.byteLength > HOST_ARTIFACT_MAX_BYTES) {
    throw new Error(
      `Artifact is too large: ${args.byteLength} bytes exceeds the ${HOST_ARTIFACT_MAX_BYTES}-byte limit`,
    );
  }
  const key = `${args.cacheDir}\0${args.digest}`;
  const pending = pendingPulls.get(key);
  if (pending !== undefined) {
    return pending;
  }
  const pull = ensureCachedNodeArtifactUnlocked(args).finally(() => {
    pendingPulls.delete(key);
  });
  pendingPulls.set(key, pull);
  return pull;
}

async function ensureCachedNodeArtifactUnlocked(
  args: EnsureCachedNodeArtifactArgs,
): Promise<string> {
  const directory = join(args.cacheDir, args.digest);
  const artifactPath = join(directory, args.fileName);
  if (await isVerifiedCachedArtifact(artifactPath, args)) {
    args.logger.debug(
      { cacheDir: args.cacheDir, digest: args.digest },
      "Using cached host artifact",
    );
    await removeLegacyArtifactFiles(directory, args);
    await touchDirectory(directory);
    await pruneStaleDigests(args);
    return artifactPath;
  }

  const migratedLegacyPath = await migrateLegacyArtifact(
    directory,
    artifactPath,
    args,
  );
  if (migratedLegacyPath) {
    await touchDirectory(directory);
    await pruneStaleDigests(args);
    return artifactPath;
  }

  args.logger.debug(
    { cacheDir: args.cacheDir, digest: args.digest },
    "Downloading host artifact",
  );
  await mkdir(directory, { recursive: true });
  let lastMismatch = "unknown mismatch";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let bytes: Uint8Array;
    try {
      bytes = await args.fetchArtifact({
        digest: args.digest,
        byteLength: args.byteLength,
      });
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        isTransientArtifactFetchError(error)
      ) {
        retryableArtifactFetchErrors.add(error);
      }
      throw error;
    }
    const mismatch = describeMismatch(args.digest, args.byteLength, bytes);
    if (mismatch !== null) {
      lastMismatch = mismatch;
      continue;
    }
    const staged = join(directory, `.staged-${randomUUID()}.tmp`);
    try {
      await writeFile(staged, bytes, { mode: 0o600 });
      await rename(staged, artifactPath);
    } catch (error) {
      await rm(staged, { force: true });
      throw error;
    }
    await removeLegacyArtifactFiles(directory, args);
    await pruneStaleDigests(args);
    return artifactPath;
  }
  throw new Error(
    `Host artifact download failed verification after retry: ${lastMismatch}`,
  );
}

async function migrateLegacyArtifact(
  directory: string,
  artifactPath: string,
  args: EnsureCachedNodeArtifactArgs,
): Promise<boolean> {
  for (const legacyFileName of args.legacyFileNames ?? []) {
    if (legacyFileName === args.fileName) continue;
    const legacyPath = join(directory, legacyFileName);
    if (!(await isVerifiedCachedArtifact(legacyPath, args))) continue;

    await rename(legacyPath, artifactPath);
    args.logger.debug(
      {
        cacheDir: args.cacheDir,
        digest: args.digest,
        legacyFileName,
        fileName: args.fileName,
      },
      "Migrated cached host artifact",
    );
    await removeLegacyArtifactFiles(directory, args);
    return true;
  }
  return false;
}

async function removeLegacyArtifactFiles(
  directory: string,
  args: EnsureCachedNodeArtifactArgs,
): Promise<void> {
  const legacyPaths = (args.legacyFileNames ?? [])
    .filter((fileName) => fileName !== args.fileName)
    .map((fileName) => join(directory, fileName));
  const results = await Promise.allSettled(
    legacyPaths.map((path) => rm(path, { force: true })),
  );
  results.forEach((result, index) => {
    if (result.status === "fulfilled") return;
    args.logger.warn(
      { path: legacyPaths[index], err: result.reason },
      "Failed to remove legacy host artifact",
    );
  });
}

async function isVerifiedCachedArtifact(
  artifactPath: string,
  args: EnsureCachedNodeArtifactArgs,
): Promise<boolean> {
  let bytes: Buffer;
  try {
    bytes = await readFile(artifactPath);
  } catch {
    return false;
  }
  if (
    bytes.byteLength === args.byteLength &&
    sha256Hex(bytes) === args.digest
  ) {
    return true;
  }
  await rm(artifactPath, { force: true });
  return false;
}

async function touchDirectory(directory: string): Promise<void> {
  const now = new Date();
  await utimes(directory, now, now).catch(() => undefined);
}

async function pruneStaleDigests(
  args: EnsureCachedNodeArtifactArgs,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(args.cacheDir, { withFileTypes: true });
  } catch (error) {
    args.logger.warn(
      { cacheDir: args.cacheDir, err: error },
      "Failed to inspect host artifact cache",
    );
    return;
  }
  const stale = entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        entry.name !== args.digest &&
        DIGEST_PATTERN.test(entry.name),
    )
    .map((entry) => join(args.cacheDir, entry.name));
  const results = await Promise.allSettled(
    stale.map((directory) => rm(directory, { recursive: true, force: true })),
  );
  results.forEach((result, index) => {
    if (result.status === "fulfilled") return;
    args.logger.warn(
      { directory: stale[index], err: result.reason },
      "Failed to prune stale host artifact",
    );
  });
}
