import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { ThreadListEntry } from "@cloudroom/domain";
import {
  ARCHIVED_THREADS_LIST_KIND,
  SIDEBAR_NAVIGATION_QUERY_KEY,
  THREADS_QUERY_KEY,
  threadsQueryKey,
  type ArchivedThreadsListFilters,
  type ThreadListQueryFilters,
} from "../queries/query-keys";
import {
  getCachedThreadLists,
  iterateThreadListCacheEntries,
} from "./thread-list-cache-data";

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidArchivedKind(value: unknown): boolean {
  return value === "all" || value === "root" || value === "child";
}

export function parseThreadListQueryFilters(
  queryKey: QueryKey,
): ThreadListQueryFilters | undefined {
  if (queryKey[0] !== THREADS_QUERY_KEY) {
    return undefined;
  }
  const candidate = queryKey[1];
  if (!isObjectRecord(candidate) || typeof candidate.archived !== "boolean") {
    return undefined;
  }
  if (
    (candidate.projectId !== undefined &&
      typeof candidate.projectId !== "string") ||
    (candidate.parentThreadId !== undefined &&
      typeof candidate.parentThreadId !== "string") ||
    (candidate.limit !== undefined && typeof candidate.limit !== "number")
  ) {
    return undefined;
  }
  return candidate as unknown as ThreadListQueryFilters;
}

export function parseArchivedThreadListFilters(
  queryKey: QueryKey,
): ArchivedThreadsListFilters | undefined {
  if (
    queryKey[0] !== THREADS_QUERY_KEY ||
    queryKey[1] !== ARCHIVED_THREADS_LIST_KIND
  ) {
    return undefined;
  }
  const candidate = queryKey[2];
  if (!isObjectRecord(candidate)) {
    return undefined;
  }
  for (const prop of Object.keys(candidate)) {
    if (prop !== "projectId" && prop !== "kind") {
      return undefined;
    }
  }
  if (
    candidate.projectId !== undefined &&
    typeof candidate.projectId !== "string"
  ) {
    return undefined;
  }
  if (candidate.kind !== undefined && !isValidArchivedKind(candidate.kind)) {
    return undefined;
  }
  return candidate as ArchivedThreadsListFilters;
}

export function isArchivedThreadListQueryKey(queryKey: QueryKey): boolean {
  return parseArchivedThreadListFilters(queryKey) !== undefined;
}

function collectMatchingThreadListKeys(
  queryClient: QueryClient,
  matches: (
    listFilters: ThreadListQueryFilters | undefined,
    archivedFilters: ArchivedThreadsListFilters | undefined,
  ) => boolean,
): QueryKey[] {
  const result: QueryKey[] = [];
  for (const [queryKey] of queryClient.getQueriesData({
    queryKey: threadsQueryKey(),
  })) {
    const listFilters = parseThreadListQueryFilters(queryKey);
    const archivedFilters = parseArchivedThreadListFilters(queryKey);
    if (matches(listFilters, archivedFilters)) {
      result.push(queryKey);
    }
  }
  return result;
}

export function getCachedThreadListQueryKeys(
  queryClient: QueryClient,
): QueryKey[] {
  return collectMatchingThreadListKeys(
    queryClient,
    (list, archived) => list !== undefined || archived !== undefined,
  );
}

export function getCachedProjectThreadListInvalidationQueryKeys({
  projectId,
  queryClient,
}: {
  projectId: string;
  queryClient: QueryClient;
}): QueryKey[] {
  return collectMatchingThreadListKeys(
    queryClient,
    (list, archived) => (archived?.projectId ?? list?.projectId) === projectId,
  );
}

export function getCachedGlobalThreadListInvalidationQueryKeys({
  queryClient,
}: {
  queryClient: QueryClient;
}): QueryKey[] {
  return collectMatchingThreadListKeys(queryClient, (list, archived) =>
    archived !== undefined
      ? archived.projectId === undefined
      : list !== undefined && list.projectId === undefined,
  );
}

export function getCachedRootOrderThreadListInvalidationQueryKeys({
  projectId,
  queryClient,
}: {
  projectId?: string;
  queryClient: QueryClient;
}): QueryKey[] {
  return collectMatchingThreadListKeys(
    queryClient,
    (list) =>
      list !== undefined &&
      list.projectId === projectId &&
      !list.archived &&
      list.parentThreadId === undefined &&
      list.hasParent !== true,
  );
}

export function getCachedThreadListPlaceholder(
  queryClient: QueryClient,
  threadId: string,
): ThreadListEntry | undefined {
  if (!threadId) {
    return undefined;
  }
  for (const { data } of getCachedThreadLists(queryClient, {
    queryKey: threadsQueryKey(),
  })) {
    for (const row of iterateThreadListCacheEntries(data)) {
      if (row.id === threadId) {
        return row;
      }
    }
  }
  return undefined;
}

export function getFetchingThreadListQueries(queryClient: QueryClient) {
  return queryClient
    .getQueryCache()
    .findAll({ fetchStatus: "fetching" })
    .filter(
      ({ queryKey }) =>
        queryKey[0] === SIDEBAR_NAVIGATION_QUERY_KEY ||
        parseThreadListQueryFilters(queryKey) !== undefined ||
        parseArchivedThreadListFilters(queryKey) !== undefined,
    );
}
