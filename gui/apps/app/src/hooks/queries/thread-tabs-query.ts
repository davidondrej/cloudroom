import { useQuery } from "@tanstack/react-query";
import type { ThreadTabsResponse } from "@cloudroom/server-contract";
import { sdk } from "@/lib/sdk";
import type { QueryOptions } from "./query-helpers";
import { threadTabsQueryKey } from "./query-keys";
import { RESUME_REFETCH_QUERY_POLICY } from "./query-policies";

export function useThreadTabs(threadId: string, options?: QueryOptions) {
  const isActive = (options?.enabled ?? true) && threadId.length > 0;

  return useQuery<ThreadTabsResponse>({
    ...RESUME_REFETCH_QUERY_POLICY,
    enabled: isActive,
    queryFn: ({ signal }) => sdk.threads.tabs.get({ signal, threadId }),
    queryKey: threadTabsQueryKey(threadId),
  });
}
