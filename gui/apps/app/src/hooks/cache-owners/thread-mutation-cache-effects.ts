import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { QueryClientArg, ThreadArg } from "../cache-effect-types";
import {
  sidebarNavigationQueryKey,
  threadQueuedMessagesQueryKey,
  threadSearchQueryKeyPrefix,
  threadsQueryKey,
} from "../queries/query-keys";
import { threadDefaultExecutionOptionsQueryKey } from "../queries/thread-default-execution-options-query";
import { invalidateQueryKeys, removeQueryKeys } from "./cache-effect-utils";
import {
  getProjectListInvalidationQueryKeys,
  getProjectPromptHistoryInvalidationQueryKeys,
  getThreadDetailInvalidationQueryKeys,
  getThreadListInvalidationQueryKeys,
  getThreadPendingInteractionInvalidationQueryKeys,
  getThreadPromptHistoryInvalidationQueryKeys,
  getThreadQueueContentInvalidationQueryKeys,
  getThreadTimelineInvalidationQueryKeys,
} from "./cache-invalidation-groups";

const THREAD_SCOPED_REMOVE_ROOTS = [
  "thread",
  "threadTimeline",
  "threadTimelineTurnSummaryDetails",
  "threadDefaultExecutionOptions",
  "threadQueuedMessages",
  "threadPromptHistory",
  "threadStorageFiles",
  "threadStorageLocation",
  "threadStoragePaths",
  "threadStorageFilePreview",
] as const;

function invalidateSet(queryClient: QueryClient, keys: QueryKey[]): void {
  invalidateQueryKeys({ queryClient, queryKeys: keys });
}

function buildThreadPrimaryKeys(arg: ThreadArg): QueryKey[] {
  return [
    ...getThreadDetailInvalidationQueryKeys({ threadId: arg.threadId }),
    ...getThreadTimelineInvalidationQueryKeys({ threadId: arg.threadId }),
    ...getThreadListInvalidationQueryKeys({
      projectId: undefined,
      queryClient: arg.queryClient,
    }),
  ];
}

export function refetchThreadListsAfterComposerThreadCreate(
  arg: QueryClientArg,
): void {
  for (const key of [
    threadsQueryKey(),
    sidebarNavigationQueryKey(),
    threadSearchQueryKeyPrefix(),
  ]) {
    void arg.queryClient.refetchQueries({ queryKey: key, type: "active" });
  }
}

export const invalidateThreadListQueries = (arg: QueryClientArg): void =>
  invalidateSet(
    arg.queryClient,
    getThreadListInvalidationQueryKeys({
      projectId: undefined,
      queryClient: arg.queryClient,
    }),
  );

export const invalidateThreadListMembershipQueries = (arg: ThreadArg): void =>
  invalidateSet(arg.queryClient, [
    ...getThreadDetailInvalidationQueryKeys({ threadId: arg.threadId }),
    ...getThreadListInvalidationQueryKeys({
      projectId: undefined,
      queryClient: arg.queryClient,
    }),
  ]);

export const invalidateThreadDeleteQueries = (arg: QueryClientArg): void =>
  invalidateSet(arg.queryClient, [
    ...getProjectListInvalidationQueryKeys(),
    ...getProjectPromptHistoryInvalidationQueryKeys({ projectId: undefined }),
    threadsQueryKey(),
  ]);

export const invalidateThreadQueueQueries = (arg: ThreadArg): void =>
  invalidateSet(arg.queryClient, [
    ...getThreadDetailInvalidationQueryKeys({ threadId: arg.threadId }),
    ...getThreadQueueContentInvalidationQueryKeys({ threadId: arg.threadId }),
  ]);

export const invalidateThreadQueuedMessageSendQueries = (
  arg: ThreadArg,
): void =>
  invalidateSet(arg.queryClient, [
    ...getThreadQueueContentInvalidationQueryKeys({ threadId: arg.threadId }),
    ...buildThreadPrimaryKeys(arg),
  ]);

export const markThreadAcceptedMessageQueriesStale = (arg: ThreadArg): void => {
  void arg.queryClient.invalidateQueries({
    queryKey: threadDefaultExecutionOptionsQueryKey(arg.threadId),
    refetchType: "none",
  });
};

export const invalidateThreadAcceptedMessageQueriesWithoutRealtime = (
  arg: ThreadArg,
): void => {
  markThreadAcceptedMessageQueriesStale(arg);
  invalidateSet(arg.queryClient, buildThreadPrimaryKeys(arg));
};

export const invalidateThreadQueuedMessageListQuery = (arg: ThreadArg): void =>
  invalidateSet(arg.queryClient, [threadQueuedMessagesQueryKey(arg.threadId)]);

export const invalidateThreadHistoryRewriteQueries = (arg: ThreadArg): void => {
  markThreadAcceptedMessageQueriesStale(arg);
  invalidateSet(arg.queryClient, [
    ...buildThreadPrimaryKeys(arg),
    threadSearchQueryKeyPrefix(),
    ...getThreadPromptHistoryInvalidationQueryKeys({ threadId: arg.threadId }),
    ...getProjectPromptHistoryInvalidationQueryKeys({ projectId: undefined }),
  ]);
};

export const invalidateThreadBannerQueries = (arg: ThreadArg): void =>
  invalidateSet(arg.queryClient, buildThreadPrimaryKeys(arg));

export const invalidateThreadPendingInteractionResolutionQueries = (
  arg: ThreadArg,
): void =>
  invalidateSet(arg.queryClient, [
    ...getThreadPendingInteractionInvalidationQueryKeys({
      threadId: arg.threadId,
    }),
    ...buildThreadPrimaryKeys(arg),
  ]);

export const removeThreadScopedQueries = (arg: ThreadArg): void =>
  removeQueryKeys({
    queryClient: arg.queryClient,
    queryKeys: THREAD_SCOPED_REMOVE_ROOTS.map(
      (root) => [root, arg.threadId] as const,
    ),
  });
