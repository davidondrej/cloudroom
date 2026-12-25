import type {
  EnvironmentChangeKind,
  HostChangeKind,
  ProjectChangeKind,
  SystemChangeKind,
  ThreadChangeKind,
} from "@cloudroom/domain";
import {
  getProjectListInvalidationQueryKeys,
  getProjectSourceDependentInvalidationQueryKeys,
  getThreadPendingInteractionInvalidationQueryKeys,
  getThreadQueueContentInvalidationQueryKeys,
  getThreadTimelineInvalidationQueryKeys,
} from "./cache-invalidation-groups";
import type {
  EnvironmentRealtimeDirtyContext,
  HostRealtimeDirtyContext,
  ProjectRealtimeDirtyContext,
  RealtimeDirtyContext,
  RealtimeDirtyHandler,
  ThreadChangeFlushPriority,
  ThreadRealtimeDirtyContext,
} from "./realtime-dirty-context";
import {
  handleAllThreadTimelinesInvalidation,
  handleEnvironmentBranchListInvalidation,
  handleEnvironmentLiveWorkspaceInvalidation,
  handleEnvironmentProvidersInvalidation,
  handleEnvironmentRecordInvalidation,
  handleEnvironmentRefWorkspaceInvalidation,
  handleEnvironmentThreadListInvalidation,
  handleEnvironmentThreadStorageInvalidation,
  handleEnvironmentWorkspaceInvalidation,
  handleHostAvailabilityInvalidation,
  handleHostExecutionOptionsInvalidation,
  handleHostProviderCliStatusInvalidation,
  handleInstallableProvidersInvalidation,
  handlePluginContributionsInvalidation,
  handlePluginFrontendReconcile,
  handlePluginManagementInvalidation,
  handleProjectCommandCatalogInvalidation,
  handleSystemConfigInvalidation,
  handleSystemExecutionOptionsInvalidation,
  handleSystemProvidersInvalidation,
  handleUiPreferencesInvalidation,
} from "./realtime-entity-handlers";
import {
  collectAllThreadStorageQueryKeys,
  handleActiveThreadListInvalidation,
  handleBackgroundActivityDetailInvalidation,
  handleBackgroundActivityListInvalidation,
  handleCompletedTurnPullRequestInvalidation,
  handleCompletedTurnSearchInvalidation,
  handleOneClickScanStateInvalidation,
  handlePendingInteractionListPatch,
  handleProjectPromptHistoryInvalidation,
  handleRootOrderListInvalidation,
  handleThreadArchiveListPatch,
  handleThreadDefaultExecutionOptionsInvalidation,
  handleThreadDetailInvalidation,
  handleThreadFileExistenceInvalidation,
  handleThreadListInvalidation,
  handleThreadSearchInvalidation,
  handleThreadStatusListPatch,
  handleThreadStorageInvalidation,
  handleThreadTabsInvalidation,
  handleThreadTerminalInvalidation,
  handleThreadTimelineInvalidation,
  handleTurnRequestInvalidation,
  handleUncensoredTurnStrikeCheck,
  markThreadDetailStale,
  markThreadListsStale,
} from "./realtime-thread-handlers";

export {
  applyBatchedThreadListStatusPatches,
  collectCachedThreadIdsForEnvironment,
  createFlushOncePredicate,
  executeRealtimeDirtyHandlers,
} from "./realtime-dirty-context";
export { resolveTrailingRefetchDelayMs } from "./realtime-refetch-coordinator";
export { REALTIME_THREAD_LIST_STATUS_PATCH_HANDLER } from "./realtime-thread-handlers";

interface ThreadChangeRule {
  dirty: readonly RealtimeDirtyHandler<ThreadRealtimeDirtyContext>[];
  flush: ThreadChangeFlushPriority;
}

interface EnvironmentChangeRule {
  dirty: readonly RealtimeDirtyHandler<EnvironmentRealtimeDirtyContext>[];
}

interface ProjectChangeRule {
  dirty: readonly RealtimeDirtyHandler<ProjectRealtimeDirtyContext>[];
}

interface HostChangeRule {
  dirty: readonly RealtimeDirtyHandler<HostRealtimeDirtyContext>[];
}

interface SystemChangeRule {
  dirty: readonly RealtimeDirtyHandler<RealtimeDirtyContext>[];
}

export const REALTIME_THREAD_CHANGE_REGISTRY: Record<
  ThreadChangeKind,
  ThreadChangeRule
> = {
  "archived-changed": {
    dirty: [
      handleThreadArchiveListPatch,
      handleThreadDetailInvalidation,
      handleProjectPromptHistoryInvalidation,
    ],
    flush: "debounced",
  },
  "environment-changed": {
    dirty: [
      handleActiveThreadListInvalidation,
      handleThreadDetailInvalidation,
      handleThreadDefaultExecutionOptionsInvalidation,
      handleThreadStorageInvalidation,
    ],
    flush: "immediate",
  },
  "events-appended": {
    dirty: [
      handleBackgroundActivityListInvalidation,
      handleBackgroundActivityDetailInvalidation,
      handleCompletedTurnSearchInvalidation,
      handleThreadTimelineInvalidation,
      handleCompletedTurnPullRequestInvalidation,
      handleThreadFileExistenceInvalidation,
      handleTurnRequestInvalidation,
      handleUncensoredTurnStrikeCheck,
    ],
    flush: "debounced",
  },
  "execution-options-changed": {
    dirty: [
      handleThreadDetailInvalidation,
      handleThreadDefaultExecutionOptionsInvalidation,
    ],
    flush: "immediate",
  },
  "history-rewritten": {
    dirty: [
      handleThreadListInvalidation,
      handleThreadDetailInvalidation,
      handleThreadSearchInvalidation,
      getThreadTimelineInvalidationQueryKeys,
      getThreadQueueContentInvalidationQueryKeys,
      handleProjectPromptHistoryInvalidation,
      getThreadPendingInteractionInvalidationQueryKeys,
    ],
    flush: "immediate",
  },
  "interactions-changed": {
    dirty: [
      handleThreadSearchInvalidation,
      getThreadPendingInteractionInvalidationQueryKeys,
      handlePendingInteractionListPatch,
    ],
    flush: "debounced",
  },
  "order-changed": {
    dirty: [handleRootOrderListInvalidation],
    flush: "debounced",
  },
  "parent-changed": {
    dirty: [handleThreadListInvalidation, handleThreadDetailInvalidation],
    flush: "debounced",
  },
  "pin-state-changed": {
    dirty: [handleThreadListInvalidation, handleThreadDetailInvalidation],
    flush: "debounced",
  },
  "purpose-changed": {
    dirty: [handleActiveThreadListInvalidation, handleThreadDetailInvalidation],
    flush: "debounced",
  },
  "queue-changed": {
    dirty: [
      getThreadQueueContentInvalidationQueryKeys,
      handleActiveThreadListInvalidation,
    ],
    flush: "debounced",
  },
  "read-state-changed": {
    dirty: [markThreadDetailStale, markThreadListsStale],
    flush: "debounced",
  },
  "status-changed": {
    dirty: [
      handleThreadStatusListPatch,
      handleThreadDetailInvalidation,
      handleThreadFileExistenceInvalidation,
    ],
    flush: "immediate",
  },
  "tabs-changed": {
    dirty: [handleThreadTabsInvalidation],
    flush: "immediate",
  },
  "terminals-changed": {
    dirty: [handleThreadTerminalInvalidation],
    flush: "debounced",
  },
  "thread-created": {
    dirty: [
      handleThreadListInvalidation,
      handleThreadDetailInvalidation,
      handleThreadTimelineInvalidation,
      handleProjectPromptHistoryInvalidation,
    ],
    flush: "debounced",
  },
  "thread-deleted": {
    dirty: [
      handleThreadListInvalidation,
      handleThreadDetailInvalidation,
      handleThreadTimelineInvalidation,
      handleProjectPromptHistoryInvalidation,
      handleOneClickScanStateInvalidation,
    ],
    flush: "debounced",
  },
  "title-changed": {
    dirty: [handleActiveThreadListInvalidation, handleThreadDetailInvalidation],
    flush: "debounced",
  },
};

export const REALTIME_ENVIRONMENT_CHANGE_REGISTRY: Record<
  EnvironmentChangeKind,
  EnvironmentChangeRule
> = {
  "environment-created": {
    dirty: [
      handleEnvironmentRecordInvalidation,
      handleEnvironmentWorkspaceInvalidation,
      handleEnvironmentBranchListInvalidation,
    ],
  },
  "environment-deleted": {
    dirty: [
      handleEnvironmentRecordInvalidation,
      handleEnvironmentWorkspaceInvalidation,
      handleEnvironmentBranchListInvalidation,
    ],
  },
  "git-refs-changed": {
    dirty: [
      handleEnvironmentRefWorkspaceInvalidation,
      handleEnvironmentBranchListInvalidation,
    ],
  },
  "metadata-changed": {
    dirty: [
      handleEnvironmentRecordInvalidation,
      handleEnvironmentWorkspaceInvalidation,
      handleEnvironmentBranchListInvalidation,
      handleEnvironmentThreadListInvalidation,
      handleThreadSearchInvalidation,
    ],
  },
  "status-changed": {
    dirty: [
      handleEnvironmentRecordInvalidation,
      handleEnvironmentWorkspaceInvalidation,
      handleEnvironmentBranchListInvalidation,
    ],
  },
  "thread-storage-changed": {
    dirty: [handleEnvironmentThreadStorageInvalidation],
  },
  "work-status-changed": {
    dirty: [handleEnvironmentLiveWorkspaceInvalidation],
  },
};

export const REALTIME_PROJECT_CHANGE_REGISTRY: Record<
  ProjectChangeKind,
  ProjectChangeRule
> = {
  "project-created": { dirty: [getProjectListInvalidationQueryKeys] },
  "project-deleted": { dirty: [getProjectListInvalidationQueryKeys] },
  "project-order-changed": { dirty: [getProjectListInvalidationQueryKeys] },
  "project-sources-changed": {
    dirty: [getProjectSourceDependentInvalidationQueryKeys],
  },
  "project-updated": { dirty: [getProjectListInvalidationQueryKeys] },
  "threads-changed": {
    dirty: [
      getProjectListInvalidationQueryKeys,
      handleProjectPromptHistoryInvalidation,
    ],
  },
};

const HOST_AVAILABILITY_HANDLERS: readonly RealtimeDirtyHandler<HostRealtimeDirtyContext>[] =
  [
    handleHostAvailabilityInvalidation,
    getProjectListInvalidationQueryKeys,
    handleSystemProvidersInvalidation,
  ];

export const REALTIME_HOST_CHANGE_REGISTRY: Record<
  HostChangeKind,
  HostChangeRule
> = {
  "host-connected": {
    dirty: [
      ...HOST_AVAILABILITY_HANDLERS,
      handleHostExecutionOptionsInvalidation,
      collectAllThreadStorageQueryKeys,
    ],
  },
  "host-disconnected": { dirty: HOST_AVAILABILITY_HANDLERS },
  "provider-cli-status-changed": {
    dirty: [
      handleHostProviderCliStatusInvalidation,
      handleSystemProvidersInvalidation,
      handleInstallableProvidersInvalidation,
    ],
  },
  "provider-model-catalog-changed": {
    dirty: [handleHostExecutionOptionsInvalidation],
  },
};

export const REALTIME_SYSTEM_CHANGE_REGISTRY: Partial<
  Record<SystemChangeKind, SystemChangeRule>
> = {
  "config-changed": {
    dirty: [
      handleSystemConfigInvalidation,
      handleAllThreadTimelinesInvalidation,
      handleSystemProvidersInvalidation,
      handleSystemExecutionOptionsInvalidation,
      handleEnvironmentProvidersInvalidation,
    ],
  },
  "environment-availability-changed": {
    dirty: [handleEnvironmentProvidersInvalidation],
  },
  "plugins-changed": {
    dirty: [
      handleSystemConfigInvalidation,
      handlePluginContributionsInvalidation,
      handleProjectCommandCatalogInvalidation,
      handlePluginManagementInvalidation,
      handleEnvironmentProvidersInvalidation,
      handlePluginFrontendReconcile,
    ],
  },
  "provider-registrations-changed": {
    dirty: [
      handleSystemProvidersInvalidation,
      handleInstallableProvidersInvalidation,
      handleSystemExecutionOptionsInvalidation,
    ],
  },
  "ui-preferences-changed": {
    dirty: [handleUiPreferencesInvalidation],
  },
};

export interface ThreadChangesByFlushPriority {
  debounced: ThreadChangeKind[] | null;
  immediate: ThreadChangeKind[] | null;
}

export function partitionThreadChangesByFlushPriority(
  changes: readonly ThreadChangeKind[],
): ThreadChangesByFlushPriority {
  let debounced: ThreadChangeKind[] | null = null;
  let immediate: ThreadChangeKind[] | null = null;
  for (const kind of changes) {
    if (REALTIME_THREAD_CHANGE_REGISTRY[kind].flush === "immediate") {
      immediate ??= [];
      immediate.push(kind);
    } else {
      debounced ??= [];
      debounced.push(kind);
    }
  }
  return { debounced, immediate };
}
