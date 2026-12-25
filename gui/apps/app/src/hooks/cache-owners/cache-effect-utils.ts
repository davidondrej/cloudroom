import type { QueryKeysArg } from "../cache-effect-types";

export function invalidateQueryKeys({
  queryClient,
  queryKeys,
}: QueryKeysArg): void {
  for (const queryKey of queryKeys) {
    void queryClient.invalidateQueries({ queryKey });
  }
}

export function refetchFailedActiveQueryKeys({
  queryClient,
  queryKeys,
}: QueryKeysArg): void {
  for (const queryKey of queryKeys) {
    void queryClient
      .refetchQueries({
        predicate: (query) =>
          query.state.status === "error" && query.state.fetchStatus === "idle",
        queryKey,
        type: "active",
      })
      .catch(() => {});
  }
}

export function removeQueryKeys({
  queryClient,
  queryKeys,
}: QueryKeysArg): void {
  for (const queryKey of queryKeys) {
    queryClient.removeQueries({ queryKey });
  }
}
