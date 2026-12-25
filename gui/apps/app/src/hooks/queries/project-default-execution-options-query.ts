import { useQuery } from "@tanstack/react-query";
import type { ProjectExecutionDefaults } from "@cloudroom/domain";
import { useProjectDetailRealtimeSubscription } from "@/hooks/useRealtimeSubscription";
import { sdk } from "@/lib/net/sdk";
import { requireProjectId, type QueryOptions } from "./query-helpers";
import { projectDefaultExecutionOptionsQueryKey } from "./query-keys";

const DEFAULTS_STALE_MS = 10_000;

export function useProjectDefaultExecutionOptions(
  { projectId }: { projectId: string | undefined },
  options?: QueryOptions,
) {
  const isEnabled = (options?.enabled ?? true) && Boolean(projectId);
  useProjectDetailRealtimeSubscription(projectId, { enabled: isEnabled });

  return useQuery<ProjectExecutionDefaults | null>({
    enabled: isEnabled,
    placeholderData: (prev) => (projectId ? prev : undefined),
    queryFn: ({ signal }) =>
      sdk.projects.defaultExecutionOptions({
        projectId: requireProjectId(
          projectId,
          "useProjectDefaultExecutionOptions",
        ),
        signal,
      }),
    queryKey: projectDefaultExecutionOptionsQueryKey({
      projectId: projectId ?? "",
    }),
    staleTime: DEFAULTS_STALE_MS,
  });
}
