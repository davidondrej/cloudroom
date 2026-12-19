import path from "node:path";
import { toRecord } from "@cloudroom/core-ui";
import {
  DIRECTOR_PLUGIN_ID,
  isMentionableHiddenThread,
  PROMPT_FILE_ATTACHMENT_LIMIT_BYTES,
} from "@cloudroom/domain";
import {
  countProjectSources,
  findOrCreateProjectByLocalPathSource,
  getInstalledPlugin,
  getPersonalProject,
  getProject,
  getProjectExecutionDefaults,
  getPublicProjectByLocalPathSource,
  deleteProjectSource,
  getProjectSourceByHost,
  getProjectSourceForProject,
  getThread,
  listProjectExecutionDefaultsByProjectIds,
  listPublicProjects,
  listProjectSourcesByProjectIds,
  listThreadSections,
  listThreadsWithPendingInteractionState,
  listThreadsWithPendingInteractionStateForProjects,
  moveCheckoutEnvironments,
  reorderProject,
  updateProject,
  updateProjectSource,
  setProjectGitRemoteUrlIfMissing,
  setProjectHidden,
  type ReorderProjectResult,
} from "@cloudroom/db";
import {
  CLOUDROOM_COMMANDS,
  projectListIncludeOptionSchema,
  publicApiRoutes,
  typedRoutes,
  type ProjectListIncludeOption,
  type ProjectBranchesQuery,
  type ProjectListQuery,
  type ProjectResponse,
  type ProjectWithThreadsResponse,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import type { Hono } from "hono";
import type { AppDeps } from "../types.js";
import { COMMAND_TIMEOUT_MS } from "../constants.js";
import { ApiError } from "../errors.js";
import {
  copyProjectAttachments,
  readAttachment,
  storeAttachment,
} from "../services/projects/attachments.js";
import {
  requireNonDestroyedHostWithStatus,
  requireProject,
  requirePublicProject,
  requirePublicStandardProject,
} from "../services/lib/entity-lookup.js";
import {
  areHostPathsEqual,
  isAbsoluteHostPath,
  isWindowsHostPath,
  isWindowsNetworkOrDevicePath,
  PROMPT_HISTORY_ENTRY_LIMIT,
  stripGitUrlCredentials,
  UNSUPPORTED_WINDOWS_NETWORK_PROJECT_PATH_MESSAGE,
} from "@cloudroom/domain";
import { getHostPathFlavorForHost } from "../services/lib/host-path.js";
import { toThreadListEntryResponses } from "../services/threads/thread-runtime-display.js";
import { callHostRetryableOnlineRpc } from "../services/hosts/online-rpc.js";
import {
  cloneProjectSourceOnHost,
  fillProjectGitRemote,
  inspectProjectGitRemoteBestEffort,
  registerProjectSourceOnHost,
  projectSourceHostConflict,
} from "../services/projects/project-source-setup.js";
import {
  deleteProjectSkill,
  listProjectSkillFiles,
  listProjectSkills,
  readProjectSkill,
  writeProjectSkill,
} from "../services/skills/skill-listing.js";
import {
  createDaemonFileContentResponse,
  setUntrustedFileHeaders,
  serveDaemonFileContent,
  requestMatchesEntityTag,
} from "../services/hosts/daemon-file-response.js";
import { parseBoundedPositiveOptionalInteger } from "../services/lib/validation.js";
import {
  buildCommandListResponse,
  providerHasCommandSurface,
} from "../services/threads/provider-command-typeahead.js";
import {
  beginProjectDeletion,
  requestProjectDeletionAdvance,
} from "../services/projects/project-deletion.js";
import { cloudRepository, projectRemote, remoteKey } from "../services/cloudroom/project-copy.js";
import { deleteProjectFromCloud, syncProjectToCloud } from "../services/cloudroom/project-sync.js";
import { stopSharingDeleted } from "../services/cloudroom/shares.js";
import { cloudroom, isCloudThread } from "../services/cloudroom/commands.js";
import { resolveDefaultWorktreeBaseBranch } from "../services/projects/worktree-base-branch.js";
import {
  listCommandUsage,
  listProjectPromptHistory,
} from "../services/prompt-history.js";
import { parsePathKindInclusion } from "./path-list-inclusion.js";
import {
  DEFAULT_PATH_LIST_EXCLUDE_NAMES,
  WORKSPACE_PATH_LIST_INCLUDE_HIDDEN,
} from "./path-list-policy.js";
import {
  normalizeBranchQuery,
  parseBranchListLimit,
} from "./branch-list-query.js";
import { parseFileListLimit } from "./file-list-query.js";
import { parseSafeRelativeRoutePath } from "./relative-route-path.js";
import {
  getCommandCatalogRevision,
  invalidateCommandCatalog,
  resolveSkillCatalog,
} from "../services/skills/skill-catalog.js";
import {
  listSandboxSkills,
  resolveWorkspaceProjectSkills,
} from "../services/skills/workspace-skills.js";
import { resolveSharedSkills } from "../services/skills/shared-skills.js";
import {
  providerHasNativeRootSurface,
  scanProviderNativeRoots,
} from "../services/providers/native-roots.js";
import { assertUsableHostId } from "../services/hosts/primary-host.js";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "../services/environments/environment-provider-ids.js";
import {
  resolveProjectCommandWorkspace,
  resolveProjectWorkspaceTarget,
} from "../services/projects/project-workspace.js";
import { findProjectLogo } from "../services/projects/project-logo.js";
import { getCallerMachineHostId } from "../machine-access-guard.js";

type ProjectResponseProjectFields = Omit<ProjectResponse, "sources">;
const ATTACHMENT_CONTENT_CACHE_CONTROL = "private, immutable, max-age=31536000";
/** Room for the multipart boundary and part headers around an upload's file. */
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

/** The old folder is gone and the new one exists: a rename, not another checkout. */
async function hostFolderMoved(
  deps: AppDeps,
  hostId: string,
  fromPath: string,
  toPath: string,
): Promise<boolean> {
  try {
    const { existence } = await callHostRetryableOnlineRpc(deps, {
      hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
      command: { type: "host.paths_exist", paths: [fromPath, toPath] },
    });
    return existence[fromPath] === false && existence[toPath] === true;
  } catch (error) {
    deps.logger.warn(
      { err: error, hostId, path: toPath },
      "Unable to check the project's folders; its threads keep the old one",
    );
    return false;
  }
}

function toProjectResponseProjectFields(
  project: ProjectResponseProjectFields,
): ProjectResponseProjectFields {
  return {
    id: project.id,
    kind: project.kind,
    name: project.name,
    // Rows saved before #2190 can hold a remote's username or token.
    gitRemoteUrl:
      project.gitRemoteUrl && stripGitUrlCredentials(project.gitRemoteUrl),
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  };
}

function buildProjectResponsesFromRows(
  deps: AppDeps,
  projects: ProjectResponseProjectFields[],
): ProjectResponse[] {
  if (projects.length === 0) {
    return [];
  }
  const sourcesByProjectId = new Map<string, ProjectResponse["sources"]>();
  for (const source of listProjectSourcesByProjectIds(
    deps.db,
    projects.map((project) => project.id),
  )) {
    const projectSources = sourcesByProjectId.get(source.projectId);
    if (projectSources) {
      projectSources.push(source);
      continue;
    }
    sourcesByProjectId.set(source.projectId, [source]);
  }

  return projects.map((project) => ({
    ...toProjectResponseProjectFields(project),
    sources: sourcesByProjectId.get(project.id) ?? [],
  }));
}

function buildProjectResponses(
  deps: AppDeps,
  projectId?: string,
): ProjectResponse[] {
  const projects = projectId
    ? [requirePublicStandardProject(deps.db, projectId)]
    : listPublicProjects(deps.db);
  return buildProjectResponsesFromRows(deps, projects);
}

interface ProjectListOptions {
  includePersonal: boolean;
}

function listDiscoverableProjects(
  deps: AppDeps,
  options: ProjectListOptions,
): ProjectResponseProjectFields[] {
  const projects = listPublicProjects(deps.db);
  if (!options.includePersonal) {
    return projects;
  }
  const personalProject = getPersonalProject(deps.db);
  if (!personalProject) {
    throw new ApiError(
      500,
      "internal_error",
      "Personal project is not initialized",
    );
  }
  return [personalProject, ...projects];
}

function toProjectOrderResponse(
  deps: AppDeps,
  result: ReorderProjectResult,
): ProjectResponse[] {
  switch (result.kind) {
    case "reordered":
    case "unchanged":
      return buildProjectResponsesFromRows(deps, result.projects);
    case "not_found":
      throw new ApiError(404, "project_not_found", "Project not found");
    case "stale_neighbor":
      throw new ApiError(409, "invalid_request", "Project order changed");
    case "invalid_neighbor_order":
      throw new ApiError(409, "invalid_request", "Project order is invalid");
  }
}

function parseProjectListIncludes(
  query: ProjectListQuery,
): Set<ProjectListIncludeOption> {
  const includes = new Set<ProjectListIncludeOption>();
  if (!query.include) {
    return includes;
  }
  for (const value of query.include.split(",")) {
    includes.add(projectListIncludeOptionSchema.parse(value));
  }
  return includes;
}

function buildProjectsWithThreadsResponse(
  deps: AppDeps,
  options: ProjectListOptions,
  machineHostId: string | null = null,
): ProjectWithThreadsResponse[] {
  return buildProjectsWithThreadsResponseFromRows(
    deps,
    listDiscoverableProjects(deps, options),
    machineHostId,
  );
}

function buildProjectsWithThreadsResponseFromRows(
  deps: AppDeps,
  projectRows: ProjectResponseProjectFields[],
  machineHostId: string | null = null,
): ProjectWithThreadsResponse[] {
  const projects = buildProjectResponsesFromRows(deps, projectRows);
  const projectIds = projects.map((project) => project.id);
  const threadRows = listThreadsWithPendingInteractionStateForProjects(
    deps.db,
    {
      archived: false,
      projectIds,
      ...(machineHostId !== null
        ? {
            hostId: machineHostId,
            excludeCloud: true,
            excludeOriginPluginId: DIRECTOR_PLUGIN_ID,
          }
        : {}),
    },
  );
  const threadResponses = toThreadListEntryResponses(deps, {
    threads: threadRows,
  });
  const threadsByProjectId = new Map<
    string,
    ProjectWithThreadsResponse["threads"]
  >();
  for (const thread of threadResponses) {
    const projectThreads = threadsByProjectId.get(thread.projectId);
    if (projectThreads) {
      projectThreads.push(thread);
      continue;
    }
    threadsByProjectId.set(thread.projectId, [thread]);
  }
  const defaultsByProjectId = listProjectExecutionDefaultsByProjectIds(
    deps.db,
    { projectIds },
  );

  return projects.map((project) => ({
    ...project,
    threads: threadsByProjectId.get(project.id) ?? [],
    defaultExecutionOptions: defaultsByProjectId.get(project.id) ?? null,
  }));
}

function buildSidebarBootstrapResponse(deps: AppDeps) {
  const personalProject = getPersonalProject(deps.db);
  if (!personalProject) {
    throw new ApiError(
      500,
      "internal_error",
      "Personal project is not initialized",
    );
  }
  const personalProjectResponse = buildProjectsWithThreadsResponseFromRows(
    deps,
    [personalProject],
  )[0];
  if (!personalProjectResponse) {
    throw new ApiError(
      500,
      "internal_error",
      "Personal project response was not built",
    );
  }
  const mentionableHiddenThreads =
    getInstalledPlugin(deps.db, DIRECTOR_PLUGIN_ID)?.enabled === false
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
    sections: listThreadSections(deps.db),
    projects: buildProjectsWithThreadsResponseFromRows(
      deps,
      listPublicProjects(deps.db),
    ),
    personalProject: personalProjectResponse,
    mentionableHiddenThreads,
  };
}

interface RequireProjectSourceArgs {
  projectId: string;
  sourceId: string;
}

function requireProjectSource(
  deps: Pick<AppDeps, "db">,
  args: RequireProjectSourceArgs,
) {
  const source = getProjectSourceForProject(deps.db, args);
  if (!source) {
    throw new ApiError(404, "invalid_request", "Project source not found");
  }
  return source;
}

function assertPathMatchesHostPlatform(
  deps: Pick<AppDeps, "db" | "hub">,
  args: { hostId: string; path: string },
): void {
  const flavor = getHostPathFlavorForHost(deps, args.hostId);
  if (flavor === "windows" && isWindowsNetworkOrDevicePath(args.path)) {
    throw new ApiError(
      400,
      "invalid_request",
      UNSUPPORTED_WINDOWS_NETWORK_PROJECT_PATH_MESSAGE,
    );
  }
  if (flavor === "windows" && !isAbsoluteHostPath(args.path, flavor)) {
    throw new ApiError(
      400,
      "invalid_request",
      "This machine uses Windows paths. Use an absolute path like C:\\Users\\me\\repo.",
    );
  }
  if (flavor === "posix" && isWindowsHostPath(args.path)) {
    throw new ApiError(
      400,
      "invalid_request",
      "This machine uses POSIX paths. Use an absolute path like /home/me/repo.",
    );
  }
}

export function registerProjectRoutes(app: Hono, deps: AppDeps): void {
  const { get, post, patch, del } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (msg) => new ApiError(400, "invalid_request", msg),
  });
  const routes = publicApiRoutes.projects;

  get(routes.list, (context, query) => {
    if (query.hidden === "true") {
      return context.json(
        buildProjectResponsesFromRows(
          deps,
          listPublicProjects(deps.db, "hidden"),
        ),
      );
    }
    const includes = parseProjectListIncludes(query);
    const options: ProjectListOptions = {
      includePersonal: query.includePersonal === "true",
    };
    if (includes.has("threads")) {
      const machineHostId = getCallerMachineHostId(deps, context);
      return context.json(
        buildProjectsWithThreadsResponse(deps, options, machineHostId),
      );
    }
    return context.json(
      buildProjectResponsesFromRows(
        deps,
        listDiscoverableProjects(deps, options),
      ),
    );
  });

  get(routes.sidebarBootstrap, (context) =>
    context.json(buildSidebarBootstrapResponse(deps)),
  );

  post(routes.create, async (context, payload) => {
    const { source } = payload;
    if (source.type === "local_path") {
      requireNonDestroyedHostWithStatus(deps, source.hostId);
      assertUsableHostId(deps, { hostId: source.hostId });
      assertPathMatchesHostPlatform(deps, source);
    }
    const existingProject = getPublicProjectByLocalPathSource(deps.db, source);
    if (existingProject) {
      setProjectHidden(deps.db, deps.hub, existingProject.id, false);
      syncProjectToCloud(deps, existingProject.id);
      return context.json(
        buildProjectResponses(deps, existingProject.id)[0],
        201,
      );
    }
    const { project } = findOrCreateProjectByLocalPathSource(
      deps.db,
      deps.hub,
      {
        name: payload.name,
        source,
      },
    );
    await fillProjectGitRemote(deps, project, source);
    syncProjectToCloud(deps, project.id);
    return context.json(buildProjectResponses(deps, project.id)[0], 201);
  });

  get(routes.get, (context) =>
    context.json(
      buildProjectResponsesFromRows(deps, [
        requirePublicProject(deps.db, context.req.param("id")),
      ])[0],
    ),
  );

  get(routes.defaultExecutionOptions, (context) => {
    const projectId = context.req.param("id");
    requirePublicProject(deps.db, projectId);
    return context.json(getProjectExecutionDefaults(deps.db, { projectId }));
  });

  get(routes.promptHistory, (context, query) => {
    const projectId = context.req.param("id");
    requirePublicProject(deps.db, projectId);
    const limit = parseBoundedPositiveOptionalInteger({
      defaultValue: PROMPT_HISTORY_ENTRY_LIMIT,
      max: PROMPT_HISTORY_ENTRY_LIMIT,
      name: "limit",
      value: query.limit,
    });

    return context.json(
      listProjectPromptHistory(deps, {
        projectId,
        limit,
      }),
    );
  });

  patch(routes.update, async (context, payload) => {
    const projectId = context.req.param("id");
    const project = requirePublicStandardProject(deps.db, projectId);
    // Only fills a missing remote: a saved one follows the folder's origin (#2548, #4657).
    if (payload.gitRemoteUrl !== undefined) {
      // Only what Cloud can clone, in the form it clones: never a path, an option or another transport.
      const remote = cloudRepository(stripGitUrlCredentials(payload.gitRemoteUrl));
      // The saved form must parse too: a long GitLab SCP remote grows past the parser's limit once normalized.
      if (!remote || !cloudRepository(remote)) {
        throw new ApiError(400, "invalid_request", "Use a GitHub or GitLab.com repository URL, like https://github.com/owner/repo.");
      }
      const saved = project.gitRemoteUrl ?? setProjectGitRemoteUrlIfMissing(deps.db, deps.hub, projectId, remote)?.gitRemoteUrl ?? null;
      // Same repo only when the saved remote parses too; remoteKey then only folds case and `.git`.
      const savedRepository = saved === null ? null : cloudRepository(stripGitUrlCredentials(saved));
      if (savedRepository === null || remoteKey(savedRepository) !== remoteKey(remote)) {
        throw new ApiError(409, "invalid_request", "This project already has a different Git remote. To change it, change the origin of its folder.");
      }
    }
    if (payload.hidden !== undefined) {
      setProjectHidden(deps.db, deps.hub, projectId, payload.hidden);
    }
    if (payload.name !== undefined) {
      updateProject(deps.db, deps.hub, projectId, { name: payload.name });
    }
    if (payload.hidden === true) deleteProjectFromCloud(deps, projectId);
    else syncProjectToCloud(deps, projectId);
    return context.json(buildProjectResponses(deps, projectId)[0]);
  });

  patch(routes.reorder, async (context, payload) => {
    const projectId = context.req.param("id");
    requirePublicStandardProject(deps.db, projectId);
    return context.json(
      toProjectOrderResponse(
        deps,
        reorderProject({
          db: deps.db,
          notifier: deps.hub,
          projectId,
          previousProjectId: payload.previousProjectId,
          nextProjectId: payload.nextProjectId,
        }),
      ),
    );
  });

  del(routes.delete, async (context) => {
    const id = context.req.param("id");
    const project = requireProject(deps.db, id);
    if (project.kind === "personal") {
      throw new ApiError(
        409,
        "invalid_request",
        "The personal project cannot be deleted",
      );
    }
    beginProjectDeletion(deps, { projectId: id });
    deleteProjectFromCloud(deps, id);
    void stopSharingDeleted(deps);
    requestProjectDeletionAdvance(deps, { projectId: id });
    return context.json({ ok: true });
  });

  post(routes.createSource, async (context, payload) => {
    const projectId = context.req.param("id");
    const project = requirePublicStandardProject(deps.db, projectId);
    requireNonDestroyedHostWithStatus(deps, payload.hostId);
    assertUsableHostId(deps, { hostId: payload.hostId });
    if (getProjectSourceByHost(deps.db, projectId, payload.hostId)) {
      throw projectSourceHostConflict();
    }
    const requestedPath =
      payload.type === "clone" ? payload.targetPath : payload.path;
    if (requestedPath !== undefined) {
      assertPathMatchesHostPlatform(deps, {
        hostId: payload.hostId,
        path: requestedPath,
      });
    }
    const source =
      payload.type === "clone"
        ? await cloneProjectSourceOnHost(deps, {
            projectId,
            projectName: project.name,
            hostId: payload.hostId,
            remoteUrl: payload.remoteUrl ?? project.gitRemoteUrl,
            ...(payload.targetPath !== undefined
              ? { targetPath: payload.targetPath }
              : {}),
          })
        : registerProjectSourceOnHost(deps, {
            projectId,
            hostId: payload.hostId,
            path: payload.path,
            gitRemoteUrl: await inspectProjectGitRemoteBestEffort(
              deps,
              payload,
            ),
          });
    syncProjectToCloud(deps, projectId);
    return context.json(source, 201);
  });

  patch(routes.updateSource, async (context, payload) => {
    const projectId = context.req.param("id");
    const project = requirePublicStandardProject(deps.db, projectId);
    const existing = requireProjectSource(deps, {
      projectId,
      sourceId: context.req.param("sourceId"),
    });
    if (existing.type === "local_path") {
      assertUsableHostId(deps, { hostId: existing.hostId });
      if (payload.path) {
        assertPathMatchesHostPlatform(deps, {
          hostId: existing.hostId,
          path: payload.path,
        });
      }
    }
    if (payload.type !== existing.type) {
      throw new ApiError(
        400,
        "invalid_request",
        `Source type mismatch: source is ${existing.type} but request specifies ${payload.type}`,
      );
    }
    // The folder was renamed: its existing threads follow it (#1842).
    if (
      payload.path &&
      !areHostPathsEqual(existing.path, payload.path) &&
      (await hostFolderMoved(
        deps,
        existing.hostId,
        existing.path,
        payload.path,
      )) &&
      moveCheckoutEnvironments(deps.db, deps.hub, {
        checkoutProviderId: DEFAULT_ENVIRONMENT_PROVIDER_ID.projectCheckout,
        fromPath: existing.path,
        hostId: existing.hostId,
        projectId,
        toPath: payload.path,
      }) === "busy"
    ) {
      throw new ApiError(
        409,
        "invalid_request",
        "A thread in this project's folder is running or has background work. Wait for it to finish, then change the folder again.",
      );
    }
    const source = updateProjectSource(
      deps.db,
      deps.hub,
      context.req.param("sourceId"),
      {
        ...(payload.path ? { path: payload.path } : {}),
        ...(payload.isDefault ? { isDefault: payload.isDefault } : {}),
      },
    );
    if (!source) {
      throw new ApiError(404, "invalid_request", "Project source not found");
    }
    if (source.type === "local_path") {
      await fillProjectGitRemote(deps, project, source);
      // This computer's folder decides the project's repo, so a changed origin is saved now, not at the next Cloud start (#2548).
      const saved = getProject(deps.db, projectId);
      if (saved?.gitRemoteUrl) await projectRemote(deps, saved, source.path).catch(() => null);
    }
    syncProjectToCloud(deps, projectId);
    return context.json(source);
  });

  del(routes.deleteSource, (context) => {
    const projectId = context.req.param("id");
    const project = requireProject(deps.db, projectId);
    if (project.kind !== "standard") {
      throw new ApiError(404, "project_not_found", "Project not found");
    }
    requireProjectSource(deps, {
      projectId,
      sourceId: context.req.param("sourceId"),
    });
    const sourceCount = countProjectSources(deps.db, { projectId });
    if (sourceCount <= 1 && project.deletedAt === null) {
      throw new ApiError(
        409,
        "invalid_request",
        "Cannot delete the last source of a project",
      );
    }
    const deleted = deleteProjectSource(
      deps.db,
      deps.hub,
      context.req.param("sourceId"),
    );
    if (!deleted) {
      throw new ApiError(404, "invalid_request", "Project source not found");
    }
    return context.json({ ok: true });
  });

  get(routes.files, async (context, query) => {
    const projectId = context.req.param("id");
    requirePublicProject(deps.db, projectId);

    const limit = parseFileListLimit(query.limit);

    const target = resolveProjectWorkspaceTarget(deps, {
      projectId,
      environmentId: query.environmentId,
      hostId: query.hostId,
    });
    const result = await callHostRetryableOnlineRpc(deps, {
      hostId: target.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
      command: {
        type: "host.list_files",
        path: target.path,
        ...(query.query ? { query: query.query } : {}),
        limit,
        includeHidden: WORKSPACE_PATH_LIST_INCLUDE_HIDDEN,
        respectGitIgnore: true,
        excludeNames: [...DEFAULT_PATH_LIST_EXCLUDE_NAMES],
      },
    });
    return context.json({ files: result.files, truncated: result.truncated });
  });

  get(routes.fileContent, async (context, query) => {
    const projectId = context.req.param("id");
    requirePublicProject(deps.db, projectId);
    const target = resolveProjectWorkspaceTarget(deps, {
      projectId,
      environmentId: query.environmentId,
      hostId: query.hostId,
    });
    const filePath = parseSafeRelativeRoutePath(query.path);

    return serveDaemonFileContent(
      deps,
      {
        hostId: target.hostId,
        ifNoneMatch: context.req.header("if-none-match"),
        path: path.join(target.path, filePath.relativePath),
        rootPath: target.path,
      },
      (result) =>
        createDaemonFileContentResponse(result, {
          headers: {
            "x-room-content-encoding": result.contentEncoding,
            "x-bb-content-encoding": result.contentEncoding,
          },
          ifNoneMatch: context.req.header("if-none-match"),
        }),
      {
        directLocal: {
          ifRange: context.req.header("if-range"),
          includeContentEncodingHeader: true,
          range: context.req.header("range"),
        },
      },
    );
  });

  get(routes.logo, async (context) => {
    const projectId = context.req.param("id");
    requirePublicProject(deps.db, projectId);
    const logo = await findProjectLogo(deps, projectId);
    if (logo === null) {
      throw new ApiError(404, "not_found", "Project has no logo", false);
    }
    return serveDaemonFileContent(
      deps,
      { ...logo, ifNoneMatch: context.req.header("if-none-match") },
      (result) =>
        createDaemonFileContentResponse(result, {
          ifNoneMatch: context.req.header("if-none-match"),
        }),
      { directLocal: { headers: { "cache-control": "private, max-age=300" } } },
    );
  });

  get(routes.paths, async (context, query) => {
    const projectId = context.req.param("id");
    requirePublicProject(deps.db, projectId);

    const limit = parseFileListLimit(query.limit);

    const target = resolveProjectWorkspaceTarget(deps, {
      projectId,
      environmentId: query.environmentId,
      hostId: query.hostId,
    });
    const inclusion = parsePathKindInclusion({
      includeFiles: query.includeFiles,
      includeDirectories: query.includeDirectories,
    });
    const result = await callHostRetryableOnlineRpc(deps, {
      hostId: target.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
      command: {
        type: "host.list_paths",
        path: target.path,
        ...(query.query ? { query: query.query } : {}),
        limit,
        includeFiles: inclusion.includeFiles,
        includeDirectories: inclusion.includeDirectories,
        includeHidden: WORKSPACE_PATH_LIST_INCLUDE_HIDDEN,
        respectGitIgnore: true,
        excludeNames: [...DEFAULT_PATH_LIST_EXCLUDE_NAMES],
      },
    });
    return context.json({ paths: result.paths, truncated: result.truncated });
  });

  const COMMAND_CATALOG_CACHE_TTL_MS = 20_000;
  const COMMAND_CATALOG_CACHE_MAX_ENTRIES = 32;
  type DiscoveredCommandCatalog = {
    commands: Parameters<typeof buildCommandListResponse>[0]["commands"];
    skillCatalog: ReturnType<typeof resolveSkillCatalog>;
  };
  const commandCatalogCache = new Map<
    string,
    { expiresAt: number; promise: Promise<DiscoveredCommandCatalog> }
  >();
  let cachedCatalogRevision = getCommandCatalogRevision();

  get(routes.commands, async (context, query) => {
    const projectId = context.req.param("id");
    requirePublicProject(deps.db, projectId);

    const registration = deps.providerRegistry.get(query.provider);
    if (registration === null || !providerHasCommandSurface(registration)) {
      return context.json({ commands: [] });
    }

    const catalogRevision = getCommandCatalogRevision();
    if (catalogRevision !== cachedCatalogRevision) {
      commandCatalogCache.clear();
      cachedCatalogRevision = catalogRevision;
    }

    const workspace = resolveProjectCommandWorkspace(deps, {
      projectId,
      environmentId: query.environmentId,
      hostId: query.hostId,
    });
    const cloudThread =
      query.threadId === undefined || query.environmentId !== undefined
        ? undefined
        : getThread(deps.db, query.threadId);
    // It never fails: a sandbox that can't answer leaves its last list.
    const sandboxSkills =
      cloudThread &&
      isCloudThread(cloudThread) &&
      cloudThread.projectId === projectId
        ? listSandboxSkills({
            threadId: cloudThread.id,
            roots: registration.nativeSkillRoots,
            run: (script) =>
              cloudroom(deps).runInCheckout(cloudThread.id, script),
          })
        : Promise.resolve([]);
    const cacheKey = JSON.stringify([
      projectId,
      query.provider,
      workspace.hostId,
      workspace.cwd ?? "",
      deps.providerRegistry.getRegistrationRevision(),
      catalogRevision,
    ]);
    const now = Date.now();
    const cached = commandCatalogCache.get(cacheKey);
    let catalogPromise: Promise<DiscoveredCommandCatalog>;
    if (cached !== undefined && cached.expiresAt > now) {
      catalogPromise = cached.promise;
    } else {
      const loadCatalog = async (): Promise<DiscoveredCommandCatalog> => {
        const listProviderCommands = async () => {
          if (!providerHasNativeRootSurface(registration)) {
            return { commands: [] };
          }
          return scanProviderNativeRoots(deps, {
            type: "host.list_commands",
            registration,
            hostId: workspace.hostId,
            cwd: workspace.cwd,
          });
        };
        const [result, projectSkillSources, sharedSkills] = await Promise.all([
          listProviderCommands(),
          workspace.cwd === null
            ? Promise.resolve([])
            : resolveWorkspaceProjectSkills(deps, {
                hostId: workspace.hostId,
                workspacePath: workspace.cwd,
              }),
          resolveSharedSkills(deps, {
            hostId: workspace.hostId,
            cwd: workspace.cwd,
          }),
        ]);
        const skillCatalog = resolveSkillCatalog(deps, {
          projectSkillSources,
          sharedSkillSources: sharedSkills.runtimeSources,
          includeTreeHash: false,
        });
        return { commands: result.commands, skillCatalog };
      };
      catalogPromise = loadCatalog();
      const entry = {
        expiresAt: now + COMMAND_CATALOG_CACHE_TTL_MS,
        promise: catalogPromise,
      };
      if (
        commandCatalogCache.size >= COMMAND_CATALOG_CACHE_MAX_ENTRIES &&
        !commandCatalogCache.has(cacheKey)
      ) {
        const oldestKey = commandCatalogCache.keys().next().value;
        if (oldestKey !== undefined) commandCatalogCache.delete(oldestKey);
      }
      commandCatalogCache.set(cacheKey, entry);
      void catalogPromise.then(
        () => {
          if (commandCatalogCache.get(cacheKey) === entry) {
            entry.expiresAt = Date.now() + COMMAND_CATALOG_CACHE_TTL_MS;
          }
        },
        () => {
          if (commandCatalogCache.get(cacheKey) === entry) {
            commandCatalogCache.delete(cacheKey);
          }
        },
      );
    }

    const { commands, skillCatalog } = await catalogPromise;
    return context.json(
      buildCommandListResponse({
        commands,
        sandboxCommands: await sandboxSkills,
        commandUsage: listCommandUsage(deps),
        includeBuiltinCompact: deps.providerRegistry.supportsManualCompaction(
          query.provider,
        ),
        includeBuiltinTeleport: [
          "codex",
          "pi",
          "claude-code",
          "acp-opencode",
        ].includes(query.provider),
        // Claude Code answers `/context` itself; the timeline renders its report as a card.
        includeBuiltinContext: query.provider === "claude-code",
        skillCatalog,
        providerId: query.provider,
        cloudroomCommands: CLOUDROOM_COMMANDS.filter(
          (command) => getInstalledPlugin(deps.db, command.pluginId)?.enabled,
        ),
      }),
    );
  });

  const requireProjectSkillWorkspace = (
    projectId: string,
    environmentId: string | null,
  ) => {
    requirePublicProject(deps.db, projectId);
    return resolveProjectCommandWorkspace(deps, {
      projectId,
      environmentId: environmentId ?? undefined,
    });
  };

  get(routes.skills, async (context, query) => {
    const workspace = requireProjectSkillWorkspace(
      context.req.param("id"),
      query.environmentId,
    );
    const skills = await listProjectSkills(deps, { workspace });
    return context.json({ skills });
  });

  del(routes.deleteSkill, async (context, payload) => {
    const workspace = requireProjectSkillWorkspace(
      context.req.param("id"),
      payload.environmentId,
    );
    const deletedPath = await deleteProjectSkill(deps, {
      skillId: payload.skillId,
      workspace,
    });
    invalidateCommandCatalog();
    commandCatalogCache.clear();
    return context.json({ deletedPath });
  });

  get(routes.skillContent, async (context, query) => {
    const workspace = requireProjectSkillWorkspace(
      context.req.param("id"),
      query.environmentId,
    );
    const content = await readProjectSkill(deps, {
      skillId: query.skillId,
      path: query.path,
      workspace,
    });
    return context.json(content);
  });

  get(routes.skillFiles, async (context, query) => {
    const workspace = requireProjectSkillWorkspace(
      context.req.param("id"),
      query.environmentId,
    );
    return context.json(
      await listProjectSkillFiles(deps, {
        skillId: query.skillId,
        workspace,
      }),
    );
  });

  patch(routes.updateSkill, async (context, payload) => {
    const workspace = requireProjectSkillWorkspace(
      context.req.param("id"),
      payload.environmentId,
    );
    const result = await writeProjectSkill(deps, {
      skillId: payload.skillId,
      content: payload.content,
      revision: payload.revision,
      workspace,
    });
    invalidateCommandCatalog();
    commandCatalogCache.clear();
    return context.json(result);
  });

  const readProjectBranches = async (
    projectId: string,
    query: ProjectBranchesQuery,
    remoteRefresh: "background" | "blocking",
  ) => {
    requirePublicStandardProject(deps.db, projectId);

    const source = resolveProjectWorkspaceTarget(deps, {
      projectId,
      hostId: query.hostId,
    });
    const branchQuery = normalizeBranchQuery(query.query);
    const selectedBranch = normalizeBranchQuery(query.selectedBranch);
    const inspectionPromise = callHostRetryableOnlineRpc(deps, {
      hostId: source.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
      command: {
        type: "host.inspect_git_source",
        path: source.path,
        remoteRefresh,
      },
    });
    const readBranchOptions = () =>
      callHostRetryableOnlineRpc(deps, {
        hostId: source.hostId,
        timeoutMs: COMMAND_TIMEOUT_MS,
        command: {
          type: "host.list_branch_options",
          path: source.path,
          ...(branchQuery ? { query: branchQuery } : {}),
          ...(selectedBranch ? { selectedBranch } : {}),
          limit: parseBranchListLimit(query.limit),
          remoteRefresh: "none",
        },
      });
    const branchOptionsPromise =
      remoteRefresh === "background"
        ? readBranchOptions()
        : inspectionPromise.then(readBranchOptions);
    const [inspection, branchOptions] = await Promise.all([
      inspectionPromise,
      branchOptionsPromise,
    ]);
    const result = { ...inspection, ...branchOptions };
    return {
      ...result,
      defaultWorktreeBaseBranch: resolveDefaultWorktreeBaseBranch(result),
    };
  };

  get(routes.branches, async (context, query) =>
    context.json(
      await readProjectBranches(context.req.param("id"), query, "blocking"),
    ),
  );
  get(routes.branchOptions, async (context, query) =>
    context.json(
      await readProjectBranches(context.req.param("id"), query, "background"),
    ),
  );

  post(routes.uploadAttachment, async (context) => {
    requirePublicProject(deps.db, context.req.param("id"));
    // Refused before reading: reading first held a whole video in memory, only to refuse it (#4015).
    const length = Number(context.req.header("content-length") ?? 0);
    if (
      length >
      PROMPT_FILE_ATTACHMENT_LIMIT_BYTES + MULTIPART_OVERHEAD_BYTES
    ) {
      throw new ApiError(
        413,
        "invalid_request",
        `Attachment exceeds ${PROMPT_FILE_ATTACHMENT_LIMIT_BYTES / (1024 * 1024)}MB limit`,
      );
    }
    const formData = await context.req.formData().catch((error: unknown) => {
      // The sender dropped the connection mid-upload: not a server fault.
      if (toRecord(error)?.code === "ECONNRESET") {
        throw new ApiError(
          400,
          "invalid_request",
          "Attachment upload was interrupted",
        );
      }
      throw error;
    });
    const fields = [...formData.keys()];
    if (fields.length === 0) {
      throw new ApiError(400, "invalid_request", "Attachment file is required");
    }
    if (fields.length !== 1 || fields[0] !== "file") {
      throw new ApiError(
        400,
        "invalid_request",
        'Attachment upload accepts exactly one multipart field named "file"',
      );
    }
    const file = formData.get("file");
    if (!(file instanceof File)) {
      throw new ApiError(400, "invalid_request", "Attachment file is required");
    }
    if (file.name.trim().length === 0) {
      throw new ApiError(
        400,
        "invalid_request",
        "Attachment filename is required",
      );
    }
    return context.json(
      await storeAttachment(deps.config.dataDir, context.req.param("id"), file),
      201,
    );
  });

  post(routes.copyAttachments, async (context, payload) => {
    const targetProjectId = context.req.param("id");
    requirePublicProject(deps.db, targetProjectId);
    requirePublicProject(deps.db, payload.sourceProjectId);
    await copyProjectAttachments(
      deps.config.dataDir,
      payload.sourceProjectId,
      targetProjectId,
      payload.paths,
    );
    return context.json({ ok: true as const });
  });

  get(routes.attachmentContent, async (context, query) => {
    requirePublicProject(deps.db, context.req.param("id"));
    const attachment = await readAttachment(
      deps.config.dataDir,
      context.req.param("id"),
      query.path,
    );
    const headers = setUntrustedFileHeaders(
      new Headers({
        "cache-control": ATTACHMENT_CONTENT_CACHE_CONTROL,
        "content-type": attachment.mimeType ?? "application/octet-stream",
        etag: attachment.etag,
      }),
    );
    if (
      requestMatchesEntityTag(
        context.req.header("if-none-match"),
        attachment.etag,
      )
    ) {
      return new Response(null, { status: 304, headers });
    }
    headers.set("content-length", String(attachment.content.byteLength));
    return new Response(new Uint8Array(attachment.content), {
      status: 200,
      headers,
    });
  });
}
