const tagPrefix =
  <T extends string>(tag: T) =>
  (): readonly [T] =>
    [tag] as const;

const tagKey =
  <T extends string, Id = string>(tag: T) =>
  (id: Id): readonly [T, Id] =>
    [tag, id] as const;

export const SYSTEM_EXECUTION_OPTIONS_QUERY_KEY = "systemExecutionOptions";
export const LOCAL_MODEL_DOWNLOADS_QUERY_KEY = [
  "cloudroom-local-model-downloads",
] as const;
export const SYSTEM_USAGE_ANALYTICS_QUERY_KEY = "systemUsageAnalytics";

export const systemProvidersQueryKey = (
  args: {
    capability?: "usage" | null;
    environmentId?: string | null;
    hostId?: string | null;
  } = {},
) =>
  [
    "systemProviders",
    args.environmentId ?? null,
    args.hostId ?? null,
    args.capability ?? null,
  ] as const;
export const allSystemProvidersQueryKeyPrefix = tagPrefix("systemProviders");

export const systemInstallableProvidersQueryKey = tagKey<
  "systemInstallableProviders",
  string | null
>("systemInstallableProviders");
export const allSystemInstallableProvidersQueryKeyPrefix = tagPrefix(
  "systemInstallableProviders",
);

export const systemMachineProvidersQueryKey = tagPrefix(
  "systemMachineProviders",
);
export const allSystemMachineProvidersQueryKeyPrefix = tagPrefix(
  "systemMachineProviders",
);
export const machineEnvironmentQueryKey = tagPrefix("machine-environment");
export const systemCliSkillsQueryKey = tagPrefix("systemCliSkills");
export const systemSkillUsageQueryKey = (
  days: string,
): readonly ["systemSkillUsage", string] => ["systemSkillUsage", days];
export const systemUsageAnalyticsQueryKey = (metric: string, days: string) =>
  [SYSTEM_USAGE_ANALYTICS_QUERY_KEY, metric, days] as const;
export const systemWorktreeStorageQueryKey = (includeUsage = false) =>
  ["systemWorktreeStorage", includeUsage] as const;
export const systemConfigQueryKey = tagPrefix("systemConfig");
export const uiPreferencesQueryKey = tagPrefix("uiPreferences");
export const systemThemeQueryKey = tagKey("systemTheme");
export const allSystemThemesQueryKeyPrefix = tagPrefix("systemTheme");
export const systemVersionQueryKey = tagPrefix("systemVersion");
export const systemUsageLimitsQueryKey = (
  hostId: string | null,
  providerId: string | null = null,
) => ["systemUsageLimits", hostId, providerId] as const;
export const systemProviderStatesQueryKey = (args: {
  environmentId: string | null;
  hostId: string | null;
}) => ["systemProviderStates", args.environmentId, args.hostId] as const;
export const allSystemProviderStatesQueryKeyPrefix = tagPrefix(
  "systemProviderStates",
);
export const systemExecutionOptionsQueryKey = ({
  environmentId,
  hostId,
  projectId = null,
  providerId,
}: {
  environmentId: string | null;
  hostId: string | null;
  projectId?: string | null;
  providerId: string | null;
}) =>
  [
    SYSTEM_EXECUTION_OPTIONS_QUERY_KEY,
    environmentId,
    hostId,
    providerId,
    projectId,
  ] as const;
export const allSystemExecutionOptionsQueryKeyPrefix = tagPrefix(
  SYSTEM_EXECUTION_OPTIONS_QUERY_KEY,
);
export const systemExecutionOptionsEnvironmentQueryKeyPrefix = tagKey<
  typeof SYSTEM_EXECUTION_OPTIONS_QUERY_KEY,
  string | null
>(SYSTEM_EXECUTION_OPTIONS_QUERY_KEY);

// Plugins & scans
export const pluginListQueryKey = tagKey<"plugin-list", boolean>("plugin-list");
export const allPluginListQueryKeyPrefix = tagPrefix("plugin-list");
export const pluginSafeModeQueryKey = tagPrefix("plugin-safe-mode");

/** Tracks the latest one-click scan thread per scan kind. */
export const oneClickScanStateQueryKey = () =>
  ["one-click-scans", "state"] as const;

/** Pending plugin install/update approvals awaiting user click (ADR 0260). */
export const humanClickRequestsQueryKey = () => ["human-clicks"] as const;

export const pluginSettingsViewQueryKey = tagKey("plugin-settings-view");
export const allPluginSettingsViewQueryKeyPrefix = tagPrefix(
  "plugin-settings-view",
);
export const pluginContributionsQueryKey = tagPrefix("plugin-contributions");
export const allPluginContributionsQueryKeyPrefix = tagPrefix(
  "plugin-contributions",
);
export const pluginSdkSettingsQueryKey = tagKey("plugin-settings");
export const allPluginSettingsQueryKeyPrefix = tagPrefix("plugin-settings");
export const pluginSourceQueryKey = tagKey("plugin-source");
export const allPluginSourceQueryKeyPrefix = tagPrefix("plugin-source");
export const pluginCatalogSearchQueryKey = tagKey("plugin-catalog-search");
export const allPluginCatalogSearchQueryKeyPrefix = tagPrefix(
  "plugin-catalog-search",
);
export const pluginCatalogInstallPlanQueryKey = (args: {
  entryId: string;
  marketplace?: string;
}) =>
  [
    "plugin-catalog-install-plan",
    args.marketplace ?? "",
    args.entryId,
  ] as const;
export const pluginMarketplacesQueryKey = tagPrefix("plugin-marketplaces");
