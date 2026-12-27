import type { PluginCatalogAuthor } from "@cloudroom/server-contract";
import type { PluginCatalogSearchEntry } from "@/hooks/queries/plugin-catalog-queries";

type MarketplaceAuthorEntry = Pick<
  PluginCatalogSearchEntry,
  "author" | "marketplace"
>;

export function pluginAuthorGithub(
  author: PluginCatalogAuthor | null,
): string | null {
  return author?.github ?? null;
}

export function pluginMarketplaceAuthorKey(
  entry: MarketplaceAuthorEntry,
): string | null {
  const author = entry.author;
  if (!author) return null;
  const handle = pluginAuthorGithub(author);
  const qualifier =
    handle !== null ? `github:${handle.toLowerCase()}` : `name:${author.name}`;
  return `${entry.marketplace.length}:${entry.marketplace}:${qualifier}`;
}

export function entriesByMarketplaceAuthor<
  TEntry extends MarketplaceAuthorEntry,
>(entries: readonly TEntry[], authorKey: string): TEntry[] {
  return entries.filter(
    (candidate) => pluginMarketplaceAuthorKey(candidate) === authorKey,
  );
}

/** True for official marketplace plugins adapted from an external author. */
export function pluginImprovedByCloudroom(
  entry: MarketplaceAuthorEntry,
): boolean {
  return (
    entry.marketplace === "room-official" &&
    entry.author !== null &&
    entry.author.name !== "Cloudroom"
  );
}
