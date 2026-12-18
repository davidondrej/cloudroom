import { asc, eq, lte, notInArray } from "drizzle-orm";
import type { DbConnection } from "../connection.js";
import { pluginSchedules as schedules } from "../schema.js";
import {
  allOf,
  deleteWhere,
  findManyRows,
  updateManyRows,
  upsertRow,
} from "./table-ops.js";

export type PluginScheduleRow = typeof schedules.$inferSelect;

export function upsertPluginSchedule(
  db: DbConnection,
  args: { cron: string; name: string; nextRunAt: number; pluginId: string },
): void {
  const updatedAt = Date.now();
  upsertRow(db, schedules, {
    target: [schedules.pluginId, schedules.name],
    values: {
      cron: args.cron,
      name: args.name,
      nextRunAt: args.nextRunAt,
      pluginId: args.pluginId,
      updatedAt,
    },
    set: { cron: args.cron, nextRunAt: args.nextRunAt, updatedAt },
  });
}

export function prunePluginSchedules(
  db: DbConnection,
  pluginId: string,
  keepNames: string[],
): void {
  deleteWhere(
    db,
    schedules,
    allOf(
      eq(schedules.pluginId, pluginId),
      keepNames.length > 0 ? notInArray(schedules.name, keepNames) : undefined,
    ),
  );
}

export function deletePluginSchedules(
  db: DbConnection,
  pluginId: string,
): void {
  deleteWhere(db, schedules, eq(schedules.pluginId, pluginId));
}

export function listPluginSchedules(
  db: DbConnection,
  pluginId?: string,
): PluginScheduleRow[] {
  return findManyRows(db, schedules, {
    where: pluginId === undefined ? undefined : eq(schedules.pluginId, pluginId),
    orderBy: [asc(schedules.pluginId), asc(schedules.name)],
  });
}

export function listDuePluginSchedules(
  db: DbConnection,
  args: { limit: number; now: number },
): PluginScheduleRow[] {
  return findManyRows(db, schedules, {
    where: lte(schedules.nextRunAt, args.now),
    orderBy: [asc(schedules.nextRunAt), asc(schedules.pluginId)],
    limit: args.limit,
  });
}

export function claimPluginScheduledRun(
  db: DbConnection,
  args: {
    expectedNextRunAt: number;
    name: string;
    newNextRunAt: number;
    now: number;
    pluginId: string;
  },
): boolean {
  return (
    updateManyRows(
      db,
      schedules,
      allOf(
        eq(schedules.pluginId, args.pluginId),
        eq(schedules.name, args.name),
        eq(schedules.nextRunAt, args.expectedNextRunAt),
      ),
      {
        lastError: null,
        lastRunAt: args.now,
        lastStatus: "running",
        nextRunAt: args.newNextRunAt,
        updatedAt: args.now,
      },
    ) > 0
  );
}

export function recordPluginScheduleResult(
  db: DbConnection,
  args: {
    error: string | null;
    name: string;
    now: number;
    pluginId: string;
    status: "ok" | "error";
  },
): void {
  updateManyRows(
    db,
    schedules,
    allOf(eq(schedules.pluginId, args.pluginId), eq(schedules.name, args.name)),
    { lastError: args.error, lastStatus: args.status, updatedAt: args.now },
  );
}
