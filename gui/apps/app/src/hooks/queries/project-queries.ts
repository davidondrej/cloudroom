import { useQuery } from "@tanstack/react-query";
import type {
  ProjectWithThreadsResponse,
  PromptHistoryResponse,
} from "@cloudroom/server-contract";
import { useProjectDetailRealtimeSubscription } from "@/hooks/useRealtimeSubscription";
import { sdk } from "@/lib/net/sdk";
import {
  PROMPT_HISTORY_STALE_TIME_MS,
  requireProjectId,
  type QueryOptions,
} from "./query-helpers";
import {
  hiddenProjectsQueryKey,
  projectPromptHistoryQueryKey,
} from "./query-keys";

export {
  projectCommandsQueryOptions,
  useProjectCommands,
  useProjectFilePreview,
  useProjectPathSuggestions,
  useProjectSourceBranches,
} from "./project-source-queries";

export type SidebarProject = Omit<ProjectWithThreadsResponse, "threads">;

export function stripProjectThreads(
  project: ProjectWithThreadsResponse,
): SidebarProject {
  const { threads: _omitted, ...summary } = project;
  return summary;
}

export function useHiddenProjects() {
  return useQuery({
    queryFn: () => sdk.projects.list({ hidden: true }),
    queryKey: hiddenProjectsQueryKey(),
  });
}

export function useProjectPromptHistory(
  projectId: string | undefined,
  options?: QueryOptions,
) {
  const isEnabled = (options?.enabled ?? true) && Boolean(projectId);
  useProjectDetailRealtimeSubscription(projectId, { enabled: isEnabled });

  return useQuery<PromptHistoryResponse>({
    enabled: isEnabled,
    queryFn: ({ signal }) =>
      sdk.projects.promptHistory({
        projectId: requireProjectId(projectId, "useProjectPromptHistory"),
        signal,
      }),
    queryKey: projectPromptHistoryQueryKey(projectId),
    staleTime: PROMPT_HISTORY_STALE_TIME_MS,
  });
}
