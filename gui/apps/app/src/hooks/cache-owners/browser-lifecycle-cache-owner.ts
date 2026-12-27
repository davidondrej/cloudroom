import type { Query, QueryClient } from "@tanstack/react-query";

export function createBrowserLifecycleFetchController(
  queryClient: QueryClient,
): { resume: () => void; suspend: () => void } {
  const pausedQueries = new Set<Query>();

  return {
    resume() {
      if (pausedQueries.size === 0) return;
      const toResume = new Set(pausedQueries);
      pausedQueries.clear();
      void queryClient.refetchQueries(
        {
          predicate: (entry) => toResume.has(entry),
          type: "active",
        },
        { cancelRefetch: false },
      );
    },
    suspend() {
      const filter = {
        fetchStatus: "fetching" as const,
        type: "active" as const,
      };
      for (const entry of queryClient.getQueryCache().findAll(filter)) {
        pausedQueries.add(entry);
      }
      void queryClient.cancelQueries(filter);
    },
  };
}
