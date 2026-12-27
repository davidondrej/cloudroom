import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  AsyncSearchIndex,
  CloudHistoryCache,
  ThreadHistoryStore,
} from "@cloudroom/db";
import {
  CLOUD_HISTORY_CACHE_DIR_NAME,
  SEARCH_INDEX_DIR_NAME,
  THREAD_HISTORY_DIR_NAME,
} from "@cloudroom/process-utils";

const SEARCH_INDEX_FILE_NAME = "search.db";

export const THREE_LAYER_STORAGE_ENV = "ROOM_EXPERIMENTAL_THREE_LAYER_STORAGE";

/**
 * Gates destructive local-storage sweeps, off-main-thread worker search, and experimental
 * RAM/cache streaming until every recovery and history-reader gap is fixed.
 */
export function isThreeLayerStorageEnabled(): boolean {
  return process.env[THREE_LAYER_STORAGE_ENV] === "1";
}

/** The database goes last, so a WAL never stays without its own database. */
function removeSqliteDatabase(path: string): void {
  for (const suffix of ["-wal", "-shm", "-journal", ""]) {
    rmSync(path + suffix, { force: true });
  }
}

/**
 * v194 kept the search index beside cloudroom.db, where sandboxed agents could
 * read it. The index only copies cloudroom.db, so it isn't moved: while v194's
 * copy exists (after an upgrade, or a downgrade and back), both copies go and
 * backfillFromDb fills the folder's copy again from cloudroom.db. The folder's
 * copy goes first: if a start stops partway, v194's copy is still there and the
 * next start does it again. A file that can't go stays on the deny-read list.
 */
function dropLegacySearchIndex(
  dataDir: string,
  onError: (error: unknown) => void,
): void {
  const legacy = join(dataDir, SEARCH_INDEX_FILE_NAME);
  if (!existsSync(legacy)) return;
  try {
    removeSqliteDatabase(join(dataDir, SEARCH_INDEX_DIR_NAME, SEARCH_INDEX_FILE_NAME));
    removeSqliteDatabase(legacy);
  } catch (error) {
    onError(error);
  }
}

/**
 * Opens only the per-thread history reader while three-layer storage is gated off,
 * keeping Local threads already migrated by v194 readable and removing v194's legacy
 * top-level search.db file.
 */
export function openCompatHistoryStorage(
  dataDir: string,
  options: { onSearchError: (error: unknown) => void },
) {
  dropLegacySearchIndex(dataDir, options.onSearchError);
  // Drop any experimental worker search DB while gated off so re-enabling the flag later backfills fresh from SQLite.
  try {
    removeSqliteDatabase(join(dataDir, SEARCH_INDEX_DIR_NAME, SEARCH_INDEX_FILE_NAME));
  } catch (error) {
    options.onSearchError(error);
  }
  return {
    historyStore: new ThreadHistoryStore({
      rootDir: join(dataDir, THREAD_HISTORY_DIR_NAME),
    }),
  };
}

/**
 * Chat history and the search index (ADR 20261208-123313), each in its own
 * folder on the deny-read list (privateDataPaths), so sandboxed agents can't
 * read other threads' chats.
 */
export function openChatStorage(
  dataDir: string,
  options: { onSearchError: (error: unknown) => void },
) {
  dropLegacySearchIndex(dataDir, options.onSearchError);
  return {
    cloudHistoryCache: new CloudHistoryCache({
      rootDir: join(dataDir, CLOUD_HISTORY_CACHE_DIR_NAME),
    }),
    historyStore: new ThreadHistoryStore({
      rootDir: join(dataDir, THREAD_HISTORY_DIR_NAME),
    }),
    searchIndex: new AsyncSearchIndex({
      dbPath: join(dataDir, SEARCH_INDEX_DIR_NAME, SEARCH_INDEX_FILE_NAME),
      onError: options.onSearchError,
    }),
  };
}
