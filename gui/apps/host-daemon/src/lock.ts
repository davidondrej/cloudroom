import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import lockfile from "proper-lockfile";
import { isFsErrorWithCode } from "./fs-errors.js";
import { safeRemoveSyncInsideRoot } from "./safe-fs-remove.js";

export const DAEMON_LOCK_FILE_NAME = "daemon.lock";

const DEFAULT_STALE_MS = 10_000;
const DEFAULT_RETRY_INTERVAL_MS = 1_000;
const DEFAULT_ACQUIRE_RETRIES = 13;
const MAX_REACQUIRE_CYCLES = 20;

interface LockLogger {
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface AcquireDaemonLockOptions {
  readonly staleMs?: number;
  readonly retries?: number;
  readonly retryIntervalMs?: number;
  readonly logger?: LockLogger;
  readonly onLockLost?: (error: unknown) => void;
}

const FALLBACK_LOGGER: LockLogger = {
  warn(fields, message) {
    console.warn(message, fields);
  },
  error(fields, message) {
    console.error(message, fields);
  },
};

export async function acquireDaemonLock(
  dataDir: string,
  options: AcquireDaemonLockOptions = {},
): Promise<() => Promise<void>> {
  await fs.mkdir(dataDir, { recursive: true });
  const lockFilePath = path.join(dataDir, DAEMON_LOCK_FILE_NAME);
  await fs.writeFile(lockFilePath, "", { encoding: "utf8", flag: "a" });

  const lockDirPath = `${lockFilePath}.lock`;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const retryIntervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
  const maxRetries = options.retries ?? DEFAULT_ACQUIRE_RETRIES;
  const logger = options.logger ?? FALLBACK_LOGGER;
  const onLockLost = options.onLockLost ?? (() => process.exit(1));

  type LockPhase = "held" | "reacquiring" | "released";
  let phase: LockPhase = "held";
  let activeRelease: (() => Promise<void>) | null = null;

  const acquireLockDir = (): Promise<() => Promise<void>> =>
    lockfile.lock(lockFilePath, {
      realpath: false,
      stale: staleMs,
      retries: {
        retries: maxRetries,
        factor: 1,
        minTimeout: retryIntervalMs,
        maxTimeout: retryIntervalMs,
      },
      lockfilePath: lockDirPath,
      onCompromised: beginRecovery,
    });

  async function runRecoveryLoop(): Promise<void> {
    for (let attempt = 1; phase === "reacquiring"; attempt += 1) {
      try {
        const nextRelease = await acquireLockDir();
        if (phase !== "reacquiring") {
          await nextRelease().catch(() => undefined);
          return;
        }
        activeRelease = nextRelease;
        phase = "held";
        logger.warn({}, "Daemon lock re-acquired after compromise");
        return;
      } catch (err) {
        if (phase !== "reacquiring") {
          return;
        }
        if (isFsErrorWithCode(err, "ELOCKED")) {
          logger.error(
            { err },
            "Daemon lock is held by another live daemon; yielding the data dir",
          );
          onLockLost(err);
          return;
        }
        if (attempt >= MAX_REACQUIRE_CYCLES) {
          logger.error(
            { err, cycle: attempt },
            "Daemon lock could not be re-acquired after repeated attempts; yielding the data dir",
          );
          onLockLost(err);
          return;
        }
        logger.error(
          { err, cycle: attempt },
          "Re-acquiring the compromised daemon lock failed; retrying",
        );
        await delay(retryIntervalMs, undefined, { ref: false });
      }
    }
  }

  function beginRecovery(compromiseError: Error): void {
    if (phase !== "held") {
      return;
    }
    // The original lock was compromised; never call the stale release handle
    // (which would either fail or contend with a new holder) until re-acquired.
    activeRelease = null;
    phase = "reacquiring";
    logger.warn(
      { err: compromiseError },
      "Daemon lock compromised; re-acquiring without restarting the daemon",
    );
    void runRecoveryLoop();
  }

  activeRelease = await acquireLockDir();

  const cleanupOnProcessExit = (): void => {
    if (phase !== "held") {
      return;
    }
    try {
      safeRemoveSyncInsideRoot({
        rootDir: dataDir,
        targetPath: lockDirPath,
        force: true,
      });
    } catch {
      // Best-effort exit cleanup.
    }
  };
  process.once("exit", cleanupOnProcessExit);

  return async () => {
    if (phase === "released") {
      return;
    }
    phase = "released";
    process.removeListener("exit", cleanupOnProcessExit);
    const releaseFn = activeRelease;
    activeRelease = null;
    if (!releaseFn) {
      return;
    }
    try {
      await releaseFn();
    } catch (err) {
      if (!isFsErrorWithCode(err, "ERELEASED")) {
        throw err;
      }
    }
  };
}
