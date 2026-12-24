import { useQuery } from "@tanstack/react-query";
import type { Environment } from "@cloudroom/domain";
import type { WorkspacePathListResponse } from "@cloudroom/server-contract";
import { useEnvironmentDetailRealtimeSubscription } from "@/hooks/useRealtimeSubscription";
import { sdk } from "@/lib/net/sdk";
import { requireEnabledQueryArg, type QueryOptions } from "./query-helpers";
import { environmentPathsQueryKey, environmentQueryKey } from "./query-keys";
import { TYPEAHEAD_QUERY_POLICY } from "./query-policies";

export {
  buildEnvironmentFilePreview,
  getEnvironmentPullRequestFromResponse,
  getEnvironmentPullRequestRefetchInterval,
  getEnvironmentPullRequestStaleTime,
  useEnvironmentDiffFiles,
  useEnvironmentFilePreview,
  useEnvironmentMergeBaseBranches,
  useEnvironmentPullRequest,
  useEnvironmentWorkStatus,
} from "./environment-git-queries";

export function useEnvironment(
  environmentId: string | null | undefined,
  options?: QueryOptions & { staleTime?: number },
) {
  const isEnabled = (options?.enabled ?? true) && Boolean(environmentId);
  useEnvironmentDetailRealtimeSubscription(environmentId, {
    enabled: isEnabled,
  });

  return useQuery<Environment>({
    enabled: isEnabled,
    queryFn: ({ signal }) =>
      sdk.environments.get({
        environmentId: requireEnabledQueryArg({
          argName: "environmentId",
          hookName: "useEnvironment",
          value: environmentId,
        }),
        signal,
      }),
    queryKey: environmentQueryKey(environmentId),
    staleTime: options?.staleTime,
  });
}

export function useEnvironmentPathSuggestions(args: {
  environmentId: string | null | undefined;
  includeDirectories: boolean;
  includeFiles: boolean;
  limit?: number;
  query: string | null;
}) {
  const limit = args.limit ?? 8;
  const search = args.query?.trim() ?? "";
  const isEnabled = Boolean(args.environmentId) && search.length > 0;
  useEnvironmentDetailRealtimeSubscription(args.environmentId, {
    enabled: isEnabled,
  });

  return useQuery<WorkspacePathListResponse>({
    ...TYPEAHEAD_QUERY_POLICY,
    enabled: isEnabled,
    placeholderData: (prev) => prev,
    queryFn: ({ signal }) =>
      sdk.environments.paths({
        environmentId: requireEnabledQueryArg({
          argName: "environmentId",
          hookName: "useEnvironmentPathSuggestions",
          value: args.environmentId,
        }),
        includeDirectories: args.includeDirectories ? "true" : "false",
        includeFiles: args.includeFiles ? "true" : "false",
        limit: String(limit),
        query: search,
        signal,
      }),
    queryKey: environmentPathsQueryKey(
      args.environmentId ?? undefined,
      search,
      limit,
      args.includeFiles,
      args.includeDirectories,
    ),
  });
}
