import Database from "better-sqlite3";
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { performance } from "node:perf_hooks";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { registerEventStatusSqlFunctions } from "./data/event-status-sql.js";
import { registerHostPathSqlFunctions } from "./data/host-path-sql.js";
import * as schema from "./schema.js";

export interface SlowDbQueryLogFields {
  bindingArgumentCount: number;
  durationMs: number;
  operation: SlowDbQueryOperation;
  sql: string;
  thresholdMs: number;
}

export interface SlowDbQueryLogger {
  info(fields: SlowDbQueryLogFields, message: string): void;
}

export interface CreateConnectionOptions {
  slowQueryLogger?: SlowDbQueryLogger;
  slowQueryThresholdMs?: number;
}

export type DbConnection = ReturnType<typeof createConnection>;
export type DbTransaction = Parameters<
  Parameters<DbConnection["transaction"]>[0]
>[0];
export type DbQueryConnection = DbConnection | DbTransaction;
export type SlowDbQueryOperation = "all" | "get" | "run";

interface SlowDbQueryConfig {
  logger: SlowDbQueryLogger;
  thresholdMs: number;
}

interface TimedStatementOperationArgs<TValue> {
  bindingArgumentCount: number;
  config: SlowDbQueryConfig;
  operation: SlowDbQueryOperation;
  source: string;
  work: () => TValue;
}

const DEFAULT_SLOW_DB_QUERY_LOG_THRESHOLD_MS = 100;
export const SQLITE_CACHE_SIZE_KIB =
  process.platform === "linux" ? 32_768 : 262_144;
export const SQLITE_MMAP_SIZE_BYTES = 1_073_741_824;
export const SQLITE_BUSY_TIMEOUT_MS = 5_000;
export const SQLITE_WAL_AUTOCHECKPOINT_PAGES = 4_000;
const MAX_LOGGED_SQL_LENGTH = 1_000;
const SQL_TRUNCATION_SUFFIX = "...";
const SQL_STRING_LITERAL_PATTERN = /'(?:''|[^'])*'/gu;
const SQL_WHITESPACE_PATTERN = /\s+/gu;

function roundDurationMs(durationMs: number): number {
  return Math.round(durationMs * 10) / 10;
}

function formatSqlForLog(source: string): string {
  const redacted = source.replace(SQL_STRING_LITERAL_PATTERN, "'?'");
  const normalized = redacted.replace(SQL_WHITESPACE_PATTERN, " ").trim();
  if (normalized.length <= MAX_LOGGED_SQL_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(
    0,
    MAX_LOGGED_SQL_LENGTH - SQL_TRUNCATION_SUFFIX.length,
  )}${SQL_TRUNCATION_SUFFIX}`;
}

function runTimedStatementOperation<TValue>(
  args: TimedStatementOperationArgs<TValue>,
): TValue {
  const startedAt = performance.now();
  try {
    return args.work();
  } finally {
    const durationMs = performance.now() - startedAt;
    if (durationMs >= args.config.thresholdMs) {
      args.config.logger.info(
        {
          bindingArgumentCount: args.bindingArgumentCount,
          durationMs: roundDurationMs(durationMs),
          operation: args.operation,
          sql: formatSqlForLog(args.source),
          thresholdMs: args.config.thresholdMs,
        },
        "Slow DB query",
      );
    }
  }
}

function instrumentStatement(
  statement: Database.Statement,
  source: string,
  config: SlowDbQueryConfig,
): Database.Statement {
  const originalAll = statement.all.bind(statement);
  const originalGet = statement.get.bind(statement);
  const originalRun = statement.run.bind(statement);

  statement.all = (...params) =>
    runTimedStatementOperation({
      bindingArgumentCount: params.length,
      config,
      operation: "all",
      source,
      work: () => originalAll(...params),
    });
  statement.get = (...params) =>
    runTimedStatementOperation({
      bindingArgumentCount: params.length,
      config,
      operation: "get",
      source,
      work: () => originalGet(...params),
    });
  statement.run = (...params) =>
    runTimedStatementOperation({
      bindingArgumentCount: params.length,
      config,
      operation: "run",
      source,
      work: () => originalRun(...params),
    });

  return statement;
}

function instrumentSqliteClient(
  sqlite: Database.Database,
  options: CreateConnectionOptions,
): void {
  if (!options.slowQueryLogger) {
    return;
  }

  const config: SlowDbQueryConfig = {
    logger: options.slowQueryLogger,
    thresholdMs:
      options.slowQueryThresholdMs ?? DEFAULT_SLOW_DB_QUERY_LOG_THRESHOLD_MS,
  };
  const originalPrepare: Database.Database["prepare"] =
    sqlite.prepare.bind(sqlite);

  function prepare(source: string): Database.Statement {
    return instrumentStatement(originalPrepare(source), source, config);
  }

  Object.defineProperty(sqlite, "prepare", {
    configurable: true,
    value: prepare,
    writable: true,
  });
}

const SQLITE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
const MIGRATION_LOCK_WAIT_MS = 5_000;
const MIGRATION_LOCK_POLL_MS = 25;
const MIGRATION_LOCK_STALE_MS = 30_000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

// Every thread's history is in the database, so other accounts on this computer
// must not read it (#2537). SQLite gives its -wal, -shm and -journal files the
// database file's mode, so the file is made 0600 before SQLite opens it, and
// existing files are fixed at every start. Windows has no mode bits.
function makeDatabaseFilesOwnerOnly(
  path: string,
  options: { createIfMissing?: boolean } = {},
): void {
  if (process.platform === "win32" || path === ":memory:" || path === "") {
    return;
  }
  if (options.createIfMissing !== false) {
    try {
      closeSync(openSync(path, "wx", 0o600));
    } catch (error) {
      // A missing folder is left to SQLite, which reports it.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "ENOENT") throw error;
    }
  }
  for (const suffix of ["", ...SQLITE_SIDECAR_SUFFIXES]) {
    const file = `${path}${suffix}`;
    const info = statSync(file, { throwIfNoEntry: false });
    if (info === undefined) continue;
    if (info.uid !== process.getuid?.()) {
      throw new Error(`${file} must be owned by this account`);
    }
    if ((info.mode & 0o077) !== 0) chmodSync(file, 0o600);
  }
}

function hasAnySqliteSidecar(path: string): boolean {
  return SQLITE_SIDECAR_SUFFIXES.some((suffix) =>
    existsSync(`${path}${suffix}`),
  );
}

function isEmptyTargetPlaceholder(
  targetPath: string,
  legacyPath: string,
): boolean {
  const targetInfo = statSync(targetPath, { throwIfNoEntry: false });
  const legacyInfo = statSync(legacyPath, { throwIfNoEntry: false });
  return (
    targetInfo !== undefined &&
    targetInfo.size === 0 &&
    !hasAnySqliteSidecar(targetPath) &&
    legacyInfo !== undefined &&
    legacyInfo.size > 0
  );
}

function resolveDeferredMigrationPath(
  legacyPath: string,
  targetPath: string,
): string {
  const targetInfo = statSync(targetPath, { throwIfNoEntry: false });
  if (
    targetInfo !== undefined &&
    (targetInfo.size > 0 || !existsSync(legacyPath))
  ) {
    return targetPath;
  }
  return legacyPath;
}

function isStaleMigrationLock(lockPath: string): boolean {
  const info = statSync(lockPath, { throwIfNoEntry: false });
  if (info === undefined) return false;
  if (Date.now() - info.mtimeMs > MIGRATION_LOCK_STALE_MS) return true;
  try {
    const rawPid = readFileSync(lockPath, "utf8").trim();
    const pid = Number(rawPid);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function acquireMigrationLock(lockPath: string): boolean {
  const deadline = Date.now() + MIGRATION_LOCK_WAIT_MS;
  while (true) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      if (isStaleMigrationLock(lockPath)) {
        rmSync(lockPath, { force: true });
        continue;
      }
      if (Date.now() >= deadline) return false;
      Atomics.wait(SLEEP_BUFFER, 0, 0, MIGRATION_LOCK_POLL_MS);
    }
  }
}

export interface LegacyDatabaseMigrationLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface MigrateLegacyDatabaseFileArgs {
  legacyPath: string;
  logger?: LegacyDatabaseMigrationLogger;
  targetPath: string;
}

/**
 * Atomically migrates a legacy `bb.db` to `cloudroom.db` on startup after
 * flushing any WAL/journal frames cleanly into the main file. Serializes
 * concurrent startups with a short-lived lock file, uses `linkSync` +
 * `unlinkSync` so an existing non-empty target is never overwritten, removes
 * 0-byte empty placeholders created before migration, and falls back safely if
 * an external lock blocks checkpointing.
 */
export function migrateLegacyDatabaseFile({
  legacyPath,
  logger,
  targetPath,
}: MigrateLegacyDatabaseFileArgs): string {
  if (
    targetPath === ":memory:" ||
    targetPath === "" ||
    targetPath === legacyPath
  ) {
    return targetPath;
  }

  // Fast path for already-migrated installs and fresh installs (zero lock I/O).
  if (
    existsSync(targetPath) &&
    !isEmptyTargetPlaceholder(targetPath, legacyPath)
  ) {
    if (existsSync(legacyPath)) {
      logger?.warn(
        { legacyPath, targetPath },
        "Both cloudroom.db and legacy bb.db exist; using cloudroom.db",
      );
    }
    return targetPath;
  }

  if (!existsSync(legacyPath)) {
    return targetPath;
  }

  const lockPath = `${targetPath}.migrate.lock`;
  let lockAcquired = false;
  try {
    lockAcquired = acquireMigrationLock(lockPath);
  } catch (error) {
    logger?.warn(
      { err: error, legacyPath, targetPath },
      "Could not acquire legacy database migration lock; deferring",
    );
    return resolveDeferredMigrationPath(legacyPath, targetPath);
  }

  if (!lockAcquired) {
    const resolved = resolveDeferredMigrationPath(legacyPath, targetPath);
    if (resolved !== targetPath) {
      logger?.warn(
        { legacyPath, targetPath },
        "Timed out waiting for legacy database migration lock; deferring",
      );
    }
    return resolved;
  }

  try {
    // Re-check under the lock in case another server just finished migrating.
    if (existsSync(targetPath)) {
      if (!isEmptyTargetPlaceholder(targetPath, legacyPath)) {
        if (existsSync(legacyPath)) {
          logger?.warn(
            { legacyPath, targetPath },
            "Both cloudroom.db and legacy bb.db exist; using cloudroom.db",
          );
        }
        return targetPath;
      }
      rmSync(targetPath, { force: true });
      logger?.warn(
        { legacyPath, targetPath },
        "Removed empty 0-byte cloudroom.db placeholder before migrating legacy bb.db",
      );
    }

    if (!existsSync(legacyPath)) {
      return targetPath;
    }

    if (hasAnySqliteSidecar(targetPath)) {
      logger?.warn(
        { legacyPath, targetPath },
        "Deferring legacy database rename because target sidecar files already exist",
      );
      return resolveDeferredMigrationPath(legacyPath, targetPath);
    }

    // Verify ownership and 0600 permissions before opening the legacy file (#2537),
    // without creating a new bb.db if it disappeared.
    makeDatabaseFilesOwnerOnly(legacyPath, { createIfMissing: false });

    let checkpointIncomplete = false;
    let journalMode = "";
    try {
      const sqlite = new Database(legacyPath, { fileMustExist: true });
      try {
        sqlite.pragma("busy_timeout = 1000");
        journalMode = String(
          sqlite.pragma("journal_mode", { simple: true }) ?? "",
        ).toLowerCase();
        const rows = sqlite.pragma("wal_checkpoint(TRUNCATE)") as Array<{
          busy?: number;
          checkpointed?: number;
          log?: number;
        }>;
        const result = rows[0];
        const busy = result?.busy ?? 0;
        const log = result?.log ?? 0;
        const checkpointed = result?.checkpointed ?? 0;
        checkpointIncomplete = busy !== 0 || (log > 0 && checkpointed < log);
      } finally {
        sqlite.close();
      }
    } catch (error) {
      const resolved = resolveDeferredMigrationPath(legacyPath, targetPath);
      if (resolved === targetPath) return targetPath;
      logger?.warn(
        { err: error, legacyPath, targetPath },
        "Deferring legacy database rename until next launch",
      );
      return resolved;
    }

    const hasActiveSidecar =
      (["-wal", "-journal"] as const).some((suffix) => {
        const info = statSync(`${legacyPath}${suffix}`, {
          throwIfNoEntry: false,
        });
        return info !== undefined && info.size > 0;
      }) ||
      (journalMode === "wal" && existsSync(`${legacyPath}-shm`));
    if (checkpointIncomplete || hasActiveSidecar) {
      const resolved = resolveDeferredMigrationPath(legacyPath, targetPath);
      if (resolved === targetPath) return targetPath;
      logger?.warn(
        { checkpointIncomplete, legacyPath, targetPath },
        "Deferring legacy database rename because WAL or journal is still active",
      );
      return resolved;
    }

    try {
      for (const suffix of ["-wal", "-journal"] as const) {
        const sidecar = `${legacyPath}${suffix}`;
        const info = statSync(sidecar, { throwIfNoEntry: false });
        if (info !== undefined && info.size === 0) {
          rmSync(sidecar, { force: true });
        }
      }
      // linkSync fails with EEXIST instead of overwriting an existing target.
      linkSync(legacyPath, targetPath);
    } catch (error) {
      const resolved = resolveDeferredMigrationPath(legacyPath, targetPath);
      if (resolved === targetPath) return targetPath;
      logger?.warn(
        { err: error, legacyPath, targetPath },
        "Could not migrate legacy database file; continuing with legacy path",
      );
      return resolved;
    }

    try {
      unlinkSync(legacyPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        logger?.warn(
          { err: error, legacyPath, targetPath },
          "Migrated database to cloudroom.db but could not remove legacy bb.db link",
        );
      }
    }

    logger?.info(
      { legacyPath, targetPath },
      "Migrated legacy database file to cloudroom.db",
    );
    return targetPath;
  } finally {
    rmSync(lockPath, { force: true });
  }
}

interface TransactionCommitQueue {
  callbacks: (() => void)[];
  depth: number;
}

const transactionCommitQueues = new WeakMap<object, TransactionCommitQueue>();

function resolveSqliteClient(
  db: DbQueryConnection,
): { inTransaction?: boolean } | null {
  const candidate = db as unknown as {
    $client?: { inTransaction?: boolean };
    session?: { client?: { inTransaction?: boolean } };
  };
  return candidate.$client ?? candidate.session?.client ?? null;
}

/**
 * Runs `callback` immediately when outside a SQLite transaction, or defers it until
 * the outermost `db.transaction(...)` commits. Callbacks queued inside a rolled-back
 * transaction (or failed nested savepoint) are discarded automatically.
 */
export function runAfterTransactionCommit(
  db: DbQueryConnection,
  callback: () => void,
): void {
  const client = resolveSqliteClient(db);
  if (!client) {
    callback();
    return;
  }
  const queue = transactionCommitQueues.get(client);
  if (queue && queue.depth > 0) {
    queue.callbacks.push(callback);
    return;
  }
  if (client.inTransaction) {
    // Raw BEGIN/ROLLBACK outside db.transaction: cannot observe commit reliably; skip side effects.
    return;
  }
  callback();
}

function wrapTransactionForPostCommit<T extends { transaction: (...args: never[]) => unknown }>(
  target: T,
  client: object,
): void {
  const original = target.transaction.bind(target) as (
    fn: (tx: unknown) => unknown,
    config?: unknown,
  ) => unknown;
  (target as { transaction: unknown }).transaction = (
    fn: (tx: unknown) => unknown,
    config?: unknown,
  ) => {
    let queue = transactionCommitQueues.get(client);
    if (!queue) {
      queue = { callbacks: [], depth: 0 };
      transactionCommitQueues.set(client, queue);
    }
    const startIndex = queue.callbacks.length;
    queue.depth += 1;
    let committed = false;
    try {
      const result = original((tx) => {
        if (tx && typeof (tx as { transaction?: unknown }).transaction === "function") {
          wrapTransactionForPostCommit(
            tx as { transaction: (...args: never[]) => unknown },
            client,
          );
        }
        return fn(tx);
      }, config);
      committed = true;
      return result;
    } catch (error) {
      queue.callbacks.length = startIndex;
      throw error;
    } finally {
      queue.depth -= 1;
      if (queue.depth === 0) {
        const pending = committed ? queue.callbacks.splice(0) : [];
        queue.callbacks.length = 0;
        for (const callback of pending) {
          try {
            callback();
          } catch {
            // Post-commit observers are best-effort and must not turn a committed tx into an error.
          }
        }
      }
    }
  };
}

export function createConnection(
  source: string | Buffer = "cloudroom.db",
  options: CreateConnectionOptions = {},
) {
  if (typeof source === "string") makeDatabaseFilesOwnerOnly(source);
  const sqlite = new Database(source);

  sqlite.pragma("auto_vacuum = INCREMENTAL");
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("synchronous = NORMAL");
  sqlite.pragma(`cache_size = -${SQLITE_CACHE_SIZE_KIB}`);
  sqlite.pragma(`mmap_size = ${SQLITE_MMAP_SIZE_BYTES}`);
  sqlite.pragma(`wal_autocheckpoint = ${SQLITE_WAL_AUTOCHECKPOINT_PAGES}`);
  sqlite.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  try {
    sqlite.pragma("optimize = 0x10002");
  } catch {
    sqlite.pragma("optimize");
  }
  registerEventStatusSqlFunctions(sqlite);
  registerHostPathSqlFunctions(sqlite);
  instrumentSqliteClient(sqlite, options);

  const db = drizzle({ client: sqlite, schema });
  wrapTransactionForPostCommit(db, sqlite);

  return db;
}

export function optimizeDatabase(db: DbConnection): void {
  db.$client.pragma("optimize");
}
