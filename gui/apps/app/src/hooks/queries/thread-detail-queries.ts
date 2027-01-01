import { skipToken, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { waitsForOtherAgents, type PendingInteraction, type ThreadListEntry } from "@cloudroom/domain";
import type {
  PromptHistoryResponse,
  ThreadPendingInteractionsResponse,
  ThreadQueuedMessageListResponse,
  ThreadResponse,
  ThreadWithIncludesResponse,
} from "@cloudroom/server-contract";
import { sdk } from "@/lib/net/sdk";
import {
  findSidebarNavigationThreadPlaceholder,
  getCachedThreadListPlaceholder,
} from "../cache-owners/query-cache";
import { ingestThreadDetailBootstrap } from "../cache-owners/thread-detail-cache-owner";
import {
  PROMPT_HISTORY_STALE_TIME_MS,
  TRANSIENT_READ_RETRY_DELAY_MS,
  requireThreadId,
  shouldRetryTransientReadQuery,
} from "./query-helpers";
import {
  threadDetailBootstrapQueryKey,
  threadPendingInteractionsQueryKey,
  threadPromptHistoryQueryKey,
  threadQueryKey,
  threadQueuedMessagesQueryKey,
  threadTimelineQueryKey,
} from "./query-keys";
import { resolveThreadPlaceholder } from "./query-placeholders";
import { REALTIME_OWNED_NO_FOCUS_QUERY_POLICY } from "./query-policies";
import type { ThreadQueryCommonOptions } from "./thread-list-queries";
import {
  loadThreadTimelineWithDelta,
  useSubscribedThreadQuery,
} from "./thread-timeline-queries";

const DETAIL_STALE_MS = 5_000;

const TRANSIENT_RETRY_CONFIG = {
  retry: shouldRetryTransientReadQuery,
  retryDelay: TRANSIENT_READ_RETRY_DELAY_MS,
} as const;

function hydrateThreadDetailFromListEntry(
  queryClient: QueryClient,
  threadId: string,
): ThreadResponse | undefined {
  const entry: ThreadListEntry | undefined =
    getCachedThreadListPlaceholder(queryClient, threadId) ??
    findSidebarNavigationThreadPlaceholder(queryClient, threadId);
  if (!entry) {
    return undefined;
  }
  return {
    ...entry,
    activeBackgroundAgentCount: entry.activity.activeBackgroundAgentCount,
    canSpawnChild: false,
    queuedMessageCount: 0,
  };
}

async function fetchAndIngestBootstrap(
  queryClient: QueryClient,
  threadId: string,
  signal: AbortSignal,
): Promise<ThreadWithIncludesResponse> {
  const thread = await sdk.threads.get({
    include: "environment,host",
    signal,
    threadId,
  });
  ingestThreadDetailBootstrap({ queryClient, thread });
  return thread;
}

export function didThreadDetailBootstrapRefreshAfterMount(query: {
  dataUpdatedAt: number;
  isFetchedAfterMount: boolean;
  isSuccess: boolean;
}): boolean {
  if (!query.isSuccess) {
    return false;
  }
  return (
    query.isFetchedAfterMount ||
    (query.dataUpdatedAt > 0 &&
      Date.now() - query.dataUpdatedAt <= DETAIL_STALE_MS)
  );
}

export function useThread(id: string, options?: ThreadQueryCommonOptions) {
  const queryClient = useQueryClient();
  return useSubscribedThreadQuery<ThreadResponse>(
    id,
    options?.enabled ?? true,
    {
      ...TRANSIENT_RETRY_CONFIG,
      placeholderData: (prev, prevQuery) =>
        resolveThreadPlaceholder(prev, prevQuery?.queryKey, id) ??
        hydrateThreadDetailFromListEntry(queryClient, id),
      queryFn: ({ signal }) =>
        sdk.threads.get({
          signal,
          threadId: requireThreadId(id, "useThread"),
        }),
      queryKey: threadQueryKey(id),
      refetchOnMount: options?.refetchOnMount ?? true,
      staleTime: DETAIL_STALE_MS,
    },
  );
}

/** Whether the thread runs in Cloud, once the app has read it. Unlike `useThread`, it re-renders for nothing else. */
export function useIsCloudThread(id = ""): boolean | undefined {
  return useQuery({ queryKey: threadQueryKey(id), queryFn: skipToken, select: (thread: ThreadResponse) => thread.executionTarget === "cloud" }).data;
}

export async function prefetchThreadDetailBootstrap(
  queryClient: QueryClient,
  threadId: string,
  options?: { gcTime?: number },
): Promise<void> {
  if (!threadId) {
    return;
  }
  const key = threadDetailBootstrapQueryKey(threadId);
  if (queryClient.getQueryData(key) !== undefined) {
    return;
  }
  await queryClient.prefetchQuery({
    queryFn: ({ signal }) =>
      fetchAndIngestBootstrap(queryClient, threadId, signal),
    queryKey: key,
    staleTime: Number.POSITIVE_INFINITY,
    ...(options?.gcTime !== undefined ? { gcTime: options.gcTime } : {}),
  });
}

export function useThreadDetailBootstrap(
  id: string,
  options?: ThreadQueryCommonOptions & { timelinePrefetch?: boolean },
) {
  const queryClient = useQueryClient();
  return useSubscribedThreadQuery<ThreadWithIncludesResponse>(
    id,
    options?.enabled ?? true,
    {
      ...TRANSIENT_RETRY_CONFIG,
      queryFn: ({ signal }) => {
        const threadId = requireThreadId(id, "useThreadDetailBootstrap");
        if (options?.timelinePrefetch) {
          void queryClient.prefetchQuery({
            queryFn: ({ signal: timelineSignal }) =>
              loadThreadTimelineWithDelta({
                queryClient,
                signal: timelineSignal,
                threadId,
              }),
            queryKey: threadTimelineQueryKey(threadId),
          });
        }
        return fetchAndIngestBootstrap(queryClient, threadId, signal);
      },
      queryKey: threadDetailBootstrapQueryKey(id),
      staleTime: Number.POSITIVE_INFINITY,
    },
  );
}

export function useThreadQueuedMessages(
  id: string,
  options?: ThreadQueryCommonOptions,
) {
  return useSubscribedThreadQuery<ThreadQueuedMessageListResponse>(
    id,
    options?.enabled ?? true,
    {
      queryFn: ({ signal }) =>
        sdk.threads.queuedMessages.list({
          signal,
          threadId: requireThreadId(id, "useThreadQueuedMessages"),
        }),
      queryKey: threadQueuedMessagesQueryKey(id),
      // Reads once more when a hidden report's wait ends: a busy thread may not have taken it, and nothing else says so.
      refetchInterval: ({ state }) => {
        const waits = (state.data ?? []).filter(waitsForOtherAgents).map((row) => row.sendAt ?? 0);
        const left = Math.min(...waits) - Date.now();
        return waits.length > 0 && left > 0 ? left + 500 : false;
      },
      refetchOnMount: options?.refetchOnMount ?? true,
      refetchOnWindowFocus: true,
      staleTime: options?.staleTime,
    },
  );
}

export function useThreadPromptHistory(
  id: string,
  options?: ThreadQueryCommonOptions,
) {
  return useSubscribedThreadQuery<PromptHistoryResponse>(
    id,
    options?.enabled ?? true,
    {
      queryFn: ({ signal }) =>
        sdk.threads.promptHistory({
          signal,
          threadId: requireThreadId(id, "useThreadPromptHistory"),
        }),
      queryKey: threadPromptHistoryQueryKey(id),
      refetchOnMount: options?.refetchOnMount ?? true,
      staleTime: options?.staleTime ?? PROMPT_HISTORY_STALE_TIME_MS,
    },
  );
}

export function useThreadPendingInteractions(
  id: string,
  options?: ThreadQueryCommonOptions,
) {
  return useSubscribedThreadQuery<ThreadPendingInteractionsResponse>(
    id,
    options?.enabled ?? true,
    {
      ...REALTIME_OWNED_NO_FOCUS_QUERY_POLICY,
      queryFn: ({ signal }) =>
        sdk.threads.interactions.list({
          signal,
          threadId: requireThreadId(id, "useThreadPendingInteractions"),
        }),
      queryKey: threadPendingInteractionsQueryKey(id),
      refetchOnMount:
        options?.refetchOnMount ??
        ((query) => (query.getObserversCount() === 1 ? "always" : true)),
      ...(options?.staleTime !== undefined
        ? { staleTime: options.staleTime }
        : {}),
    },
  );
}

export function getLatestPendingInteraction(
  interactions: readonly PendingInteraction[] | undefined,
): PendingInteraction | null {
  if (!interactions?.length) {
    return null;
  }
  return interactions.reduce((latest, candidate) =>
    candidate.createdAt > latest.createdAt ? candidate : latest,
  );
}

export const isPendingInteractionStateUnknown = (
  interactions: readonly PendingInteraction[] | undefined,
  isFetching: boolean,
): boolean => isFetching && getLatestPendingInteraction(interactions) === null;
