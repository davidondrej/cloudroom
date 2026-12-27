import {
  publicApiRoutes,
  typedRoutes,
  type DiffPatchEntry,
  type EnvironmentDiffFileQuery,
  type EnvironmentDiffQuery,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import {
  COMMAND_TIMEOUT_MS,
  DIFF_FILE_PATCH_MAX_BYTES,
  WORKSPACE_DIFF_MAX_DIFF_BYTES,
  WORKSPACE_DIFF_MAX_FILE_LIST_BYTES,
  WORKSPACE_DIFF_MAX_FILES,
} from "../../constants.js";
import { ApiError } from "../../errors.js";
import {
  requireWorkspaceCommandTarget,
  type WorkspaceCommandTarget,
} from "../../services/environments/workspace-command-target.js";
import {
  remapDaemonFileRouteError,
  requireDaemonFileContentResult,
} from "../../services/hosts/daemon-file-response.js";
import { callHostRetryableOnlineRpc } from "../../services/hosts/online-rpc.js";
import { requireReadyEnvironment } from "../../services/lib/entity-lookup.js";
import { joinHostPathSegments } from "../../services/lib/host-path.js";
import type { AppDeps } from "../../types.js";
import {
  normalizeBranchQuery,
  parseBranchListLimit,
} from "../branch-list-query.js";
import {
  rawDiffFileStatToEntry,
  selectInitialPatchPaths,
} from "../diff-tiering.js";
import { parseFileListLimit } from "../file-list-query.js";
import { parsePathKindInclusion } from "../path-list-inclusion.js";
import {
  DEFAULT_PATH_LIST_EXCLUDE_NAMES,
  WORKSPACE_PATH_LIST_INCLUDE_HIDDEN,
} from "../path-list-policy.js";

const NON_GIT_WORKSPACE_DIFF = {
  message: "Workspace diff is not available for non-git environments",
  outcome: "not_applicable",
  reason: "non_git_environment",
} as const;

export function toWorkspaceDiffTarget(query: EnvironmentDiffQuery) {
  switch (query.target) {
    case "uncommitted":
      return { type: "uncommitted" as const };
    case "branch_committed":
      return {
        mergeBaseBranch: query.mergeBaseBranch,
        type: "branch_committed" as const,
      };
    case "all":
      return {
        mergeBaseBranch: query.mergeBaseBranch,
        type: "all" as const,
      };
    case "commit":
      return {
        sha: query.sha,
        type: "commit" as const,
      };
  }
}

const SIDE_REF_SELECTORS: {
  [K in EnvironmentDiffFileQuery["target"]]: (
    query: Extract<EnvironmentDiffFileQuery, { target: K }>,
  ) => string | undefined;
} = {
  all: (q) => (q.side === "old" ? q.mergeBaseRef : undefined),
  branch_committed: (q) => (q.side === "old" ? q.mergeBaseRef : "HEAD"),
  commit: (q) => (q.side === "old" ? `${q.sha}^` : q.sha),
  uncommitted: (q) => (q.side === "old" ? "HEAD" : undefined),
};

function selectGitRefForSide(
  query: EnvironmentDiffFileQuery,
): string | undefined {
  switch (query.target) {
    case "all":
      return SIDE_REF_SELECTORS.all(query);
    case "branch_committed":
      return SIDE_REF_SELECTORS.branch_committed(query);
    case "commit":
      return SIDE_REF_SELECTORS.commit(query);
    case "uncommitted":
      return SIDE_REF_SELECTORS.uncommitted(query);
  }
}

async function withGitWorkspaceTarget<T>(
  deps: AppDeps,
  environmentId: string,
  run: (target: WorkspaceCommandTarget) => Promise<T>,
): Promise<T | typeof NON_GIT_WORKSPACE_DIFF> {
  const env = requireReadyEnvironment(deps.db, environmentId);
  if (!env.isGitRepo) {
    return NON_GIT_WORKSPACE_DIFF;
  }
  return run(requireWorkspaceCommandTarget(env));
}

async function loadAutoPatches(
  deps: AppDeps,
  target: WorkspaceCommandTarget,
  diffTarget: ReturnType<typeof toWorkspaceDiffTarget>,
  paths: readonly string[],
): Promise<DiffPatchEntry[]> {
  if (paths.length === 0) {
    return [];
  }
  const result = await callHostRetryableOnlineRpc(deps, {
    command: {
      environmentId: target.environmentId,
      maxBytesPerFile: DIFF_FILE_PATCH_MAX_BYTES,
      paths: [...paths],
      target: diffTarget,
      type: "workspace.diffPatch",
      workspaceContext: target.workspaceContext,
    },
    hostId: target.hostId,
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  return result.outcome === "available" ? result.patches : [];
}

export function registerEnvironmentDiffRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
): void {
  const endpoints = publicApiRoutes.environments;

  router.get(endpoints.diff, async (context, query) =>
    context.json(
      await withGitWorkspaceTarget(
        deps,
        context.req.param("id"),
        async (target) => {
          const result = await callHostRetryableOnlineRpc(deps, {
            command: {
              environmentId: target.environmentId,
              maxDiffBytes: WORKSPACE_DIFF_MAX_DIFF_BYTES,
              maxFileListBytes: WORKSPACE_DIFF_MAX_FILE_LIST_BYTES,
              maxUntrackedFiles: WORKSPACE_DIFF_MAX_FILES,
              target: toWorkspaceDiffTarget(query),
              type: "workspace.diff",
              workspaceContext: target.workspaceContext,
            },
            hostId: target.hostId,
            timeoutMs: COMMAND_TIMEOUT_MS,
          });
          return result.outcome === "unavailable"
            ? { failure: result.failure, outcome: "unavailable" as const }
            : { diff: result.diff, outcome: "available" as const };
        },
      ),
    ),
  );

  router.get(endpoints.diffFiles, async (context, query) =>
    context.json(
      await withGitWorkspaceTarget(
        deps,
        context.req.param("id"),
        async (target) => {
          const diffTarget = toWorkspaceDiffTarget(query);
          const listed = await callHostRetryableOnlineRpc(deps, {
            command: {
              environmentId: target.environmentId,
              maxFiles: WORKSPACE_DIFF_MAX_FILES,
              target: diffTarget,
              type: "workspace.diffFiles",
              workspaceContext: target.workspaceContext,
            },
            hostId: target.hostId,
            timeoutMs: COMMAND_TIMEOUT_MS,
          });
          if (listed.outcome === "unavailable") {
            return { failure: listed.failure, outcome: "unavailable" as const };
          }
          const files = listed.files.map(rawDiffFileStatToEntry);
          const initialPatches = await loadAutoPatches(
            deps,
            target,
            diffTarget,
            selectInitialPatchPaths(files),
          );
          return {
            files,
            initialPatches,
            mergeBaseRef: listed.mergeBaseRef,
            outcome: "available" as const,
            shortstat: listed.shortstat,
            truncated: listed.truncated,
          };
        },
      ),
    ),
  );

  router.post(endpoints.diffPatch, async (context, payload) =>
    context.json(
      await withGitWorkspaceTarget(
        deps,
        context.req.param("id"),
        async (target) => {
          const result = await callHostRetryableOnlineRpc(deps, {
            command: {
              environmentId: target.environmentId,
              maxBytesPerFile: DIFF_FILE_PATCH_MAX_BYTES,
              paths: payload.paths,
              target: payload.target,
              type: "workspace.diffPatch",
              workspaceContext: target.workspaceContext,
            },
            hostId: target.hostId,
            timeoutMs: COMMAND_TIMEOUT_MS,
          });
          return result.outcome === "unavailable"
            ? { failure: result.failure, outcome: "unavailable" as const }
            : { outcome: "available" as const, patches: result.patches };
        },
      ),
    ),
  );

  router.get(endpoints.diffFile, async (context, query) => {
    const env = requireReadyEnvironment(deps.db, context.req.param("id"));
    const normalized = query.path.replace(/^\/+/u, "");
    if (!normalized || normalized.split("/").includes("..")) {
      throw new ApiError(400, "invalid_request", "Invalid path");
    }

    const ref = selectGitRefForSide(query);
    const raw = await callHostRetryableOnlineRpc(deps, {
      command: {
        path: joinHostPathSegments(env.path, normalized),
        rootPath: env.path,
        type: "host.read_file",
        ...(ref !== undefined ? { ref } : {}),
      },
      hostId: env.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
    }).catch(remapDaemonFileRouteError);

    const file = requireDaemonFileContentResult(raw);
    return context.json({
      content: file.content,
      contentEncoding: file.contentEncoding,
      path: file.path,
      sizeBytes: file.sizeBytes,
      ...(file.mimeType ? { mimeType: file.mimeType } : {}),
    });
  });

  router.get(endpoints.diffBranches, async (context, query) => {
    const env = requireReadyEnvironment(deps.db, context.req.param("id"));
    const search = normalizeBranchQuery(query.query);
    const selected = normalizeBranchQuery(query.selectedBranch);
    const {
      branches,
      branchesTruncated,
      remoteBranches,
      remoteBranchesTruncated,
      selectedBranch,
    } = await callHostRetryableOnlineRpc(deps, {
      command: {
        limit: parseBranchListLimit(query.limit),
        path: env.path,
        remoteRefresh: "background",
        type: "host.list_branch_options",
        ...(search ? { query: search } : {}),
        ...(selected ? { selectedBranch: selected } : {}),
      },
      hostId: env.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    return context.json({
      branches,
      branchesTruncated,
      remoteBranches,
      remoteBranchesTruncated,
      selectedBranch,
    });
  });

  router.get(endpoints.paths, async (context, query) => {
    const env = requireReadyEnvironment(deps.db, context.req.param("id"));
    const limit = parseFileListLimit(query.limit);
    const { includeDirectories, includeFiles } = parsePathKindInclusion({
      includeDirectories: query.includeDirectories,
      includeFiles: query.includeFiles,
    });

    try {
      const listed = await callHostRetryableOnlineRpc(deps, {
        command: {
          excludeNames: [...DEFAULT_PATH_LIST_EXCLUDE_NAMES],
          includeDirectories,
          includeFiles,
          includeHidden: WORKSPACE_PATH_LIST_INCLUDE_HIDDEN,
          limit,
          path: env.path,
          respectGitIgnore: true,
          type: "host.list_paths",
          ...(query.query ? { query: query.query } : {}),
        },
        hostId: env.hostId,
        timeoutMs: COMMAND_TIMEOUT_MS,
      });
      return context.json({
        paths: listed.paths,
        truncated: listed.truncated,
      });
    } catch (error) {
      if (error instanceof ApiError && error.body.code === "ENOENT") {
        return context.json({ paths: [], truncated: false });
      }
      throw error;
    }
  });
}
