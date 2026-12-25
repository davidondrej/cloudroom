import { eq } from "drizzle-orm";
import type { DbConnection } from "../connection.js";
import { threadTabs as tabsTable } from "../schema.js";
import { findOneRow, upsertRow } from "./table-ops.js";

export interface StoredThreadTabs {
  revision: number;
  tabsJson: string;
}

export type ReplaceThreadTabsResult =
  | { outcome: "updated"; revision: number }
  | { outcome: "conflict"; revision: number };

export function getStoredThreadTabs(
  db: DbConnection,
  threadId: string,
): StoredThreadTabs | null {
  const row = findOneRow(db, tabsTable, eq(tabsTable.threadId, threadId));
  return row ? { revision: row.revision, tabsJson: row.tabsJson } : null;
}

export function replaceStoredThreadTabs(
  db: DbConnection,
  args: { expectedRevision: number; tabsJson: string; threadId: string },
): ReplaceThreadTabsResult {
  return db.transaction((tx) => {
    const current =
      findOneRow(tx, tabsTable, eq(tabsTable.threadId, args.threadId))
        ?.revision ?? 0;
    if (current !== args.expectedRevision) {
      return { outcome: "conflict", revision: current };
    }
    const revision = current + 1;
    const updatedAt = Date.now();
    upsertRow(tx, tabsTable, {
      target: tabsTable.threadId,
      values: {
        revision,
        tabsJson: args.tabsJson,
        threadId: args.threadId,
        updatedAt,
      },
      set: { revision, tabsJson: args.tabsJson, updatedAt },
    });
    return { outcome: "updated", revision };
  });
}
