import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupUpdaterLeftovers,
  SHIPIT_STAGING_PREFIX,
  UPDATER_CACHE_DIR_NAME,
} from "../src/desktop-updater-cleanup.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { force: true, recursive: true });
  }
});

interface LoggerMessages {
  infos: string[];
  warnings: string[];
}

function logger(): LoggerMessages & {
  info(message: string): void;
  warn(message: string): void;
} {
  const messages: LoggerMessages & {
    info(message: string): void;
    warn(message: string): void;
  } = {
    infos: [],
    warnings: [],
    info(message) {
      messages.infos.push(message);
    },
    warn(message) {
      messages.warnings.push(message);
    },
  };
  return messages;
}

async function roots() {
  const base = await mkdtemp(join(tmpdir(), "updater-cleanup-"));
  dirs.push(base);
  const cacheRoot = join(base, "Caches");
  const tempRoot = join(base, "T");
  await mkdir(cacheRoot, { recursive: true });
  await mkdir(tempRoot, { recursive: true });
  return { cacheRoot, tempRoot };
}

async function file(path: string, mtimeMs: number): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, "x");
  await utimes(path, mtimeMs / 1000, mtimeMs / 1000);
}

async function dir(path: string, mtimeMs: number): Promise<void> {
  await mkdir(path, { recursive: true });
  await file(join(path, "payload"), mtimeMs);
  await utimes(path, mtimeMs / 1000, mtimeMs / 1000);
}

describe("updater cleanup", () => {
  it("removes only leftovers older than this start, on macOS", async () => {
    const { cacheRoot, tempRoot } = await roots();
    const startedAt = Date.now();
    const old = startedAt - 60_000;
    const fresh = startedAt + 60_000;

    await file(join(cacheRoot, UPDATER_CACHE_DIR_NAME, "update.zip"), old);
    await file(join(cacheRoot, UPDATER_CACHE_DIR_NAME, "pending", "old.zip"), old);
    await file(join(cacheRoot, UPDATER_CACHE_DIR_NAME, "pending", "new.zip"), fresh);
    await dir(join(tempRoot, `${SHIPIT_STAGING_PREFIX}old`), old);
    await dir(join(tempRoot, `${SHIPIT_STAGING_PREFIX}new`), fresh);
    await dir(join(tempRoot, "other-app.ShipIt.old"), old);
    await file(join(cacheRoot, "dev.cloudroom.gui.ShipIt", "ShipItState.plist"), old);
    await file(join(cacheRoot, "dev.cloudroom.gui.ShipIt", "ShipIt_stderr.log"), old);

    const log = logger();
    const removed = await cleanupUpdaterLeftovers({
      cacheRoot,
      logger: log,
      platform: "darwin",
      startedAt,
      tempRoot,
    });

    expect(removed.sort()).toEqual(
      [
        join(cacheRoot, UPDATER_CACHE_DIR_NAME, "update.zip"),
        join(cacheRoot, UPDATER_CACHE_DIR_NAME, "pending", "old.zip"),
        join(tempRoot, `${SHIPIT_STAGING_PREFIX}old`),
        join(cacheRoot, "dev.cloudroom.gui.ShipIt", "ShipItState.plist"),
      ].sort(),
    );
    expect(existsSync(join(cacheRoot, UPDATER_CACHE_DIR_NAME, "update.zip"))).toBe(false);
    expect(existsSync(join(cacheRoot, UPDATER_CACHE_DIR_NAME, "pending", "old.zip"))).toBe(false);
    expect(existsSync(join(cacheRoot, UPDATER_CACHE_DIR_NAME, "pending", "new.zip"))).toBe(true);
    expect(existsSync(join(tempRoot, `${SHIPIT_STAGING_PREFIX}new`))).toBe(true);
    // Another app's staging, and ShipIt's log, stay.
    expect(existsSync(join(tempRoot, "other-app.ShipIt.old"))).toBe(true);
    expect(existsSync(join(cacheRoot, "dev.cloudroom.gui.ShipIt", "ShipIt_stderr.log"))).toBe(true);
    expect(log.warnings).toEqual([]);
    expect(log.infos).toHaveLength(1);
  });

  it("keeps everything newer than this start, so a running download survives", async () => {
    const { cacheRoot, tempRoot } = await roots();
    const startedAt = Date.now();
    await file(join(cacheRoot, UPDATER_CACHE_DIR_NAME, "update.zip"), startedAt);
    await file(join(cacheRoot, UPDATER_CACHE_DIR_NAME, "pending", "download.zip"), startedAt + 1);
    await dir(join(tempRoot, `${SHIPIT_STAGING_PREFIX}current`), startedAt + 1);

    const removed = await cleanupUpdaterLeftovers({
      cacheRoot,
      logger: logger(),
      platform: "darwin",
      startedAt,
      tempRoot,
    });

    expect(removed).toEqual([]);
    expect(existsSync(join(cacheRoot, UPDATER_CACHE_DIR_NAME, "update.zip"))).toBe(true);
    expect(existsSync(join(tempRoot, `${SHIPIT_STAGING_PREFIX}current`))).toBe(true);
  });

  it('scope "cache" leaves Squirrel staging and state alone after a failed install', async () => {
    const { cacheRoot, tempRoot } = await roots();
    const startedAt = Date.now();
    const old = startedAt - 60_000;

    await file(join(cacheRoot, UPDATER_CACHE_DIR_NAME, "update.zip"), old);
    await file(join(cacheRoot, UPDATER_CACHE_DIR_NAME, "pending", "old.zip"), old);
    await utimes(join(cacheRoot, UPDATER_CACHE_DIR_NAME, "pending"), startedAt + 1, startedAt + 1);
    await dir(join(tempRoot, `${SHIPIT_STAGING_PREFIX}old`), old);
    await file(join(cacheRoot, "dev.cloudroom.gui.ShipIt", "ShipItState.plist"), old);

    const removed = await cleanupUpdaterLeftovers({
      cacheRoot,
      logger: logger(),
      platform: "darwin",
      scope: "cache",
      startedAt,
      tempRoot,
    });

    expect(removed.sort()).toEqual(
      [
        join(cacheRoot, UPDATER_CACHE_DIR_NAME, "update.zip"),
        join(cacheRoot, UPDATER_CACHE_DIR_NAME, "pending", "old.zip"),
      ].sort(),
    );
    expect(existsSync(join(cacheRoot, UPDATER_CACHE_DIR_NAME, "update.zip"))).toBe(false);
    // Squirrel.Mac may need these to put the old bundle back after a failed install.
    expect(existsSync(join(tempRoot, `${SHIPIT_STAGING_PREFIX}old`))).toBe(true);
    expect(existsSync(join(cacheRoot, "dev.cloudroom.gui.ShipIt", "ShipItState.plist"))).toBe(true);
  });

  it("does nothing on other platforms", async () => {
    const { cacheRoot, tempRoot } = await roots();
    const startedAt = Date.now();
    await file(join(cacheRoot, UPDATER_CACHE_DIR_NAME, "update.zip"), startedAt - 60_000);
    await dir(join(tempRoot, `${SHIPIT_STAGING_PREFIX}old`), startedAt - 60_000);

    const removed = await cleanupUpdaterLeftovers({
      cacheRoot,
      logger: logger(),
      platform: "win32",
      startedAt,
      tempRoot,
    });

    expect(removed).toEqual([]);
    expect(existsSync(join(cacheRoot, UPDATER_CACHE_DIR_NAME, "update.zip"))).toBe(true);
  });

  it("stays quiet when the folders are missing or unreadable", async () => {
    const { cacheRoot, tempRoot } = await roots();
    const log = logger();
    const removed = await cleanupUpdaterLeftovers({
      cacheRoot: join(cacheRoot, "missing"),
      logger: log,
      platform: "darwin",
      startedAt: Date.now(),
      tempRoot: join(tempRoot, "missing"),
    });
    expect(removed).toEqual([]);
    expect(log.warnings).toEqual([]);
  });
});
