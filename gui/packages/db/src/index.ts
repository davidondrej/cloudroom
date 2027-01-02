export {
  createConnection,
  migrateLegacyDatabaseFile,
  optimizeDatabase,
  runAfterTransactionCommit,
  SQLITE_CACHE_SIZE_KIB,
} from "./connection.js";
export type {
  DbConnection,
  DbQueryConnection,
  DbTransaction,
  LegacyDatabaseMigrationLogger,
  MigrateLegacyDatabaseFileArgs,
  SlowDbQueryLogger,
  SlowDbQueryLogFields,
} from "./connection.js";

export * from "./schema.js";
export {
  createQueuedThreadMessageId,
  isGuestQueuedMessage,
  createEventId,
  eventIdTime,
  createHostId,
  createThreadProvisioningId,
} from "./ids.js";

export { migrate } from "./migrate.js";
export {
  isSqliteForeignKeyConstraint,
  isSqliteFullError,
  isSqliteUniqueConstraintOnColumns,
} from "./sqlite-errors.js";
export type { MigrationWarningLogger } from "./migrate.js";
export { deriveStoredEventItemFields } from "./stored-event-item-fields.js";
export { noopNotifier } from "./notifier.js";
export type { DbNotifier } from "./notifier.js";

export * from "./data/index.js";
export {
  LiveStreamBuffer,
  isLiveStreamEventType,
  type LiveStreamEventInput,
} from "./history/live-stream-buffer.js";
export {
  ThreadHistoryStore,
  compactEventRowForJournal,
  filterRowsForJournalSnapshot,
  type ReadThreadHistoryRangeArgs,
  type ThreadHistoryMeta,
  type ThreadHistoryStoreOptions,
} from "./history/thread-history-store.js";
export {
  CloudHistoryCache,
  DEFAULT_CLOUD_HISTORY_CACHE_MAX_BYTES,
  type CloudHistoryCacheEntry,
  type CloudHistoryCacheOptions,
} from "./history/cloud-history-cache.js";
export {
  DEFAULT_LOCAL_HISTORY_DRAIN_ROW_BATCH_SIZE,
  LOCAL_HISTORY_MIGRATION_IDLE_DELAY_MS,
  migrateNextLocalThreadHistory,
  type MigrateNextLocalThreadHistoryArgs,
  type MigrateNextLocalThreadHistoryResult,
} from "./history/local-history-migrator.js";
export {
  AsyncSearchIndex,
  type AsyncSearchIndexOptions,
  type ExternalSearchMatchRow,
  type SearchIndexSegment,
} from "./search/async-search-index.js";
