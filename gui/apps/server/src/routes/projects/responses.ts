import {
  getInstalledPlugin,
  getMcpScope,
  getPersonalProject,
  listProjectExecutionDefaultsByProjectIds,
  listProjectSourcesByProjectIds,
  listPublicProjects,
  listThreadSections,
  listThreadsWithPendingInteractionState,
  listThreadsWithPendingInteractionStateForProjects,
  type ReorderProjectResult,
} from "@cloudroom/db";
import {
  DIRECTOR_PLUGIN_ID,
  isAbsoluteHostPath,
  isMentionableHiddenThread,
  isWindowsHostPath,
  isWindowsNetworkOrDevicePath,
  stripGitUrlCredentials,
  UNSUPPORTED_WINDOWS_NETWORK_PROJECT_PATH_MESSAGE,
} from "@cloudroom/domain";
import {
  projectListIncludeOptionSchema,
  type ProjectListIncludeOption,
  type ProjectListQuery,
  type ProjectResponse,
  type ProjectWithThreadsResponse,
} from "@cloudroom/server-contract";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import { callHostRetryableOnlineRpc } from "../../services/hosts/online-rpc.js";
import { requirePublicStandardProject } from "../../services/lib/entity-lookup.js";
import { getHostPathFlavorForHost } from "../../services/lib/host-path.js";
import { toThreadListEntryResponses } from "../../services/threads/thread-runtime-display.js";
import type { AppDeps } from "../../types.js";

export type ProjectCoreFields = Omit<ProjectResponse, "sources">;

export function parseProjectIncludeOptions(
  query: ProjectListQuery,
): Set<ProjectListIncludeOption> {
  const result = new Set<ProjectListIncludeOption>();
  if (!query.include) {
    return result;
  }
  for (const token of query.include.split(",")) {
    result.add(projectListIncludeOptionSchema.parse(token));
  }
  return result;
}

export function serializeProjectCore(
  row: ProjectCoreFields,
): ProjectCoreFields {
  return {
    createdAt: row.createdAt,
    // Older rows saved before #2190 may still hold embedded git credentials.
    gitRemoteUrl: row.gitRemoteUrl && stripGitUrlCredentials(row.gitRemoteUrl),
    id: row.id,
    kind: row.kind,
    name: row.name,
    updatedAt: row.updatedAt,
  };
}

export function attachSourcesToProjects(
  deps: AppDeps,
  rows: readonly ProjectCoreFields[],
): ProjectResponse[] {
  if (rows.length === 0) {
    return [];
  }
  const sourcesByProject = new Map<string, ProjectResponse["sources"]>();
  const allSources = listProjectSourcesByProjectIds(
    deps.db,
    rows.map((row) => row.id),
  );
  for (const source of allSources) {
    let list = sourcesByProject.get(source.projectId);
    if (!list) {
      list = [];
      sourcesByProject.set(source.projectId, list);
    }
    list.push(source);
  }

  return rows.map((row) => ({
    ...serializeProjectCore(row),
    mcpConfig: getMcpScope(deps.db, row.id),
    sources: sourcesByProject.get(row.id) ?? [],
  }));
}

export function loadProjectResponses(
  deps: AppDeps,
  projectId?: string,
): ProjectResponse[] {
  const rows = projectId
    ? [requirePublicStandardProject(deps.db, projectId)]
    : listPublicProjects(deps.db);
  return attachSourcesToProjects(deps, rows);
}

export function loadDiscoverableProjects(
  deps: AppDeps,
  includePersonal: boolean,
): ProjectCoreFields[] {
  const standardProjects = listPublicProjects(deps.db);
  if (!includePersonal) {
    return standardProjects;
  }
  const personal = getPersonalProject(deps.db);
  if (!personal) {
    throw new ApiError(
      500,
      "internal_error",
      "Personal project is not initialized",
    );
  }
  return [personal, ...standardProjects];
}

export function attachThreadsToProjects(
  deps: AppDeps,
  projectRows: readonly ProjectCoreFields[],
  machineHostId: string | null = null,
): ProjectWithThreadsResponse[] {
  const projects = attachSourcesToProjects(deps, projectRows);
  const projectIds = projects.map((project) => project.id);

  const threadRows = listThreadsWithPendingInteractionStateForProjects(
    deps.db,
    {
      archived: false,
      projectIds,
      ...(machineHostId !== null
        ? {
            excludeCloud: true,
            excludeOriginPluginId: DIRECTOR_PLUGIN_ID,
            hostId: machineHostId,
          }
        : {}),
    },
  );
  const formattedThreads = toThreadListEntryResponses(deps, {
    threads: threadRows,
  });

  const byProject = new Map<string, ProjectWithThreadsResponse["threads"]>();
  for (const entry of formattedThreads) {
    let bucket = byProject.get(entry.projectId);
    if (!bucket) {
      bucket = [];
      byProject.set(entry.projectId, bucket);
    }
    bucket.push(entry);
  }

  const defaultsByProject = listProjectExecutionDefaultsByProjectIds(deps.db, {
    projectIds,
  });

  return projects.map((project) => ({
    ...project,
    defaultExecutionOptions: defaultsByProject.get(project.id) ?? null,
    threads: byProject.get(project.id) ?? [],
  }));
}

export function assembleSidebarBootstrap(deps: AppDeps) {
  const personal = getPersonalProject(deps.db);
  if (!personal) {
    throw new ApiError(
      500,
      "internal_error",
      "Personal project is not initialized",
    );
  }
  const personalEntry = attachThreadsToProjects(deps, [personal])[0];
  if (!personalEntry) {
    throw new ApiError(
      500,
      "internal_error",
      "Personal project response was not built",
    );
  }

  const directorDisabled =
    getInstalledPlugin(deps.db, DIRECTOR_PLUGIN_ID)?.enabled === false;
  const mentionableHiddenThreads = directorDisabled
    ? []
    : toThreadListEntryResponses(deps, {
        threads: listThreadsWithPendingInteractionState(deps.db, {
          archived: false,
          hasParent: false,
          includeHidden: true,
          originPluginId: DIRECTOR_PLUGIN_ID,
        }).filter(isMentionableHiddenThread),
      });

  return {
    mentionableHiddenThreads,
    personalProject: personalEntry,
    projects: attachThreadsToProjects(deps, listPublicProjects(deps.db)),
    sections: listThreadSections(deps.db),
  };
}

export function mapProjectReorderResult(
  deps: AppDeps,
  outcome: ReorderProjectResult,
): ProjectResponse[] {
  if (outcome.kind === "reordered" || outcome.kind === "unchanged") {
    return attachSourcesToProjects(deps, outcome.projects);
  }
  if (outcome.kind === "not_found") {
    throw new ApiError(404, "project_not_found", "Project not found");
  }
  if (outcome.kind === "stale_neighbor") {
    throw new ApiError(409, "invalid_request", "Project order changed");
  }
  throw new ApiError(409, "invalid_request", "Project order is invalid");
}

export function assertHostPathMatchesPlatform(
  deps: Pick<AppDeps, "db" | "hub">,
  args: { hostId: string; path: string },
): void {
  const flavor = getHostPathFlavorForHost(deps, args.hostId);
  if (flavor === "windows") {
    if (isWindowsNetworkOrDevicePath(args.path)) {
      throw new ApiError(
        400,
        "invalid_request",
        UNSUPPORTED_WINDOWS_NETWORK_PROJECT_PATH_MESSAGE,
      );
    }
    if (!isAbsoluteHostPath(args.path, flavor)) {
      throw new ApiError(
        400,
        "invalid_request",
        "This machine uses Windows paths. Use an absolute path like C:\\Users\\me\\repo.",
      );
    }
    return;
  }

  if (flavor === "posix" && isWindowsHostPath(args.path)) {
    throw new ApiError(
      400,
      "invalid_request",
      "This machine uses POSIX paths. Use an absolute path like /home/me/repo.",
    );
  }
}

/** True when the old path disappeared and the new path exists (folder rename). */
export async function detectRenamedHostFolder(
  deps: AppDeps,
  hostId: string,
  oldPath: string,
  newPath: string,
): Promise<boolean> {
  try {
    const response = await callHostRetryableOnlineRpc(deps, {
      command: { paths: [oldPath, newPath], type: "host.paths_exist" },
      hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    return (
      response.existence[oldPath] === false &&
      response.existence[newPath] === true
    );
  } catch (error) {
    deps.logger.warn(
      { err: error, hostId, path: newPath },
      "Unable to check the project's folders; its threads keep the old one",
    );
    return false;
  }
}
