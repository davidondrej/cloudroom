import { useQuery, type UseQueryOptions } from "@tanstack/react-query";
import type {
  EnvironmentFilePreviewSource,
  FilePreview,
} from "@cloudroom/client-core";
import type { ThreadPullRequest, WorkspaceDiffTarget } from "@cloudroom/domain";
import type { EnvironmentDiffArgs } from "@cloudroom/sdk/browser";
import type {
  EnvironmentDiffBranchesResponse,
  EnvironmentDiffFileQuery,
  EnvironmentDiffFileResponse,
  EnvironmentDiffFilesResponse,
  EnvironmentPullRequestResponse,
  EnvironmentStatusResponse,
} from "@cloudroom/server-contract";
import { useEnvironmentDetailRealtimeSubscription } from "@/hooks/useRealtimeSubscription";
import { buildEnvironmentDiffFileContentUrl } from "@/lib/links/content-urls";
import { sdk } from "@/lib/net/sdk";
import {
  buildPreviewWithDataUrlFallback,
  isInlineMediaKind,
} from "./preview-payload";
import { requireEnabledQueryArg, type QueryOptions } from "./query-helpers";
import {
  environmentDiffFilesQueryKey,
  environmentDiffTargetKey,
  environmentFilePreviewQueryKey,
  environmentMergeBaseBranchesQueryKey,
  environmentPullRequestQueryKey,
  environmentWorkStatusQueryKey,
} from "./query-keys";
import {
  resolveEnvironmentDiffFilesPlaceholder,
  resolveEnvironmentMergeBaseBranchesPlaceholder,
  resolveEnvironmentWorkStatusPlaceholder,
} from "./query-placeholders";
import {
  EXPENSIVE_MANUAL_QUERY_POLICY,
  HEAVY_PAYLOAD_QUERY_POLICY,
  REALTIME_OWNED_MOUNT_BASELINE_QUERY_POLICY,
  REALTIME_OWNED_NO_FOCUS_QUERY_POLICY,
} from "./query-policies";

const WORK_STATUS_STALE_MS = 5_000;
const DIFF_FILES_STALE_MS = 5_000;
const MERGE_BASE_STALE_MS = 30_000;
const MERGE_BASE_DEFAULT_LIMIT = 50;
const OPEN_PR_STALE_MS = 30_000;
const CLOSED_PR_STALE_MS = 3_600_000;
const ACTIVE_PR_POLL_MS = 30_000;

function useSubscribedEnvironmentQuery<TData>(
  environmentId: string | null | undefined,
  enabled: boolean,
  options: Omit<UseQueryOptions<TData, Error, TData>, "enabled">,
) {
  const active = enabled && Boolean(environmentId);
  useEnvironmentDetailRealtimeSubscription(environmentId, { enabled: active });
  return useQuery<TData>({ ...options, enabled: active });
}

function assertEnvId(
  environmentId: string | null | undefined,
  hookName: string,
): string {
  return requireEnabledQueryArg({
    argName: "environmentId",
    hookName,
    value: environmentId,
  });
}

function mapDiffTargetToSdkArgs(
  environmentId: string,
  target: WorkspaceDiffTarget,
): EnvironmentDiffArgs {
  switch (target.type) {
    case "uncommitted":
      return { environmentId, target: "uncommitted" };
    case "commit":
      return { environmentId, sha: target.sha, target: "commit" };
    case "branch_committed":
    case "all":
      return {
        environmentId,
        mergeBaseBranch: target.mergeBaseBranch,
        target: target.type,
      };
  }
}

function mapPreviewSourceToDiffQuery(
  path: string,
  source: EnvironmentFilePreviewSource,
): EnvironmentDiffFileQuery {
  if (source.kind === "merge-base") {
    return {
      mergeBaseRef: source.ref,
      path,
      side: "old",
      target: "branch_committed",
    };
  }
  return {
    path,
    side: source.kind === "working-tree" ? "new" : "old",
    target: "uncommitted",
  };
}

export const buildEnvironmentFilePreview = (arg: {
  contentUrl: string;
  path: string;
  response: EnvironmentDiffFileResponse;
}): FilePreview =>
  buildPreviewWithDataUrlFallback({
    fallbackToDataUrl: (preview) => isInlineMediaKind(preview.kind),
    path: arg.path,
    payload: arg.response,
    url: arg.contentUrl,
  });

export const getEnvironmentPullRequestFromResponse = (
  response: EnvironmentPullRequestResponse | undefined,
): ThreadPullRequest | null =>
  response?.outcome === "available" ? response.pullRequest : null;

export const getEnvironmentPullRequestStaleTime = (
  pullRequest: ThreadPullRequest | null | undefined,
): number =>
  pullRequest?.state === "closed" || pullRequest?.state === "merged"
    ? CLOSED_PR_STALE_MS
    : OPEN_PR_STALE_MS;

export const getEnvironmentPullRequestRefetchInterval = (
  pullRequest: ThreadPullRequest | null | undefined,
): number | false => {
  if (!pullRequest || pullRequest.state !== "open") {
    return false;
  }
  return pullRequest.checks.state === "pending" ||
    pullRequest.mergeability.state === "unknown"
    ? ACTIVE_PR_POLL_MS
    : false;
};

export function useEnvironmentWorkStatus(
  environmentId: string | null | undefined,
  mergeBaseBranch?: string,
  options?: QueryOptions & { refetchInterval?: number | false },
) {
  return useSubscribedEnvironmentQuery<EnvironmentStatusResponse>(
    environmentId,
    options?.enabled ?? true,
    {
      placeholderData: (prev, prevQuery) =>
        environmentId
          ? resolveEnvironmentWorkStatusPlaceholder(
              prev,
              prevQuery?.queryKey,
              environmentId,
            )
          : undefined,
      queryFn: ({ signal }) =>
        sdk.environments.status({
          environmentId: assertEnvId(environmentId, "useEnvironmentWorkStatus"),
          mergeBaseBranch,
          signal,
        }),
      queryKey: environmentWorkStatusQueryKey(
        environmentId,
        mergeBaseBranch ?? null,
      ),
      refetchInterval: options?.refetchInterval,
      refetchOnMount: "always",
      refetchOnWindowFocus: false,
      staleTime: WORK_STATUS_STALE_MS,
    },
  );
}

export function useEnvironmentPullRequest(
  environmentId: string | null | undefined,
  options?: QueryOptions,
) {
  return useSubscribedEnvironmentQuery<EnvironmentPullRequestResponse>(
    environmentId,
    options?.enabled ?? true,
    {
      queryFn: ({ signal }) =>
        sdk.environments.pullRequest({
          environmentId: assertEnvId(
            environmentId,
            "useEnvironmentPullRequest",
          ),
          signal,
        }),
      queryKey: environmentPullRequestQueryKey(environmentId),
      refetchInterval: (query) =>
        getEnvironmentPullRequestRefetchInterval(
          getEnvironmentPullRequestFromResponse(query.state.data),
        ),
      refetchOnMount: true,
      refetchOnWindowFocus: true,
      staleTime: (query) =>
        getEnvironmentPullRequestStaleTime(
          getEnvironmentPullRequestFromResponse(query.state.data),
        ),
    },
  );
}

export function useEnvironmentMergeBaseBranches(
  environmentId: string,
  options?: QueryOptions & {
    limit?: number;
    query?: string;
    selectedBranch?: string;
  },
) {
  const search = options?.query?.trim() ?? "";
  const selected = options?.selectedBranch?.trim();
  const limit = options?.limit ?? MERGE_BASE_DEFAULT_LIMIT;

  return useSubscribedEnvironmentQuery<EnvironmentDiffBranchesResponse>(
    environmentId,
    options?.enabled ?? true,
    {
      ...REALTIME_OWNED_NO_FOCUS_QUERY_POLICY,
      placeholderData: (prev, prevQuery) =>
        environmentId
          ? resolveEnvironmentMergeBaseBranchesPlaceholder({
              environmentId,
              limit,
              previousData: prev,
              previousQueryKey: prevQuery?.queryKey,
              selectedBranch: selected ?? "",
            })
          : undefined,
      queryFn: ({ signal }) =>
        sdk.environments.diffBranches({
          environmentId,
          limit: String(limit),
          signal,
          ...(search ? { query: search } : {}),
          ...(selected ? { selectedBranch: selected } : {}),
        }),
      queryKey: environmentMergeBaseBranchesQueryKey(
        environmentId,
        search,
        limit,
        selected ?? "",
      ),
      staleTime: MERGE_BASE_STALE_MS,
    },
  );
}

export function useEnvironmentFilePreview(
  environmentId: string | null | undefined,
  path: string | null,
  source: EnvironmentFilePreviewSource | null,
  options?: QueryOptions,
) {
  return useSubscribedEnvironmentQuery<FilePreview>(
    environmentId,
    (options?.enabled ?? true) && Boolean(path) && source !== null,
    {
      ...EXPENSIVE_MANUAL_QUERY_POLICY,
      ...HEAVY_PAYLOAD_QUERY_POLICY,
      queryFn: async ({ signal }) => {
        const envId = assertEnvId(environmentId, "useEnvironmentFilePreview");
        const targetPath = requireEnabledQueryArg({
          argName: "path",
          hookName: "useEnvironmentFilePreview",
          value: path,
        });
        const targetSource = requireEnabledQueryArg({
          argName: "source",
          hookName: "useEnvironmentFilePreview",
          value: source,
        });
        const diffQuery = mapPreviewSourceToDiffQuery(targetPath, targetSource);
        const response = await sdk.environments.diffFile({
          ...diffQuery,
          environmentId: envId,
          signal,
        });
        return buildEnvironmentFilePreview({
          contentUrl: buildEnvironmentDiffFileContentUrl(envId, diffQuery),
          path: targetPath,
          response,
        });
      },
      queryKey: environmentFilePreviewQueryKey(environmentId, path, source),
    },
  );
}

export function useEnvironmentDiffFiles(
  environmentId: string,
  options: QueryOptions & { target?: WorkspaceDiffTarget },
) {
  const { target } = options;
  return useSubscribedEnvironmentQuery<EnvironmentDiffFilesResponse>(
    environmentId,
    (options.enabled ?? true) && target !== undefined,
    {
      ...REALTIME_OWNED_MOUNT_BASELINE_QUERY_POLICY,
      placeholderData: (prev, prevQuery) =>
        resolveEnvironmentDiffFilesPlaceholder(
          prev,
          prevQuery?.queryKey,
          environmentId,
        ),
      queryFn: ({ signal }) =>
        sdk.environments.diffFiles({
          ...mapDiffTargetToSdkArgs(
            environmentId,
            requireEnabledQueryArg({
              argName: "target",
              hookName: "useEnvironmentDiffFiles",
              value: target,
            }),
          ),
          signal,
        }),
      queryKey: environmentDiffFilesQueryKey(
        environmentId,
        target?.type ?? null,
        environmentDiffTargetKey(target),
      ),
      staleTime: DIFF_FILES_STALE_MS,
    },
  );
}
