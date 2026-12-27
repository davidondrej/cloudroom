import { eq } from "drizzle-orm";
import type { DbConnection, DbQueryConnection } from "../connection.js";
import { uiPreferences } from "../schema.js";
import { findProjectedMany, findProjectedOne, upsertRow } from "./table-ops.js";

export interface StoredUiPreference {
  key: string;
  revision: number;
  valueJson: string;
}

export type ReplaceUiPreferenceResult =
  | { outcome: "updated"; revision: number }
  | { outcome: "conflict"; revision: number };

const PREF_COLUMNS = {
  key: uiPreferences.key,
  revision: uiPreferences.revision,
  valueJson: uiPreferences.valueJson,
};

function currentRevisionOf(db: DbQueryConnection, key: string): number {
  const row = findProjectedOne<{ revision: number }>(
    db,
    uiPreferences,
    { revision: uiPreferences.revision },
    eq(uiPreferences.key, key),
  );
  return row?.revision ?? 0;
}

function savePreference(
  db: DbQueryConnection,
  key: string,
  revision: number,
  valueJson: string,
): void {
  const updatedAt = Date.now();
  upsertRow(db, uiPreferences, {
    target: uiPreferences.key,
    values: { key, revision, valueJson, updatedAt },
    set: { revision, valueJson, updatedAt },
  });
}

export function listStoredUiPreferences(
  db: DbConnection,
): StoredUiPreference[] {
  return findProjectedMany<StoredUiPreference>(db, uiPreferences, PREF_COLUMNS);
}

export function replaceStoredUiPreference(
  db: DbConnection,
  args: { expectedRevision: number; key: string; valueJson: string },
): ReplaceUiPreferenceResult {
  return db.transaction((tx) => {
    const rev = currentRevisionOf(tx, args.key);
    if (rev !== args.expectedRevision) {
      return { outcome: "conflict", revision: rev };
    }
    const next = rev + 1;
    savePreference(tx, args.key, next, args.valueJson);
    return { outcome: "updated", revision: next };
  });
}

export function overwriteStoredUiPreference(
  db: DbConnection,
  args: { key: string; valueJson: string },
): { revision: number } {
  return db.transaction((tx) => {
    const next = currentRevisionOf(tx, args.key) + 1;
    savePreference(tx, args.key, next, args.valueJson);
    return { revision: next };
  });
}
