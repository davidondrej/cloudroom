import type { QueryClient } from "@tanstack/react-query";
import type { InstalledPlugin } from "@cloudroom/server-contract";
import {
  pluginListQueryOptions,
  type PluginSettingsView,
} from "../queries/plugin-settings-queries";
import {
  allPluginCatalogSearchQueryKeyPrefix,
  allPluginListQueryKeyPrefix,
  pluginListQueryKey,
  pluginMarketplacesQueryKey,
  pluginSafeModeQueryKey,
  pluginSettingsViewQueryKey,
} from "../queries/query-keys";

export function applyPluginSettingsView({
  pluginId,
  queryClient,
  view,
}: {
  pluginId: string;
  queryClient: QueryClient;
  view: PluginSettingsView;
}): void {
  queryClient.setQueryData(pluginSettingsViewQueryKey(pluginId), view);
}

export function applyInstalledPlugin({
  plugin,
  queryClient,
}: {
  plugin: InstalledPlugin;
  queryClient: QueryClient;
}): void {
  queryClient.setQueryData<InstalledPlugin[]>(
    pluginListQueryKey(true),
    (existing) => {
      if (!existing) return [plugin];
      const idx = existing.findIndex((item) => item.id === plugin.id);
      if (idx === -1) return [...existing, plugin];
      const copy = existing.slice();
      copy[idx] = plugin;
      return copy;
    },
  );
}

export function applyPluginSafeMode({
  enabled,
  queryClient,
}: {
  enabled: boolean;
  queryClient: QueryClient;
}): void {
  queryClient.setQueryData(pluginSafeModeQueryKey(), enabled);
}

export function invalidatePluginList({
  queryClient,
}: {
  queryClient: QueryClient;
}): Promise<void> {
  return queryClient.invalidateQueries({
    queryKey: allPluginListQueryKeyPrefix(),
  });
}

export async function markEnabledPluginListStale({
  queryClient,
}: {
  queryClient: QueryClient;
}): Promise<void> {
  const key = pluginListQueryKey(true);
  if (queryClient.getQueryState(key)?.fetchStatus === "fetching") {
    try {
      await queryClient.fetchQuery(pluginListQueryOptions({ enabled: true }));
    } catch {
      // Ignore fetch errors; we still mark the cache stale below.
    }
  }
  await queryClient.invalidateQueries({
    exact: true,
    queryKey: key,
    refetchType: "none",
  });
}

export function invalidatePluginCatalogSearch({
  queryClient,
}: {
  queryClient: QueryClient;
}): void {
  void queryClient.invalidateQueries({
    queryKey: allPluginCatalogSearchQueryKeyPrefix(),
  });
}

export function invalidatePluginMarketplaces({
  queryClient,
}: {
  queryClient: QueryClient;
}): void {
  void queryClient.invalidateQueries({
    queryKey: pluginMarketplacesQueryKey(),
  });
  invalidatePluginCatalogSearch({ queryClient });
}
