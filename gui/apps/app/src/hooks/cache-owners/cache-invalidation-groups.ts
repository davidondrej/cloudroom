import type { QueryClient, QueryKey } from "@tanstack/react-query";
import {
  allProjectPathsQueryKeyPrefix,
  allProjectSourceBranchesQueryKeyPrefix,
  allThreadConversationOutlineQueryKeyPrefix,
  allThreadPendingInteractionsQueryKeyPrefix,
  allThreadQueryKeyPrefix,
  allThreadQueuedMessagesQueryKeyPrefix,
  allThreadTimelineQueryKeyPrefix,
  allThreadTimelineTurnSummaryDetailsQueryKeyPrefix,
  hostPathExistenceQueryKeyPrefix,
  projectPathsQueryKeyPrefix,
  projectPromptHistoryQueryKey,
  projectPromptHistoryQueryKeyPrefix,
  projectSourceBranchesQueryKeyPrefix,
  projectsQueryKey,
  sidebarNavigationQueryKey,
  threadConversationOutlineQueryKeyPrefix,
  threadPendingInteractionsQueryKey,
  threadPromptHistoryQueryKey,
  threadPromptHistoryQueryKeyPrefix,
  threadQueryKey,
  threadQueuedMessagesQueryKey,
  threadSearchQueryKeyPrefix,
  threadTimelineQueryKeyPrefix,
  threadTimelineTurnSummaryDetailsQueryKeyPrefix,
  threadsQueryKey,
} from "../queries/query-keys";
import { getCachedProjectThreadListInvalidationQueryKeys } from "./query-cache";

type ScopedKeySpec = readonly [
  byId: (id: string) => QueryKey,
  forAll: () => QueryKey,
];

function resolveScopedSpecs(
  id: string | undefined,
  specs: readonly ScopedKeySpec[],
): QueryKey[] {
  return specs.map(([byId, forAll]) => (id ? byId(id) : forAll()));
}

const SPECS = {
  outline: [
    [
      threadConversationOutlineQueryKeyPrefix,
      allThreadConversationOutlineQueryKeyPrefix,
    ],
  ] as readonly ScopedKeySpec[],
  pendingInteractions: [
    [
      threadPendingInteractionsQueryKey,
      allThreadPendingInteractionsQueryKeyPrefix,
    ],
  ] as readonly ScopedKeySpec[],
  projectPromptHistory: [
    [projectPromptHistoryQueryKey, projectPromptHistoryQueryKeyPrefix],
  ] as readonly ScopedKeySpec[],
  projectSources: [
    [projectPathsQueryKeyPrefix, allProjectPathsQueryKeyPrefix],
    [
      projectSourceBranchesQueryKeyPrefix,
      allProjectSourceBranchesQueryKeyPrefix,
    ],
  ] as readonly ScopedKeySpec[],
  threadDetail: [
    [threadQueryKey, allThreadQueryKeyPrefix],
  ] as readonly ScopedKeySpec[],
  threadPromptHistory: [
    [threadPromptHistoryQueryKey, threadPromptHistoryQueryKeyPrefix],
  ] as readonly ScopedKeySpec[],
  threadQueue: [
    [threadQueuedMessagesQueryKey, allThreadQueuedMessagesQueryKeyPrefix],
    [threadPromptHistoryQueryKey, threadPromptHistoryQueryKeyPrefix],
  ] as readonly ScopedKeySpec[],
  threadTimeline: [
    [threadTimelineQueryKeyPrefix, allThreadTimelineQueryKeyPrefix],
    [
      threadConversationOutlineQueryKeyPrefix,
      allThreadConversationOutlineQueryKeyPrefix,
    ],
    [
      threadTimelineTurnSummaryDetailsQueryKeyPrefix,
      allThreadTimelineTurnSummaryDetailsQueryKeyPrefix,
    ],
  ] as readonly ScopedKeySpec[],
  threadTimelineWindow: [
    [threadTimelineQueryKeyPrefix, allThreadTimelineQueryKeyPrefix],
  ] as readonly ScopedKeySpec[],
};

export const getProjectListInvalidationQueryKeys = (): QueryKey[] => [
  projectsQueryKey(),
  sidebarNavigationQueryKey(),
  threadSearchQueryKeyPrefix(),
];

export const getProjectPromptHistoryInvalidationQueryKeys = (arg: {
  projectId: string | undefined;
}): QueryKey[] => resolveScopedSpecs(arg.projectId, SPECS.projectPromptHistory);

export const getProjectSourceDependentInvalidationQueryKeys = (arg: {
  projectId: string | undefined;
}): QueryKey[] => [
  projectsQueryKey(),
  sidebarNavigationQueryKey(),
  hostPathExistenceQueryKeyPrefix(),
  ...resolveScopedSpecs(arg.projectId, SPECS.projectSources),
];

export const getThreadListInvalidationQueryKeys = (arg: {
  projectId: string | undefined;
  queryClient: QueryClient;
}): QueryKey[] => [
  ...(arg.projectId
    ? getCachedProjectThreadListInvalidationQueryKeys({
        projectId: arg.projectId,
        queryClient: arg.queryClient,
      })
    : [threadsQueryKey()]),
  sidebarNavigationQueryKey(),
  threadSearchQueryKeyPrefix(),
];

export const getThreadDetailInvalidationQueryKeys = (arg: {
  threadId: string | undefined;
}): QueryKey[] => resolveScopedSpecs(arg.threadId, SPECS.threadDetail);

export const getThreadTimelineInvalidationQueryKeys = (arg: {
  threadId: string | undefined;
}): QueryKey[] => resolveScopedSpecs(arg.threadId, SPECS.threadTimeline);

export const getThreadConversationOutlineInvalidationQueryKeys = (arg: {
  threadId: string | undefined;
}): QueryKey[] => resolveScopedSpecs(arg.threadId, SPECS.outline);

export const getThreadTimelineWindowInvalidationQueryKeys = (arg: {
  threadId: string | undefined;
}): QueryKey[] => resolveScopedSpecs(arg.threadId, SPECS.threadTimelineWindow);

export const getThreadQueueContentInvalidationQueryKeys = (arg: {
  threadId: string | undefined;
}): QueryKey[] => resolveScopedSpecs(arg.threadId, SPECS.threadQueue);

export const getThreadPromptHistoryInvalidationQueryKeys = (arg: {
  threadId: string | undefined;
}): QueryKey[] => resolveScopedSpecs(arg.threadId, SPECS.threadPromptHistory);

export const getThreadPendingInteractionInvalidationQueryKeys = (arg: {
  threadId: string | undefined;
}): QueryKey[] => resolveScopedSpecs(arg.threadId, SPECS.pendingInteractions);
