import { useQuery } from "@tanstack/react-query";
import type {
  InstalledPlugin,
  PluginApplyUpdateResult,
  PluginCatalogAuthor,
  PluginCatalogCollection,
  PluginCatalogCollectionMembership,
  PluginCatalogResolvedSource,
  PluginCatalogSearchResult,
  PluginMarketplace,
  PluginMarketplaceRefreshResult,
  PluginSourceDetail as ContractPluginSourceDetail,
  PluginUpdateCheckEntry,
} from "@cloudroom/server-contract";
import { createPluginsClient } from "./plugin-client";
import { toEpochMs } from "./plugin-settings-queries";
import {
  pluginCatalogInstallPlanQueryKey,
  pluginCatalogSearchQueryKey,
  pluginMarketplacesQueryKey,
  pluginSourceQueryKey,
} from "./query-keys";

const METADATA_STALE_MS = 30_000;
const CATALOG_SEARCH_STALE_MS = 30 * 60_000;

interface ResolvedVersionTag {
  display: string;
  version: string;
}

interface NormalizedPluginSource {
  engines: { room: string | null; roomPluginSdk: string | null };
  history: { activatedAt: number | null; version: string }[];
  installedAt: number | null;
  integrity: string | null;
  registry: string | null;
  requested: string;
  resolved: string;
}

export interface PluginUpdatesEntry {
  blocked: { reasons: string[]; version: string } | null;
  candidate: ResolvedVersionTag | null;
  detail: string | null;
  devMode: boolean;
  id: string;
  installed: ResolvedVersionTag;
  outcome: PluginUpdateCheckEntry["outcome"];
}

export interface PluginUpdateResult {
  applied: boolean;
  detail: string | null;
  from: ResolvedVersionTag;
  outcome: PluginApplyUpdateResult["outcome"];
  to: ResolvedVersionTag | null;
}

export interface PluginCatalogSearchEntry {
  author: PluginCatalogAuthor | null;
  category?: string;
  categoryId?: string;
  collections: PluginCatalogCollectionMembership[];
  compatible: boolean;
  description: string;
  displayName: string;
  entryId: string;
  icon: string | null;
  iconTinted: boolean;
  iconUrl: string | null;
  incompatibleReason: string | null;
  installed: boolean;
  installs: number | null;
  marketplace: string;
  marketplaceDisplayName: string;
  official: boolean;
  overview?: string;
  pluginId: string;
  publishedAt?: string;
  publisherKey: string;
  publisherLabel: string;
  repositoryUrl: string | null;
  screenshots: string[];
  source: string;
  tags?: readonly string[];
}

export interface PluginCatalogSearchData {
  collections: PluginCatalogCollection[];
  entries: PluginCatalogSearchEntry[];
}

function normalizePluginSource(
  raw: ContractPluginSourceDetail,
): NormalizedPluginSource {
  return {
    engines: {
      room: raw.engines.room ?? raw.engines.bb ?? null,
      roomPluginSdk:
        raw.engines.roomPluginSdk ?? raw.engines.bbPluginSdk ?? null,
    },
    history: raw.history.map((item) => ({
      activatedAt: toEpochMs(item.activatedAt),
      version: item.version,
    })),
    installedAt: toEpochMs(raw.installedAt),
    integrity: raw.integrity ?? null,
    registry: raw.registry ?? null,
    requested: raw.requested,
    resolved: raw.resolved,
  };
}

function normalizeUpdateCheck(
  entry: PluginUpdateCheckEntry,
): PluginUpdatesEntry {
  return {
    blocked: entry.blocked ?? null,
    candidate: entry.candidate ?? null,
    detail: entry.detail ?? null,
    devMode: entry.devMode === true,
    id: entry.id,
    installed: entry.installed,
    outcome: entry.outcome,
  };
}

function normalizeCatalogEntry(
  raw: PluginCatalogSearchResult,
): PluginCatalogSearchEntry {
  const entry: PluginCatalogSearchEntry = {
    author: raw.author,
    collections: raw.collections,
    compatible: raw.compatible,
    description: raw.description,
    displayName: raw.displayName,
    entryId: raw.entryId,
    icon: raw.icon,
    iconTinted: raw.iconTinted,
    iconUrl: raw.iconUrl,
    incompatibleReason: raw.incompatibleReason ?? null,
    installed: raw.installed,
    installs: raw.installs,
    marketplace: raw.marketplace,
    marketplaceDisplayName: raw.marketplaceDisplayName,
    official: raw.official,
    pluginId: raw.pluginId,
    publisherKey: raw.publisherKey,
    publisherLabel: raw.publisherLabel,
    repositoryUrl: raw.repositoryUrl,
    screenshots: raw.screenshots,
    source: raw.source,
    tags: raw.tags,
  };
  if (raw.categoryId !== undefined) entry.categoryId = raw.categoryId;
  if (raw.category !== undefined) entry.category = raw.category;
  if (raw.overview !== undefined) entry.overview = raw.overview;
  if (raw.publishedAt !== undefined) entry.publishedAt = raw.publishedAt;
  return entry;
}

export function usePluginSource(
  pluginId: string,
  options: { enabled: boolean },
) {
  return useQuery({
    enabled: options.enabled,
    queryFn: async (): Promise<NormalizedPluginSource | null> => {
      try {
        const raw = await createPluginsClient(fetch).getSource({ pluginId });
        return normalizePluginSource(raw);
      } catch {
        return null;
      }
    },
    queryKey: pluginSourceQueryKey(pluginId),
    staleTime: METADATA_STALE_MS,
  });
}

export function installPlugin(
  fetchImpl: typeof fetch,
  source: string,
): Promise<InstalledPlugin> {
  return createPluginsClient(fetchImpl).install({ source });
}

export function installCatalogPlugin(
  fetchImpl: typeof fetch,
  args: {
    confirmedSource?: PluginCatalogResolvedSource;
    entryId: string;
    marketplace?: string;
  },
): Promise<InstalledPlugin> {
  return createPluginsClient(fetchImpl).catalog.install(args);
}

export function useCatalogInstallPlan(
  args: { entryId: string; marketplace?: string } | null,
) {
  const params = args ?? { entryId: "" };
  return useQuery({
    enabled: args !== null,
    gcTime: 0,
    queryFn: () => createPluginsClient(fetch).catalog.installPlan(params),
    queryKey: pluginCatalogInstallPlanQueryKey(params),
    // Resolving may clone a git repository; avoid triggering on window focus.
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 0,
  });
}

export function addPluginMarketplace(
  fetchImpl: typeof fetch,
  source: string,
): Promise<PluginMarketplace> {
  return createPluginsClient(fetchImpl).marketplaces.add({ source });
}

export function removePluginMarketplace(
  fetchImpl: typeof fetch,
  name: string,
): Promise<{ convertedPluginIds: string[] }> {
  return createPluginsClient(fetchImpl).marketplaces.remove({ name });
}

export function refreshPluginMarketplaces(
  fetchImpl: typeof fetch,
  name?: string,
): Promise<PluginMarketplaceRefreshResult[]> {
  const client = createPluginsClient(fetchImpl).marketplaces;
  return client.refresh(name === undefined ? {} : { name });
}

export function usePluginMarketplaces(options: { enabled: boolean }) {
  return useQuery({
    enabled: options.enabled,
    queryFn: () => createPluginsClient(fetch).marketplaces.list(),
    queryKey: pluginMarketplacesQueryKey(),
    staleTime: METADATA_STALE_MS,
  });
}

export async function checkPluginUpdates(
  fetchImpl: typeof fetch,
  args: { id?: string } = {},
): Promise<PluginUpdatesEntry[]> {
  const entries = await createPluginsClient(fetchImpl).checkUpdates(
    args.id === undefined ? {} : { pluginId: args.id },
  );
  return entries.map(normalizeUpdateCheck);
}

export async function applyPluginUpdate(
  fetchImpl: typeof fetch,
  pluginId: string,
): Promise<PluginUpdateResult> {
  const outcome = await createPluginsClient(fetchImpl).applyUpdate({
    pluginId,
  });
  return {
    applied: outcome.applied,
    detail: outcome.detail ?? null,
    from: outcome.from,
    outcome: outcome.outcome,
    to: outcome.to ?? null,
  };
}

export async function searchPluginCatalog(
  fetchImpl: typeof fetch,
  query: string,
): Promise<PluginCatalogSearchData> {
  const response = await createPluginsClient(fetchImpl).catalog.search({
    query,
  });
  return {
    collections: response.collections,
    entries: response.results.map(normalizeCatalogEntry),
  };
}

export function usePluginCatalogSearch(
  query: string,
  options: { enabled: boolean },
) {
  return useQuery({
    enabled: options.enabled,
    queryFn: () => searchPluginCatalog(fetch, query),
    queryKey: pluginCatalogSearchQueryKey(query),
    refetchOnWindowFocus: false,
    staleTime: CATALOG_SEARCH_STALE_MS,
  });
}
