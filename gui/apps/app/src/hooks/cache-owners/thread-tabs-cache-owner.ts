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

/** Resets cached tabs after a rejected save so stale cache cannot close newly opened tabs. */
export function reloadCachedThreadTabs(
  queryClient: QueryClient,
  threadId: string,
): void {
  void queryClient.resetQueries({ queryKey: threadTabsQueryKey(threadId) });
}
