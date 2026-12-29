import {
  countLiveThreadsInEnvironment,
  listEnvironments,
  updateEnvironmentMetadata,
} from "@cloudroom/db";
import {
  environmentStatusValues,
  type EnvironmentStatus,
} from "@cloudroom/domain";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import { getCallerMachineHostId } from "../../machine-access-guard.js";
import { requestEnvironmentRemoval } from "../../services/environments/environment-engine.js";
import { toEnvironmentResponse } from "../../services/environments/environment-response.js";
import { assembleThreadPullRequest } from "../../services/environments/pull-request.js";
import {
  parkedWorktreeMessage,
  requireWorkspaceCommandTarget,
} from "../../services/environments/workspace-command-target.js";
import { callEnvironmentWorkspaceStatus } from "../../services/environments/workspace-status.js";
import { callHostRetryableOnlineRpc } from "../../services/hosts/online-rpc.js";
import {
  requireEnvironment,
  requireReadyEnvironment,
} from "../../services/lib/entity-lookup.js";
import { parsePaginationQuery } from "../../services/lib/validation.js";
import { endTerminals } from "../../services/terminals/terminals.js";
import { archiveEnvironmentThreads } from "../../services/threads/thread-archive.js";
import type { AppDeps } from "../../types.js";

const NON_DESTROYED_STATUSES: readonly EnvironmentStatus[] =
  environmentStatusValues.filter((status) => status !== "destroyed");

export function registerEnvironmentLifecycleAndStatusRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
): void {
  const endpoints = publicApiRoutes.environments;

  router.get(endpoints.list, async (context, query) => {
    const machineHostId = getCallerMachineHostId(deps, context);
    if (
      machineHostId !== null &&
      query?.hostId !== undefined &&
      query.hostId !== machineHostId
    ) {
      throw new ApiError(
        403,
        "machine_host_scope_forbidden",
        "Remote hosts can only inspect environments on their own host",
      );
    }

    const paging = parsePaginationQuery({
      limit: query?.limit,
      offset: query?.offset,
    });
    const hostId = machineHostId ?? query?.hostId;
    const rows = listEnvironments(deps.db, {
      statuses: query?.status ? [query.status] : NON_DESTROYED_STATUSES,
      ...(query?.projectId ? { projectId: query.projectId } : {}),
      ...(hostId ? { hostId } : {}),
      ...(query?.environmentProviderId
        ? { environmentProviderId: query.environmentProviderId }
        : {}),
      ...(query?.instanceKey ? { instanceKey: query.instanceKey } : {}),
      ...(query?.path !== undefined ? { path: query.path } : {}),
      ...(paging.limit !== undefined ? { limit: paging.limit } : {}),
      ...(paging.offset !== undefined ? { offset: paging.offset } : {}),
    });
    return context.json(rows.map(toEnvironmentResponse));
  });

  router.del(endpoints.delete, (context) => {
    const env = requireEnvironment(deps.db, context.req.param("id"));
    if (countLiveThreadsInEnvironment(deps.db, { environmentId: env.id }) > 0) {
      throw new ApiError(
        409,
        "invalid_request",
        "Environment still has live threads",
      );
    }
    if (env.status !== "destroyed") {
      if (!requestEnvironmentRemoval(deps, env.id)) {
        throw new ApiError(
          409,
          "invalid_request",
          `Environment cannot be deleted while ${env.status}`,
        );
      }
      endTerminals(deps, { environmentId: env.id }, "environment-destroyed");
    }
    return context.json({ ok: true } as const);
  });

  router.get(endpoints.get, (context) =>
    context.json(
      toEnvironmentResponse(
        requireEnvironment(deps.db, context.req.param("id")),
      ),
    ),
  );

  router.patch(endpoints.update, (context, payload) => {
    const env = requireEnvironment(deps.db, context.req.param("id"));
    const updated = updateEnvironmentMetadata(
      deps.db,
      deps.hub,
      env.id,
      payload,
    );
    if (!updated) {
      throw new ApiError(404, "environment_not_found", "Environment not found");
    }
    return context.json(toEnvironmentResponse(updated));
  });

  router.post(endpoints.archiveThreads, (context) => {
    const env = requireEnvironment(deps.db, context.req.param("id"));
    const archivedThreadIds = archiveEnvironmentThreads(deps, {
      environment: env,
    });
    return context.json({ archivedThreadIds, ok: true });
  });

  router.get(endpoints.status, async (context, query) => {
    const env = requireReadyEnvironment(deps.db, context.req.param("id"));
    if (!env.isGitRepo) {
      return context.json({
        message: "Workspace status is not available for non-git environments",
        outcome: "not_applicable",
        reason: "non_git_environment",
      });
    }
    if (env.parkedAt !== null) {
      return context.json({
        failure: {
          code: "unknown",
          message: parkedWorktreeMessage(env),
          workspacePath: env.path ?? "",
        },
        outcome: "unavailable",
      });
    }

    const target = requireWorkspaceCommandTarget(env);
    const cacheKey = `${JSON.stringify(target.workspaceContext)} ${query.mergeBaseBranch ?? ""}`;
    const outcome = await deps.workspaceReadCaches.status.read({
      environmentId: env.id,
      hostId: target.hostId,
      key: cacheKey,
      load: () =>
        callEnvironmentWorkspaceStatus(deps, {
          environment: env,
          target,
          ...(query.mergeBaseBranch
            ? { mergeBaseBranch: query.mergeBaseBranch }
            : {}),
        }),
    });
    return outcome.outcome === "unavailable"
      ? context.json({ failure: outcome.failure, outcome: "unavailable" })
      : context.json({
          outcome: "available",
          workspace: outcome.workspaceStatus,
        });
  });

  router.get(endpoints.pullRequest, async (context) => {
    const env = requireReadyEnvironment(deps.db, context.req.param("id"));
    if (!env.isGitRepo) {
      return context.json({ outcome: "absent" });
    }
    if (env.parkedAt !== null) {
      return context.json({
        message: parkedWorktreeMessage(env),
        outcome: "unavailable",
      });
    }

    const target = requireWorkspaceCommandTarget(env);
    const outcome = await deps.workspaceReadCaches.pullRequest.read({
      environmentId: env.id,
      hostId: target.hostId,
      key: JSON.stringify(target.workspaceContext),
      load: () =>
        callHostRetryableOnlineRpc(deps, {
          command: {
            environmentId: target.environmentId,
            type: "workspace.pull_request",
            workspaceContext: target.workspaceContext,
          },
          hostId: target.hostId,
          timeoutMs: COMMAND_TIMEOUT_MS,
        }),
    });
    if (outcome.outcome === "available") {
      return context.json({
        outcome: "available",
        pullRequest: assembleThreadPullRequest(outcome.pullRequest),
      });
    }
    if (outcome.outcome === "unavailable") {
      return context.json({
        message: outcome.message,
        outcome: "unavailable",
      });
    }
    return context.json({ outcome: "absent" });
  });
}
