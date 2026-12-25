import {
  keepPreviousData,
  queryOptions,
  replaceEqualDeep,
  useQuery,
} from "@tanstack/react-query";
import { z } from "zod";
import type { UiPreferenceKey } from "@cloudroom/domain";
import {
  systemUsageAnalyticsResponseSchema,
  type SystemCliSkillsStatusResponse,
  type SystemSkillUsageResponse,
  type SystemUsageAnalyticsQuery,
  type SystemUsageAnalyticsResponse,
  type SystemVersionResponse,
  type SystemWorktreeStorageResponse,
  type UiPreferencesResponse,
} from "@cloudroom/server-contract";
import { useSystemRealtimeSubscription } from "@/hooks/useRealtimeSubscription";
import { createLastKnownCache } from "@/lib/settings/caches";
import { sdk } from "@/lib/net/sdk";
import type { QueryOptions } from "./query-helpers";
import {
  systemCliSkillsQueryKey,
  systemConfigQueryKey,
  systemSkillUsageQueryKey,
  systemThemeQueryKey,
  systemUsageAnalyticsQueryKey,
  systemVersionQueryKey,
  systemWorktreeStorageQueryKey,
  uiPreferencesQueryKey,
} from "./query-keys";
import { SERVER_SESSION_QUERY_POLICY } from "./query-policies";

export {
  findCachedProviderInfo,
  prefetchSystemExecutionOptions,
  providerModelsRoute,
  refreshPiHealth,
  systemExecutionOptionsQueryOptions,
  useHostProviderCliStatus,
  useInstallableProviders,
  useKnownProviderModelCatalogScope,
  usePickerExecutionOptions,
  useSystemExecutionOptions,
  useSystemProviderInfo,
  useSystemProviderStates,
  useSystemProviderUsageLimits,
  useSystemProviders,
  type ExecutionOptionsRouting,
  type ProviderUsageQueryState,
} from "./system-provider-queries";

const SYSTEM_SETTINGS_TIMINGS = {
  cliSkillsStaleMs: 30_000,
  defaultStaleMs: 60_000,
  worktreeStorageIdlePollMs: 10 * 60_000,
  worktreeStorageLowPollMs: 60_000,
} as const;

const persistedSkillUsage = createLastKnownCache<SystemSkillUsageResponse>({
  maxEntries: 3,
  prefix: "room.skill-usage",
  schema: z.object({
    days: z.number(),
    skills: z.array(
      z.object({
        daily: z.array(z.number()),
        name: z.string(),
        total: z.number(),
      }),
    ),
    startDate: z.string(),
  }),
  version: "1",
});

const persistedUsageAnalytics =
  createLastKnownCache<SystemUsageAnalyticsResponse>({
    maxEntries: 12,
    prefix: "room.usage-analytics",
    schema: systemUsageAnalyticsResponseSchema,
    version: "1",
  });

function getLocalUtcOffsetString(): string {
  return String(-new Date().getTimezoneOffset());
}

export function systemConfigQueryOptions() {
  return queryOptions({
    queryFn: ({ signal }) => sdk.system.config({ signal }),
    queryKey: systemConfigQueryKey(),
    staleTime: SYSTEM_SETTINGS_TIMINGS.defaultStaleMs,
  });
}

export function uiPreferencesQueryOptions() {
  return queryOptions({
    queryFn: ({ signal }) => sdk.system.uiPreferences.list({ signal }),
    queryKey: uiPreferencesQueryKey(),
    staleTime: SYSTEM_SETTINGS_TIMINGS.defaultStaleMs,
    // A slow read must not undo a newer save, so each preference keeps its highest revision.
    structuralSharing: (cached, incoming) => {
      const before = cached as UiPreferencesResponse | undefined;
      const { preferences } = incoming as UiPreferencesResponse;
      const newer = Object.entries(before?.preferences ?? {}).filter(
        ([key, { revision }]) =>
          revision > preferences[key as UiPreferenceKey]?.revision,
      );
      return replaceEqualDeep(cached, {
        preferences: { ...preferences, ...Object.fromEntries(newer) },
      });
    },
  });
}

export function systemThemeQueryOptions(themeId: string) {
  return queryOptions({
    queryFn: ({ signal }) => sdk.theme.resolve({ signal, themeId }),
    queryKey: systemThemeQueryKey(themeId),
    staleTime: SYSTEM_SETTINGS_TIMINGS.defaultStaleMs,
  });
}

export function useSystemConfig(options?: QueryOptions) {
  const isEnabled = options?.enabled ?? true;
  useSystemRealtimeSubscription({ enabled: isEnabled });
  return useQuery({ ...systemConfigQueryOptions(), enabled: isEnabled });
}

export function useUiPreferences(options?: QueryOptions) {
  const isEnabled = options?.enabled ?? true;
  useSystemRealtimeSubscription({ enabled: isEnabled });
  return useQuery({ ...uiPreferencesQueryOptions(), enabled: isEnabled });
}

export function useCliSkillsStatus(options?: QueryOptions) {
  return useQuery<SystemCliSkillsStatusResponse>({
    enabled: options?.enabled ?? true,
    queryFn: ({ signal }) => sdk.system.cliSkillsStatus({ signal }),
    queryKey: systemCliSkillsQueryKey(),
    staleTime: SYSTEM_SETTINGS_TIMINGS.cliSkillsStaleMs,
  });
}

/** Shows cached skill usage immediately while refreshing from thread history. */
export function useSkillUsage(days: "30" | "90" | "365") {
  const storageKey = persistedSkillUsage.key(days);
  return useQuery({
    initialData: () => persistedSkillUsage.read(storageKey) ?? undefined,
    initialDataUpdatedAt: 0,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      const payload = await sdk.system.skillUsage({
        days,
        signal,
        utcOffsetMinutes: getLocalUtcOffsetString(),
      });
      persistedSkillUsage.write(storageKey, payload);
      return payload;
    },
    queryKey: systemSkillUsageQueryKey(days),
    staleTime: SYSTEM_SETTINGS_TIMINGS.defaultStaleMs,
  });
}

/** Shows cached analytics immediately while refreshing from thread history. */
export function useUsageAnalytics(
  metric: SystemUsageAnalyticsQuery["metric"],
  days: NonNullable<SystemUsageAnalyticsQuery["days"]>,
) {
  const storageKey = persistedUsageAnalytics.key(metric, days);
  return useQuery({
    initialData: () => persistedUsageAnalytics.read(storageKey) ?? undefined,
    initialDataUpdatedAt: 0,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      const payload = await sdk.system.usageAnalytics({
        days,
        metric,
        signal,
        utcOffsetMinutes: getLocalUtcOffsetString(),
      });
      persistedUsageAnalytics.write(storageKey, payload);
      return payload;
    },
    queryKey: systemUsageAnalyticsQueryKey(metric, days),
    staleTime: SYSTEM_SETTINGS_TIMINGS.defaultStaleMs,
  });
}

export function useWorktreeStorage(options?: { includeUsage?: boolean }) {
  const includeUsage = options?.includeUsage ?? false;
  return useQuery<SystemWorktreeStorageResponse>({
    queryFn: ({ signal }) =>
      sdk.system.worktreeStorage({ includeUsage, signal }),
    queryKey: systemWorktreeStorageQueryKey(includeUsage),
    refetchInterval: (query) =>
      query.state.data?.low
        ? SYSTEM_SETTINGS_TIMINGS.worktreeStorageLowPollMs
        : SYSTEM_SETTINGS_TIMINGS.worktreeStorageIdlePollMs,
    staleTime: SYSTEM_SETTINGS_TIMINGS.defaultStaleMs,
  });
}

export function useSystemVersion(options?: QueryOptions) {
  return useQuery<SystemVersionResponse>({
    ...SERVER_SESSION_QUERY_POLICY,
    enabled: options?.enabled ?? true,
    queryFn: ({ signal }) => sdk.system.version({ signal }),
    queryKey: systemVersionQueryKey(),
  });
}
