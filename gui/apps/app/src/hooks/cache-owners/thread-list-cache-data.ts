import type {
  InfiniteData,
  QueryClient,
  QueryKey,
} from "@tanstack/react-query";
import type { ThreadListEntry } from "@cloudroom/domain";

export type ThreadListCacheData =
  | ThreadListEntry[]
  | InfiniteData<ThreadListEntry[]>;

export interface CachedThreadListRecord {
  data: ThreadListCacheData;
  queryKey: QueryKey;
}

export function isThreadListCacheData(
  value: unknown,
): value is ThreadListCacheData {
  if (Array.isArray(value)) return true;
  return (
    typeof value === "object" &&
    value !== null &&
    "pages" in value &&
    Array.isArray((value as { pages: unknown }).pages)
  );
}

export function* iterateThreadListCacheEntries(
  data: ThreadListCacheData | undefined,
): Iterable<ThreadListEntry> {
  if (!data) return;
  if (Array.isArray(data)) {
    yield* data;
    return;
  }
  for (const page of data.pages) {
    yield* page;
  }
}

export function mapThreadListPages<T extends ThreadListCacheData>(
  data: T,
  transform: (rows: ThreadListEntry[], pageIndex: number) => ThreadListEntry[],
): T {
  if (Array.isArray(data)) {
    return transform(data, 0) as T;
  }
  let modified = false;
  const pages = data.pages.map((page, index) => {
    const next = transform(page, index);
    if (next !== page) modified = true;
    return next;
  });
  return modified ? ({ ...data, pages } as T) : data;
}

export function getCachedThreadLists(
  queryClient: QueryClient,
  options: { exact?: boolean; queryKey: QueryKey },
): CachedThreadListRecord[] {
  const lists: CachedThreadListRecord[] = [];
  for (const [queryKey, data] of queryClient.getQueriesData({
    ...(options.exact !== undefined ? { exact: options.exact } : {}),
    queryKey: options.queryKey,
  })) {
    if (isThreadListCacheData(data)) {
      lists.push({ data, queryKey });
    }
  }
  return lists;
}

export function applyToCachedThreadLists(
  queryClient: QueryClient,
  options: {
    exact?: boolean;
    mapper: (rows: ThreadListEntry[]) => ThreadListEntry[];
    queryKey: QueryKey;
  },
): void {
  for (const { data, queryKey } of getCachedThreadLists(queryClient, {
    exact: options.exact,
    queryKey: options.queryKey,
  })) {
    const updated = mapThreadListPages(data, (page) => options.mapper(page));
    if (updated !== data) {
      queryClient.setQueryData(queryKey, updated);
    }
  }
}
