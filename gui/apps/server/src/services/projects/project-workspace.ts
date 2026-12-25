import { getProjectSourceByHost } from "@cloudroom/db";
import type { ProjectWorkspaceRoutingQuery } from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import {
  assertUsableHostId,
  requirePrimaryHostId,
} from "../hosts/primary-host.js";
import {
  requireEnvironment,
  requireReadyEnvironment,
} from "../lib/entity-lookup.js";

type RoutingDeps = Pick<AppDeps, "config" | "db" | "hub">;

interface RoutingRequest extends ProjectWorkspaceRoutingQuery {
  projectId: string;
}

export interface ProjectCommandWorkspace {
  cwd: string | null;
  hostId: string;
}

class ProjectWorkspaceRouter {
  constructor(private readonly deps: RoutingDeps) {}

  private localCheckoutPath(projectId: string, hostId: string): string | null {
    const row = getProjectSourceByHost(this.deps.db, projectId, hostId);
    return row?.type === "local_path" ? row.path : null;
  }

  private verifiedHostId(explicitHostId: string | undefined): string {
    const hostId = explicitHostId ?? requirePrimaryHostId(this.deps);
    assertUsableHostId(this.deps, { hostId });
    return hostId;
  }

  private ownedEnvironment(
    projectId: string,
    environmentId: string,
    mustBeReady: boolean,
  ) {
    const row = mustBeReady
      ? requireReadyEnvironment(this.deps.db, environmentId)
      : requireEnvironment(this.deps.db, environmentId);
    if (row.projectId !== projectId) {
      throw new ApiError(404, "environment_not_found", "Environment not found");
    }
    assertUsableHostId(this.deps, { hostId: row.hostId });
    return row;
  }

  resolveStrict(req: RoutingRequest): { hostId: string; path: string } {
    if (req.environmentId !== undefined) {
      const env = this.ownedEnvironment(req.projectId, req.environmentId, true);
      if (env.path === null) {
        throw new ApiError(
          409,
          "environment_not_ready",
          "Environment workspace is not ready",
        );
      }
      return { hostId: env.hostId, path: env.path };
    }

    const hostId = this.verifiedHostId(req.hostId);
    const localPath = this.localCheckoutPath(req.projectId, hostId);
    if (localPath !== null) {
      return { hostId, path: localPath };
    }
    if (req.hostId !== undefined) {
      throw new ApiError(
        404,
        "invalid_request",
        "Project has no local-path source for host",
      );
    }
    throw new ApiError(
      409,
      "invalid_request",
      "Project has no local-path source for the primary host. Choose its machine or environment (--machine or --environment).",
    );
  }

  resolveCommand(req: RoutingRequest): ProjectCommandWorkspace {
    if (req.environmentId !== undefined) {
      const env = this.ownedEnvironment(
        req.projectId,
        req.environmentId,
        false,
      );
      const readyPath = env.status === "ready" ? env.path : null;
      return {
        hostId: env.hostId,
        cwd: readyPath ?? this.localCheckoutPath(req.projectId, env.hostId),
      };
    }

    const hostId = this.verifiedHostId(req.hostId);
    return {
      hostId,
      cwd: this.localCheckoutPath(req.projectId, hostId),
    };
  }
}

export function resolveProjectWorkspaceTarget(
  deps: RoutingDeps,
  args: RoutingRequest,
): { hostId: string; path: string } {
  return new ProjectWorkspaceRouter(deps).resolveStrict(args);
}

export function resolveProjectCommandWorkspace(
  deps: RoutingDeps,
  args: RoutingRequest,
): ProjectCommandWorkspace {
  return new ProjectWorkspaceRouter(deps).resolveCommand(args);
}
