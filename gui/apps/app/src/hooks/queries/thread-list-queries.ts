import { useCallback, useMemo } from "react";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useAtomValue } from "jotai";
import type { ThreadListFilters } from "@cloudroom/client-core";
import {
  isMentionableHiddenThread,
  type ThreadListEntry,
} from "@cloudroom/domain";
import {
  THREAD_COUNT_ANY_PARENT,
  THREAD_COUNT_ROOT_PARENT,
  type ThreadCountResponse,
  type ThreadListResponse,
  type ThreadSearchResponse,
} from "@cloudroom/server-contract";
import { useThreadListRealtimeSubscription } from "@/hooks/useRealtimeSubscription";
import { sdk } from "@/lib/sdk";
import { getCachedSidebarMentionableThreads } from "../cache-owners/query-cache";
import { pendingArchiveIdsAtom } from "../cache-owners/thread-archive-cache";
import {
  getCachedThreadLists,
  iterateThreadListCacheEntries,
} from "../cache-owners/thread-list-cache-data";
import { useDebouncedValue } from "../useDebouncedValue";
import { ARCHIVED_THREADS_PAGE_SIZE } from "./archived-threads-page-size";
import { requireThreadId } from "./query-helpers";
import {
  archivedThreadCountsQueryKey,
  archivedThreadsListQueryKey,
  disabledThreadListQueryKey,
  threadListQueryKey,
  threadSearchQueryKey,
  threadsQueryKey,
  type ArchivedThreadsKindFilter,
} from "./query-keys";
import { useSidebarNavigationThreadSelection } from "./sidebar-navigation-query";

const LIST_STALE_MS = 10_000;
const SEARCH_DEBOUNCE_MS = 150;
const SEARCH_MIN_NON_WS_CHARS = 2;
const EMPTY_LIST: ThreadListResponse = [];
const ACTIVE_LIST_FILTER = { archived: false } as const;

export const THREAD_SEARCH_LIMIT_PER_GROUP = 20;

export interface ThreadQueryCommonOptions {
  enabled?: boolean;
  refetchOnMount?: boolean | "always";
  staleTime?: number;
}

export interface ProjectThreadSubsetFilters {
  hasParent?: ThreadListFilters["hasParent"];
  parentThreadId?: string;
}

export interface UseArchivedThreadsFilters {
  kind?: ArchivedThreadsKindFilter;
  projectId?: string;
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

type ThreadsFilterInput = Omit<ThreadListFilters, "archived" | "projectId"> & {
  archived: boolean;
  projectId?: string;
};

type ThreadRow = ThreadListResponse[number];

function matchesSubset(
  row: ThreadRow,
  filters: ProjectThreadSubsetFilters,
): boolean {
  if (row.visibility === "hidden") return false;
  if (
    filters.parentThreadId !== undefined &&
    row.parentThreadId !== filters.parentThreadId
  ) {
    return false;
  }
  if (
    filters.hasParent !== undefined &&
    (row.parentThreadId !== null) !== filters.hasParent
  ) {
    return false;
  }
  return true;
}

function collectMentionableRows(
  rows: Iterable<ThreadRow>,
  bucket: Map<string, ThreadRow>,
): void {
  for (const row of rows) {
    if (row.archivedAt !== null || row.deletedAt !== null) continue;
    if (row.visibility === "hidden" && !isMentionableHiddenThread(row)) {
      continue;
    }
    if (!bucket.has(row.id)) {
      bucket.set(row.id, row);
    }
  }
}

function pickMentionCandidatesFromSidebar(
  entries: ThreadListEntry[],
): ThreadListResponse {
  const unique = new Map<string, ThreadRow>();
  collectMentionableRows(entries, unique);
  return Array.from(unique.values());
}

function buildMentionCandidatePlaceholder(
  queryClient: QueryClient,
): ThreadListResponse | undefined {
  const unique = new Map<string, ThreadRow>();
  collectMentionableRows(
    getCachedSidebarMentionableThreads(queryClient),
    unique,
  );
  for (const entry of getCachedThreadLists(queryClient, {
    queryKey: threadsQueryKey(),
  })) {
    collectMentionableRows(iterateThreadListCacheEntries(entry.data), unique);
  }
  return unique.size > 0 ? Array.from(unique.values()) : undefined;
}

function useExcludePendingArchives(
  rows: ThreadListResponse | undefined,
): ThreadListResponse | undefined {
  const pendingIds = useAtomValue(pendingArchiveIdsAtom);
  return useMemo(() => {
    if (pendingIds.size === 0 || rows === undefined) return rows;
    return rows.filter((item) => !pendingIds.has(item.id));
  }, [pendingIds, rows]);
}

function resolveSidebarBackedListState(args: {
  derived: ThreadListResponse | undefined;
  enabled: boolean;
  fallback: {
    data: ThreadListResponse | undefined;
    isError: boolean;
    isFetching: boolean;
    isLoading: boolean;
  };
  isBootstrapPending: boolean;
  visible: ThreadListResponse | undefined;
}) {
  if (args.derived !== undefined) {
    return {
      data: args.visible,
      isError: false,
      isFetching: false,
      isLoading: false,
    };
  }
  const awaitingBootstrap = args.enabled && args.isBootstrapPending;
  return {
    data: args.visible,
    isError: args.fallback.isError,
    isFetching: args.fallback.isFetching || awaitingBootstrap,
    isLoading: args.fallback.isLoading || awaitingBootstrap,
  };
}

export function hasThreadSearchableQuery(value: string): boolean {
  return value.replace(/\s/g, "").length >= SEARCH_MIN_NON_WS_CHARS;
}

export function useArchivedThreads(
  filters: UseArchivedThreadsFilters,
  options?: ThreadQueryCommonOptions,
) {
  const projectId = filters.projectId;
  const kind = filters.kind ?? "all";
  const isEnabled = options?.enabled ?? true;
  const hasParent = kind === "all" ? undefined : kind === "child";
  useThreadListRealtimeSubscription({ enabled: isEnabled });

  const keyFilters = {
    ...(projectId ? { projectId } : {}),
    ...(kind !== "all" ? { kind } : {}),
  };

  return useInfiniteQuery<
    ThreadListResponse,
    Error,
    { pageParams: number[]; pages: ThreadListResponse[] },
    ReturnType<typeof archivedThreadsListQueryKey>,
    number
  >({
    enabled: isEnabled,
    getNextPageParam: (lastPage, pages) =>
      lastPage.length < ARCHIVED_THREADS_PAGE_SIZE
        ? undefined
        : pages.reduce((total, page) => total + page.length, 0),
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      sdk.threads.list({
        archived: true,
        includeMentionableHidden: true,
        limit: ARCHIVED_THREADS_PAGE_SIZE,
        offset: pageParam,
        signal,
        ...(projectId ? { projectId } : {}),
        ...(hasParent !== undefined ? { hasParent } : {}),
      }),
    queryKey: archivedThreadsListQueryKey(keyFilters),
    staleTime: LIST_STALE_MS,
  });
}

/** Counts archived threads matching the filter (overall and per project). */
export function useArchivedThreadCounts(
  filters: UseArchivedThreadsFilters,
  options?: ThreadQueryCommonOptions,
) {
  const projectId = filters.projectId;
  const kind = filters.kind ?? "all";
  const keyFilters = {
    ...(projectId ? { projectId } : {}),
    ...(kind !== "all" ? { kind } : {}),
  };

  return useQuery<ThreadCountResponse>({
    enabled: options?.enabled ?? true,
    queryFn: ({ signal }) =>
      sdk.threads.count({
        archivedOnly: true,
        groupBy: "project",
        includeMentionableHidden: true,
        signal,
        ...(projectId ? { projectId } : {}),
        ...(kind === "all"
          ? {}
          : {
              parentThreadId:
                kind === "root"
                  ? THREAD_COUNT_ROOT_PARENT
                  : THREAD_COUNT_ANY_PARENT,
            }),
      }),
    queryKey: archivedThreadCountsQueryKey(keyFilters),
    staleTime: LIST_STALE_MS,
  });
}

export function useThreads(
  filters: ThreadsFilterInput,
  options?: ThreadQueryCommonOptions,
) {
  const { projectId, ...rest } = filters;
  const isEnabled = (options?.enabled ?? true) && Boolean(projectId);
  useThreadListRealtimeSubscription({ enabled: isEnabled });

  const key =
    isEnabled && projectId
      ? threadListQueryKey({ ...rest, projectId })
      : disabledThreadListQueryKey(projectId ? { ...rest, projectId } : rest);

  return useQuery<ThreadListResponse>({
    enabled: isEnabled,
    queryFn: ({ signal }) =>
      sdk.threads.list({
        ...rest,
        projectId: requireThreadId(projectId ?? "", "useThreads"),
        signal,
      }),
    queryKey: key,
    staleTime: LIST_STALE_MS,
  });
}

export function useChildThreads({
  enabled: requestedEnabled,
  parentThreadId,
}: {
  enabled: boolean;
  parentThreadId: string | undefined;
}) {
  const isEnabled = requestedEnabled && Boolean(parentThreadId);
  useThreadListRealtimeSubscription({ enabled: isEnabled });

  const selectChildren = useCallback(
    (entries: ThreadListEntry[]) =>
      parentThreadId === undefined
        ? EMPTY_LIST
        : entries.filter((row) => matchesSubset(row, { parentThreadId })),
    [parentThreadId],
  );

  const { data: sidebarRows, isBootstrapPending } =
    useSidebarNavigationThreadSelection(selectChildren);
  const needsFallbackFetch =
    isEnabled && sidebarRows === undefined && !isBootstrapPending;

  const fallback = useQuery<ThreadListResponse>({
    enabled: needsFallbackFetch,
    queryFn: ({ signal }) =>
      sdk.threads.list({
        archived: false,
        parentThreadId: requireThreadId(
          parentThreadId ?? "",
          "useChildThreads",
        ),
        signal,
      }),
    queryKey:
      needsFallbackFetch && parentThreadId
        ? threadListQueryKey({ archived: false, parentThreadId })
        : disabledThreadListQueryKey(ACTIVE_LIST_FILTER),
    staleTime: LIST_STALE_MS,
  });

  const derived = isEnabled ? sidebarRows : undefined;
  const visible = useExcludePendingArchives(derived ?? fallback.data);

  return resolveSidebarBackedListState({
    derived,
    enabled: isEnabled,
    fallback,
    isBootstrapPending,
    visible,
  });
}

export function useProjectThreadSubset({
  enabled: requestedEnabled,
  filters,
  projectId,
}: {
  enabled?: boolean;
  filters: ProjectThreadSubsetFilters;
  projectId: string | undefined;
}) {
  const queryClient = useQueryClient();
  const isEnabled = (requestedEnabled ?? true) && Boolean(projectId);
  useThreadListRealtimeSubscription({ enabled: isEnabled });

  const hasCachedProjectList =
    isEnabled &&
    projectId !== undefined &&
    queryClient.getQueryData<ThreadListResponse>(
      threadListQueryKey({ archived: false, projectId }),
    ) !== undefined;

  const fullProjectQuery = useQuery<ThreadListResponse>({
    enabled: isEnabled && hasCachedProjectList,
    queryFn: ({ signal }) =>
      sdk.threads.list({
        archived: false,
        projectId: requireThreadId(projectId ?? "", "useProjectThreadSubset"),
        signal,
      }),
    queryKey:
      isEnabled && projectId
        ? threadListQueryKey({ archived: false, projectId })
        : disabledThreadListQueryKey(
            projectId ? { archived: false, projectId } : ACTIVE_LIST_FILTER,
          ),
    staleTime: LIST_STALE_MS,
  });

  const usingFullList = fullProjectQuery.data !== undefined;
  const subsetFilters: ThreadsFilterInput = {
    archived: false,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(filters.parentThreadId !== undefined
      ? { parentThreadId: filters.parentThreadId }
      : {}),
    ...(filters.hasParent !== undefined
      ? { hasParent: filters.hasParent }
      : {}),
  };

  const narrowQuery = useThreads(subsetFilters, {
    enabled: isEnabled && !usingFullList,
  });

  const { hasParent, parentThreadId } = filters;
  const filteredRows = useMemo(
    () =>
      fullProjectQuery.data
        ? fullProjectQuery.data.filter((row) =>
            matchesSubset(row, { hasParent, parentThreadId }),
          )
        : undefined,
    [fullProjectQuery.data, hasParent, parentThreadId],
  );

  const refetchFull = fullProjectQuery.refetch;
  const refetchNarrow = narrowQuery.refetch;
  const retry = useCallback(() => {
    void (usingFullList ? refetchFull() : refetchNarrow());
  }, [refetchFull, refetchNarrow, usingFullList]);

  const activeSource = usingFullList ? fullProjectQuery : narrowQuery;
  return {
    data: filteredRows ?? narrowQuery.data,
    isError: activeSource.isError,
    isFetching: activeSource.isFetching,
    isLoading: activeSource.isLoading,
    retry,
  };
}

export function useThreadMentionCandidates({
  enabled: requestedEnabled,
}: {
  enabled?: boolean;
}) {
  const queryClient = useQueryClient();
  const isEnabled = requestedEnabled ?? true;
  useThreadListRealtimeSubscription({ enabled: isEnabled });

  const { data: sidebarRows, isBootstrapPending } =
    useSidebarNavigationThreadSelection(pickMentionCandidatesFromSidebar, {
      includeMentionableHidden: true,
    });
  const needsFallbackFetch =
    isEnabled && sidebarRows === undefined && !isBootstrapPending;

  const fallback = useQuery<ThreadListResponse>({
    enabled: needsFallbackFetch,
    placeholderData: (prev) =>
      prev ?? buildMentionCandidatePlaceholder(queryClient),
    queryFn: ({ signal }) =>
      sdk.threads.list({ ...ACTIVE_LIST_FILTER, signal }),
    queryKey: needsFallbackFetch
      ? threadListQueryKey(ACTIVE_LIST_FILTER)
      : disabledThreadListQueryKey(ACTIVE_LIST_FILTER),
    staleTime: LIST_STALE_MS,
  });

  const derived = isEnabled ? sidebarRows : undefined;
  const visible = useExcludePendingArchives(derived ?? fallback.data);

  return resolveSidebarBackedListState({
    derived,
    enabled: isEnabled,
    fallback,
    isBootstrapPending,
    visible,
  });
}

export function useThreadSearch({
  active,
  hasParent,
  limitPerGroup = THREAD_SEARCH_LIMIT_PER_GROUP,
  projectId,
  query,
}: {
  active: boolean;
  hasParent?: boolean;
  limitPerGroup?: number;
  projectId?: string;
  query: string;
}): UseThreadSearchResult {
  const debouncedRaw = useDebouncedValue(query, SEARCH_DEBOUNCE_MS);
  const trimmedLive = query.trim();
  const debouncedQuery = debouncedRaw.trim();
  const liveValid = hasThreadSearchableQuery(trimmedLive);
  const hasSearchableQuery = hasThreadSearchableQuery(debouncedQuery);
  const isDebouncing = active && liveValid && trimmedLive !== debouncedQuery;
  const isEnabled = active && liveValid && hasSearchableQuery;

  const searchResult = useQuery<ThreadSearchResponse>({
    enabled: isEnabled,
    queryFn: ({ signal }) =>
      sdk.threads.search({
        limitPerGroup: String(limitPerGroup),
        query: debouncedQuery,
        signal,
        ...(projectId !== undefined ? { projectId } : {}),
        ...(hasParent !== undefined
          ? { hasParent: hasParent ? ("true" as const) : ("false" as const) }
          : {}),
      }),
    queryKey: threadSearchQueryKey({
      limitPerGroup,
      query: debouncedQuery,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(hasParent !== undefined ? { hasParent } : {}),
    }),
    staleTime: LIST_STALE_MS,
  });

  return {
    data: searchResult.data,
    debouncedQuery,
    hasSearchableQuery,
    isDebouncing,
    isError: searchResult.isError,
    isFetching: searchResult.isFetching,
    isLoading: searchResult.isLoading,
  };
}
