import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";
import type { Environment } from "@cloudroom/domain";
import type { SystemConfigResponse } from "@cloudroom/server-contract";
import type { QueryClientArg } from "../cache-effect-types";
import {
  allEnvironmentDiffPatchQueryKeyPrefix,
  allSystemExecutionOptionsQueryKeyPrefix,
  allSystemMachineProvidersQueryKeyPrefix,
  allSystemProvidersQueryKeyPrefix,
  allSystemThemesQueryKeyPrefix,
  allThreadTimelineQueryKeyPrefix,
  allThreadTimelineTurnSummaryDetailsQueryKeyPrefix,
  environmentQueryKey,
  systemConfigQueryKey,
} from "../queries/query-keys";
import {
  invalidateQueryKeys,
  refetchFailedActiveQueryKeys,
} from "./cache-effect-utils";
import { bumpAllDiffPatchEvictionGenerations } from "./environment-diff-patch-cache-owner";
import { collectRealtimeOwnedQueryPrefixes } from "./realtime-owned-query-prefixes";
import { invalidateSystemVersion } from "./system-version-cache-owner";

function invalidateRealtimeWhere(
  queryClient: QueryClient,
  matches: (query: Query) => boolean,
  cancelRefetch?: boolean,
): void {
  const opts = cancelRefetch === undefined ? undefined : { cancelRefetch };
  for (const queryKey of collectRealtimeOwnedQueryPrefixes()) {
    void queryClient.invalidateQueries({ predicate: matches, queryKey }, opts);
  }
}

function matchesExecutionOptionHost(
  queryClient: QueryClient,
  queryKey: QueryKey,
  hostId: string,
  primaryHostId: string | null,
): boolean {
  const [, envId, routedHostId] = queryKey;
  if (typeof routedHostId === "string") {
    return routedHostId === hostId;
  }
  if (typeof envId === "string") {
    const env = queryClient.getQueryData<Environment>(
      environmentQueryKey(envId),
    );
    return env === undefined || env.hostId === hostId;
  }
  return primaryHostId === null || primaryHostId === hostId;
}

export function invalidateRealtimeQueriesAfterServerReconnect(
  arg: QueryClientArg & { disconnectedAt: number },
): void {
  invalidateRealtimeWhere(
    arg.queryClient,
    (q) => q.state.dataUpdatedAt < arg.disconnectedAt,
    false,
  );
  invalidateSystemVersion({ queryClient: arg.queryClient });
  bumpAllDiffPatchEvictionGenerations();
  arg.queryClient.removeQueries({
    queryKey: allEnvironmentDiffPatchQueryKeyPrefix(),
  });
}

export const refetchErroredRealtimeQueriesOnInitialConnect = (
  arg: QueryClientArg,
): void =>
  refetchFailedActiveQueryKeys({
    queryClient: arg.queryClient,
    queryKeys: collectRealtimeOwnedQueryPrefixes(),
  });

export const invalidateRealtimeQueriesFetchedBeforeInitialConnect = (
  arg: QueryClientArg & { connectedAt: number },
): void =>
  invalidateRealtimeWhere(
    arg.queryClient,
    (q) =>
      q.state.dataUpdatedAt !== 0 && q.state.dataUpdatedAt < arg.connectedAt,
  );

export const invalidateSystemConfig = (arg: QueryClientArg): void =>
  invalidateQueryKeys({
    queryClient: arg.queryClient,
    queryKeys: [systemConfigQueryKey(), allSystemThemesQueryKeyPrefix()],
  });

export const invalidateSystemProviders = (arg: QueryClientArg): Promise<void> =>
  arg.queryClient.invalidateQueries({
    queryKey: allSystemProvidersQueryKeyPrefix(),
  });

export const invalidateMachineProviders = (
  arg: QueryClientArg,
): Promise<void> =>
  arg.queryClient.invalidateQueries({
    queryKey: allSystemMachineProvidersQueryKeyPrefix(),
  });

export function invalidateSystemExecutionOptions(
  arg: QueryClientArg & { hostId: string },
): Promise<void> {
  const primaryHostId =
    arg.queryClient.getQueryData<SystemConfigResponse>(systemConfigQueryKey())
      ?.primaryHostId ?? null;
  return arg.queryClient.invalidateQueries({
    predicate: (q) =>
      matchesExecutionOptionHost(
        arg.queryClient,
        q.queryKey,
        arg.hostId,
        primaryHostId,
      ),
    queryKey: allSystemExecutionOptionsQueryKeyPrefix(),
  });
}

export const invalidateGeneralSettingsDependencies = (
  arg: QueryClientArg,
): void =>
  invalidateQueryKeys({
    queryClient: arg.queryClient,
    queryKeys: [
      systemConfigQueryKey(),
      allThreadTimelineQueryKeyPrefix(),
      allThreadTimelineTurnSummaryDetailsQueryKeyPrefix(),
    ],
  });
