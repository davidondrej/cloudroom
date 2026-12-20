import type { QueryClient } from "@tanstack/react-query";
import { hostProviderCliStatusQueryKey } from "../queries/query-keys";

export function invalidateHostProviderCliStatus({
  hostId,
  queryClient,
}: {
  hostId: string;
  queryClient: QueryClient;
}): Promise<void> {
  return queryClient.invalidateQueries({
    queryKey: hostProviderCliStatusQueryKey(hostId),
  });
}
