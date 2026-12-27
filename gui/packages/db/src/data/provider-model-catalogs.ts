import { eq, lt, ne } from "drizzle-orm";
import type { DbConnection } from "../connection.js";
import { providerModelCatalogs as catalogs } from "../schema.js";
import { allOf, deleteWhere, findOneRow, upsertRow } from "./table-ops.js";

export type StoredProviderModelCatalog = typeof catalogs.$inferSelect;
export type ProviderModelCatalogRowKey = Pick<
  StoredProviderModelCatalog,
  "hostId" | "providerId" | "scopeKey"
>;

function byCatalogKey(key: ProviderModelCatalogRowKey) {
  return allOf(
    eq(catalogs.hostId, key.hostId),
    eq(catalogs.providerId, key.providerId),
    eq(catalogs.scopeKey, key.scopeKey),
  );
}

export function getStoredProviderModelCatalog(
  db: DbConnection,
  key: ProviderModelCatalogRowKey,
): StoredProviderModelCatalog | null {
  return findOneRow(db, catalogs, byCatalogKey(key));
}

export function replaceStoredProviderModelCatalog(
  db: DbConnection,
  args: {
    pruneWorkspaceRowsFetchedBefore: number | null;
    row: StoredProviderModelCatalog;
  },
): void {
  const { pruneWorkspaceRowsFetchedBefore: cutoff, row } = args;
  db.transaction((tx) => {
    upsertRow(tx, catalogs, {
      target: [catalogs.hostId, catalogs.providerId, catalogs.scopeKey],
      values: row,
      set: {
        fetchedAt: row.fetchedAt,
        fingerprint: row.fingerprint,
        modelsJson: row.modelsJson,
        selectedOnlyModelsJson: row.selectedOnlyModelsJson,
      },
    });
    if (cutoff === null) {
      return;
    }
    deleteWhere(
      tx,
      catalogs,
      allOf(
        eq(catalogs.hostId, row.hostId),
        eq(catalogs.providerId, row.providerId),
        ne(catalogs.scopeKey, ""),
        lt(catalogs.fetchedAt, cutoff),
      ),
    );
  });
}

export function deleteStoredProviderModelCatalogsForHost(
  db: DbConnection,
  hostId: string,
): void {
  deleteWhere(db, catalogs, eq(catalogs.hostId, hostId));
}
