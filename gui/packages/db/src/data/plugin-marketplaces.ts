import { and, asc, eq } from "drizzle-orm";
import type { DbConnection, DbQueryConnection } from "../connection.js";
import { pluginMarketplaceIcons, pluginMarketplaces } from "../schema.js";
import {
  stripPluginGitUrlCredentials,
  stripTextGitUrlCredentials,
} from "./plugins.js";

export type PluginMarketplaceSourceKind = "https" | "git" | "path";

export type PluginMarketplaceRow = typeof pluginMarketplaces.$inferSelect;

export type UpsertPluginMarketplaceInput = Omit<
  PluginMarketplaceRow,
  "createdAt" | "updatedAt"
>;

export type PluginMarketplaceIconRow = typeof pluginMarketplaceIcons.$inferSelect;

export type UpsertPluginMarketplaceIconInput = Omit<
  PluginMarketplaceIconRow,
  "updatedAt"
>;

// Git marketplaces saved before #1935 can hold a token in their URL. Strip it
// on read so it never reaches git argv or the API (same as installed plugins).
function withoutUrlCredentials(
  row: PluginMarketplaceRow,
): PluginMarketplaceRow {
  return {
    ...row,
    manifestUrl: stripPluginGitUrlCredentials(row.manifestUrl),
    lastError: row.lastError && stripTextGitUrlCredentials(row.lastError),
  };
}

export function getPluginMarketplace(
  db: DbQueryConnection,
  name: string,
): PluginMarketplaceRow | undefined {
  const row = db
    .select()
    .from(pluginMarketplaces)
    .where(eq(pluginMarketplaces.name, name))
    .get();
  return row && withoutUrlCredentials(row);
}

export function listPluginMarketplaces(
  db: DbQueryConnection,
): PluginMarketplaceRow[] {
  return db
    .select()
    .from(pluginMarketplaces)
    .orderBy(asc(pluginMarketplaces.name))
    .all()
    .map(withoutUrlCredentials);
}

export function deletePluginMarketplace(
  db: DbQueryConnection,
  name: string,
): boolean {
  db.delete(pluginMarketplaceIcons)
    .where(eq(pluginMarketplaceIcons.marketplaceName, name))
    .run();
  return (
    db.delete(pluginMarketplaces).where(eq(pluginMarketplaces.name, name)).run()
      .changes > 0
  );
}

export function upsertPluginMarketplace(
  db: DbQueryConnection,
  input: UpsertPluginMarketplaceInput,
): PluginMarketplaceRow {
  const now = Date.now();
  const { name, ...columns } = input;
  db.insert(pluginMarketplaces)
    .values({ name, ...columns, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: pluginMarketplaces.name,
      set: { ...columns, updatedAt: now },
    })
    .run();
  const row = getPluginMarketplace(db, name);
  if (row === undefined) {
    throw new Error(`plugin marketplace "${name}" missing after upsert`);
  }
  return row;
}

export function recordPluginMarketplaceRefreshFailure(
  db: DbConnection,
  name: string,
  attemptedAt: number,
  error: string,
): PluginMarketplaceRow | undefined {
  db.update(pluginMarketplaces)
    .set({
      lastAttemptedRefreshAt: attemptedAt,
      lastError: error,
      updatedAt: attemptedAt,
    })
    .where(eq(pluginMarketplaces.name, name))
    .run();
  return getPluginMarketplace(db, name);
}

export interface PluginMarketplaceIconMetadata {
  entryId: string;
  contentType: string;
  contentHash: string;
}

export function listPluginMarketplaceIconMetadata(
  db: DbQueryConnection,
  marketplaceName: string,
): PluginMarketplaceIconMetadata[] {
  return db
    .select({
      entryId: pluginMarketplaceIcons.entryId,
      contentType: pluginMarketplaceIcons.contentType,
      contentHash: pluginMarketplaceIcons.contentHash,
    })
    .from(pluginMarketplaceIcons)
    .where(eq(pluginMarketplaceIcons.marketplaceName, marketplaceName))
    .all();
}

export function listPluginMarketplaceIcons(
  db: DbQueryConnection,
  marketplaceName: string,
): PluginMarketplaceIconRow[] {
  return db
    .select()
    .from(pluginMarketplaceIcons)
    .where(eq(pluginMarketplaceIcons.marketplaceName, marketplaceName))
    .all();
}

export function getPluginMarketplaceIcon(
  db: DbQueryConnection,
  marketplaceName: string,
  entryId: string,
): PluginMarketplaceIconRow | undefined {
  return db
    .select()
    .from(pluginMarketplaceIcons)
    .where(
      and(
        eq(pluginMarketplaceIcons.marketplaceName, marketplaceName),
        eq(pluginMarketplaceIcons.entryId, entryId),
      ),
    )
    .get();
}

function upsertPluginMarketplaceIcon(
  db: DbQueryConnection,
  input: UpsertPluginMarketplaceIconInput,
): void {
  const now = Date.now();
  db.insert(pluginMarketplaceIcons)
    .values({ ...input, updatedAt: now })
    .onConflictDoUpdate({
      target: [
        pluginMarketplaceIcons.marketplaceName,
        pluginMarketplaceIcons.entryId,
      ],
      set: {
        sourceUrl: input.sourceUrl,
        contentType: input.contentType,
        etag: input.etag,
        contentHash: input.contentHash,
        bytes: input.bytes,
        updatedAt: now,
      },
    })
    .run();
}

export function replacePluginMarketplaceIcons(
  db: DbQueryConnection,
  marketplaceName: string,
  icons: readonly UpsertPluginMarketplaceIconInput[],
): void {
  db.delete(pluginMarketplaceIcons)
    .where(eq(pluginMarketplaceIcons.marketplaceName, marketplaceName))
    .run();
  for (const icon of icons) upsertPluginMarketplaceIcon(db, icon);
}
