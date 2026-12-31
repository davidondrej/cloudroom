import Database from "better-sqlite3";
import { chmodSync, closeSync, lstatSync, openSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { drizzle } from "drizzle-orm/better-sqlite3";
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
export const SQLITE_CACHE_SIZE_KIB = 262_144;
export const SQLITE_MMAP_SIZE_BYTES = 1_073_741_824;
export const SQLITE_BUSY_TIMEOUT_MS = 5_000;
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

// Every thread's history is in the database, so other accounts on this computer
// must not read it (#2537). SQLite gives its -wal, -shm and -journal files the
// database file's mode, so the file is made 0600 before SQLite opens it, and
// existing files are fixed at every start. Windows has no mode bits.
function makeDatabaseFilesOwnerOnly(path: string): void {
  if (process.platform === "win32" || path === ":memory:" || path === "") {
    return;
  }
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    // A missing folder is left to SQLite, which reports it.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST" && code !== "ENOENT") throw error;
  }
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = `${path}${suffix}`;
    const info = statSync(file, { throwIfNoEntry: false });
    if (info === undefined) continue;
    if (info.uid !== process.getuid?.()) {
      throw new Error(`${file} must be owned by this account`);
    }
    if ((info.mode & 0o077) !== 0) chmodSync(file, 0o600);
  }
}

// Keep the established bapX filename so rolling back the executable reopens
// the same database and retains writes from the newer release. Never choose an
// alternate upstream filename automatically: it may contain newer WAL writes.
function assertDatabasePath(source: string): void {
  if (source === ":memory:" || source === "") return;
  const upstream = "cloudroom.db"; // Legacy upstream migration recovery only.
  if (basename(source) === upstream) {
    throw new Error("Refusing the alternate upstream database path; reconcile offline to bb.db first.");
  }
  if (basename(source) !== "bb.db") return;
  const alternate = join(dirname(source), upstream);
  for (const suffix of ["", "-wal", "-shm", "-journal", ".migrate.lock"]) {
    // lstat also sees a dangling symlink. Do not open/create a rival database.
    if (lstatSync(`${alternate}${suffix}`, { throwIfNoEntry: false })) {
      throw new Error(
        "Alternate upstream database files exist. Stop all runners and reconcile both database file sets offline before opening bb.db; no files were changed.",
      );
    }
  }
}

export function createConnection(
  source: string | Buffer = "bb.db",
  options: CreateConnectionOptions = {},
) {
  if (typeof source === "string") {
    assertDatabasePath(source);
    makeDatabaseFilesOwnerOnly(source);
  }
  const sqlite = new Database(source);

  sqlite.pragma("auto_vacuum = INCREMENTAL");
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("synchronous = NORMAL");
  sqlite.pragma(`cache_size = -${SQLITE_CACHE_SIZE_KIB}`);
  sqlite.pragma(`mmap_size = ${SQLITE_MMAP_SIZE_BYTES}`);
  sqlite.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  registerHostPathSqlFunctions(sqlite);
  instrumentSqliteClient(sqlite, options);

  const db = drizzle({ client: sqlite, schema });

  return db;
}
