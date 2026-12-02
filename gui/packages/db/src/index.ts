export { createConnection, migrateLegacyDatabaseFile } from "./connection.js";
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
