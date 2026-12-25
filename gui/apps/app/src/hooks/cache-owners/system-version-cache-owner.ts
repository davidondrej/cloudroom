import type { QueryClient } from "@tanstack/react-query";
import type { SystemVersionResponse } from "@cloudroom/server-contract";
import { systemVersionQueryKey } from "../queries/query-keys";

export function hydrateSystemVersionCache({
  queryClient,
  version,
}: {
  queryClient: QueryClient;
  version: SystemVersionResponse;
}): void {
  queryClient.setQueryData(systemVersionQueryKey(), version);
}

export function invalidateSystemVersion({
  queryClient,
}: {
  queryClient: QueryClient;
}): void {
  void queryClient.invalidateQueries({ queryKey: systemVersionQueryKey() });
}
