import { asc, eq } from "drizzle-orm";
import type { DbConnection, DbQueryConnection } from "../connection.js";
import {
  pluginMarketplaceIcons as iconTable,
  pluginMarketplaces as marketplaceTable,
} from "../schema.js";
import {
  stripPluginGitUrlCredentials,
  stripTextGitUrlCredentials,
} from "./plugins.js";
import {
  allOf,
  deleteWhere,
  findManyRows,
  findOneRow,
  updateManyRows,
  upsertRow,
} from "./table-ops.js";

export type PluginMarketplaceSourceKind = "https" | "git" | "path";
export type PluginMarketplaceRow = typeof marketplaceTable.$inferSelect;
export type UpsertPluginMarketplaceInput = Omit<
  PluginMarketplaceRow,
  "createdAt" | "updatedAt"
>;
export type PluginMarketplaceIconRow = typeof iconTable.$inferSelect;
export type UpsertPluginMarketplaceIconInput = Omit<
  PluginMarketplaceIconRow,
  "updatedAt"
>;

export interface PluginMarketplaceIconMetadata {
  contentHash: string;
  contentType: string;
  entryId: string;
}

function scrubMarketplace(row: PluginMarketplaceRow): PluginMarketplaceRow {
  return {
    ...row,
    lastError: row.lastError && stripTextGitUrlCredentials(row.lastError),
    manifestUrl: stripPluginGitUrlCredentials(row.manifestUrl),
  };
}

export function getPluginMarketplace(
  db: DbQueryConnection,
  name: string,
): PluginMarketplaceRow | undefined {
  const row = findOneRow(db, marketplaceTable, eq(marketplaceTable.name, name));
  return row ? scrubMarketplace(row) : undefined;
}

export function listPluginMarketplaces(
  db: DbQueryConnection,
): PluginMarketplaceRow[] {
  return findManyRows(db, marketplaceTable, {
    orderBy: [asc(marketplaceTable.name)],
  }).map(scrubMarketplace);
}

export function deletePluginMarketplace(
  db: DbQueryConnection,
  name: string,
): boolean {
  deleteWhere(db, iconTable, eq(iconTable.marketplaceName, name));
  return deleteWhere(db, marketplaceTable, eq(marketplaceTable.name, name)) > 0;
}

export function upsertPluginMarketplace(
  db: DbQueryConnection,
  input: UpsertPluginMarketplaceInput,
): PluginMarketplaceRow {
  const now = Date.now();
  const { name, ...fields } = input;
  upsertRow(db, marketplaceTable, {
    target: marketplaceTable.name,
    values: { ...fields, createdAt: now, name, updatedAt: now },
    set: { ...fields, updatedAt: now },
  });
  const saved = getPluginMarketplace(db, name);
  if (!saved) {
    throw new Error(`plugin marketplace "${name}" missing after upsert`);
  }
  return saved;
}

export function recordPluginMarketplaceRefreshFailure(
  db: DbConnection,
  name: string,
  attemptedAt: number,
  error: string,
): PluginMarketplaceRow | undefined {
  updateManyRows(db, marketplaceTable, eq(marketplaceTable.name, name), {
    lastAttemptedRefreshAt: attemptedAt,
    lastError: error,
    updatedAt: attemptedAt,
  });
  return getPluginMarketplace(db, name);
}

export function listPluginMarketplaceIconMetadata(
  db: DbQueryConnection,
  marketplaceName: string,
): PluginMarketplaceIconMetadata[] {
  return db
    .select({
      contentHash: iconTable.contentHash,
      contentType: iconTable.contentType,
      entryId: iconTable.entryId,
    })
    .from(iconTable)
    .where(eq(iconTable.marketplaceName, marketplaceName))
    .all();
}

export function listPluginMarketplaceIcons(
  db: DbQueryConnection,
  marketplaceName: string,
): PluginMarketplaceIconRow[] {
  return findManyRows(db, iconTable, {
    where: eq(iconTable.marketplaceName, marketplaceName),
  });
}

export function getPluginMarketplaceIcon(
  db: DbQueryConnection,
  marketplaceName: string,
  entryId: string,
): PluginMarketplaceIconRow | undefined {
  return (
    findOneRow(
      db,
      iconTable,
      allOf(
        eq(iconTable.marketplaceName, marketplaceName),
        eq(iconTable.entryId, entryId),
      ),
    ) ?? undefined
  );
}

export function replacePluginMarketplaceIcons(
  db: DbQueryConnection,
  marketplaceName: string,
  icons: readonly UpsertPluginMarketplaceIconInput[],
): void {
  deleteWhere(db, iconTable, eq(iconTable.marketplaceName, marketplaceName));
  for (const icon of icons) {
    const updatedAt = Date.now();
    upsertRow(db, iconTable, {
      target: [iconTable.marketplaceName, iconTable.entryId],
      values: { ...icon, updatedAt },
      set: {
        bytes: icon.bytes,
        contentHash: icon.contentHash,
        contentType: icon.contentType,
        etag: icon.etag,
        sourceUrl: icon.sourceUrl,
        updatedAt,
      },
    });
  }
}
