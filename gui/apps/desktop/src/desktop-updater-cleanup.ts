import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

/** electron-updater's cache folder for this app (app-update.yml `updaterCacheDirName`). */
export const UPDATER_CACHE_DIR_NAME = "@cloudroomdesktop-updater";
/** Squirrel.Mac's per-install staging folders in the user's temp dir. */
export const SHIPIT_STAGING_PREFIX = "dev.cloudroom.gui.ShipIt.";
/** Squirrel.Mac's state file; rewritten on every install, so an old one only lies around. */
const SHIPIT_STATE_CACHE_DIR = "dev.cloudroom.gui.ShipIt";
const SHIPIT_STATE_FILE = "ShipItState.plist";
// APFS and tmpfs can round mtimes down to whole seconds, so a file written just after this process
// started can look older than it. Keeping entries within this window never deletes a running download.
export const UPDATER_CLEANUP_MTIME_TOLERANCE_MS = 2_000;

export interface UpdaterCleanupLogger {
  info(message: string): void;
  warn(message: string): void;
}

/**
 * "all": electron-updater's cache plus Squirrel.Mac's staging and state, after the update installed.
 * "cache": only electron-updater's cache, e.g. after a failed install where Squirrel.Mac may still
 * need its staging folder and state to put the old bundle back.
 */
export type UpdaterCleanupScope = "all" | "cache";

export interface CleanupUpdaterLeftoversArgs {
  /** ~/Library/Caches on macOS. */
  cacheRoot: string;
  logger: UpdaterCleanupLogger;
  platform: NodeJS.Platform;
  /** Defaults to "all". */
  scope?: UpdaterCleanupScope;
  /** When this app process started; only entries older than this are leftovers. */
  startedAt: number;
  /** The user's temp dir (NSTemporaryDirectory, i.e. a /var/folders/.../T folder on macOS). */
  tempRoot: string;
}

async function removeIfOlder(
  path: string,
  startedAt: number,
  logger: UpdaterCleanupLogger,
  removed: string[],
): Promise<void> {
  try {
    const stat = await lstat(path);
    if (stat.mtimeMs >= startedAt - UPDATER_CLEANUP_MTIME_TOLERANCE_MS) {
      return;
    }
    await rm(path, { force: true, recursive: true });
    removed.push(path);
  } catch (error: unknown) {
    // Missing between readdir and lstat (a concurrent download finished): nothing to do.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      logger.warn(`Updater cleanup left ${path}: ${String(error)}`);
    }
  }
}

/** Deletes old entries inside a folder, never a fresh file inside one. */
async function removeOldContents(
  dir: string,
  startedAt: number,
  logger: UpdaterCleanupLogger,
  removed: string[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await removeOldContents(path, startedAt, logger, removed);
      // Keep the folder if a fresh download landed in it (a child with an older timestamp may be gone).
      const left = await readdir(path).catch(() => ["?"]);
      if (left.length > 0) {
        continue;
      }
    }
    await removeIfOlder(path, startedAt, logger, removed);
  }
}

async function removeOldEntries(
  dir: string,
  startedAt: number,
  logger: UpdaterCleanupLogger,
  removed: string[],
): Promise<void> {
  await removeOldContents(dir, startedAt, logger, removed);
}

async function removeOldShipItStaging(
  tempRoot: string,
  startedAt: number,
  logger: UpdaterCleanupLogger,
  removed: string[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(tempRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(SHIPIT_STAGING_PREFIX)) {
      continue;
    }
    await removeIfOlder(join(tempRoot, entry.name), startedAt, logger, removed);
  }
}

/**
 * macOS only: deletes what earlier installs left behind once the app runs on the new version.
 * Best effort, and only entries last changed before this process started, so a download that is
 * running now (its files are newer) is never touched. Never throws.
 */
export async function cleanupUpdaterLeftovers(
  args: CleanupUpdaterLeftoversArgs,
): Promise<string[]> {
  const removed: string[] = [];
  if (args.platform !== "darwin") {
    return removed;
  }
  const scope = args.scope ?? "all";
  try {
    await removeOldEntries(
      join(args.cacheRoot, UPDATER_CACHE_DIR_NAME),
      args.startedAt,
      args.logger,
      removed,
    );
    if (scope === "all") {
      await removeIfOlder(
        join(args.cacheRoot, SHIPIT_STATE_CACHE_DIR, SHIPIT_STATE_FILE),
        args.startedAt,
        args.logger,
        removed,
      );
      await removeOldShipItStaging(
        args.tempRoot,
        args.startedAt,
        args.logger,
        removed,
      );
    }
    if (removed.length > 0) {
      args.logger.info(
        `Updater cleanup removed ${removed.length} leftover(s) from earlier installs.`,
      );
    }
  } catch (error: unknown) {
    args.logger.warn(`Updater cleanup failed: ${String(error)}`);
  }
  return removed;
}
