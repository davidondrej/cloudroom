import {
  CLOUDROOM_COMMUNITY_PUBLISHER,
  PLUGIN_CATALOG_CATEGORIES,
  pluginCatalogCategory,
  rankPluginSearch,
  type PluginSearchable,
  type PluginSearchTier,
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
  installed: boolean;
  entry: PluginCatalogSearchEntry | null;
  plugin: PluginListItem | null;
}

export interface PluginSearchSections {
  cloudroom: PluginListRow[];
  thirdParty: PluginListRow[];
  hasStrongCloudroomMatch: boolean;
}

export interface PluginListGroup {
  key: string;
  label: string;
  rows: PluginListRow[];
}

export interface PluginInstalledSections {
  /** Plugins installed by the user or opt-in preinstalled plugins they enabled, newest first. */
  user: PluginListRow[];
  /** Bundled preinstalled plugins not installed or enabled by the user. */
  preinstalled: PluginListRow[];
}

/** Frozen per-row sorting inputs so toggling a plugin doesn't jump it out from under the cursor. */
export interface InstalledRowSnapshot {
  preinstalled: boolean;
  changedAt: number;
  enabled: boolean;
}

const PREINSTALLED_GROUP = { key: "preinstalled", label: "Preinstalled" };
const UNCATEGORIZED_GROUP = { key: "uncategorized", label: "More plugins" };
const NOT_IN_CATALOG_GROUP = { key: "not-in-catalog", label: "Your plugins" };

export function catalogEntryKey(entry: PluginCatalogSearchEntry): string {
  return `${entry.marketplace}/${entry.entryId}`;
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

export function isCommunityRow(row: PluginListRow): boolean {
  return (
    (row.entry?.publisherLabel ?? row.plugin?.publisherLabel) ===
    CLOUDROOM_COMMUNITY_PUBLISHER
  );
}

/** A plugin installed directly on this computer (local path, git, npm), not bundled or from a catalog. */
export function isLocalRow(row: PluginListRow): boolean {
  return row.entry === null && row.plugin?.provenance === "direct";
}

export function isAlwaysEnabledRow(row: PluginListRow): boolean {
  return row.plugin?.alwaysEnabled === true;
}

/** Preinstalled bundled plugin not explicitly enabled by the user.
 *  Default-on preinstalled plugins stay preinstalled even if turned off;
 *  opt-in preinstalled plugins (`defaultEnabled: false`) move up once enabled. */
export function isPreinstalledRow(row: PluginListRow): boolean {
  const plugin = row.plugin;
  if (plugin === null || plugin.provenance !== "builtin") return false;
  return plugin.defaultEnabled || !plugin.enabled;
}

/** Splits installed plugins into user-added/enabled (newest first) and preinstalled (enabled first, then A–Z). */
export function installedPluginSections(
  rows: readonly PluginListRow[],
  snapshot?: ReadonlyMap<string, InstalledRowSnapshot>,
): PluginInstalledSections {
  const user: PluginListRow[] = [];
  const preinstalled: PluginListRow[] = [];
  for (const row of rows) {
    if (!row.installed) continue;
    const isPreinstalled =
      snapshot?.get(row.pluginId)?.preinstalled ?? isPreinstalledRow(row);
    (isPreinstalled ? preinstalled : user).push(row);
  }
  const byTitle = (left: PluginListRow, right: PluginListRow) =>
    left.title.localeCompare(right.title) ||
    left.pluginId.localeCompare(right.pluginId);
  const changedAtOf = (row: PluginListRow) =>
    snapshot?.get(row.pluginId)?.changedAt ?? row.plugin?.changedAt ?? 0;
  const enabledOf = (row: PluginListRow) =>
    snapshot?.get(row.pluginId)?.enabled ?? row.plugin?.enabled === true;
  user.sort(
    (left, right) =>
      changedAtOf(right) - changedAtOf(left) || byTitle(left, right),
  );
  preinstalled.sort(
    (left, right) =>
      Number(enabledOf(right)) - Number(enabledOf(left)) ||
      byTitle(left, right),
  );
  return { user, preinstalled };
}

export function pluginRowTier(row: PluginListRow): PluginSearchTier {
  if (isCloudroomRow(row) || isLocalRow(row)) return 0;
  if (isCommunityRow(row)) return 1;
  return 2;
}

function toSearchable(row: PluginListRow): PluginSearchable {
  return {
    title: row.title,
    pluginId: row.pluginId,
    entryId: row.entry?.entryId,
    description: row.description,
    tags: row.entry?.tags,
    category: row.entry?.category,
    author: row.entry?.author?.name,
    publisherLabel: row.entry?.publisherLabel ?? row.plugin?.publisherLabel,
    tier: pluginRowTier(row),
    installs: row.entry?.installs,
  };
}

function matchesListFilter(
  row: PluginListRow,
  filter: PluginListFilter,
): boolean {
  if (filter === "installed") return row.installed;
  if (filter === "updates") return pluginRowHasUpdate(row);
  return true;
}

export function filterPluginRows(
  rows: readonly PluginListRow[],
  filter: PluginListFilter,
  query: string,
): PluginListRow[] {
  const filtered = rows.filter((row) => matchesListFilter(row, filter));
  if (query.trim() === "") return filtered;
  return rankPluginSearch(filtered, query, toSearchable).map(
    (match) => match.item,
  );
}

export function searchPluginRows(
  rows: readonly PluginListRow[],
  filter: PluginListFilter,
  query: string,
): PluginSearchSections {
  const filtered = rows.filter((row) => matchesListFilter(row, filter));
  const cloudroom: PluginListRow[] = [];
  const thirdParty: PluginListRow[] = [];
  let hasStrongCloudroomMatch = false;
  let hasExactThirdPartyTitle = false;
  for (const match of rankPluginSearch(filtered, query, toSearchable)) {
    if (match.tier < 2) {
      cloudroom.push(match.item);
      if (match.strong) hasStrongCloudroomMatch = true;
    } else {
      thirdParty.push(match.item);
      if (match.exactTitle) hasExactThirdPartyTitle = true;
    }
  }
  return {
    cloudroom,
    thirdParty,
    hasStrongCloudroomMatch:
      hasStrongCloudroomMatch && !hasExactThirdPartyTitle,
  };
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
  if (row.entry === null) {
    if (row.plugin?.provenance === "direct") return NOT_IN_CATALOG_GROUP;
    if (row.plugin?.provenance === "builtin") return PREINSTALLED_GROUP;
    return UNCATEGORIZED_GROUP;
  }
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
  if (key === PREINSTALLED_GROUP.key) return Number.MAX_SAFE_INTEGER - 1;
  if (key === UNCATEGORIZED_GROUP.key) return Number.MAX_SAFE_INTEGER - 2;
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
