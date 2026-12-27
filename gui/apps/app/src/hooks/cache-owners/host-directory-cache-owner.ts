import type { QueryClient } from "@tanstack/react-query";
import { hostDirectoryQueryKey } from "../queries/query-keys";

export function invalidateHostDirectoryListing({
  directory,
  hostId,
  queryClient,
}: {
  directory: string;
  hostId: string;
  queryClient: QueryClient;
}): Promise<void> {
  return queryClient.invalidateQueries({
    queryKey: hostDirectoryQueryKey(hostId, directory),
    refetchType: "none",
  });
}
