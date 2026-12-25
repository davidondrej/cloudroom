import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { HOST_ARTIFACT_MAX_BYTES } from "@cloudroom/host-daemon-contract";
import type { HostDaemonLogger } from "./logger.js";
import { safeRemoveInsideRoot } from "./safe-fs-remove.js";
import { ServerResponseError } from "./server-client.js";
import { sha256Hex } from "./sha256-hex.js";

const DIGEST_PATTERN = /^[a-f0-9]{64}$/u;
const DOWNLOAD_ATTEMPT_LIMIT = 2;
const MAX_CAUSE_HOPS = 4;

const RETRYABLE_SOCKET_CODES = new Set<string>([
  "EAI_AGAIN",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "EPROTO",
  "ERR_SOCKET_CLOSED",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ETIMEDOUT",
  "UND_ERR_ABORTED",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_DESTROYED",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const retryableTaggedErrors = new WeakSet<object>();
const activeArtifactFetches = new Map<string, Promise<string>>();

export interface EnsureCachedNodeArtifactArgs {
  readonly byteLength: number;
  readonly cacheDir: string;
  readonly digest: string;
  readonly fetchArtifact: (request: {
    byteLength: number;
    digest: string;
  }) => Promise<Uint8Array>;
  readonly fileName: string;
  readonly legacyFileNames?: readonly string[];
  readonly logger: Pick<HostDaemonLogger, "debug" | "warn">;
}

export function isRetryableArtifactFetchError(thrown: unknown): boolean {
  return (
    typeof thrown === "object" &&
    thrown !== null &&
    retryableTaggedErrors.has(thrown)
  );
}

function isTransientNetworkError(caught: unknown): boolean {
  if (caught instanceof ServerResponseError) {
    return caught.status === 429 || caught.status >= 500;
  }
  if (typeof caught === "object" && caught !== null) {
    const status = Reflect.get(caught, "status");
    if (typeof status === "number") return status === 429 || status >= 500;
  }
  if (caught instanceof TypeError) {
    const parserErr =
      caught.cause instanceof Error && caught.cause.name === "HTTPParserError";
    return (
      !parserErr &&
      (caught.message === "fetch failed" || caught.message === "terminated")
    );
  }
  if (caught instanceof Error && caught.name === "TimeoutError") return true;

  let current: unknown = caught;
  for (let hop = 0; hop < MAX_CAUSE_HOPS; hop += 1) {
    if (typeof current !== "object" || current === null) return false;
    const code = Reflect.get(current, "code");
    if (typeof code === "string" && RETRYABLE_SOCKET_CODES.has(code)) {
      return true;
    }
    current = Reflect.get(current, "cause");
  }
  return false;
}

class CachedArtifactEntry {
  private readonly digestDir: string;
  private readonly targetPath: string;

  constructor(private readonly args: EnsureCachedNodeArtifactArgs) {
    this.digestDir = path.join(args.cacheDir, args.digest);
    this.targetPath = path.join(this.digestDir, args.fileName);
  }

  async ensure(): Promise<string> {
    if (await this.isValidOnDisk(this.targetPath)) {
      this.args.logger.debug(
        { cacheDir: this.args.cacheDir, digest: this.args.digest },
        "Using cached host artifact",
      );
      await this.removeLegacyVariants();
      await this.touchAndPrune();
      return this.targetPath;
    }

    if (await this.migrateLegacyVariant()) {
      await this.touchAndPrune();
      return this.targetPath;
    }

    return this.downloadAndCommit();
  }

  private checkBytes(bytes: Uint8Array): string | null {
    if (bytes.byteLength !== this.args.byteLength) {
      return `expected ${this.args.byteLength} bytes, received ${bytes.byteLength}`;
    }
    const digest = sha256Hex(bytes);
    return digest === this.args.digest
      ? null
      : `expected sha256 ${this.args.digest}, received ${digest}`;
  }

  private async isValidOnDisk(filePath: string): Promise<boolean> {
    const raw = await fs.readFile(filePath).catch(() => null);
    if (raw === null) return false;
    if (this.checkBytes(raw) === null) return true;
    await fs.rm(filePath, { force: true });
    return false;
  }

  private async migrateLegacyVariant(): Promise<boolean> {
    for (const legacyFileName of this.args.legacyFileNames ?? []) {
      if (legacyFileName === this.args.fileName) continue;
      const legacyPath = path.join(this.digestDir, legacyFileName);
      if (!(await this.isValidOnDisk(legacyPath))) continue;
      await fs.rename(legacyPath, this.targetPath);
      this.args.logger.debug(
        {
          cacheDir: this.args.cacheDir,
          digest: this.args.digest,
          fileName: this.args.fileName,
          legacyFileName,
        },
        "Migrated cached host artifact",
      );
      await this.removeLegacyVariants();
      return true;
    }
    return false;
  }

  private async removeLegacyVariants(): Promise<void> {
    const extras = (this.args.legacyFileNames ?? []).filter(
      (name) => name !== this.args.fileName,
    );
    if (extras.length === 0) return;

    await Promise.all(
      extras.map(async (name) => {
        const legacyPath = path.join(this.digestDir, name);
        try {
          await fs.rm(legacyPath, { force: true });
        } catch (err) {
          this.args.logger.warn(
            { err, path: legacyPath },
            "Failed to remove legacy host artifact",
          );
        }
      }),
    );
  }

  private async touchAndPrune(): Promise<void> {
    const now = new Date();
    await fs.utimes(this.digestDir, now, now).catch(() => undefined);
    await this.pruneOtherDigests();
  }

  private async pruneOtherDigests(): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(this.args.cacheDir, { withFileTypes: true });
    } catch (err) {
      this.args.logger.warn(
        { cacheDir: this.args.cacheDir, err },
        "Failed to inspect host artifact cache",
      );
      return;
    }

    const staleDirs = entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          entry.name !== this.args.digest &&
          DIGEST_PATTERN.test(entry.name),
      )
      .map((entry) => path.join(this.args.cacheDir, entry.name));

    await Promise.all(
      staleDirs.map(async (directory) => {
        try {
          await safeRemoveInsideRoot({
            force: true,
            rootDir: this.args.cacheDir,
            targetPath: directory,
          });
        } catch (err) {
          this.args.logger.warn(
            { directory, err },
            "Failed to prune stale host artifact",
          );
        }
      }),
    );
  }

  private async downloadAndCommit(): Promise<string> {
    this.args.logger.debug(
      { cacheDir: this.args.cacheDir, digest: this.args.digest },
      "Downloading host artifact",
    );
    await fs.mkdir(this.digestDir, { recursive: true });

    let lastFailure = "unknown mismatch";
    for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPT_LIMIT; attempt += 1) {
      const payload = await this.fetchWithRetryTag();
      const failure = this.checkBytes(payload);
      if (failure !== null) {
        lastFailure = failure;
        continue;
      }

      const tempFile = path.join(this.digestDir, `.staged-${randomUUID()}.tmp`);
      try {
        await fs.writeFile(tempFile, payload, { mode: 0o600 });
        await fs.rename(tempFile, this.targetPath);
      } catch (caught) {
        await fs.rm(tempFile, { force: true });
        throw caught;
      }

      await this.removeLegacyVariants();
      await this.pruneOtherDigests();
      return this.targetPath;
    }

    throw new Error(
      `Host artifact download failed verification after retry: ${lastFailure}`,
    );
  }

  private async fetchWithRetryTag(): Promise<Uint8Array> {
    try {
      return await this.args.fetchArtifact({
        byteLength: this.args.byteLength,
        digest: this.args.digest,
      });
    } catch (caught) {
      if (
        typeof caught === "object" &&
        caught !== null &&
        isTransientNetworkError(caught)
      ) {
        retryableTaggedErrors.add(caught);
      }
      throw caught;
    }
  }
}

export function ensureCachedNodeArtifact(
  args: EnsureCachedNodeArtifactArgs,
): Promise<string> {
  if (!DIGEST_PATTERN.test(args.digest)) {
    return Promise.reject(
      new Error(`Invalid artifact digest: "${args.digest}"`),
    );
  }
  if (args.byteLength > HOST_ARTIFACT_MAX_BYTES) {
    return Promise.reject(
      new Error(
        `Artifact is too large: ${args.byteLength} bytes exceeds the ${HOST_ARTIFACT_MAX_BYTES}-byte limit`,
      ),
    );
  }

  const key = `${args.cacheDir}\0${args.digest}`;
  const inFlight = activeArtifactFetches.get(key);
  if (inFlight) return inFlight;

  const task = new CachedArtifactEntry(args).ensure().finally(() => {
    if (activeArtifactFetches.get(key) === task) {
      activeArtifactFetches.delete(key);
    }
  });
  activeArtifactFetches.set(key, task);
  return task;
}
