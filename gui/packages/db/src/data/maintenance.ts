import { eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { DbConnection } from "../connection.js";
import {
  environments,
  pendingInteractions,
  projects,
  threads,
} from "../schema.js";
import { getCachedStatement } from "./statement-cache.js";
import { allOf, countRows } from "./table-ops.js";

export const DATABASE_COMPACTION_MIN_RECLAIMABLE_BYTES = 128 * 1024 * 1024;
export const DATABASE_COMPACTION_MIN_RECLAIMABLE_RATIO = 0.15;
export const DATABASE_INCREMENTAL_VACUUM_MIN_FREELIST_PAGES = 1_024;
export const DATABASE_INCREMENTAL_VACUUM_MAX_PAGES = 2_000;
export const DATABASE_MAINTENANCE_BUSY_TIMEOUT_MS = 100;

const LEGACY_TABLES = [
  "client_turn_requests",
  "environment_operations",
  "host_daemon_command_attempts",
  "host_daemon_commands",
  "project_operations",
  "thread_operations",
] as const;
const LEGACY_TABLE_ALLOWLIST = new Set<string>(LEGACY_TABLES);
const LEGACY_TABLE_IN_CLAUSE = LEGACY_TABLES.map((t) => `'${t}'`).join(", ");

export type DatabaseAutoVacuumMode = "none" | "full" | "incremental";

export interface DatabaseMaintenanceActivity {
  activeCommandCount: number;
  activeEnvironmentProvisioningCount: number;
  activePendingInteractionCount: number;
  activeProjectDeletionCount: number;
  activeThreadCount: number;
  activeThreadProvisioningCount: number;
}

export interface DatabaseFreelistStats {
  databaseBytes: number;
  freelistBytes: number;
  freelistCount: number;
  pageCount: number;
  pageSize: number;
}

export interface DatabaseCompactionDecisionArgs {
  minReclaimableBytes: number;
  minReclaimableRatio: number;
  stats: DatabaseFreelistStats;
}

export interface DatabaseIncrementalVacuumDecisionArgs {
  minFreelistPages: number;
  stats: DatabaseFreelistStats;
}

export interface CompactDatabaseResult {
  after: DatabaseFreelistStats;
  before: DatabaseFreelistStats;
}

export interface IncrementalVacuumResult {
  after: DatabaseFreelistStats;
  before: DatabaseFreelistStats;
}

export interface RunIncrementalVacuumArgs {
  maxPages: number;
}

export interface DropDeferredLegacyTablesResult {
  droppedTables: string[];
}

function pragmaInt(db: DbConnection, pragma: string, col: string): number {
  const row = getCachedStatement<[], Record<string, number>>(
    db,
    `PRAGMA ${pragma}`,
  ).get();
  return row?.[col] ?? 0;
}

function runWithMaintenanceTimeout<T>(db: DbConnection, fn: () => T): T {
  const saved = pragmaInt(db, "busy_timeout", "timeout");
  db.$client.exec(`PRAGMA busy_timeout = ${DATABASE_MAINTENANCE_BUSY_TIMEOUT_MS}`);
  try {
    return fn();
  } finally {
    db.$client.exec(`PRAGMA busy_timeout = ${saved}`);
  }
}

function measureBeforeAfter(
  db: DbConnection,
  step: () => void,
): { after: DatabaseFreelistStats; before: DatabaseFreelistStats } {
  return runWithMaintenanceTimeout(db, () => {
    const before = getDatabaseFreelistStats(db);
    step();
    return { before, after: getDatabaseFreelistStats(db) };
  });
}

export function getDatabaseMaintenanceActivity(
  db: DbConnection,
): DatabaseMaintenanceActivity {
  return {
    activeCommandCount: 0,
    activeThreadCount: countRows(
      db,
      threads,
      allOf(
        inArray(threads.status, ["active", "starting"]),
        isNull(threads.deletedAt),
      ),
    ),
    activeProjectDeletionCount: countRows(
      db,
      projects,
      isNotNull(projects.deletedAt),
    ),
    activeEnvironmentProvisioningCount: countRows(
      db,
      environments,
      eq(environments.status, "provisioning"),
    ),
    activeThreadProvisioningCount: countRows(
      db,
      threads,
      eq(threads.status, "starting"),
    ),
    activePendingInteractionCount: countRows(
      db,
      pendingInteractions,
      inArray(pendingInteractions.status, ["pending", "resolving"]),
    ),
  };
}

export function isDatabaseMaintenanceIdle(
  activity: DatabaseMaintenanceActivity,
): boolean {
  return Object.values(activity).every((count) => count === 0);
}

export function listDeferredLegacyTables(db: DbConnection): string[] {
  const rows = getCachedStatement<[], { name: string }>(
    db,
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${LEGACY_TABLE_IN_CLAUSE}) ORDER BY name`,
  ).all();
  return rows.map((r) => r.name).filter((n) => LEGACY_TABLE_ALLOWLIST.has(n));
}

export function dropDeferredLegacyTables(
  db: DbConnection,
): DropDeferredLegacyTablesResult {
  return runWithMaintenanceTimeout(db, () => {
    const droppedTables = listDeferredLegacyTables(db);
    if (droppedTables.length === 0) {
      return { droppedTables };
    }
    const fkEnabled = pragmaInt(db, "foreign_keys", "foreign_keys") === 1;
    db.$client.pragma("foreign_keys = OFF");
    try {
      for (const table of droppedTables) {
        const quoted = `"${table.replaceAll('"', '""')}"`;
        db.$client.prepare(`DROP TABLE IF EXISTS ${quoted}`).run();
      }
    } finally {
      db.$client.pragma(`foreign_keys = ${fkEnabled ? "ON" : "OFF"}`);
    }
    return { droppedTables };
  });
}

export function getDatabaseFreelistStats(
  db: DbConnection,
): DatabaseFreelistStats {
  const pageCount = pragmaInt(db, "page_count", "page_count");
  const pageSize = pragmaInt(db, "page_size", "page_size");
  const freelistCount = pragmaInt(db, "freelist_count", "freelist_count");
  return {
    databaseBytes: pageCount * pageSize,
    freelistBytes: freelistCount * pageSize,
    freelistCount,
    pageCount,
    pageSize,
  };
}

export function shouldCompactDatabase(
  args: DatabaseCompactionDecisionArgs,
): boolean {
  const { databaseBytes, freelistBytes } = args.stats;
  return (
    databaseBytes > 0 &&
    freelistBytes >= args.minReclaimableBytes &&
    freelistBytes / databaseBytes >= args.minReclaimableRatio
  );
}

export function shouldRunIncrementalVacuum(
  args: DatabaseIncrementalVacuumDecisionArgs,
): boolean {
  return args.stats.freelistCount >= args.minFreelistPages;
}

const AUTO_VACUUM_LABELS: Record<number, DatabaseAutoVacuumMode> = {
  1: "full",
  2: "incremental",
};

export function getDatabaseAutoVacuumMode(
  db: DbConnection,
): DatabaseAutoVacuumMode {
  return AUTO_VACUUM_LABELS[pragmaInt(db, "auto_vacuum", "auto_vacuum")] ?? "none";
}

export function compactDatabase(db: DbConnection): CompactDatabaseResult {
  return measureBeforeAfter(db, () => {
    db.$client.exec(
      "PRAGMA auto_vacuum = INCREMENTAL; PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);",
    );
    try {
      db.$client.exec("PRAGMA optimize");
    } catch {
      // Ignore optimize errors during maintenance compaction.
    }
  });
}

export function runIncrementalVacuum(
  db: DbConnection,
  args: RunIncrementalVacuumArgs,
): IncrementalVacuumResult {
  return measureBeforeAfter(db, () => {
    db.$client.exec(
      `PRAGMA incremental_vacuum(${args.maxPages}); PRAGMA wal_checkpoint(PASSIVE);`,
    );
  });
}
