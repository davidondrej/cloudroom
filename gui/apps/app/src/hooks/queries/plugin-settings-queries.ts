import type {
  InstalledPlugin,
  PluginSafeModeUpdateResponse,
  PluginSettingDescriptor,
  PluginSettingsResponse,
} from "@cloudroom/server-contract";
import { pluginSettingsUpdateRequestSchema } from "@cloudroom/server-contract";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { createPluginsClient } from "./plugin-client";
import {
  pluginListQueryKey,
  pluginSafeModeQueryKey,
  pluginSettingsViewQueryKey,
} from "./query-keys";

type FetchLike = typeof fetch;

type PluginProvenance = InstalledPlugin["provenance"];

interface PluginUpdateFailure {
  version: string;
  at: number | null;
  detail: string;
}

export interface PluginUpdateState {
  outcome: InstalledPlugin["updateState"]["outcome"] | null;
  detail: string | null;
  availableVersion: string | null;
  blockedVersion: string | null;
  blockedReasons: string[];
  lastCheckAt: number | null;
  lastFailure: PluginUpdateFailure | null;
}

export interface PluginListItem {
  id: string;
  rootDir: string;
  version: string;
  enabled: boolean;
  alwaysEnabled: boolean;
  /** True when a preinstalled plugin is enabled out of the box (not opt-in). */
  defaultEnabled: boolean;
  status: InstalledPlugin["status"];
  statusDetail: string | null;
  description: string | null;
  name: string | null;
  icon: string | null;
  compactIconUrl: string | null;
  logoUrl: string | null;
  logoDarkUrl: string | null;
  hasSettings: boolean;
  handlerStats: InstalledPlugin["handlerStats"];
  services: InstalledPlugin["services"];
  schedules: InstalledPlugin["schedules"];
  cliCommand: InstalledPlugin["cliCommand"];
  capabilities: InstalledPlugin["capabilities"];
  app: InstalledPlugin["app"];
  provenance: PluginProvenance;
  source: string;
  isOrphanedBuiltin: boolean;
  catalogEntryId: string | null;
  catalogMarketplaceName: string | null;
  publisherLabel: string | null;
  sourceDisplay: string;
  updateState: PluginUpdateState;
  /** Last install, update, on/off, or settings change by the user. 0 when the server doesn't say. */
  changedAt: number;
  /** Whether it ever ran on this computer. Only known for Director. */
  ranBefore?: boolean;
}

export interface PluginListResult {
  plugins: PluginListItem[];
}

export function toEpochMs(
  value: number | string | null | undefined,
): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

export const EMPTY_PLUGIN_UPDATE_STATE: PluginUpdateState = {
  outcome: null,
  detail: null,
  availableVersion: null,
  blockedVersion: null,
  blockedReasons: [],
  lastCheckAt: null,
  lastFailure: null,
};

export function toPluginListItem(plugin: InstalledPlugin): PluginListItem {
  const state = plugin.updateState;
  return {
    id: plugin.id,
    rootDir: plugin.rootDir,
    version: plugin.version,
    enabled: plugin.enabled,
    alwaysEnabled: plugin.alwaysEnabled,
    defaultEnabled: plugin.defaultEnabled ?? plugin.provenance === "builtin",
    status: plugin.status,
    statusDetail: plugin.statusDetail,
    description: plugin.description,
    name: plugin.name,
    icon: plugin.icon,
    compactIconUrl: plugin.iconUrl,
    logoUrl: plugin.logoUrl,
    logoDarkUrl: plugin.logoDarkUrl,
    hasSettings: plugin.hasSettings,
    handlerStats: plugin.handlerStats,
    services: plugin.services,
    schedules: plugin.schedules,
    cliCommand: plugin.cliCommand,
    capabilities: plugin.capabilities,
    app: plugin.app,
    provenance: plugin.provenance,
    source: plugin.source,
    isOrphanedBuiltin: plugin.isOrphanedBuiltin,
    catalogEntryId: plugin.catalogEntryId ?? null,
    catalogMarketplaceName: plugin.catalogMarketplaceName ?? null,
    publisherLabel: plugin.publisherLabel,
    sourceDisplay: plugin.sourceDisplay,
    changedAt: plugin.changedAt ?? 0,
    ranBefore: plugin.ranBefore,
    updateState: {
      outcome: state.outcome ?? null,
      detail: state.detail ?? null,
      availableVersion: state.availableVersion ?? null,
      blockedVersion: state.blockedVersion ?? null,
      blockedReasons: state.blockedReasons ?? [],
      lastCheckAt: toEpochMs(state.lastCheckAt),
      lastFailure:
        state.lastFailure === undefined
          ? null
          : {
              version: state.lastFailure.version,
              at: toEpochMs(state.lastFailure.at),
              detail: state.lastFailure.detail,
            },
    },
  };
}

export async function fetchInstalledPlugins(
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<InstalledPlugin[]> {
  return (await createPluginsClient(fetchImpl).list({ signal })).plugins;
}

export type PluginSettingFieldDescriptor = PluginSettingDescriptor;

export interface PluginSettingsView {
  schema: Record<string, PluginSettingFieldDescriptor>;
  values: PluginSettingsResponse["values"];
}

async function fetchPluginSettingsView(
  fetchImpl: FetchLike,
  pluginId: string,
): Promise<PluginSettingsView> {
  const result = await createPluginsClient(fetchImpl).getSettings({
    pluginId,
  });
  return { schema: result.schema, values: result.values };
}

export async function updatePluginSettings(
  fetchImpl: FetchLike,
  pluginId: string,
  values: Record<string, unknown>,
): Promise<PluginSettingsView> {
  const request = pluginSettingsUpdateRequestSchema.parse({ values });
  const result = await createPluginsClient(fetchImpl).updateSettings({
    pluginId,
    values: request.values,
  });
  return { schema: result.schema, values: result.values };
}

export async function setPluginEnabled(
  fetchImpl: FetchLike,
  pluginId: string,
  enabled: boolean,
): Promise<void> {
  const plugins = createPluginsClient(fetchImpl);
  if (enabled) await plugins.enable({ pluginId });
  else await plugins.disable({ pluginId });
}

export async function reloadPlugin(
  fetchImpl: FetchLike,
  pluginId: string,
): Promise<void> {
  await createPluginsClient(fetchImpl).reload({ pluginId });
}

export async function removePlugin(
  fetchImpl: FetchLike,
  pluginId: string,
): Promise<void> {
  await createPluginsClient(fetchImpl).remove({ pluginId });
}

export async function setPluginSafeMode(
  fetchImpl: FetchLike,
  enabled: boolean,
): Promise<PluginSafeModeUpdateResponse> {
  return createPluginsClient(fetchImpl).experimental_setSafeMode({ enabled });
}

export function usePluginSafeMode() {
  return useQuery({
    queryKey: pluginSafeModeQueryKey(),
    queryFn: async ({ signal }) =>
      (await createPluginsClient(fetch).experimental_getSafeMode({ signal }))
        .enabled,
    staleTime: 30_000,
  });
}

export function pluginListQueryOptions(args: { enabled: boolean }) {
  return queryOptions({
    queryKey: pluginListQueryKey(args.enabled),
    queryFn: ({ signal }) => fetchInstalledPlugins(fetch, signal),
    enabled: args.enabled,
    staleTime: 30_000,
  });
}

export function usePluginList(args: { enabled: boolean }) {
  return useQuery({
    ...pluginListQueryOptions(args),
    select: (plugins): PluginListResult => ({
      plugins: plugins.map(toPluginListItem),
    }),
  });
}

/** The list the app loads as it starts and reloads on every plugin change. Never fetches it. */
export function useLoadedPlugins(): InstalledPlugin[] | undefined {
  return useQuery({
    ...pluginListQueryOptions({ enabled: true }),
    enabled: false,
  }).data;
}

export function pluginSettingsViewQueryOptions(
  pluginId: string,
  options: { enabled: boolean },
) {
  return queryOptions({
    queryKey: pluginSettingsViewQueryKey(pluginId),
    queryFn: () => fetchPluginSettingsView(fetch, pluginId),
    enabled: options.enabled,
    staleTime: 30_000,
  });
}

export function usePluginSettingsView(
  pluginId: string,
  options: { enabled: boolean },
) {
  return useQuery(pluginSettingsViewQueryOptions(pluginId, options));
}
