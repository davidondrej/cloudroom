import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { ThreadWithRuntime } from "@cloudroom/domain";
import { checkStrikeSoon } from "../../lib/popups";
import {
  getProjectPromptHistoryInvalidationQueryKeys,
  getThreadConversationOutlineInvalidationQueryKeys,
  getThreadDetailInvalidationQueryKeys,
  getThreadListInvalidationQueryKeys,
  getThreadPromptHistoryInvalidationQueryKeys,
  getThreadTimelineWindowInvalidationQueryKeys,
} from "./cache-invalidation-groups";
import {
  getCachedGlobalThreadListInvalidationQueryKeys,
  getCachedProjectThreadListInvalidationQueryKeys,
  getCachedRootOrderThreadListInvalidationQueryKeys,
  getCachedSidebarNavigationThreads,
  getCachedThreadListPlaceholder,
  getCachedThreadListQueryKeys,
  isArchivedThreadListQueryKey,
  updateCachedThreadListPendingInteractionState,
  updateCachedThreadListStatusState,
} from "./query-cache";
import type {
  ProjectRealtimeDirtyContext,
  ThreadRealtimeDirtyContext,
} from "./realtime-dirty-context";
import { ARCHIVED_THREAD_LIST_PATCH } from "./realtime-refetch-coordinator";
import { removeLiveThreadsFromCachedLists } from "./thread-archive-cache";
import {
  allTerminalsQueryKeyPrefix,
  environmentPullRequestQueryKey,
  oneClickScanStateQueryKey,
  sidebarNavigationQueryKey,
  terminalsQueryKey,
  threadDefaultExecutionOptionsQueryKey,
  threadFileExistenceQueryKeyPrefix,
  threadQueryKey,
  threadSearchQueryKeyPrefix,
  threadTabsQueryKey,
  threadTimelineQueryKeyPrefix,
  threadsQueryKey,
} from "../queries/query-keys";

const THREAD_STORAGE_ROOTS = [
  "threadStorageFiles",
  "threadStorageLocation",
  "threadStoragePaths",
  "threadStorageFilePreview",
] as const;

function markQueriesStaleOnly(
  queryClient: QueryClient,
  keys: readonly QueryKey[],
  exact?: boolean,
): void {
  for (const queryKey of keys) {
    queryClient.invalidateQueries({
      ...(exact ? { exact: true } : {}),
      queryKey,
      refetchType: "none",
    });
  }
}

function collectScopedThreadListKeys(
  context: ThreadRealtimeDirtyContext,
): QueryKey[] {
  const { projectId, queryClient } = context;
  return projectId
    ? [
        ...getCachedProjectThreadListInvalidationQueryKeys({
          projectId,
          queryClient,
        }),
        ...getCachedGlobalThreadListInvalidationQueryKeys({ queryClient }),
      ]
    : getCachedThreadListQueryKeys(queryClient);
}

function lookupCachedThreadSummary(
  queryClient: QueryClient,
  threadId: string,
): Pick<ThreadWithRuntime, "environmentId" | "providerId"> | undefined {
  return (
    queryClient.getQueryData<ThreadWithRuntime>(threadQueryKey(threadId)) ??
    getCachedThreadListPlaceholder(queryClient, threadId) ??
    getCachedSidebarNavigationThreads(queryClient).find(
      (row) => row.id === threadId,
    )
  );
}

export const collectAllThreadStorageQueryKeys = (): QueryKey[] =>
  THREAD_STORAGE_ROOTS.map((root) => [root] as const);

export function handleThreadListInvalidation(
  context: ThreadRealtimeDirtyContext,
): QueryKey[] {
  const { coordinator, projectId, queryClient } = context;
  if (projectId) {
    for (const globalKey of getCachedGlobalThreadListInvalidationQueryKeys({
      queryClient,
    })) {
      coordinator.invalidateList(globalKey, true);
    }
  }
  return getThreadListInvalidationQueryKeys({ projectId, queryClient });
}

export function handleActiveThreadListInvalidation(
  context: ThreadRealtimeDirtyContext,
): QueryKey[] {
  const { coordinator, queryClient } = context;
  for (const listKey of collectScopedThreadListKeys(context)) {
    if (isArchivedThreadListQueryKey(listKey)) {
      markQueriesStaleOnly(queryClient, [listKey], true);
    } else {
      coordinator.invalidateList(listKey, true);
    }
  }
  return [sidebarNavigationQueryKey(), threadSearchQueryKeyPrefix()];
}

export const handleBackgroundActivityListInvalidation = (
  context: ThreadRealtimeDirtyContext,
): QueryKey[] =>
  context.backgroundActivityChanged === true
    ? handleActiveThreadListInvalidation(context)
    : [];

export const handleBackgroundActivityDetailInvalidation = (
  context: ThreadRealtimeDirtyContext,
): QueryKey[] =>
  context.backgroundActivityChanged === true
    ? handleThreadDetailInvalidation(context)
    : [];

export function handleRootOrderListInvalidation(
  context: ThreadRealtimeDirtyContext,
): void {
  const { coordinator, projectId, queryClient } = context;
  coordinator.invalidateList(sidebarNavigationQueryKey(), false);
  const targets = [
    ...getCachedRootOrderThreadListInvalidationQueryKeys({
      projectId,
      queryClient,
    }),
    ...(projectId
      ? getCachedRootOrderThreadListInvalidationQueryKeys({ queryClient })
      : []),
  ];
  for (const key of targets) {
    coordinator.invalidateList(key, true);
  }
}

export const handleThreadDetailInvalidation = (
  context: ThreadRealtimeDirtyContext,
): QueryKey[] =>
  getThreadDetailInvalidationQueryKeys({ threadId: context.threadId });

export const handleThreadDefaultExecutionOptionsInvalidation = (
  context: ThreadRealtimeDirtyContext,
): QueryKey[] =>
  context.threadId
    ? [
        threadDefaultExecutionOptionsQueryKey(context.threadId),
        ["cloudroom-thread", context.threadId],
      ]
    : [];

export const handleThreadTabsInvalidation = (
  context: ThreadRealtimeDirtyContext,
): QueryKey[] =>
  // A deploy opens its site's tab and saves the site, often after its turn ended (hosting-tab.ts in the server).
  context.threadId ? [threadTabsQueryKey(context.threadId), ["cloudroom-thread-publish", context.threadId]] : [];

export const handleThreadSearchInvalidation = (): QueryKey[] => [
  threadSearchQueryKeyPrefix(),
];

export function handleCompletedTurnSearchInvalidation(
  context: ThreadRealtimeDirtyContext,
): void {
  if (
    context.eventTypes?.includes("turn/completed") &&
    context.flushOnce("thread-search:turn-completed")
  ) {
    context.coordinator.invalidateWithoutCanceling([
      threadSearchQueryKeyPrefix(),
    ]);
  }
}

export function handleThreadTimelineInvalidation(
  context: ThreadRealtimeDirtyContext,
): void {
  const { coordinator, eventTypes, queryClient, threadId } = context;
  const windowKeys = getThreadTimelineWindowInvalidationQueryKeys({ threadId });
  const outlineKeys = getThreadConversationOutlineInvalidationQueryKeys({
    threadId,
  });

  const timelineObserved =
    threadId === undefined ||
    queryClient.getQueryCache().findAll({
      queryKey: threadTimelineQueryKeyPrefix(threadId),
      type: "active",
    }).length > 0;

  if (!timelineObserved) {
    markQueriesStaleOnly(queryClient, [...windowKeys, ...outlineKeys]);
    return;
  }
  if (eventTypes?.includes("turn/completed")) {
    coordinator.cancelAndInvalidate([...windowKeys, ...outlineKeys]);
    return;
  }
  coordinator.invalidateWithoutCanceling(
    eventTypes === undefined ? [...windowKeys, ...outlineKeys] : windowKeys,
  );
}

export function handleTurnRequestInvalidation(
  context: ThreadRealtimeDirtyContext,
): QueryKey[] {
  const { eventTypes, projectId, queryClient, threadId } = context;
  if (!threadId || !eventTypes?.includes("client/turn/requested")) {
    return [];
  }
  const optionsKey = threadDefaultExecutionOptionsQueryKey(threadId);
  void queryClient.cancelQueries({ queryKey: optionsKey });
  return [
    optionsKey,
    ...getThreadPromptHistoryInvalidationQueryKeys({ threadId }),
    ...getProjectPromptHistoryInvalidationQueryKeys({ projectId }),
  ];
}

export function handleCompletedTurnPullRequestInvalidation(
  context: ThreadRealtimeDirtyContext,
): QueryKey[] {
  const { eventTypes, queryClient, threadId } = context;
  if (!threadId || !eventTypes?.includes("turn/completed")) {
    return [];
  }
  const envId = lookupCachedThreadSummary(queryClient, threadId)?.environmentId;
  return envId ? [environmentPullRequestQueryKey(envId)] : [];
}

/** An Uncensored turn just ended: ask the website once whether it earned a strike (docs/scopes/uncensored.md). */
export function handleUncensoredTurnStrikeCheck(
  context: ThreadRealtimeDirtyContext,
): QueryKey[] {
  const { eventTypes, queryClient, threadId } = context;
  if (
    threadId &&
    eventTypes?.includes("turn/completed") &&
    lookupCachedThreadSummary(queryClient, threadId)?.providerId ===
      "uncensored"
  ) {
    checkStrikeSoon(queryClient);
  }
  return [];
}

export const handleThreadTerminalInvalidation = (
  context: ThreadRealtimeDirtyContext,
): QueryKey[] =>
  context.threadId
    ? [terminalsQueryKey({ kind: "thread", threadId: context.threadId })]
    : [allTerminalsQueryKeyPrefix()];

export const handleThreadFileExistenceInvalidation = (
  context: ThreadRealtimeDirtyContext,
): QueryKey[] =>
  context.threadId &&
  (context.statusChange || context.eventTypes?.includes("turn/completed"))
    ? [threadFileExistenceQueryKeyPrefix(context.threadId)]
    : [];

export const handleThreadStorageInvalidation = (
  context: ThreadRealtimeDirtyContext,
): QueryKey[] =>
  context.threadId
    ? THREAD_STORAGE_ROOTS.map((root) => [root, context.threadId!] as const)
    : collectAllThreadStorageQueryKeys();

export const handleProjectPromptHistoryInvalidation = (
  context: ProjectRealtimeDirtyContext | ThreadRealtimeDirtyContext,
): QueryKey[] =>
  getProjectPromptHistoryInvalidationQueryKeys({
    projectId: context.projectId,
  });

export const handleOneClickScanStateInvalidation = (): QueryKey[] => [
  oneClickScanStateQueryKey(),
];

export const markThreadDetailStale = (
  context: ThreadRealtimeDirtyContext,
): void => {
  if (context.threadId) {
    markQueriesStaleOnly(context.queryClient, [
      threadQueryKey(context.threadId),
    ]);
  }
};

export function markThreadListsStale(
  context: ThreadRealtimeDirtyContext,
): void {
  const { projectId, queryClient } = context;
  markQueriesStaleOnly(queryClient, [sidebarNavigationQueryKey()]);
  if (!projectId) {
    markQueriesStaleOnly(queryClient, [threadsQueryKey()]);
    return;
  }
  markQueriesStaleOnly(
    queryClient,
    getCachedProjectThreadListInvalidationQueryKeys({ projectId, queryClient }),
  );
  markQueriesStaleOnly(
    queryClient,
    getCachedGlobalThreadListInvalidationQueryKeys({ queryClient }),
    true,
  );
}

export function handlePendingInteractionListPatch(
  context: ThreadRealtimeDirtyContext,
): void {
  if (context.threadId && context.hasPendingInteraction !== undefined) {
    updateCachedThreadListPendingInteractionState(
      context.queryClient,
      context.threadId,
      context.hasPendingInteraction,
    );
  }
}

export function handleThreadStatusListPatch(
  context: ThreadRealtimeDirtyContext,
): QueryKey[] {
  const { coordinator, queryClient, statusChange, threadId } = context;
  if (!threadId || !statusChange) {
    return handleActiveThreadListInvalidation(context);
  }
  updateCachedThreadListStatusState(queryClient, threadId, statusChange);
  coordinator.preserveInFlightListPatch(threadId, statusChange);
  return [threadSearchQueryKeyPrefix()];
}

export const REALTIME_THREAD_LIST_STATUS_PATCH_HANDLER =
  handleThreadStatusListPatch;

export function handleThreadArchiveListPatch(
  context: ThreadRealtimeDirtyContext,
): QueryKey[] {
  const { archived, coordinator, queryClient, threadId } = context;
  if (!threadId || archived !== true) {
    if (threadId) {
      coordinator.dropInFlightArchivePatch(threadId);
    }
    return handleThreadListInvalidation(context);
  }
  removeLiveThreadsFromCachedLists({
    matchesThread: (entry) => entry.id === threadId,
    queryClient,
  });
  coordinator.preserveInFlightListPatch(threadId, ARCHIVED_THREAD_LIST_PATCH);
  for (const key of collectScopedThreadListKeys(context)) {
    if (isArchivedThreadListQueryKey(key)) {
      coordinator.invalidateList(key, true);
    }
  }
  return [threadSearchQueryKeyPrefix()];
}
