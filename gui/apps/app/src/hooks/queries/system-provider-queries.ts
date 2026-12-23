import { useEffect, useMemo } from "react";
import {
  queryOptions,
  useQueries,
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import {
  permissionModeValues,
  providerModelCatalogDependsOnWorkspace,
  type PermissionMode,
  type ProviderInfo,
  type ProviderModelCatalogScope,
} from "@cloudroom/domain";
import type {
  ProviderCliStatusResponse,
  ProviderUsage,
  ProviderUsageResponse,
} from "@cloudroom/host-daemon-contract";
import type {
  SystemExecutionOptionsQuery,
  SystemExecutionOptionsResponse,
  SystemProvidersQuery,
  SystemProviderStatesResponse,
} from "@cloudroom/server-contract";
import {
  useHostListRealtimeSubscription,
  useSystemRealtimeSubscription,
} from "@/hooks/useRealtimeSubscription";
import { cloudModelOptions, visibleCloudModels } from "@/cloud/cloud-api";
import { isPhoneApp } from "@/cloud/phone-relay";
import { cloudHarness, cloudroomConnectionQuery } from "./cloudroom-queries";
import { macIsOff } from "@/cloud/cloud-mode";
import {
  modelCatalogCacheKey,
  noteModelNames,
  readCachedModelCatalog,
  writeCachedModelCatalog,
} from "@/lib/model-catalog-cache";
import { isAbortLikeError } from "@/lib/mutation-errors";
import { notOffered } from "@/lib/native-app";
import {
  providerListCacheKey,
  readCachedProviderList,
  writeCachedProviderList,
} from "@/lib/provider-list-cache";
import { RoomHttpError, sdk } from "@/lib/sdk";
import { requireEnabledQueryArg, type QueryOptions } from "./query-helpers";
import {
  SYSTEM_EXECUTION_OPTIONS_QUERY_KEY,
  allSystemExecutionOptionsQueryKeyPrefix,
  allSystemProvidersQueryKeyPrefix,
  hostProviderCliStatusQueryKey,
  systemConfigQueryKey,
  systemExecutionOptionsQueryKey,
  systemInstallableProvidersQueryKey,
  systemProviderStatesQueryKey,
  systemProvidersQueryKey,
  systemUsageLimitsQueryKey,
} from "./query-keys";
import {
  FOCUS_OWNED_LIVE_QUERY_POLICY,
  SESSION_STATIC_QUERY_POLICY,
} from "./query-policies";

const PROVIDER_TIMINGS = {
  defaultStaleMs: 60_000,
  executionOptionsRetryCount: 1,
  executionOptionsRetryDelayMs: 250,
  providerStatesPollMs: 15_000,
} as const;

const DEFAULT_PERMISSION_CEILING: PermissionMode = permissionModeValues[0];

type ProviderRoutingInput =
  | { environmentId: string; hostId?: never }
  | { environmentId?: never; hostId: string }
  | { environmentId?: never; hostId?: never };

type SystemProvidersHookArgs = QueryOptions &
  ProviderRoutingInput &
  Pick<SystemProvidersQuery, "capability">;

/** `cloud`: include the models Cloud can run. */
export type ExecutionOptionsRouting = SystemExecutionOptionsQuery & { cloud?: boolean };

interface ExecutionOptionsHookArgs extends ExecutionOptionsRouting {
  enabled?: boolean;
}

interface ExecutionOptionsFactoryArgs {
  environmentId: string | null;
  hostId: string | null;
  projectId?: string | null;
  providerId: string | null;
  providersCacheKey?: string;
  cloud?: boolean;
}

export interface ProviderUsageQueryState {
  isError: boolean;
  isLoading: boolean;
}

function canRetryExecutionOptions(error: unknown): boolean {
  if (isAbortLikeError(error)) {
    return false;
  }
  if (error instanceof RoomHttpError) {
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  return true;
}

function matchesExecutionOptionsRoute(
  key: QueryKey | undefined,
  environmentId: string | null,
  hostId: string | null,
): boolean {
  return (
    key !== undefined &&
    key[0] === SYSTEM_EXECUTION_OPTIONS_QUERY_KEY &&
    key[1] === environmentId &&
    key[2] === hostId
  );
}

function buildRememberedExecutionOptions(args: {
  catalogKey: string;
  previousProviders?: ProviderInfo[];
  providerId: string | null;
  providersKey: string;
}): SystemExecutionOptionsResponse | undefined {
  const providers =
    args.previousProviders ?? readCachedProviderList(args.providersKey);
  if (!providers || providers.length === 0) {
    return undefined;
  }
  if (
    args.providerId !== null &&
    !providers.some((entry) => entry.id === args.providerId)
  ) {
    return undefined;
  }
  const catalog = readCachedModelCatalog(args.catalogKey);
  return {
    modelLoadError: null,
    models: catalog?.models ?? [],
    permissionCeiling: DEFAULT_PERMISSION_CEILING,
    providers,
    selectedOnlyModels: catalog?.selectedOnlyModels ?? [],
  };
}

function lookupCatalogScope(
  queryClient: QueryClient,
  providerId: string,
  providersCacheKey?: string,
): ProviderModelCatalogScope | undefined {
  const readScope = (
    list: readonly ProviderInfo[] | undefined,
  ): ProviderModelCatalogScope | undefined =>
    list?.find((item) => item.id === providerId)?.capabilities
      .modelCatalogScope;

  for (const [, data] of queryClient.getQueriesData<{
    providers: ProviderInfo[];
  }>({ queryKey: allSystemExecutionOptionsQueryKeyPrefix() })) {
    const found = readScope(data?.providers);
    if (found !== undefined) {
      return found;
    }
  }

  for (const [, list] of queryClient.getQueriesData<ProviderInfo[]>({
    queryKey: allSystemProvidersQueryKeyPrefix(),
  })) {
    const found = readScope(list);
    if (found !== undefined) {
      return found;
    }
  }

  return providersCacheKey === undefined
    ? undefined
    : readScope(readCachedProviderList(providersCacheKey) ?? undefined);
}

export function findCachedProviderInfo(
  queryClient: QueryClient,
  providerId: string,
): ProviderInfo | null {
  for (const [
    ,
    payload,
  ] of queryClient.getQueriesData<SystemExecutionOptionsResponse>({
    queryKey: [SYSTEM_EXECUTION_OPTIONS_QUERY_KEY],
  })) {
    const hit = payload?.providers.find((entry) => entry.id === providerId);
    if (hit !== undefined) {
      return hit;
    }
  }
  return null;
}

export function useKnownProviderModelCatalogScope(
  providerId: string,
): ProviderModelCatalogScope | undefined {
  const queryClient = useQueryClient();
  return providerId.length === 0
    ? undefined
    : lookupCatalogScope(queryClient, providerId);
}

/**
 * Resolves the cache route for a provider's model catalog, stripping `projectId`
 * for machine-wide providers so they share one cached list (#1236).
 */
export function providerModelsRoute(
  queryClient: QueryClient,
  routing: ExecutionOptionsRouting,
  providerId: string | null,
): {
  environmentId: string | null;
  hostId: string | null;
  projectId: string | null;
  cloud?: boolean;
} {
  const environmentId = routing.environmentId ?? null;
  const hostId = routing.hostId ?? null;
  let projectId: string | null = routing.projectId ?? null;

  if (projectId !== null && providerId !== null) {
    const scope = lookupCatalogScope(
      queryClient,
      providerId,
      providerListCacheKey({ environmentId, hostId }),
    );
    if (!providerModelCatalogDependsOnWorkspace(scope)) {
      projectId = null;
    }
  }

  return { environmentId, hostId, projectId, ...(routing.cloud ? { cloud: true } : {}) };
}

export function useSystemProviders(args: SystemProvidersHookArgs = {}) {
  const capability = args.capability ?? null;
  const environmentId = args.environmentId ?? null;
  const hostId = args.hostId ?? null;
  const isEnabled = args.enabled ?? true;
  useSystemRealtimeSubscription({ enabled: isEnabled });

  const listStorageKey = providerListCacheKey({ environmentId, hostId });

  return useQuery<ProviderInfo[]>({
    enabled: isEnabled,
    placeholderData: () => {
      const stored = readCachedProviderList(listStorageKey);
      if (stored === null) {
        return undefined;
      }
      const filtered =
        capability === null
          ? stored
          : stored.filter((entry) => entry.maintenance[capability]);
      return filtered.length > 0 ? filtered : undefined;
    },
    queryFn: async ({ signal }) => {
      const capParam =
        args.capability === undefined ? {} : { capability: args.capability };
      const routeParam =
        args.environmentId !== undefined
          ? { environmentId: args.environmentId }
          : args.hostId !== undefined
            ? { hostId: args.hostId }
            : {};
      const providers = await sdk.providers.list({
        ...capParam,
        ...routeParam,
        signal,
      });
      if (capability === null) {
        writeCachedProviderList(listStorageKey, providers);
      }
      return providers;
    },
    queryKey: systemProvidersQueryKey({ capability, environmentId, hostId }),
    staleTime: PROVIDER_TIMINGS.defaultStaleMs,
  });
}

export function useSystemProviderInfo({
  providerId,
  ...rest
}: SystemProvidersHookArgs & { providerId?: string }): ProviderInfo | null {
  const queryClient = useQueryClient();
  const listQuery = useSystemProviders({
    ...rest,
    enabled: (rest.enabled ?? true) && providerId !== undefined,
  });
  if (providerId === undefined) {
    return null;
  }
  return (
    listQuery.data?.find((entry) => entry.id === providerId) ??
    findCachedProviderInfo(queryClient, providerId)
  );
}

export function systemExecutionOptionsQueryOptions({
  environmentId,
  hostId,
  projectId = null,
  providerId,
  providersCacheKey,
  cloud = false,
}: ExecutionOptionsFactoryArgs) {
  return queryOptions<SystemExecutionOptionsResponse>({
    queryFn: async ({ signal }) => {
      const answer = await sdk.system.executionOptions({
        environmentId: environmentId ?? undefined,
        hostId: hostId ?? undefined,
        projectId: projectId ?? undefined,
        providerId: providerId ?? undefined,
        signal,
      });
      if (providersCacheKey) {
        writeCachedProviderList(providersCacheKey, answer.providers);
      }
      // With the computer off, its stand-in already did this.
      const data = cloud && isPhoneApp() && !macIsOff()
        ? await (await import("@/cloud/cloud-picker")).withCloud(answer, providerId)
        : answer;
      noteModelNames([...data.models, ...data.selectedOnlyModels]);
      return data;
    },
    queryKey: systemExecutionOptionsQueryKey({
      environmentId,
      hostId,
      projectId,
      providerId,
      cloud,
    }),
    retry: (attempt, error) =>
      attempt < PROVIDER_TIMINGS.executionOptionsRetryCount &&
      canRetryExecutionOptions(error),
    retryDelay: PROVIDER_TIMINGS.executionOptionsRetryDelayMs,
    select: (payload) =>
      notOffered("uncensored", providerId)
        ? {
            ...payload,
            providers: payload.providers.filter(
              (entry) => entry.id !== "uncensored",
            ),
          }
        : payload,
    staleTime: PROVIDER_TIMINGS.defaultStaleMs,
  });
}

export function prefetchSystemExecutionOptions(
  queryClient: QueryClient,
  args: {
    providerIds: readonly string[];
    routing: ExecutionOptionsRouting;
  },
): void {
  for (const providerId of args.providerIds) {
    const resolvedRoute = providerModelsRoute(
      queryClient,
      args.routing,
      providerId,
    );
    void queryClient.prefetchQuery(
      systemExecutionOptionsQueryOptions({ ...resolvedRoute, providerId }),
    );
  }
}

function useTrackedExecutionOptions(args: ExecutionOptionsHookArgs) {
  const queryClient = useQueryClient();
  const providerId = args.providerId ?? null;
  const route = providerModelsRoute(queryClient, args, providerId);
  const isEnabled = args.enabled ?? true;

  useSystemRealtimeSubscription({ enabled: isEnabled });
  useHostListRealtimeSubscription({ enabled: isEnabled });

  const providersKey = providerListCacheKey(route);
  const catalogKey = modelCatalogCacheKey({ ...route, providerId });

  const query = useQuery({
    ...systemExecutionOptionsQueryOptions({
      ...route,
      providerId,
      providersCacheKey: providersKey,
    }),
    enabled: isEnabled,
    placeholderData: (prev, prevQuery) =>
      buildRememberedExecutionOptions({
        catalogKey,
        previousProviders: matchesExecutionOptionsRoute(
          prevQuery?.queryKey,
          route.environmentId,
          route.hostId,
        )
          ? prev?.providers
          : undefined,
        providerId,
        providersKey,
      }),
  });

  // Persist freshly observed live catalogs even when seeded by a prior prefetch.
  const freshData =
    isEnabled && !query.isStale && !query.isPlaceholderData
      ? query.data
      : undefined;

  useEffect(() => {
    // Cloud's list isn't the computer's, which Local threads start from.
    if (freshData?.modelLoadError !== null || args.cloud) {
      return;
    }
    writeCachedModelCatalog(catalogKey, {
      models: freshData.models,
      selectedOnlyModels: freshData.selectedOnlyModels,
    });
  }, [args.cloud, catalogKey, freshData]);

  return { catalogKey, providerId, providersKey, query };
}

export function useSystemExecutionOptions(args: ExecutionOptionsHookArgs = {}) {
  return useTrackedExecutionOptions(args).query;
}

export function usePickerExecutionOptions(args: ExecutionOptionsHookArgs) {
  const { catalogKey, providerId, providersKey, query } =
    useTrackedExecutionOptions(args);

  // TanStack Query clears placeholder data on fetch error; fall back to cached options for offline browsing.
  const isOfflineError =
    query.isLoadingError && canRetryExecutionOptions(query.error);
  const fallback = useMemo(
    () =>
      isOfflineError
        ? buildRememberedExecutionOptions({
            catalogKey,
            providerId,
            providersKey,
          })
        : undefined,
    [catalogKey, isOfflineError, providerId, providersKey],
  );

  // Desktop already has Core's list in the connection query. Keep Cloud additions out of Local's cache.
  const desktopCloud = args.cloud && !isPhoneApp() && providerId &&
    !["uncensored", "cloudroom-agent", "pi"].includes(providerId);
  const { data: profile } = useQuery({
    ...cloudroomConnectionQuery,
    enabled: Boolean(desktopCloud && args.enabled !== false),
    staleTime: 10_000,
    select: (status) => desktopCloud ? cloudHarness(status, providerId) : undefined,
  });
  const computer = query.data ?? fallback;
  const data = useMemo(() => {
    if (!computer || !profile?.models?.length) return computer;
    const rows = visibleCloudModels(profile.id, profile.models);
    if (!rows.length) return computer;
    const models = cloudModelOptions(rows, "high", computer.models.filter((m) => !m.localOnly));
    return { ...computer, models, modelLoadError: null };
  }, [computer, profile]);

  const hasPlaceholderModels =
    Boolean(query.data?.models.length) ||
    Boolean(query.data?.selectedOnlyModels.length);

  return {
    data,
    isError: query.isError,
    isLoading:
      query.isLoading || (query.isPlaceholderData && !hasPlaceholderModels),
    isVerified: query.isSuccess && !query.isPlaceholderData,
    permissionCeiling: query.isPlaceholderData
      ? undefined
      : query.data?.permissionCeiling,
  };
}

export function useHostProviderCliStatus({
  enabled,
  hostId,
}: {
  enabled?: boolean;
  hostId: string | null;
}) {
  return useQuery<ProviderCliStatusResponse>({
    ...SESSION_STATIC_QUERY_POLICY,
    enabled: (enabled ?? true) && hostId !== null,
    queryFn: ({ signal }) =>
      sdk.hosts.providerCliStatus({
        hostId: requireEnabledQueryArg({
          argName: "hostId",
          hookName: "useHostProviderCliStatus",
          value: hostId,
        }),
        signal,
      }),
    queryKey: hostProviderCliStatusQueryKey(hostId),
  });
}

export function useInstallableProviders({
  enabled,
  hostId,
}: {
  enabled?: boolean;
  hostId: string | null;
}) {
  return useQuery<ProviderInfo[]>({
    enabled: (enabled ?? true) && hostId !== null,
    queryFn: ({ signal }) =>
      sdk.providers.installable({
        hostId: requireEnabledQueryArg({
          argName: "hostId",
          hookName: "useInstallableProviders",
          value: hostId,
        }),
        signal,
      }),
    queryKey: systemInstallableProvidersQueryKey(hostId),
    staleTime: PROVIDER_TIMINGS.defaultStaleMs,
  });
}

/** Refreshes only Pi's health entry, or marks the query stale if inactive in the background. */
export async function refreshPiHealth(
  queryClient: QueryClient,
  hostId = queryClient.getQueryData<{ primaryHostId?: string }>(
    systemConfigQueryKey(),
  )?.primaryHostId,
  background = false,
) {
  if (!hostId) {
    return;
  }
  const key = systemProviderStatesQueryKey({ environmentId: null, hostId });
  const isObserved = Boolean(
    queryClient.getQueryCache().find({ queryKey: key })?.isActive(),
  );
  if (background && !isObserved) {
    void queryClient.invalidateQueries({ queryKey: key, refetchType: "none" });
    return;
  }
  const response = await sdk.system
    .providerStates({ hostId, providerId: "pi" })
    .catch(() => null);
  const piState = response?.providers.find((item) => item.providerId === "pi");
  if (piState) {
    queryClient.setQueryData<SystemProviderStatesResponse>(key, (current) => ({
      providers: [
        ...(current?.providers ?? []).filter(
          (item) => item.providerId !== "pi",
        ),
        piState,
      ],
    }));
  }
  return piState;
}

export function useSystemProviderStates(
  options: QueryOptions & {
    environmentId?: string;
    hostId?: string;
    poll?: boolean;
  } = {},
) {
  const environmentId = options.environmentId ?? null;
  const hostId = options.hostId ?? null;
  const pollConfig =
    options.poll === false
      ? { staleTime: PROVIDER_TIMINGS.defaultStaleMs }
      : { refetchInterval: PROVIDER_TIMINGS.providerStatesPollMs };

  return useQuery<SystemProviderStatesResponse>({
    ...pollConfig,
    enabled: options.enabled ?? true,
    queryFn: ({ signal }) =>
      sdk.system.providerStates({
        environmentId: options.environmentId,
        hostId: options.hostId,
        signal,
      }),
    queryKey: systemProviderStatesQueryKey({ environmentId, hostId }),
  });
}

export function useSystemProviderUsageLimits(
  args: QueryOptions & {
    hostId?: string;
    providerIds: readonly string[];
  },
) {
  const hostId = args.hostId ?? null;
  const isEnabled = args.enabled ?? true;
  const results = useQueries({
    queries: args.providerIds.map((providerId) => ({
      ...FOCUS_OWNED_LIVE_QUERY_POLICY,
      enabled: isEnabled,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        sdk.system.usageLimits({
          providerId,
          signal,
          ...(args.hostId === undefined ? {} : { hostId: args.hostId }),
        }),
      queryKey: systemUsageLimitsQueryKey(hostId, providerId),
    })),
  });

  const usage: ProviderUsageResponse = {};
  const providerStates: Record<string, ProviderUsageQueryState> = {};

  for (let i = 0; i < args.providerIds.length; i += 1) {
    const providerId = args.providerIds[i]!;
    const entry = results[i];
    if (!entry) {
      continue;
    }
    const data: ProviderUsage | undefined = entry.data?.[providerId];
    if (data !== undefined) {
      usage[providerId] = data;
    }
    providerStates[providerId] = {
      isError: entry.isError,
      isLoading: entry.isLoading,
    };
  }

  return {
    isError: results.some((item) => item.isError),
    isFetching: results.some((item) => item.isFetching),
    isLoading: results.some((item) => item.isLoading),
    providerStates,
    refetch: async () => {
      await Promise.all(results.map((item) => item.refetch()));
    },
    usage,
  };
}
