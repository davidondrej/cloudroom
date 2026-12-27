import { asc, eq, sql } from "drizzle-orm";
import type { DbConnection } from "../connection.js";
import { pluginKv as kvTable, pluginSettings as settingsTable } from "../schema.js";
import { likePrefixPattern } from "./sql-like.js";
import {
  allOf,
  deleteWhere,
  findManyRows,
  findOneRow,
  upsertRow,
} from "./table-ops.js";

export type PluginKvRow = typeof kvTable.$inferSelect;
export type PluginSettingRow = typeof settingsTable.$inferSelect;

const byKvKey = (pluginId: string, key: string) =>
  allOf(eq(kvTable.pluginId, pluginId), eq(kvTable.key, key));

const bySettingKey = (pluginId: string, key: string) =>
  allOf(eq(settingsTable.pluginId, pluginId), eq(settingsTable.key, key));

export function getPluginKvValue(
  db: DbConnection,
  pluginId: string,
  key: string,
): string | undefined {
  return findOneRow(db, kvTable, byKvKey(pluginId, key))?.value;
}

export function setPluginKvValue(
  db: DbConnection,
  pluginId: string,
  key: string,
  value: string,
): void {
  const updatedAt = Date.now();
  upsertRow(db, kvTable, {
    target: [kvTable.pluginId, kvTable.key],
    values: { key, pluginId, updatedAt, value },
    set: { updatedAt, value },
  });
}

export function deletePluginKvValue(
  db: DbConnection,
  pluginId: string,
  key: string,
): boolean {
  return deleteWhere(db, kvTable, byKvKey(pluginId, key)) > 0;
}

export function listPluginKvKeys(
  db: DbConnection,
  pluginId: string,
  prefix?: string,
): string[] {
  const where = allOf(
    eq(kvTable.pluginId, pluginId),
    prefix
      ? sql`${kvTable.key} LIKE ${likePrefixPattern(prefix)} ESCAPE '\\'`
      : undefined,
  );
  return findManyRows(db, kvTable, { where, orderBy: [asc(kvTable.key)] }).map(
    (entry) => entry.key,
  );
}

export function listPluginKvRows(
  db: DbConnection,
  pluginId: string,
): PluginKvRow[] {
  return findManyRows(db, kvTable, {
    where: eq(kvTable.pluginId, pluginId),
    orderBy: [asc(kvTable.key)],
  });
}

export function getPluginSettingsValues(
  db: DbConnection,
  pluginId: string,
): Record<string, string> {
  const rows = findManyRows(db, settingsTable, {
    where: eq(settingsTable.pluginId, pluginId),
  });
  return Object.fromEntries(rows.map((entry) => [entry.key, entry.value]));
}

export function setPluginSettingsValues(
  db: DbConnection,
  pluginId: string,
  values: Record<string, string | null>,
): void {
  const updatedAt = Date.now();
  db.transaction((tx) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === null) {
        deleteWhere(tx, settingsTable, bySettingKey(pluginId, key));
      } else {
        upsertRow(tx, settingsTable, {
          target: [settingsTable.pluginId, settingsTable.key],
          values: { key, pluginId, updatedAt, value },
          set: { updatedAt, value },
        });
      }
    }
  });
}

export function deleteAllPluginSettings(
  db: DbConnection,
  pluginId: string,
): void {
  deleteWhere(db, settingsTable, eq(settingsTable.pluginId, pluginId));
}

export function listPluginSettingRows(
  db: DbConnection,
  pluginId: string,
): PluginSettingRow[] {
  return findManyRows(db, settingsTable, {
    where: eq(settingsTable.pluginId, pluginId),
    orderBy: [asc(settingsTable.key)],
  });
}
