import type { QueryClient } from "@tanstack/react-query";
import type { ThreadTabsResponse } from "@cloudroom/server-contract";
import { threadTabsQueryKey } from "../queries/query-keys";

export function getCachedThreadTabs(
  queryClient: QueryClient,
  threadId: string,
): ThreadTabsResponse | undefined {
  return queryClient.getQueryData<ThreadTabsResponse>(
    threadTabsQueryKey(threadId),
  );
}

export function setCachedThreadTabs(
  queryClient: QueryClient,
  threadId: string,
  response: ThreadTabsResponse,
): void {
  queryClient.setQueryData(threadTabsQueryKey(threadId), response);
}

/** A save was refused, so the cached list is outdated: it goes, or it would close the tab the user just opened. */
export function reloadCachedThreadTabs(
  queryClient: QueryClient,
  threadId: string,
): void {
  void queryClient.resetQueries({ queryKey: threadTabsQueryKey(threadId) });
}
