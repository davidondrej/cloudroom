import type { QueryKey } from "@tanstack/react-query";
import { markCommandCatalogsStale } from "@/lib/command-catalog-cache";
import { schedulePluginFrontendReconcile } from "@/lib/plugins/boot";
import { getThreadTimelineInvalidationQueryKeys } from "./cache-invalidation-groups";
import { bumpDiffPatchFreshnessGeneration } from "./environment-diff-patch-cache-owner";
import {
  getCachedEnvironmentRefWorkspaceStateInvalidationQueryKeys,
  getCachedSidebarNavigationThreads,
  getEnvironmentBranchListInvalidationQueryKeys,
  getEnvironmentRecordInvalidationQueryKeys,
  getEnvironmentWorkspaceStateInvalidationQueryKeys,
} from "./query-cache";
import type {
  EnvironmentRealtimeDirtyContext,
  HostRealtimeDirtyContext,
  RealtimeDirtyContext,
} from "./realtime-dirty-context";
import { WORK_STATUS_REFETCH_MIN_INTERVAL_MS } from "./realtime-refetch-coordinator";
import { invalidateSystemExecutionOptions } from "./system-cache-effects";
import {
  getCachedThreadLists,
  iterateThreadListCacheEntries,
} from "./thread-list-cache-data";
import { systemEnvironmentProvidersQueryKey } from "../queries/environment-provider-queries";
import {
  allHostQueryKeyPrefix,
  allPluginContributionsQueryKeyPrefix,
  allProjectCommandsQueryKeyPrefix,
  allSystemExecutionOptionsQueryKeyPrefix,
  allSystemInstallableProvidersQueryKeyPrefix,
  allSystemProvidersQueryKeyPrefix,
  allSystemThemesQueryKeyPrefix,
  environmentDiffFilesQueryKeyPrefix,
  environmentFilePreviewQueryKeyPrefix,
  environmentWorkStatusQueryKeyPrefix,
  hostProviderCliStatusQueryKey,
  hostsQueryKey,
  sidebarNavigationQueryKey,
  systemConfigQueryKey,
  threadsQueryKey,
  uiPreferencesQueryKey,
} from "../queries/query-keys";

const PLUGIN_MANAGEMENT_ROOTS = [
  "plugin-list",
  "plugin-settings-view",
  "plugin-settings",
  "plugin-source",
  "plugin-catalog-search",
  "plugin-safe-mode",
  "human-clicks",
  "team-skills",
] as const;

const THREAD_STORAGE_ENV_ROOTS = [
  "threadStorageFiles",
  "threadStoragePaths",
  "threadStorageFilePreview",
] as const;

const staticKeyHandler = (build: () => QueryKey[]) => (): QueryKey[] => build();

function invalidateEnvironmentKeys(
  context: EnvironmentRealtimeDirtyContext,
  keys: readonly QueryKey[],
): void {
  bumpDiffPatchFreshnessGeneration(context.environmentId);
  for (const queryKey of keys) {
    context.queryClient.invalidateQueries({ queryKey });
  }
}

export const handleEnvironmentRecordInvalidation = (
  context: EnvironmentRealtimeDirtyContext,
): QueryKey[] => getEnvironmentRecordInvalidationQueryKeys(context);

export const handleEnvironmentWorkspaceInvalidation = (
  context: EnvironmentRealtimeDirtyContext,
): void =>
  invalidateEnvironmentKeys(
    context,
    getEnvironmentWorkspaceStateInvalidationQueryKeys(context),
  );

export function handleEnvironmentLiveWorkspaceInvalidation(
  context: EnvironmentRealtimeDirtyContext,
): void {
  const { coordinator, environmentId, queryClient } = context;
  bumpDiffPatchFreshnessGeneration(environmentId);
  coordinator.invalidateThrottled({
    exact: false,
    minIntervalMs: WORK_STATUS_REFETCH_MIN_INTERVAL_MS,
    queryKey: environmentWorkStatusQueryKeyPrefix(environmentId),
  });
  for (const queryKey of [
    environmentFilePreviewQueryKeyPrefix(environmentId),
    environmentDiffFilesQueryKeyPrefix(environmentId),
  ]) {
    queryClient.invalidateQueries({ queryKey });
  }
}

export const handleEnvironmentRefWorkspaceInvalidation = (
  context: EnvironmentRealtimeDirtyContext,
): void =>
  invalidateEnvironmentKeys(
    context,
    getCachedEnvironmentRefWorkspaceStateInvalidationQueryKeys(
      context.queryClient,
      { environmentId: context.environmentId },
    ),
  );

export const handleEnvironmentBranchListInvalidation = (
  context: EnvironmentRealtimeDirtyContext,
): QueryKey[] => getEnvironmentBranchListInvalidationQueryKeys(context);

export function handleEnvironmentThreadListInvalidation(
  context: EnvironmentRealtimeDirtyContext,
): QueryKey[] {
  const { environmentId, queryClient } = context;
  const matched: QueryKey[] = [];
  for (const { data, queryKey } of getCachedThreadLists(queryClient, {
    queryKey: threadsQueryKey(),
  })) {
    let containsEnv = false;
    for (const thread of iterateThreadListCacheEntries(data)) {
      if (thread.environmentId === environmentId) {
        containsEnv = true;
        break;
      }
    }
    if (containsEnv) {
      matched.push(queryKey);
    }
  }
  if (
    getCachedSidebarNavigationThreads(queryClient).some(
      (thread) => thread.environmentId === environmentId,
    )
  ) {
    matched.push(sidebarNavigationQueryKey());
  }
  return matched;
}

export const handleEnvironmentThreadStorageInvalidation = (
  context: EnvironmentRealtimeDirtyContext,
): QueryKey[] =>
  context
    .getCachedThreadIdsForEnvironment()
    .flatMap((threadId) =>
      THREAD_STORAGE_ENV_ROOTS.map((root) => [root, threadId] as const),
    );

export const handleHostAvailabilityInvalidation = staticKeyHandler(() => [
  hostsQueryKey(),
  allHostQueryKeyPrefix(),
]);

export function handleHostExecutionOptionsInvalidation(
  context: HostRealtimeDirtyContext,
): QueryKey[] | void {
  if (context.hostId === undefined) {
    return [allSystemExecutionOptionsQueryKeyPrefix()];
  }
  void invalidateSystemExecutionOptions({
    hostId: context.hostId,
    queryClient: context.queryClient,
  });
}

export const handleHostProviderCliStatusInvalidation = (
  context: HostRealtimeDirtyContext,
): QueryKey[] =>
  context.hostId === undefined
    ? []
    : [hostProviderCliStatusQueryKey(context.hostId)];

export const handleSystemConfigInvalidation = (
  context: RealtimeDirtyContext,
): void =>
  context.coordinator.invalidateWithoutCanceling([
    systemConfigQueryKey(),
    allSystemThemesQueryKeyPrefix(),
  ]);

export const handleUiPreferencesInvalidation = (
  context: RealtimeDirtyContext,
): void =>
  context.coordinator.invalidateWithoutCanceling([uiPreferencesQueryKey()]);

export const handleAllThreadTimelinesInvalidation = staticKeyHandler(() =>
  getThreadTimelineInvalidationQueryKeys({ threadId: undefined }),
);

export const handleSystemProvidersInvalidation = staticKeyHandler(() => [
  allSystemProvidersQueryKeyPrefix(),
]);

export const handleInstallableProvidersInvalidation = staticKeyHandler(() => [
  allSystemInstallableProvidersQueryKeyPrefix(),
]);

export const handleSystemExecutionOptionsInvalidation = staticKeyHandler(() => [
  allSystemExecutionOptionsQueryKeyPrefix(),
]);

export const handlePluginContributionsInvalidation = staticKeyHandler(() => [
  allPluginContributionsQueryKeyPrefix(),
]);

export function handleProjectCommandCatalogInvalidation(): QueryKey[] {
  markCommandCatalogsStale();
  return [allProjectCommandsQueryKeyPrefix()];
}

export const handlePluginManagementInvalidation = staticKeyHandler(() =>
  PLUGIN_MANAGEMENT_ROOTS.map((root) => [root] as const),
);

export const handleEnvironmentProvidersInvalidation = staticKeyHandler(() => [
  systemEnvironmentProvidersQueryKey(),
]);

export const handlePluginFrontendReconcile = (): void => {
  schedulePluginFrontendReconcile();
};
