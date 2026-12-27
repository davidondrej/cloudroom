import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  resolve,
} from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { calculateExponentialBackoffDelay } from "@cloudroom/domain";
import { HOST_DAEMON_PROTOCOL_VERSION } from "@cloudroom/host-daemon-contract";
import type { HostDaemonLogger } from "./logger.js";
import type { FetchFn } from "./server-client.js";
import { usesSecureInternalFetchTransport } from "./server-client.js";
import { sha256Hex } from "./sha256-hex.js";

const execFileAsync = promisify(execFile);
export const SELF_UPDATE_INITIAL_RETRY_DELAY_MS = 5_000;
export const SELF_UPDATE_MAX_RETRY_DELAY_MS = 5 * 60 * 1000;
const ATTEMPT_FILE_NAME = "host-daemon-update-attempt.json";
const INSTALLED_ARTIFACT_DIGEST_FILE_NAME = "host-artifact.sha256";
const ARTIFACT_DIGEST_HEADER = "x-room-artifact-sha256";
const LEGACY_ARTIFACT_DIGEST_HEADER = "x-bb-artifact-sha256";
const ARTIFACT_DIGEST_PATTERN = /^[a-f0-9]{64}$/u;

interface UpdateVersion {
  protocolVersion: number;
  version: string;
}

interface UpdateAttempt {
  attemptedAt: number;
  attemptCount: number;
  protocolVersion: number;
}

type ProtocolSelfUpdateResult = "failed" | "skipped" | "updated";

export interface ProtocolSelfUpdater {
  handleProtocolMismatch(options?: {
    force?: boolean;
  }): Promise<ProtocolSelfUpdateResult>;
}

interface ProtocolSelfUpdateInstaller {
  (tarballPath: string): Promise<void>;
}

interface SelfUpdateProcessRunner {
  (
    command: string,
    args: string[],
    options: { env: NodeJS.ProcessEnv },
  ): Promise<void>;
}

type HostPackage = "bb-app" | "room-runtime";

interface CreateProtocolSelfUpdaterOptions {
  dataDir: string;
  enabled: boolean;
  logger: HostDaemonLogger;
  serverUrl: string;
  fetchFn?: FetchFn;
  hostPackage?: HostPackage;
  installTarball?: ProtocolSelfUpdateInstaller;
  runProcess?: SelfUpdateProcessRunner;
  now?: () => number;
}

function parseUpdateVersion(value: unknown): UpdateVersion {
  if (
    value === null ||
    typeof value !== "object" ||
    !("version" in value) ||
    typeof value.version !== "string" ||
    !("protocolVersion" in value) ||
    !Number.isSafeInteger(value.protocolVersion) ||
    Number(value.protocolVersion) <= 0
  ) {
    throw new Error("Server returned an invalid install version response");
  }
  return {
    protocolVersion: Number(value.protocolVersion),
    version: value.version,
  };
}

async function readLastAttempt(path: string): Promise<UpdateAttempt | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      "attemptedAt" in parsed &&
      typeof parsed.attemptedAt === "number" &&
      "attemptCount" in parsed &&
      typeof parsed.attemptCount === "number" &&
      Number.isSafeInteger(parsed.attemptCount) &&
      parsed.attemptCount > 0 &&
      "protocolVersion" in parsed &&
      typeof parsed.protocolVersion === "number" &&
      Number.isSafeInteger(parsed.protocolVersion) &&
      parsed.protocolVersion > 0
    ) {
      return {
        attemptedAt: parsed.attemptedAt,
        attemptCount: parsed.attemptCount,
        protocolVersion: parsed.protocolVersion,
      };
    }
  } catch {}
  return null;
}

async function writeAttempt(
  path: string,
  attempt: UpdateAttempt,
): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(attempt)}\n`, {
    mode: 0o600,
  });
  await rename(temporary, path);
}

async function readInstalledArtifactDigest(
  path: string,
): Promise<string | null> {
  try {
    const digest = (await readFile(path, "utf8")).trim();
    return ARTIFACT_DIGEST_PATTERN.test(digest) ? digest : null;
  } catch {
    return null;
  }
}

async function writeInstalledArtifactDigest(
  path: string,
  digest: string,
): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${digest}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

function responseArtifactDigest(response: Response): string | null {
  const digest =
    response.headers.get(ARTIFACT_DIGEST_HEADER) ??
    response.headers.get(LEGACY_ARTIFACT_DIGEST_HEADER);
  return digest !== null && ARTIFACT_DIGEST_PATTERN.test(digest)
    ? digest
    : null;
}

const defaultRunProcess: SelfUpdateProcessRunner = async (
  command,
  args,
  options,
) => {
  await execFileAsync(command, args, { ...options, windowsHide: true });
};

// The npm package this daemon runs from. A machine joined before the rename runs
// bb-app, whose launchers a room-runtime install can't replace (EEXIST, #3421),
// so it keeps updating bb-app in place and its service entry point stays valid.
export function runningHostPackage(moduleUrl = import.meta.url): HostPackage {
  const packageRoot = resolve(dirname(fileURLToPath(moduleUrl)), "../..");
  return basename(packageRoot) === "bb-app" &&
    basename(dirname(packageRoot)) === "node_modules"
    ? "bb-app"
    : "room-runtime";
}

const ROOM_APP_ALLOW_SCRIPTS_ARG =
  "--allow-scripts=better-sqlite3,node-pty,@parcel/watcher";

async function defaultInstallTarball(
  tarballPath: string,
  runProcess: SelfUpdateProcessRunner,
): Promise<void> {
  const executableDirectory = dirname(process.execPath);
  const inheritedPath = process.env.PATH;
  const path = inheritedPath
    ? `${executableDirectory}${delimiter}${inheritedPath}`
    : executableDirectory;
  const rawConfiguredPrefix =
    process.env.ROOM_APP_NPM_PREFIX?.trim() ||
    process.env.BB_APP_NPM_PREFIX?.trim();
  const configuredPrefix =
    rawConfiguredPrefix === "" ? undefined : rawConfiguredPrefix;
  if (configuredPrefix !== undefined && !isAbsolute(configuredPrefix)) {
    throw new Error("ROOM_APP_NPM_PREFIX must be an absolute path");
  }
  const prefixArgs =
    configuredPrefix === undefined ? [] : ["--prefix", configuredPrefix];
  const env = { ...process.env, PATH: path };
  // The package installs itself, each dependency checked against Cloudroom's
  // lock before npm sees it (#5437).
  const unpacked = await mkdtemp(
    join(dirname(tarballPath), "room-runtime-unpacked-"),
  );
  try {
    await runProcess("tar", ["-xzf", tarballPath, "-C", unpacked], { env });
    await runProcess(
      process.execPath,
      [
        join(unpacked, "package", "dist", "install-locked.mjs"),
        ROOM_APP_ALLOW_SCRIPTS_ARG,
        ...prefixArgs,
      ],
      { env },
    );
  } finally {
    await rm(unpacked, { force: true, recursive: true });
  }
}

export function createProtocolSelfUpdater(
  options: CreateProtocolSelfUpdaterOptions,
): ProtocolSelfUpdater {
  const fetchFn = options.fetchFn ?? fetch;
  const installTarball =
    options.installTarball ??
    ((tarballPath) =>
      defaultInstallTarball(
        tarballPath,
        options.runProcess ?? defaultRunProcess,
      ));
  const now = options.now ?? Date.now;
  const hostPackage = options.hostPackage ?? runningHostPackage();
  const attemptPath = join(options.dataDir, ATTEMPT_FILE_NAME);
  const installedArtifactDigestPath = join(
    options.dataDir,
    INSTALLED_ARTIFACT_DIGEST_FILE_NAME,
  );

  return {
    async handleProtocolMismatch(
      handleOptions: { force?: boolean } = {},
    ): Promise<ProtocolSelfUpdateResult> {
      if (!options.enabled) {
        options.logger.error(
          { daemonProtocolVersion: HOST_DAEMON_PROTOCOL_VERSION },
          `Daemon auto-update is disabled; install the server's ${hostPackage} package manually.`,
        );
        return "skipped";
      }
      if (!usesSecureInternalFetchTransport(options.serverUrl)) {
        options.logger.error(
          { serverUrl: options.serverUrl },
          `Refusing daemon auto-update over insecure transport; install the server's ${hostPackage} package manually. Keeping the current daemon running and retrying normally.`,
        );
        return "failed";
      }

      try {
        const versionUrl = new URL("/install/version", options.serverUrl);
        const versionResponse = await fetchFn(versionUrl, { method: "GET" });
        if (!versionResponse.ok) {
          throw new Error(
            `Version check failed: ${versionResponse.status} ${versionResponse.statusText}`,
          );
        }
        const server = parseUpdateVersion(await versionResponse.json());
        if (server.protocolVersion <= HOST_DAEMON_PROTOCOL_VERSION) {
          options.logger.error(
            {
              daemonProtocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
              serverProtocolVersion: server.protocolVersion,
              serverVersion: server.version,
            },
            server.protocolVersion < HOST_DAEMON_PROTOCOL_VERSION
              ? "Server protocol is older than this daemon; refusing to downgrade."
              : "Protocol mismatch did not require an upgrade; refusing to reinstall.",
          );
          return "skipped";
        }

        await mkdir(options.dataDir, { recursive: true });
        const attemptedAt = now();
        const lastAttempt = await readLastAttempt(attemptPath);
        const previousAttempt =
          lastAttempt?.protocolVersion === server.protocolVersion
            ? lastAttempt
            : null;
        const delayMs =
          previousAttempt === null
            ? 0
            : calculateExponentialBackoffDelay({
                attempt: previousAttempt.attemptCount,
                baseDelayMs: SELF_UPDATE_INITIAL_RETRY_DELAY_MS,
                maxDelayMs: SELF_UPDATE_MAX_RETRY_DELAY_MS,
              });
        const retryAt =
          previousAttempt === null
            ? attemptedAt
            : previousAttempt.attemptedAt + delayMs;
        if (!handleOptions.force && attemptedAt < retryAt) {
          options.logger.warn(
            {
              attemptCount: previousAttempt?.attemptCount ?? 0,
              retryAt,
              retryDelayMs: delayMs,
              serverProtocolVersion: server.protocolVersion,
            },
            "Daemon self-update is backing off; keeping the current daemon running.",
          );
          return "skipped";
        }
        await writeAttempt(attemptPath, {
          attemptedAt,
          attemptCount:
            handleOptions.force || previousAttempt === null
              ? 1
              : previousAttempt.attemptCount + 1,
          protocolVersion: server.protocolVersion,
        });

        const tarballPath = join(
          options.dataDir,
          `room-runtime-update-${process.pid}.tgz`,
        );
        try {
          const tarballUrl = new URL(
            `/install/${hostPackage}.tgz`,
            options.serverUrl,
          );
          const installedDigest = await readInstalledArtifactDigest(
            installedArtifactDigestPath,
          );
          const response = await fetchFn(tarballUrl, {
            method: "GET",
            ...(installedDigest === null
              ? {}
              : {
                  headers: {
                    "if-none-match": `"sha256-${installedDigest}"`,
                  },
                }),
          });
          if (response.status === 304 && installedDigest !== null) {
            options.logger.info(
              { artifactDigest: installedDigest },
              "The server-matched Cloudroom host artifact is already installed; restarting the daemon.",
            );
            return "updated";
          }
          if (!response.ok) {
            throw new Error(
              `Package download failed: ${response.status} ${response.statusText}`,
            );
          }
          const bytes = new Uint8Array(await response.arrayBuffer());
          const expectedDigest = responseArtifactDigest(response);
          if (expectedDigest !== null) {
            const actualDigest = sha256Hex(bytes);
            if (actualDigest !== expectedDigest) {
              throw new Error(
                `Package digest mismatch: expected ${expectedDigest}, received ${actualDigest}`,
              );
            }
          }
          await writeFile(tarballPath, bytes, { mode: 0o600 });
          await installTarball(tarballPath);
          if (expectedDigest === null) {
            await rm(installedArtifactDigestPath, { force: true });
          } else {
            await writeInstalledArtifactDigest(
              installedArtifactDigestPath,
              expectedDigest,
            );
          }
        } finally {
          await rm(tarballPath, { force: true });
        }

        options.logger.info(
          {
            daemonProtocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
            serverProtocolVersion: server.protocolVersion,
            serverVersion: server.version,
          },
          "Installed the server-matched Cloudroom host package; restarting the daemon.",
        );
        return "updated";
      } catch (error) {
        options.logger.error(
          { err: error },
          "Daemon self-update failed; keeping the current daemon running and retrying normally.",
        );
        return "failed";
      }
    },
  };
}
