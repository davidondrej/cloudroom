import {
  countProjectSources,
  deleteProjectSource,
  getProject,
  getProjectSourceByHost,
  getProjectSourceForProject,
  moveCheckoutEnvironments,
  updateProjectSource,
} from "@cloudroom/db";
import { areHostPathsEqual } from "@cloudroom/domain";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import { projectRemote } from "../../services/cloudroom/project-copy.js";
import { syncProjectToCloud } from "../../services/cloudroom/project-sync.js";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "../../services/environments/environment-provider-ids.js";
import { assertUsableHostId } from "../../services/hosts/primary-host.js";
import {
  requireNonDestroyedHostWithStatus,
  requireProject,
  requirePublicStandardProject,
} from "../../services/lib/entity-lookup.js";
import {
  cloneProjectSourceOnHost,
  fillProjectGitRemote,
  inspectProjectGitRemoteBestEffort,
  projectSourceHostConflict,
  registerProjectSourceOnHost,
} from "../../services/projects/project-source-setup.js";
import type { AppDeps } from "../../types.js";
import {
  assertHostPathMatchesPlatform,
  detectRenamedHostFolder,
} from "./responses.js";

function lookupSourceOrThrow(
  deps: Pick<AppDeps, "db">,
  projectId: string,
  sourceId: string,
) {
  const source = getProjectSourceForProject(deps.db, { projectId, sourceId });
  if (!source) {
    throw new ApiError(404, "invalid_request", "Project source not found");
  }
  return source;
}

export function registerProjectSourceRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
): void {
  const endpoints = publicApiRoutes.projects;

  router.post(endpoints.createSource, async (context, payload) => {
    const projectId = context.req.param("id");
    const project = requirePublicStandardProject(deps.db, projectId);
    requireNonDestroyedHostWithStatus(deps, payload.hostId);
    assertUsableHostId(deps, { hostId: payload.hostId });
    if (getProjectSourceByHost(deps.db, projectId, payload.hostId)) {
      throw projectSourceHostConflict();
    }

    const folderPath =
      payload.type === "clone" ? payload.targetPath : payload.path;
    if (folderPath !== undefined) {
      assertHostPathMatchesPlatform(deps, {
        hostId: payload.hostId,
        path: folderPath,
      });
    }

    const created =
      payload.type === "clone"
        ? await cloneProjectSourceOnHost(deps, {
            hostId: payload.hostId,
            projectId,
            projectName: project.name,
            remoteUrl: payload.remoteUrl ?? project.gitRemoteUrl,
            ...(payload.targetPath !== undefined
              ? { targetPath: payload.targetPath }
              : {}),
          })
        : registerProjectSourceOnHost(deps, {
            gitRemoteUrl: await inspectProjectGitRemoteBestEffort(
              deps,
              payload,
            ),
            hostId: payload.hostId,
            path: payload.path,
            projectId,
          });
    syncProjectToCloud(deps, projectId);
    return context.json(created, 201);
  });

  router.patch(endpoints.updateSource, async (context, payload) => {
    const projectId = context.req.param("id");
    const sourceId = context.req.param("sourceId");
    const project = requirePublicStandardProject(deps.db, projectId);
    const existing = lookupSourceOrThrow(deps, projectId, sourceId);

    if (existing.type === "local_path") {
      assertUsableHostId(deps, { hostId: existing.hostId });
      if (payload.path) {
        assertHostPathMatchesPlatform(deps, {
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

    // Move existing checkout environments when the local folder was renamed (#1842).
    const pathChanged =
      Boolean(payload.path) &&
      !areHostPathsEqual(existing.path, payload.path ?? "");
    if (
      pathChanged &&
      payload.path &&
      (await detectRenamedHostFolder(
        deps,
        existing.hostId,
        existing.path,
        payload.path,
      ))
    ) {
      const moved = moveCheckoutEnvironments(deps.db, deps.hub, {
        checkoutProviderId: DEFAULT_ENVIRONMENT_PROVIDER_ID.projectCheckout,
        fromPath: existing.path,
        hostId: existing.hostId,
        projectId,
        toPath: payload.path,
      });
      if (moved === "busy") {
        throw new ApiError(
          409,
          "invalid_request",
          "A thread in this project's folder is running or has background work. Wait for it to finish, then change the folder again.",
        );
      }
    }

    const updated = updateProjectSource(deps.db, deps.hub, sourceId, {
      ...(payload.path ? { path: payload.path } : {}),
      ...(payload.isDefault ? { isDefault: payload.isDefault } : {}),
    });
    if (!updated) {
      throw new ApiError(404, "invalid_request", "Project source not found");
    }
    if (updated.type === "local_path") {
      await fillProjectGitRemote(deps, project, updated);
      // Save changed git origin immediately rather than waiting for next Cloud start (#2548).
      const refreshed = getProject(deps.db, projectId);
      if (refreshed?.gitRemoteUrl) {
        await projectRemote(deps, refreshed, updated.path).catch(() => null);
      }
    }
    syncProjectToCloud(deps, projectId);
    return context.json(updated);
  });

  router.del(endpoints.deleteSource, (context) => {
    const projectId = context.req.param("id");
    const sourceId = context.req.param("sourceId");
    const project = requireProject(deps.db, projectId);
    if (project.kind !== "standard") {
      throw new ApiError(404, "project_not_found", "Project not found");
    }
    lookupSourceOrThrow(deps, projectId, sourceId);

    const remaining = countProjectSources(deps.db, { projectId });
    if (remaining <= 1 && project.deletedAt === null) {
      throw new ApiError(
        409,
        "invalid_request",
        "Cannot delete the last source of a project",
      );
    }
    const deleted = deleteProjectSource(deps.db, deps.hub, sourceId);
    if (!deleted) {
      throw new ApiError(404, "invalid_request", "Project source not found");
    }
    return context.json({ ok: true });
  });
}
