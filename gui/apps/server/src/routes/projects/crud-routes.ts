import {
  findOrCreateProjectByLocalPathSource,
  getProjectExecutionDefaults,
  getPublicProjectByLocalPathSource,
  listProjectSourcesByProjectIds,
  listPublicProjects,
  reorderProject,
  setMcpScope,
  setProjectGitRemoteUrlIfMissing,
  setProjectHidden,
  updateProject,
} from "@cloudroom/db";
import {
  PROMPT_HISTORY_ENTRY_LIMIT,
  stripGitUrlCredentials,
} from "@cloudroom/domain";
import { listLocalMcpServers } from "@cloudroom/process-utils";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import { getCallerMachineHostId } from "../../machine-access-guard.js";
import { cloudroom } from "../../services/cloudroom/commands.js";
import {
  cloudRepository,
  localProjectPath,
  projectRemote,
  remoteKey,
} from "../../services/cloudroom/project-copy.js";
import {
  deleteProjectFromCloud,
  syncProjectToCloud,
} from "../../services/cloudroom/project-sync.js";
import { stopSharingDeleted } from "../../services/cloudroom/shares.js";
import { assertUsableHostId } from "../../services/hosts/primary-host.js";
import {
  requireNonDestroyedHostWithStatus,
  requireProject,
  requirePublicProject,
  requirePublicStandardProject,
} from "../../services/lib/entity-lookup.js";
import { parseBoundedPositiveOptionalInteger } from "../../services/lib/validation.js";
import {
  beginProjectDeletion,
  requestProjectDeletionAdvance,
} from "../../services/projects/project-deletion.js";
import { fillProjectGitRemote } from "../../services/projects/project-source-setup.js";
import { listProjectPromptHistory } from "../../services/prompt-history.js";
import type { AppDeps } from "../../types.js";
import {
  assembleSidebarBootstrap,
  assertHostPathMatchesPlatform,
  attachSourcesToProjects,
  attachThreadsToProjects,
  loadDiscoverableProjects,
  loadProjectResponses,
  mapProjectReorderResult,
  parseProjectIncludeOptions,
} from "./responses.js";

async function reconcileProjectRemoteUrl(
  deps: AppDeps,
  project: { id: string; gitRemoteUrl: string | null },
  requestedUrl: string,
): Promise<void> {
  const normalized = cloudRepository(stripGitUrlCredentials(requestedUrl));
  if (!normalized || !cloudRepository(normalized)) {
    throw new ApiError(
      400,
      "invalid_request",
      "Use a GitHub or GitLab.com repository URL, like https://github.com/owner/repo.",
    );
  }
  let savedUrl =
    project.gitRemoteUrl ??
    setProjectGitRemoteUrlIfMissing(deps.db, deps.hub, project.id, normalized)
      ?.gitRemoteUrl ??
    null;
  const matches = (url: string | null) =>
    url !== null &&
    remoteKey(cloudRepository(stripGitUrlCredentials(url))) === remoteKey(normalized);
  const moving = project.gitRemoteUrl !== null && !matches(savedUrl);
  if (moving) {
    const path = localProjectPath(deps, project.id);
    await projectRemote(deps, project, path, normalized);
    savedUrl = requirePublicStandardProject(deps.db, project.id).gitRemoteUrl;
  }
  if (!matches(savedUrl)) {
    throw new ApiError(
      409,
      "invalid_request",
      "This project already has a different Git remote. To change it, change the origin of its folder.",
    );
  }
  // Warm-up tells Cloud to move the template and loops while the move is still in memory.
  if (moving) void cloudroom(deps).warmSandbox(project.id).catch(() => {});
}

export function registerProjectCrudRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
): void {
  const endpoints = publicApiRoutes.projects;

  router.get(endpoints.list, (context, query) => {
    if (query.hidden === "true") {
      return context.json(
        attachSourcesToProjects(deps, listPublicProjects(deps.db, "hidden")),
      );
    }

    const includes = parseProjectIncludeOptions(query);
    const rows = loadDiscoverableProjects(
      deps,
      query.includePersonal === "true",
    );
    if (includes.has("threads")) {
      return context.json(
        attachThreadsToProjects(
          deps,
          rows,
          getCallerMachineHostId(deps, context),
        ),
      );
    }
    return context.json(attachSourcesToProjects(deps, rows));
  });

  router.get(endpoints.sidebarBootstrap, (context) =>
    context.json(assembleSidebarBootstrap(deps)),
  );

  router.post(endpoints.create, async (context, payload) => {
    const { source } = payload;
    if (source.type === "local_path") {
      requireNonDestroyedHostWithStatus(deps, source.hostId);
      assertUsableHostId(deps, { hostId: source.hostId });
      assertHostPathMatchesPlatform(deps, source);
    }

    const existing = getPublicProjectByLocalPathSource(deps.db, source);
    if (existing) {
      setProjectHidden(deps.db, deps.hub, existing.id, false);
      syncProjectToCloud(deps, existing.id);
      return context.json(loadProjectResponses(deps, existing.id)[0], 201);
    }

    const { project } = findOrCreateProjectByLocalPathSource(
      deps.db,
      deps.hub,
      { name: payload.name, source },
    );
    await fillProjectGitRemote(deps, project, source);
    syncProjectToCloud(deps, project.id);
    return context.json(loadProjectResponses(deps, project.id)[0], 201);
  });

  router.get(endpoints.get, (context) => {
    const project = requirePublicProject(deps.db, context.req.param("id"));
    return context.json(attachSourcesToProjects(deps, [project])[0]);
  });

  router.get(endpoints.defaultExecutionOptions, (context) => {
    const projectId = context.req.param("id");
    requirePublicProject(deps.db, projectId);
    return context.json(getProjectExecutionDefaults(deps.db, { projectId }));
  });

  router.get(endpoints.mcpServers, (context) => {
    const projectId = context.req.param("id");
    requirePublicProject(deps.db, projectId);
    const sources = listProjectSourcesByProjectIds(deps.db, [projectId]);
    return context.json({
      servers: listLocalMcpServers({ dirs: sources.map(({ path }) => path) }),
    });
  });

  router.get(endpoints.promptHistory, (context, query) => {
    const projectId = context.req.param("id");
    requirePublicProject(deps.db, projectId);
    const limit = parseBoundedPositiveOptionalInteger({
      defaultValue: PROMPT_HISTORY_ENTRY_LIMIT,
      max: PROMPT_HISTORY_ENTRY_LIMIT,
      name: "limit",
      value: query.limit,
    });
    return context.json(listProjectPromptHistory(deps, { limit, projectId }));
  });

  router.patch(endpoints.update, async (context, payload) => {
    const projectId = context.req.param("id");
    const project = requirePublicStandardProject(deps.db, projectId);

    // Only fills a missing remote; saved remotes track folder origin (#2548, #4657).
    if (payload.gitRemoteUrl !== undefined) {
      await reconcileProjectRemoteUrl(deps, project, payload.gitRemoteUrl);
    }
    if (payload.hidden !== undefined) {
      setProjectHidden(deps.db, deps.hub, projectId, payload.hidden);
    }
    if (payload.mcpConfig !== undefined) {
      setMcpScope(deps.db, projectId, payload.mcpConfig);
    }
    if (payload.name !== undefined || payload.mcpConfig !== undefined) {
      updateProject(deps.db, deps.hub, projectId, { name: payload.name });
    }

    if (payload.hidden === true) {
      deleteProjectFromCloud(deps, projectId);
    } else {
      syncProjectToCloud(deps, projectId);
    }
    return context.json(loadProjectResponses(deps, projectId)[0]);
  });

  router.patch(endpoints.reorder, async (context, payload) => {
    const projectId = context.req.param("id");
    requirePublicStandardProject(deps.db, projectId);
    const outcome = reorderProject({
      db: deps.db,
      nextProjectId: payload.nextProjectId,
      notifier: deps.hub,
      previousProjectId: payload.previousProjectId,
      projectId,
    });
    return context.json(mapProjectReorderResult(deps, outcome));
  });

  router.del(endpoints.delete, async (context) => {
    const projectId = context.req.param("id");
    const project = requireProject(deps.db, projectId);
    if (project.kind === "personal") {
      throw new ApiError(
        409,
        "invalid_request",
        "The personal project cannot be deleted",
      );
    }
    beginProjectDeletion(deps, { projectId });
    deleteProjectFromCloud(deps, projectId);
    void stopSharingDeleted(deps);
    requestProjectDeletionAdvance(deps, { projectId });
    return context.json({ ok: true });
  });
}
