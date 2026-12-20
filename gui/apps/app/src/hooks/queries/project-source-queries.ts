import { useCallback, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  buildDirectMediaFilePreview,
  buildFilePreview,
  normalizeFilePreviewMimeType,
  type FilePreview,
} from "@cloudroom/client-core";
import type {
  CommandListResponse,
  ProjectBranchesResponse,
  WorkspacePathListResponse,
} from "@cloudroom/server-contract";
import { useProjectDetailRealtimeSubscription } from "@/hooks/useRealtimeSubscription";
import {
  commandCatalogCacheKey,
  readCachedCommandCatalog,
  writeCachedCommandCatalog,
} from "@/lib/command-catalog-cache";
import { buildProjectFileContentUrl } from "@/lib/file-content-urls";
import { readProjectBranchOptions } from "@/lib/project-branch-options";
import { sdk } from "@/lib/sdk";
import { decodePayloadBytes } from "./preview-payload";
import {
  requireEnabledQueryArg,
  requireProjectId,
  type QueryOptions,
} from "./query-helpers";
import {
  projectCommandsQueryKey,
  projectFilePreviewQueryKey,
  projectPathsQueryKey,
  projectSourceBranchesQueryKey,
} from "./query-keys";
import { resolveProjectSourceBranchesPlaceholder } from "./query-placeholders";
import {
  EXPENSIVE_MANUAL_QUERY_POLICY,
  HEAVY_PAYLOAD_QUERY_POLICY,
  REALTIME_OWNED_NO_FOCUS_QUERY_POLICY,
  TYPEAHEAD_QUERY_POLICY,
} from "./query-policies";

const DEFAULT_BRANCH_LIMIT = 50;
const PROJECT_BRANCHES_STALE_MS = 30_000;
const COMMANDS_STALE_MS = 30_000;

interface SourceBranchQueryOptions extends QueryOptions {
  limit?: number;
  query?: string;
  selectedBranch?: string;
}

interface ProjectPathQueryArgs {
  environmentId: string | null;
  hostId: string | null;
  includeDirectories: boolean;
  includeFiles: boolean;
  limit?: number;
  projectId: string | undefined;
  query: string | null;
}

interface ProjectCommandQueryArgs {
  environmentId: string | null;
  hostId: string | null;
  projectId: string | undefined;
  providerId: string | undefined;
  /** Cloud thread ID whose sandbox repository skills join the command catalog (#2629). */
  threadId?: string | null;
}

interface BlockingRefreshState {
  activePromise: Promise<void> | null;
  activeSignal: AbortSignal | null;
  pending: boolean;
}

function buildTargetRouting(routing: {
  environmentId: string | null;
  hostId: string | null;
}): { environmentId: string } | { hostId: string } | Record<string, never> {
  if (routing.environmentId !== null) {
    return { environmentId: routing.environmentId };
  }
  if (routing.hostId !== null) {
    return { hostId: routing.hostId };
  }
  return {};
}

export function useProjectSourceBranches(
  projectId: string | undefined,
  hostId: string | null,
  options?: SourceBranchQueryOptions,
) {
  const isEnabled =
    (options?.enabled ?? true) && Boolean(projectId) && Boolean(hostId);
  useProjectDetailRealtimeSubscription(projectId, { enabled: isEnabled });

  const search = options?.query?.trim() ?? "";
  const limit = options?.limit ?? DEFAULT_BRANCH_LIMIT;
  const selected = options?.selectedBranch?.trim() ?? "";
  const refreshStateRef = useRef<BlockingRefreshState>({
    activePromise: null,
    activeSignal: null,
    pending: false,
  });

  const queryResult = useQuery<ProjectBranchesResponse>({
    ...REALTIME_OWNED_NO_FOCUS_QUERY_POLICY,
    enabled: isEnabled,
    placeholderData: (prev, prevQuery) =>
      projectId && hostId
        ? resolveProjectSourceBranchesPlaceholder({
            hostId,
            limit,
            previousData: prev,
            previousQueryKey: prevQuery?.queryKey,
            projectId,
            selectedBranch: selected,
          })
        : undefined,
    queryFn: ({ signal }) => {
      const state = refreshStateRef.current;
      const claimBlocking = state.pending && state.activeSignal === null;
      if (claimBlocking) {
        state.pending = false;
        state.activeSignal = signal;
      }
      const isBlocking = claimBlocking || state.activeSignal === signal;
      const fetcher = isBlocking
        ? sdk.projects.branches
        : readProjectBranchOptions;

      return fetcher({
        hostId: hostId ?? "",
        limit: String(limit),
        projectId: requireProjectId(projectId, "useProjectSourceBranches"),
        signal,
        ...(search ? { query: search } : {}),
        ...(selected ? { selectedBranch: selected } : {}),
      });
    },
    queryKey: projectSourceBranchesQueryKey(
      projectId ?? "",
      hostId ?? "",
      search,
      limit,
      selected,
    ),
    staleTime: PROJECT_BRANCHES_STALE_MS,
  });

  const triggerRefetch = queryResult.refetch;
  const refreshFromRemote = useCallback((): Promise<void> => {
    const state = refreshStateRef.current;
    if (state.activePromise) {
      return state.activePromise;
    }

    const execute = async (): Promise<void> => {
      state.pending = true;
      state.activeSignal = null;
      try {
        await triggerRefetch();
        if (state.pending) {
          await triggerRefetch();
        }
      } finally {
        state.pending = false;
        state.activeSignal = null;
        state.activePromise = null;
      }
    };

    state.activePromise = execute();
    return state.activePromise;
  }, [triggerRefetch]);

  return { ...queryResult, refreshFromRemote };
}

export function useProjectPathSuggestions(args: ProjectPathQueryArgs) {
  const limit = args.limit ?? 8;
  const search = args.query?.trim() ?? "";
  const isEnabled = Boolean(args.projectId) && search.length > 0;
  useProjectDetailRealtimeSubscription(args.projectId, { enabled: isEnabled });

  return useQuery<WorkspacePathListResponse>({
    ...TYPEAHEAD_QUERY_POLICY,
    enabled: isEnabled,
    placeholderData: (prev) => prev,
    queryFn: ({ signal }) =>
      sdk.projects.paths({
        ...buildTargetRouting(args),
        includeDirectories: args.includeDirectories ? "true" : "false",
        includeFiles: args.includeFiles ? "true" : "false",
        limit: String(limit),
        projectId: args.projectId ?? "",
        query: search,
        signal,
      }),
    queryKey: projectPathsQueryKey(
      args.projectId,
      args.environmentId,
      args.hostId,
      search,
      limit,
      args.includeFiles,
      args.includeDirectories,
    ),
  });
}

export function useProjectFilePreview(
  projectId: string | undefined,
  path: string | null,
  routing: { environmentId: string | null; hostId: string | null },
  options?: QueryOptions,
) {
  const isEnabled =
    (options?.enabled ?? true) && Boolean(projectId) && Boolean(path);
  useProjectDetailRealtimeSubscription(projectId, { enabled: isEnabled });

  return useQuery<FilePreview>({
    ...EXPENSIVE_MANUAL_QUERY_POLICY,
    ...HEAVY_PAYLOAD_QUERY_POLICY,
    enabled: isEnabled,
    queryFn: async ({ signal }) => {
      const targetProjectId = requireProjectId(
        projectId,
        "useProjectFilePreview",
      );
      const targetPath = requireEnabledQueryArg({
        argName: "path",
        hookName: "useProjectFilePreview",
        value: path,
      });
      const route = buildTargetRouting(routing);
      const url = buildProjectFileContentUrl(
        targetProjectId,
        targetPath,
        route,
      );
      const fileName = targetPath.split("/").at(-1);

      const direct = buildDirectMediaFilePreview({
        name: fileName,
        path: targetPath,
        url,
      });
      if (direct !== null) {
        return direct;
      }

      const fileResponse = await sdk.projects.fileContent({
        ...route,
        path: targetPath,
        projectId: targetProjectId,
        signal,
      });
      return buildFilePreview({
        contentBytes: decodePayloadBytes(fileResponse),
        mimeType: normalizeFilePreviewMimeType(fileResponse.mimeType),
        name: fileName,
        path: targetPath,
        url,
      });
    },
    queryKey: projectFilePreviewQueryKey(
      projectId,
      routing.environmentId,
      routing.hostId,
      path,
    ),
  });
}

export function projectCommandsQueryOptions(args: ProjectCommandQueryArgs) {
  return {
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const targetProjectId = requireProjectId(
        args.projectId,
        "useProjectCommands",
      );
      const targetProviderId = requireEnabledQueryArg({
        argName: "providerId",
        hookName: "useProjectCommands",
        value: args.providerId,
      });
      const catalog = await sdk.projects.commands({
        ...buildTargetRouting(args),
        projectId: targetProjectId,
        provider: targetProviderId,
        signal,
        ...(args.threadId ? { threadId: args.threadId } : {}),
      });
      writeCachedCommandCatalog(
        commandCatalogCacheKey(args.projectId, args.providerId),
        catalog,
      );
      return catalog;
    },
    queryKey: projectCommandsQueryKey(
      args.projectId,
      args.providerId,
      args.environmentId,
      args.hostId,
      args.threadId ?? null,
    ),
  };
}

export function useProjectCommands(
  args: ProjectCommandQueryArgs,
  options?: QueryOptions,
) {
  const isEnabled =
    (options?.enabled ?? true) &&
    Boolean(args.projectId) &&
    Boolean(args.providerId);
  useProjectDetailRealtimeSubscription(args.projectId, { enabled: isEnabled });

  return useQuery<CommandListResponse>({
    ...projectCommandsQueryOptions(args),
    ...TYPEAHEAD_QUERY_POLICY,
    enabled: isEnabled,
    // Display the last cached project command catalog until the live thread fetch completes.
    placeholderData: () =>
      readCachedCommandCatalog(
        commandCatalogCacheKey(args.projectId, args.providerId),
      ) ?? undefined,
    staleTime: COMMANDS_STALE_MS,
  });
}
