import { useAtomValue } from "jotai";
import { pendingArchiveIdsAtom } from "../cache-owners/thread-archive-cache";
import { prependOlderTimelineRows } from "@cloudroom/client-core";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type NotifyOnChangeProps,
  type QueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { COMPACT_VIEWPORT_QUERY } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { getMediaQuerySnapshot } from "@cloudroom/shared-ui/hooks/use-media-query";
import {
  isMentionableHiddenThread,
  type PendingInteraction,
  type ThreadListEntry,
} from "@cloudroom/domain";
import type {
  PromptHistoryResponse,
  ThreadCountResponse,
  ThreadQueuedMessageListResponse,
  ThreadListResponse,
  ThreadPendingInteractionsResponse,
  ThreadResponse,
  ThreadSearchResponse,
  ThreadWithIncludesResponse,
  ThreadConversationOutlineResponse,
  ThreadStorageFileListResponse,
  ThreadStorageLocationResponse,
  ThreadStoragePathListResponse,
  ThreadTimelineResponse,
  TimelineTurnSummaryDetailsResponse,
} from "@cloudroom/server-contract";
import { useDebouncedValue } from "../useDebouncedValue";
import {
  applyTimelineDelta,
  THREAD_COUNT_ANY_PARENT,
  THREAD_COUNT_ROOT_PARENT,
} from "@cloudroom/server-contract";
import type { ThreadListFilters } from "@cloudroom/client-core";
import type { FilePreview } from "@cloudroom/client-core";
import type { PathListOptions } from "@/lib/path-list-options";
import type { ThreadStorageFileListOptions } from "@/lib/thread-storage-files";
import * as api from "@/lib/api";
import { sdk } from "@/lib/sdk";
import {
  useThreadDetailRealtimeSubscription,
  useThreadListRealtimeSubscription,
} from "@/hooks/useRealtimeSubscription";
import {
  getCachedSidebarMentionableThreads,
  getCachedThreadListPlaceholder,
  findSidebarNavigationThreadPlaceholder,
} from "../cache-owners/query-cache";
import { useSidebarNavigationThreadSelection } from "./sidebar-navigation-query";
import {
  getCachedThreadLists,
  iterateThreadListCacheEntries,
} from "../cache-owners/thread-list-cache-data";
import type { ArchivedThreadsKindFilter } from "./query-keys";
import {
  resolveThreadPlaceholder,
  resolveThreadTimelinePlaceholder,
} from "./query-placeholders";
import {
  PROMPT_HISTORY_STALE_TIME_MS,
  requireThreadId,
  shouldRetryTransientReadQuery,
  TRANSIENT_READ_RETRY_DELAY_MS,
} from "./query-helpers";
import {
  HEAVY_PAYLOAD_QUERY_POLICY,
  REALTIME_OWNED_MOUNT_BASELINE_QUERY_POLICY,
  REALTIME_OWNED_NO_FOCUS_QUERY_POLICY,
  RESUME_REFETCH_QUERY_POLICY,
} from "./query-policies";
import {
  archivedThreadCountsQueryKey,
  archivedThreadsListQueryKey,
  disabledThreadListQueryKey,
  threadDetailBootstrapQueryKey,
  threadQueuedMessagesQueryKey,
  threadListQueryKey,
  threadPendingInteractionsQueryKey,
  threadPromptHistoryQueryKey,
  threadQueryKey,
  threadSearchQueryKey,
  threadStorageFilesQueryKey,
  threadStorageLocationQueryKey,
  threadStoragePathsQueryKey,
  threadStorageFilePreviewQueryKey,
  threadHostFilePreviewQueryKey,
  threadConversationOutlineQueryKey,
  threadTimelineQueryKey,
  threadTimelineTurnSummaryDetailsQueryKey,
  threadsQueryKey,
  type ThreadTimelineTurnSummaryDetailsQueryIdentity,
} from "./query-keys";
import { ARCHIVED_THREADS_PAGE_SIZE } from "./archived-threads-page-size";
import { ingestThreadDetailBootstrap } from "../cache-owners/thread-detail-cache-owner";
import {
  RECENT_THREAD_GC_TIME,
  useRememberRecentThread,
} from "../cache-owners/recent-thread-cache";

interface QueryOptions {
  enabled?: boolean;
  refetchOnMount?: boolean | "always";
  staleTime?: number;
}

const THREAD_LIST_STALE_TIME_MS = 10_000;
const THREAD_SEARCH_STALE_TIME_MS = 10_000;
const THREAD_DETAIL_STALE_TIME_MS = 5_000;
const THREAD_SEARCH_DEBOUNCE_MS = 150;
export const THREAD_SEARCH_LIMIT_PER_GROUP = 20;
const THREAD_SEARCH_MIN_NON_WHITESPACE_CHARS = 2;

interface ThreadDetailBootstrapQueryOptions extends QueryOptions {
  timelinePrefetch?: boolean;
}

export function didThreadDetailBootstrapRefreshAfterMount(query: {
  dataUpdatedAt: number;
  isFetchedAfterMount: boolean;
  isSuccess: boolean;
}): boolean {
  return (
    query.isSuccess &&
    (query.isFetchedAfterMount ||
      (query.dataUpdatedAt > 0 &&
        Date.now() - query.dataUpdatedAt <= THREAD_DETAIL_STALE_TIME_MS))
  );
}

interface ThreadTimelineQueryOptions<TData> extends QueryOptions {
  notifyOnChangeProps?: NotifyOnChangeProps;
  /** Re-render only when this slice changes, not on every streamed row. */
  select?: (timeline: ThreadTimelineResponse) => TData;
}

type ThreadConversationOutlineQueryOptions = QueryOptions;

type ThreadTimelineTurnSummaryDetailsQueryOptions = QueryOptions;

type ThreadQueuedMessagesQueryOptions = QueryOptions;

type ThreadPromptHistoryQueryOptions = QueryOptions;

type ThreadPendingInteractionsQueryOptions = QueryOptions;

interface UseThreadsFilters extends Omit<
  ThreadListFilters,
  "archived" | "projectId"
> {
  archived: boolean;
  projectId?: string;
}

export interface ProjectThreadSubsetFilters {
  hasParent?: ThreadListFilters["hasParent"];
  parentThreadId?: string;
}

interface UseProjectThreadSubsetArgs {
  enabled?: boolean;
  filters: ProjectThreadSubsetFilters;
  projectId: string | undefined;
}

interface UseProjectThreadSubsetResult {
  data: ThreadListResponse | undefined;
  isError: boolean;
  isFetching: boolean;
  isLoading: boolean;
  retry: () => void;
}

interface UseThreadMentionCandidatesResult {
  data: ThreadListResponse | undefined;
  isError: boolean;
  isFetching: boolean;
  isLoading: boolean;
}

interface UseThreadSearchArgs {
  active: boolean;
  limitPerGroup?: number;
  query: string;
  /** The server applies both before it cuts the results to `limitPerGroup`. */
  projectId?: string;
  hasParent?: boolean;
}

export interface UseThreadSearchResult {
  data: ThreadSearchResponse | undefined;
  debouncedQuery: string;
  hasSearchableQuery: boolean;
  isDebouncing: boolean;
  isError: boolean;
  isFetching: boolean;
  isLoading: boolean;
}

interface BuildThreadSubsetListFiltersArgs {
  filters: ProjectThreadSubsetFilters;
  projectId: string | undefined;
}

interface UseThreadMentionCandidatesArgs {
  enabled?: boolean;
}

type ThreadListItem = ThreadListResponse[number];

const THREAD_MENTION_CANDIDATE_FILTERS = {
  archived: false,
} satisfies UseThreadsFilters;

function buildThreadSubsetListFilters({
  filters,
  projectId,
}: BuildThreadSubsetListFiltersArgs): UseThreadsFilters {
  const listFilters: UseThreadsFilters = {
    archived: false,
  };

  if (projectId !== undefined) {
    listFilters.projectId = projectId;
  }
  if (filters.parentThreadId !== undefined) {
    listFilters.parentThreadId = filters.parentThreadId;
  }
  if (filters.hasParent !== undefined) {
    listFilters.hasParent = filters.hasParent;
  }

  return listFilters;
}

function threadMatchesProjectThreadSubset(
  thread: ThreadListItem,
  filters: ProjectThreadSubsetFilters,
): boolean {
  if (
    filters.parentThreadId !== undefined &&
    thread.parentThreadId !== filters.parentThreadId
  ) {
    return false;
  }
  if (
    filters.hasParent !== undefined &&
    (thread.parentThreadId !== null) !== filters.hasParent
  ) {
    return false;
  }
  if (thread.visibility === "hidden") {
    return false;
  }
  return true;
}

function filterProjectThreadSubset(
  threads: ThreadListResponse,
  filters: ProjectThreadSubsetFilters,
): ThreadListResponse {
  return threads.filter((thread) =>
    threadMatchesProjectThreadSubset(thread, filters),
  );
}

function addThreadMentionCandidate(
  candidatesById: Map<string, ThreadListItem>,
  thread: ThreadListItem,
): void {
  if (thread.archivedAt !== null || thread.deletedAt !== null) {
    return;
  }
  if (thread.visibility === "hidden" && !isMentionableHiddenThread(thread)) {
    return;
  }
  if (!candidatesById.has(thread.id)) {
    candidatesById.set(thread.id, thread);
  }
}

const EMPTY_THREAD_LIST: ThreadListResponse = [];

function selectThreadMentionCandidates(
  threads: ThreadListEntry[],
): ThreadListResponse {
  const candidatesById = new Map<string, ThreadListItem>();
  for (const thread of threads) {
    addThreadMentionCandidate(candidatesById, thread);
  }
  return Array.from(candidatesById.values());
}

function getThreadMentionCandidatePlaceholder(
  queryClient: QueryClient,
): ThreadListResponse | undefined {
  const candidatesById = new Map<string, ThreadListItem>();
  for (const thread of getCachedSidebarMentionableThreads(queryClient)) {
    addThreadMentionCandidate(candidatesById, thread);
  }
  for (const { data } of getCachedThreadLists(queryClient, {
    queryKey: threadsQueryKey(),
  })) {
    for (const thread of iterateThreadListCacheEntries(data)) {
      addThreadMentionCandidate(candidatesById, thread);
    }
  }

  const candidates = Array.from(candidatesById.values());
  return candidates.length > 0 ? candidates : undefined;
}

function countNonWhitespaceChars(value: string): number {
  return value.replace(/\s/g, "").length;
}

export function hasThreadSearchableQuery(value: string): boolean {
  return (
    countNonWhitespaceChars(value) >= THREAD_SEARCH_MIN_NON_WHITESPACE_CHARS
  );
}

export interface UseArchivedThreadsFilters {
  projectId?: string;
  kind?: ArchivedThreadsKindFilter;
}

export function useArchivedThreads(
  filters: UseArchivedThreadsFilters,
  options?: QueryOptions,
) {
  const { projectId, kind = "all" } = filters;
  const enabled = options?.enabled ?? true;
  const hasParent = kind === "all" ? undefined : kind === "child";
  useThreadListRealtimeSubscription({ enabled });

  return useInfiniteQuery<
    ThreadListResponse,
    Error,
    { pageParams: number[]; pages: ThreadListResponse[] },
    ReturnType<typeof archivedThreadsListQueryKey>,
    number
  >({
    queryKey: archivedThreadsListQueryKey({
      ...(projectId ? { projectId } : {}),
      ...(kind !== "all" ? { kind } : {}),
    }),
    queryFn: ({ pageParam, signal }) =>
      sdk.threads.list({
        ...(projectId ? { projectId } : {}),
        ...(hasParent !== undefined ? { hasParent } : {}),
        archived: true,
        includeMentionableHidden: true,
        limit: ARCHIVED_THREADS_PAGE_SIZE,
        offset: pageParam,
        signal,
      }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => {
      if (lastPage.length < ARCHIVED_THREADS_PAGE_SIZE) {
        return undefined;
      }
      return allPages.reduce((sum, page) => sum + page.length, 0);
    },
    enabled,
    staleTime: THREAD_LIST_STALE_TIME_MS,
  });
}

/** How many archived threads match the filters, in total and per project: the list itself is paged. */
export function useArchivedThreadCounts(
  filters: UseArchivedThreadsFilters,
  options?: QueryOptions,
) {
  const { projectId, kind = "all" } = filters;
  return useQuery<ThreadCountResponse>({
    queryKey: archivedThreadCountsQueryKey({
      ...(projectId ? { projectId } : {}),
      ...(kind !== "all" ? { kind } : {}),
    }),
    queryFn: ({ signal }) =>
      sdk.threads.count({
        archivedOnly: true,
        includeMentionableHidden: true,
        groupBy: "project",
        ...(projectId ? { projectId } : {}),
        ...(kind === "all"
          ? {}
          : {
              parentThreadId:
                kind === "root"
                  ? THREAD_COUNT_ROOT_PARENT
                  : THREAD_COUNT_ANY_PARENT,
            }),
        signal,
      }),
    enabled: options?.enabled ?? true,
    staleTime: THREAD_LIST_STALE_TIME_MS,
  });
}

export function useThreads(filters: UseThreadsFilters, options?: QueryOptions) {
  const { projectId, ...rest } = filters;
  const enabled = (options?.enabled ?? true) && Boolean(projectId);
  useThreadListRealtimeSubscription({ enabled });
  const queryKey =
    enabled && projectId
      ? threadListQueryKey({ ...rest, projectId })
      : disabledThreadListQueryKey(projectId ? { ...rest, projectId } : rest);

  return useQuery<ThreadListResponse>({
    queryKey,
    queryFn: ({ signal }) =>
      sdk.threads.list({
        ...rest,
        projectId: requireThreadId(projectId ?? "", "useThreads"),
        signal,
      }),
    enabled,
    staleTime: THREAD_LIST_STALE_TIME_MS,
  });
}

interface UseChildThreadsArgs {
  enabled: boolean;
  parentThreadId: string | undefined;
}

interface UseChildThreadsResult {
  data: ThreadListResponse | undefined;
  isError: boolean;
  isFetching: boolean;
  isLoading: boolean;
}

function useVisibleThreadRows(rows: ThreadListResponse | undefined) {
  const hidden = useAtomValue(pendingArchiveIdsAtom);
  return useMemo(() => hidden.size ? rows?.filter(row => !hidden.has(row.id)) : rows, [hidden, rows]);
}

export function useChildThreads({
  enabled: enabledOption,
  parentThreadId,
}: UseChildThreadsArgs): UseChildThreadsResult {
  const enabled = enabledOption && Boolean(parentThreadId);
  useThreadListRealtimeSubscription({ enabled });
  const selectChildren = useCallback(
    (threads: ThreadListEntry[]) =>
      parentThreadId === undefined
        ? EMPTY_THREAD_LIST
        : filterProjectThreadSubset(threads, { parentThreadId }),
    [parentThreadId],
  );
  const { data: sidebarChildren, isBootstrapPending } =
    useSidebarNavigationThreadSelection(selectChildren);
  const shouldFetch =
    enabled && sidebarChildren === undefined && !isBootstrapPending;
  const fallbackQuery = useQuery<ThreadListResponse>({
    queryKey:
      shouldFetch && parentThreadId
        ? threadListQueryKey({ archived: false, parentThreadId })
        : disabledThreadListQueryKey({ archived: false }),
    queryFn: ({ signal }) =>
      sdk.threads.list({
        archived: false,
        parentThreadId: requireThreadId(
          parentThreadId ?? "",
          "useChildThreads",
        ),
        signal,
      }),
    enabled: shouldFetch,
    staleTime: THREAD_LIST_STALE_TIME_MS,
  });
  const derivedChildren = enabled ? sidebarChildren : undefined;
  const visible = useVisibleThreadRows(derivedChildren ?? fallbackQuery.data);
  if (derivedChildren !== undefined) {
    return {
      data: visible,
      isError: false,
      isFetching: false,
      isLoading: false,
    };
  }
  const waitingForBootstrap = enabled && isBootstrapPending;
  return {
    data: visible,
    isError: fallbackQuery.isError,
    isFetching: fallbackQuery.isFetching || waitingForBootstrap,
    isLoading: fallbackQuery.isLoading || waitingForBootstrap,
  };
}

export function useProjectThreadSubset({
  enabled: enabledOption,
  filters,
  projectId,
}: UseProjectThreadSubsetArgs): UseProjectThreadSubsetResult {
  const queryClient = useQueryClient();
  const enabled = (enabledOption ?? true) && Boolean(projectId);
  useThreadListRealtimeSubscription({ enabled });
  const { hasParent, parentThreadId } = filters;
  const canDeriveFromActiveProjectThreads = true;
  const activeProjectThreadListQueryKey =
    enabled && projectId
      ? threadListQueryKey({ archived: false, projectId })
      : disabledThreadListQueryKey(
          projectId ? { archived: false, projectId } : { archived: false },
        );
  const activeProjectThreadListIsCached =
    canDeriveFromActiveProjectThreads &&
    enabled &&
    projectId !== undefined &&
    queryClient.getQueryData<ThreadListResponse>(
      threadListQueryKey({ archived: false, projectId }),
    ) !== undefined;
  const activeProjectThreadsQuery = useQuery<ThreadListResponse>({
    queryKey: activeProjectThreadListQueryKey,
    queryFn: ({ signal }) =>
      sdk.threads.list({
        archived: false,
        projectId: requireThreadId(projectId ?? "", "useProjectThreadSubset"),
        signal,
      }),
    enabled: enabled && activeProjectThreadListIsCached,
    staleTime: THREAD_LIST_STALE_TIME_MS,
  });
  const hasActiveProjectThreadList =
    activeProjectThreadsQuery.data !== undefined;
  const targetedThreadsQuery = useThreads(
    buildThreadSubsetListFilters({ filters, projectId }),
    {
      enabled: enabled && !hasActiveProjectThreadList,
    },
  );
  const derivedThreads = useMemo(
    () =>
      activeProjectThreadsQuery.data
        ? filterProjectThreadSubset(activeProjectThreadsQuery.data, {
            hasParent,
            parentThreadId,
          })
        : undefined,
    [activeProjectThreadsQuery.data, hasParent, parentThreadId],
  );
  const refetchActiveProjectThreads = activeProjectThreadsQuery.refetch;
  const refetchTargetedThreads = targetedThreadsQuery.refetch;
  const retry = useCallback(() => {
    void (hasActiveProjectThreadList
      ? refetchActiveProjectThreads()
      : refetchTargetedThreads());
  }, [
    hasActiveProjectThreadList,
    refetchActiveProjectThreads,
    refetchTargetedThreads,
  ]);

  return {
    data: derivedThreads ?? targetedThreadsQuery.data,
    isError: hasActiveProjectThreadList
      ? activeProjectThreadsQuery.isError
      : targetedThreadsQuery.isError,
    isFetching: hasActiveProjectThreadList
      ? activeProjectThreadsQuery.isFetching
      : targetedThreadsQuery.isFetching,
    isLoading: hasActiveProjectThreadList
      ? activeProjectThreadsQuery.isLoading
      : targetedThreadsQuery.isLoading,
    retry,
  };
}

export function useThreadMentionCandidates({
  enabled: enabledOption,
}: UseThreadMentionCandidatesArgs): UseThreadMentionCandidatesResult {
  const queryClient = useQueryClient();
  const enabled = enabledOption ?? true;
  useThreadListRealtimeSubscription({ enabled });
  const { data: sidebarCandidates, isBootstrapPending } =
    useSidebarNavigationThreadSelection(selectThreadMentionCandidates, {
      includeMentionableHidden: true,
    });
  const shouldFetch =
    enabled && sidebarCandidates === undefined && !isBootstrapPending;
  const queryKey = shouldFetch
    ? threadListQueryKey(THREAD_MENTION_CANDIDATE_FILTERS)
    : disabledThreadListQueryKey(THREAD_MENTION_CANDIDATE_FILTERS);
  const threadsQuery = useQuery<ThreadListResponse>({
    queryKey,
    queryFn: ({ signal }) =>
      sdk.threads.list({ ...THREAD_MENTION_CANDIDATE_FILTERS, signal }),
    enabled: shouldFetch,
    placeholderData: (previousData) =>
      previousData ?? getThreadMentionCandidatePlaceholder(queryClient),
    staleTime: THREAD_LIST_STALE_TIME_MS,
  });
  const derivedCandidates = enabled ? sidebarCandidates : undefined;

  const visible = useVisibleThreadRows(derivedCandidates ?? threadsQuery.data);
  if (derivedCandidates !== undefined) {
    return {
      data: visible,
      isError: false,
      isFetching: false,
      isLoading: false,
    };
  }
  const waitingForBootstrap = enabled && isBootstrapPending;
  return {
    data: visible,
    isError: threadsQuery.isError,
    isFetching: threadsQuery.isFetching || waitingForBootstrap,
    isLoading: threadsQuery.isLoading || waitingForBootstrap,
  };
}

export function useThreadSearch({
  active,
  limitPerGroup = THREAD_SEARCH_LIMIT_PER_GROUP,
  query,
  projectId,
  hasParent,
}: UseThreadSearchArgs): UseThreadSearchResult {
  const debouncedRawQuery = useDebouncedValue(query, THREAD_SEARCH_DEBOUNCE_MS);
  const trimmedQuery = query.trim();
  const debouncedQuery = debouncedRawQuery.trim();
  const liveQueryIsSearchable = hasThreadSearchableQuery(trimmedQuery);
  const hasSearchableQuery = hasThreadSearchableQuery(debouncedQuery);
  const isDebouncing =
    active && liveQueryIsSearchable && trimmedQuery !== debouncedQuery;
  const enabled = active && liveQueryIsSearchable && hasSearchableQuery;
  const threadSearchQuery = useQuery<ThreadSearchResponse>({
    queryKey: threadSearchQueryKey({
      limitPerGroup,
      query: debouncedQuery,
      ...(projectId === undefined ? {} : { projectId }),
      ...(hasParent === undefined ? {} : { hasParent }),
    }),
    queryFn: ({ signal }) =>
      sdk.threads.search({
        limitPerGroup: String(limitPerGroup),
        query: debouncedQuery,
        ...(projectId === undefined ? {} : { projectId }),
        ...(hasParent === undefined
          ? {}
          : { hasParent: hasParent ? ("true" as const) : ("false" as const) }),
        signal,
      }),
    enabled,
    staleTime: THREAD_SEARCH_STALE_TIME_MS,
  });

  return {
    data: threadSearchQuery.data,
    debouncedQuery,
    hasSearchableQuery,
    isDebouncing,
    isError: threadSearchQuery.isError,
    isFetching: threadSearchQuery.isFetching,
    isLoading: threadSearchQuery.isLoading,
  };
}

export function useThread(id: string, options?: QueryOptions) {
  const queryClient = useQueryClient();
  const enabled = (options?.enabled ?? true) && Boolean(id);
  useThreadDetailRealtimeSubscription(id, { enabled });

  return useQuery<ThreadResponse>({
    queryKey: threadQueryKey(id),
    queryFn: ({ signal }) =>
      sdk.threads.get({
        threadId: requireThreadId(id, "useThread"),
        signal,
      }),
    enabled,
    staleTime: THREAD_DETAIL_STALE_TIME_MS,
    refetchOnMount: options?.refetchOnMount ?? true,
    retry: shouldRetryTransientReadQuery,
    retryDelay: TRANSIENT_READ_RETRY_DELAY_MS,
    placeholderData: (previousData, previousQuery) =>
      resolveThreadPlaceholder(previousData, previousQuery?.queryKey, id) ??
      liftThreadListPlaceholder(
        getCachedThreadListPlaceholder(queryClient, id) ??
          findSidebarNavigationThreadPlaceholder(queryClient, id),
      ),
  });
}

function liftThreadListPlaceholder(
  thread: ThreadListEntry | undefined,
): ThreadResponse | undefined {
  if (thread === undefined) {
    return undefined;
  }
  return {
    ...thread,
    activeBackgroundAgentCount: thread.activity.activeBackgroundAgentCount,
    canSpawnChild: false,
    queuedMessageCount: 0,
  };
}

export async function prefetchThreadDetailBootstrap(
  queryClient: QueryClient,
  threadId: string,
  options?: { gcTime?: number },
): Promise<void> {
  if (!threadId) return;
  const queryKey = threadDetailBootstrapQueryKey(threadId);
  if (queryClient.getQueryData(queryKey) !== undefined) return;
  await queryClient.prefetchQuery({
    queryKey,
    staleTime: Infinity,
    ...(options?.gcTime === undefined ? {} : { gcTime: options.gcTime }),
    queryFn: async ({ signal }) => {
      const thread = await sdk.threads.get({
        include: "environment,host",
        threadId,
        signal,
      });
      ingestThreadDetailBootstrap({ queryClient, thread });
      return thread;
    },
  });
}

export function useThreadDetailBootstrap(
  id: string,
  options?: ThreadDetailBootstrapQueryOptions,
) {
  const queryClient = useQueryClient();
  const enabled = (options?.enabled ?? true) && Boolean(id);
  useThreadDetailRealtimeSubscription(id, { enabled });

  return useQuery<ThreadWithIncludesResponse>({
    queryKey: threadDetailBootstrapQueryKey(id),
    queryFn: async ({ signal }) => {
      const threadId = requireThreadId(id, "useThreadDetailBootstrap");
      const timelinePrefetch = options?.timelinePrefetch ?? false;

      if (timelinePrefetch) {
        void queryClient.prefetchQuery({
          queryKey: threadTimelineQueryKey(threadId),
          queryFn: ({ signal: timelineSignal }) =>
            fetchThreadTimeline({
              queryClient,
              signal: timelineSignal,
              threadId,
            }),
        });
      }

      const thread = await sdk.threads.get({
        include: "environment,host",
        threadId,
        signal,
      });
      ingestThreadDetailBootstrap({
        queryClient,
        thread,
      });
      return thread;
    },
    enabled,
    staleTime: Infinity,
    retry: shouldRetryTransientReadQuery,
    retryDelay: TRANSIENT_READ_RETRY_DELAY_MS,
  });
}

export function useThreadQueuedMessages(
  id: string,
  options?: ThreadQueuedMessagesQueryOptions,
) {
  const enabled = (options?.enabled ?? true) && Boolean(id);
  useThreadDetailRealtimeSubscription(id, { enabled });

  return useQuery<ThreadQueuedMessageListResponse>({
    queryKey: threadQueuedMessagesQueryKey(id),
    queryFn: ({ signal }) =>
      sdk.threads.queuedMessages.list({
        threadId: requireThreadId(id, "useThreadQueuedMessages"),
        signal,
      }),
    enabled,
    refetchOnMount: options?.refetchOnMount ?? true,
    refetchOnWindowFocus: true,
    staleTime: options?.staleTime,
  });
}

export function useThreadPromptHistory(
  id: string,
  options?: ThreadPromptHistoryQueryOptions,
) {
  const enabled = (options?.enabled ?? true) && Boolean(id);
  useThreadDetailRealtimeSubscription(id, { enabled });

  return useQuery<PromptHistoryResponse>({
    queryKey: threadPromptHistoryQueryKey(id),
    queryFn: ({ signal }) =>
      sdk.threads.promptHistory({
        threadId: requireThreadId(id, "useThreadPromptHistory"),
        signal,
      }),
    enabled,
    refetchOnMount: options?.refetchOnMount ?? true,
    staleTime: options?.staleTime ?? PROMPT_HISTORY_STALE_TIME_MS,
  });
}

export function useThreadPendingInteractions(
  id: string,
  options?: ThreadPendingInteractionsQueryOptions,
) {
  const enabled = (options?.enabled ?? true) && Boolean(id);
  useThreadDetailRealtimeSubscription(id, { enabled });

  return useQuery<ThreadPendingInteractionsResponse>({
    queryKey: threadPendingInteractionsQueryKey(id),
    queryFn: ({ signal }) =>
      sdk.threads.interactions.list({
        threadId: requireThreadId(id, "useThreadPendingInteractions"),
        signal,
      }),
    enabled,
    refetchOnMount:
      options?.refetchOnMount ??
      ((query) => (query.getObserversCount() === 1 ? "always" : true)),
    ...REALTIME_OWNED_NO_FOCUS_QUERY_POLICY,
    ...(options?.staleTime === undefined
      ? {}
      : { staleTime: options.staleTime }),
  });
}

export function useThreadStorageFiles(
  id: string,
  listOptions: ThreadStorageFileListOptions,
  options?: QueryOptions,
) {
  const enabled = (options?.enabled ?? true) && Boolean(id);
  useThreadDetailRealtimeSubscription(id, { enabled });

  return useQuery<ThreadStorageFileListResponse>({
    queryKey: threadStorageFilesQueryKey(id, listOptions),
    queryFn: ({ signal }) => {
      const query = listOptions.query?.trim() ?? "";
      return sdk.threads.storageFiles({
        limit: String(listOptions.limit),
        ...(query.length > 0 ? { query } : {}),
        threadId: requireThreadId(id, "useThreadStorageFiles"),
        signal,
      });
    },
    enabled,
    ...REALTIME_OWNED_MOUNT_BASELINE_QUERY_POLICY,
  });
}

export function useThreadStorageLocation(id: string, options?: QueryOptions) {
  const enabled = (options?.enabled ?? true) && Boolean(id);
  useThreadDetailRealtimeSubscription(id, { enabled });

  return useQuery<ThreadStorageLocationResponse>({
    queryKey: threadStorageLocationQueryKey(id),
    queryFn: ({ signal }) =>
      sdk.threads.storageLocation({
        threadId: requireThreadId(id, "useThreadStorageLocation"),
        signal,
      }),
    enabled,
    ...REALTIME_OWNED_MOUNT_BASELINE_QUERY_POLICY,
  });
}

export function useThreadStoragePaths(
  id: string,
  listOptions: PathListOptions,
  options?: QueryOptions,
) {
  const enabled = (options?.enabled ?? true) && Boolean(id);
  useThreadDetailRealtimeSubscription(id, { enabled });

  return useQuery<ThreadStoragePathListResponse>({
    queryKey: threadStoragePathsQueryKey(id, listOptions),
    queryFn: ({ signal }) => {
      const query = listOptions.query?.trim() ?? "";
      return sdk.threads.storagePaths({
        includeDirectories: listOptions.includeDirectories ? "true" : "false",
        includeFiles: listOptions.includeFiles ? "true" : "false",
        limit: String(listOptions.limit),
        ...(query.length > 0 ? { query } : {}),
        threadId: requireThreadId(id, "useThreadStoragePaths"),
        signal,
      });
    },
    enabled,
    ...REALTIME_OWNED_MOUNT_BASELINE_QUERY_POLICY,
    placeholderData: (previousData) => previousData,
  });
}

export function useThreadStorageFilePreview(
  id: string,
  path: string | null,
  options?: QueryOptions,
) {
  const enabled = (options?.enabled ?? true) && Boolean(id) && Boolean(path);
  useThreadDetailRealtimeSubscription(id, { enabled });

  return useQuery<FilePreview>({
    queryKey: threadStorageFilePreviewQueryKey(id, path),
    queryFn: ({ signal }) =>
      api.getThreadStorageFilePreview(
        requireThreadId(id, "useThreadStorageFilePreview"),
        path ?? "",
        signal,
      ),
    enabled,
    ...REALTIME_OWNED_MOUNT_BASELINE_QUERY_POLICY,
    ...HEAVY_PAYLOAD_QUERY_POLICY,
  });
}

export function useThreadHostFilePreview(
  id: string,
  environmentId: string | null | undefined,
  path: string | null,
  options?: QueryOptions,
) {
  const enabled =
    (options?.enabled ?? true) &&
    Boolean(id) &&
    Boolean(path);
  useThreadDetailRealtimeSubscription(id, { enabled });

  return useQuery<FilePreview>({
    queryKey: threadHostFilePreviewQueryKey(id, environmentId, path),
    queryFn: ({ signal }) =>
      api.getThreadHostFilePreview(
        requireThreadId(id, "useThreadHostFilePreview"),
        path ?? "",
        signal,
      ),
    enabled,
    ...RESUME_REFETCH_QUERY_POLICY,
    ...HEAVY_PAYLOAD_QUERY_POLICY,
  });
}

async function mergeThreadTimelineDelta(
  previous: ThreadTimelineResponse | undefined,
  response: ThreadTimelineResponse,
  fetchFull: () => Promise<ThreadTimelineResponse>,
): Promise<ThreadTimelineResponse> {
  if (response.delta === undefined) {
    return response;
  }
  const merged = previous
    ? applyTimelineDelta(previous.rows, response.delta)
    : null;
  if (merged !== null) {
    return { ...response, rows: merged, delta: undefined };
  }
  return fetchFull();
}

interface FetchThreadTimelineArgs {
  queryClient: QueryClient;
  signal: AbortSignal;
  threadId: string;
}

export const COMPACT_THREAD_TIMELINE_SEGMENT_LIMIT = 8;

function resolveThreadTimelineSegmentLimit(): number | undefined {
  return getMediaQuerySnapshot(COMPACT_VIEWPORT_QUERY)
    ? COMPACT_THREAD_TIMELINE_SEGMENT_LIMIT
    : undefined;
}

async function fetchThreadTimeline({
  queryClient,
  signal,
  threadId,
}: FetchThreadTimelineArgs): Promise<ThreadTimelineResponse> {
  const queryKey = threadTimelineQueryKey(threadId);
  const previous = queryClient.getQueryData<ThreadTimelineResponse>(queryKey);
  const segmentLimit = resolveThreadTimelineSegmentLimit();
  const pageArgs =
    segmentLimit === undefined ? {} : { segmentLimit: String(segmentLimit) };
  const response = await sdk.threads.timeline({
    threadId,
    signal,
    ...pageArgs,
    ...(previous?.maxSeq !== undefined
      ? { afterSequence: String(previous.maxSeq) }
      : {}),
  });
  return mergeThreadTimelineDelta(previous, response, () =>
    sdk.threads.timeline({ threadId, signal, ...pageArgs }),
  );
}

const THREAD_HOVER_PREFETCH_DELAY_MS = 60;
const THREAD_PREFETCH_TIMELINE_STALE_MS = 5_000;

/** Loads a cold thread's messages into the cache, so opening it shows them at once.
 *  Skips already-cached threads; a failed load resolves too. */
export async function prefetchThreadTimeline(
  queryClient: QueryClient,
  threadId: string,
  options?: { gcTime?: number; refresh?: boolean | "force" },
): Promise<void> {
  if (!threadId) return;
  const queryKey = threadTimelineQueryKey(threadId);
  if (!options?.refresh && queryClient.getQueryData(queryKey) !== undefined) {
    return;
  }
  await queryClient.prefetchQuery({
    queryKey,
    staleTime:
      options?.refresh === "force" ? 0 : THREAD_PREFETCH_TIMELINE_STALE_MS,
    ...(options?.gcTime === undefined ? {} : { gcTime: options.gcTime }),
    queryFn: ({ signal }) =>
      fetchThreadTimeline({ queryClient, signal, threadId }),
  });
}

export function usePrefetchThreadOnHover(threadId: string) {
  const queryClient = useQueryClient();
  const timerRef = useRef<number | null>(null);
  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);
  useEffect(() => cancel, [cancel]);
  return useMemo(
    () => ({
      onPointerEnter: () => {
        cancel();
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          void prefetchThreadTimeline(queryClient, threadId);
        }, THREAD_HOVER_PREFETCH_DELAY_MS);
      },
      onPointerLeave: cancel,
    }),
    [cancel, queryClient, threadId],
  );
}

export function useThreadTimeline<TData = ThreadTimelineResponse>(
  id: string,
  options?: ThreadTimelineQueryOptions<TData>,
) {
  const queryClient = useQueryClient();
  const enabled = (options?.enabled ?? true) && Boolean(id);
  useThreadDetailRealtimeSubscription(id, { enabled });
  useRememberRecentThread(id, enabled);

  return useQuery<ThreadTimelineResponse, Error, TData>({
    queryKey: threadTimelineQueryKey(id),
    queryFn: async ({ signal }) => {
      const threadId = requireThreadId(id, "useThreadTimeline");
      return fetchThreadTimeline({
        queryClient,
        signal,
        threadId,
      });
    },
    enabled,
    gcTime: RECENT_THREAD_GC_TIME,
    ...(options?.notifyOnChangeProps === undefined
      ? {}
      : { notifyOnChangeProps: options.notifyOnChangeProps }),
    refetchOnMount: options?.refetchOnMount ?? true,
    ...(options?.staleTime === undefined
      ? {}
      : { staleTime: options.staleTime }),
    ...(options?.select === undefined ? {} : { select: options.select }),
    retry: shouldRetryTransientReadQuery,
    retryDelay: TRANSIENT_READ_RETRY_DELAY_MS,
    placeholderData: (previousData, previousQuery) =>
      resolveThreadTimelinePlaceholder(
        previousData,
        previousQuery?.queryKey,
        id,
      ),
  });
}

export function useThreadConversationOutline(
  id: string,
  options?: ThreadConversationOutlineQueryOptions,
) {
  const enabled = (options?.enabled ?? true) && Boolean(id);
  useThreadDetailRealtimeSubscription(id, { enabled });

  return useQuery<ThreadConversationOutlineResponse>({
    queryKey: threadConversationOutlineQueryKey(id),
    queryFn: async ({ signal }) => {
      const threadId = requireThreadId(id, "useThreadConversationOutline");
      return sdk.threads.conversationOutline({ threadId, signal });
    },
    enabled,
    refetchOnMount: options?.refetchOnMount ?? true,
    ...(options?.staleTime === undefined
      ? {}
      : { staleTime: options.staleTime }),
  });
}

export function fetchThreadConversationOutline(
  queryClient: QueryClient,
  threadId: string,
  staleTime = 60_000,
): Promise<ThreadConversationOutlineResponse> {
  return queryClient.fetchQuery<ThreadConversationOutlineResponse>({
    queryKey: threadConversationOutlineQueryKey(threadId),
    queryFn: () => sdk.threads.conversationOutline({ threadId }),
    staleTime,
  });
}

export function useThreadTimelineTurnSummaryDetails(
  identity: ThreadTimelineTurnSummaryDetailsQueryIdentity,
  options?: ThreadTimelineTurnSummaryDetailsQueryOptions,
) {
  return useQuery<TimelineTurnSummaryDetailsResponse>({
    queryKey: threadTimelineTurnSummaryDetailsQueryKey(identity),
    queryFn: async ({ signal }) => {
      const input = {
        threadId: requireThreadId(
          identity.threadId,
          "useThreadTimelineTurnSummaryDetails",
        ),
        sourceSeqEnd: String(identity.sourceSeqEnd),
        sourceSeqStart: String(identity.sourceSeqStart),
        turnId: identity.turnId,
        signal,
      };
      const response = await sdk.threads.timelineTurnSummaryDetails(input);
      let rows = response.rows;
      let cursor = response.olderCursor;
      while (cursor) {
        const older = await sdk.threads.timelineTurnSummaryDetails({
          ...input,
          beforeCursor: cursor,
        });
        rows = prependOlderTimelineRows({
          olderRows: older.rows,
          loadedRows: rows,
        });
        cursor = older.olderCursor;
      }
      return { ...response, rows, olderCursor: null };
    },
    enabled:
      (options?.enabled ?? true) &&
      Boolean(identity.threadId) &&
      Boolean(identity.turnId),
    meta: {
      errorMessage: "Failed to load turn summary details.",
      showErrorToast: false,
    },
    refetchOnMount: options?.refetchOnMount ?? true,
    staleTime: options?.staleTime ?? Infinity,
    ...HEAVY_PAYLOAD_QUERY_POLICY,
  });
}

export function getLatestPendingInteraction(
  interactions: readonly PendingInteraction[] | undefined,
): PendingInteraction | null {
  if (!interactions || interactions.length === 0) {
    return null;
  }

  const [firstInteraction, ...restInteractions] = interactions;
  return restInteractions.reduce<PendingInteraction>(
    (latest, interaction) =>
      interaction.createdAt > latest.createdAt ? interaction : latest,
    firstInteraction,
  );
}

export function isPendingInteractionStateUnknown(
  interactions: readonly PendingInteraction[] | undefined,
  isFetching: boolean,
): boolean {
  return getLatestPendingInteraction(interactions) === null && isFetching;
}
