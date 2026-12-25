import {
  getAppSettings,
  SQLITE_CACHE_SIZE_KIB,
  type DbConnection,
} from "@cloudroom/db";

const LITE_CACHE_SIZE_KIB = 32_768;
let liteMode = false;

/** Settings → General → Performance → Lite mode (docs/scopes/lite-mode.md). */
export const isLiteMode = (): boolean => liteMode;

/** Runs at start and on every settings change, so the switch needs no restart. */
export function applyLiteMode(db: DbConnection): void {
  liteMode = getAppSettings(db).liteMode;
  const cacheKib = liteMode ? LITE_CACHE_SIZE_KIB : SQLITE_CACHE_SIZE_KIB;
  db.$client.pragma(`cache_size = -${cacheKib}`);
}
