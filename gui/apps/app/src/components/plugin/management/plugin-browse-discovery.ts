import {
  PLUGIN_CATALOG_CATEGORIES,
  pluginCatalogCategory,
} from "@cloudroom/domain";
import type { PluginCatalogSearchEntry } from "@/hooks/queries/plugin-catalog-queries";
import type { PluginListItem } from "@/hooks/queries/plugin-settings-queries";

export type PluginListFilter = "all" | "installed" | "updates";

/** The catalog of the plugins Cloudroom builds itself. */
export const OFFICIAL_MARKETPLACE = "room-official";

export function pluginListFilter(value: string | null): PluginListFilter {
  return value === "installed" || value === "updates" ? value : "all";
}

export interface PluginListRow {
  key: string;
  pluginId: string;
  title: string;
  description: string;
  searchText: string;
  installed: boolean;
  entry: PluginCatalogSearchEntry | null;
  plugin: PluginListItem | null;
}

export interface PluginListGroup {
  key: string;
  label: string;
  rows: PluginListRow[];
}

const UNCATEGORIZED_GROUP = { key: "uncategorized", label: "More plugins" };
const NOT_IN_CATALOG_GROUP = { key: "not-in-catalog", label: "Your plugins" };

export function catalogEntryKey(entry: PluginCatalogSearchEntry): string {
  return `${entry.marketplace}/${entry.entryId}`;
}

function buildSearchText(
  parts: readonly (string | null | undefined)[],
): string {
  return parts.filter(Boolean).join(" ").toLowerCase();
}

export function pluginListRows(
  entries: readonly PluginCatalogSearchEntry[],
  plugins: readonly PluginListItem[],
): PluginListRow[] {
  const pluginsByCatalogKey = new Map<string, PluginListItem>();
  const pluginsById = new Map<string, PluginListItem>();
  for (const plugin of plugins) {
    if (!pluginsById.has(plugin.id)) pluginsById.set(plugin.id, plugin);
    if (
      plugin.catalogMarketplaceName !== null &&
      plugin.catalogEntryId !== null
    ) {
      const catalogKey = `${plugin.catalogMarketplaceName}/${plugin.catalogEntryId}/${plugin.id}`;
      if (!pluginsByCatalogKey.has(catalogKey)) {
        pluginsByCatalogKey.set(catalogKey, plugin);
      }
    }
  }
  const matchedPluginIds = new Set<string>();
  const rows: PluginListRow[] = [];
  for (const entry of entries) {
    if (!entry.compatible) continue;
    const plugin = entry.installed
      ? (pluginsByCatalogKey.get(
          `${entry.marketplace}/${entry.entryId}/${entry.pluginId}`,
        ) ??
        pluginsById.get(entry.pluginId) ??
        null)
      : null;
    if (plugin !== null) matchedPluginIds.add(plugin.id);
    rows.push({
      key: catalogEntryKey(entry),
      pluginId: entry.pluginId,
      title: entry.displayName,
      description: entry.description,
      searchText: buildSearchText([
        entry.displayName,
        entry.description,
        entry.pluginId,
        entry.entryId,
        entry.category,
        entry.author?.name,
        entry.publisherLabel,
        entry.marketplaceDisplayName,
        ...(entry.tags ?? []),
      ]),
      installed: entry.installed,
      entry,
      plugin,
    });
  }
  const notInCatalog = plugins
    .filter((plugin) => !matchedPluginIds.has(plugin.id))
    .sort((left, right) =>
      (left.name ?? left.id).localeCompare(right.name ?? right.id),
    );
  for (const plugin of notInCatalog) {
    const title = plugin.name ?? plugin.id;
    const description = plugin.description ?? "";
    rows.push({
      key: `installed/${plugin.id}`,
      pluginId: plugin.id,
      title,
      description,
      searchText: buildSearchText([
        title,
        description,
        plugin.id,
        plugin.publisherLabel,
      ]),
      installed: true,
      entry: null,
      plugin,
    });
  }
  return rows;
}

export function pluginRowHasUpdate(row: PluginListRow): boolean {
  return row.plugin?.updateState.availableVersion != null;
}

/** A plugin Cloudroom builds itself: listed in our own catalog, or bundled with the app (the catalog can be down). */
export function isCloudroomRow(row: PluginListRow): boolean {
  return (
    row.entry?.marketplace === OFFICIAL_MARKETPLACE ||
    row.plugin?.provenance === "builtin"
  );
}

export function isAlwaysEnabledRow(row: PluginListRow): boolean {
  return row.plugin?.alwaysEnabled === true;
}

export function filterPluginRows(
  rows: readonly PluginListRow[],
  filter: PluginListFilter,
  query: string,
): PluginListRow[] {
  const trimmed = query.trim().toLowerCase();
  const tokens = trimmed === "" ? [] : trimmed.split(/\s+/u);
  return rows.filter((row) => {
    if (filter === "installed" && !row.installed) return false;
    if (filter === "updates" && !pluginRowHasUpdate(row)) return false;
    if (tokens.length === 0) return true;
    return tokens.every((token) => row.searchText.includes(token));
  });
}

export function slicePluginGroups(
  groups: readonly PluginListGroup[],
  limit: number,
): PluginListGroup[] {
  const sliced: PluginListGroup[] = [];
  let remaining = limit;
  for (const group of groups) {
    if (remaining <= 0) break;
    if (group.rows.length <= remaining) {
      sliced.push(group);
      remaining -= group.rows.length;
    } else {
      sliced.push({ ...group, rows: group.rows.slice(0, remaining) });
      remaining = 0;
    }
  }
  return sliced;
}

function rowGroup(row: PluginListRow): Omit<PluginListGroup, "rows"> {
  if (row.entry === null) return NOT_IN_CATALOG_GROUP;
  const { categoryId, category } = row.entry;
  if (categoryId === undefined || category === undefined) {
    return UNCATEGORIZED_GROUP;
  }
  return {
    key: categoryId,
    label: pluginCatalogCategory(categoryId)?.displayName ?? category,
  };
}

const KNOWN_CATEGORY_RANK = new Map<string, number>(
  PLUGIN_CATALOG_CATEGORIES.map((category, index) => [category.id, index]),
);

function groupRank(key: string): number {
  if (key === NOT_IN_CATALOG_GROUP.key) return Number.MAX_SAFE_INTEGER;
  if (key === UNCATEGORIZED_GROUP.key) return Number.MAX_SAFE_INTEGER - 1;
  return KNOWN_CATEGORY_RANK.get(key) ?? PLUGIN_CATALOG_CATEGORIES.length;
}

export function groupPluginRows(
  rows: readonly PluginListRow[],
): PluginListGroup[] {
  const groups = new Map<string, PluginListGroup>();
  for (const row of rows) {
    const group = rowGroup(row);
    const existing = groups.get(group.key);
    if (existing === undefined) {
      groups.set(group.key, { ...group, rows: [row] });
    } else {
      existing.rows.push(row);
    }
  }
  return [...groups.values()].sort(
    (left, right) => groupRank(left.key) - groupRank(right.key),
  );
}

/** Most installed first. The counts are the catalog's; plugins without one keep their catalog order at the end. */
export function popularPluginRows(
  rows: readonly PluginListRow[],
): PluginListRow[] {
  return [...rows].sort(
    (left, right) => (right.entry?.installs ?? 0) - (left.entry?.installs ?? 0),
  );
}
