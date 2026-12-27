import type { HostDaemonRpcCommand } from "@cloudroom/host-daemon-contract";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { browserRequestProblem } from "../../browser-request-guard.js";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import {
  remapDaemonFileRouteError,
  requireDaemonFileContentResult,
} from "../../services/hosts/daemon-file-response.js";
import {
  callHostOnlineRpcForWork,
  callHostRetryableOnlineRpc,
} from "../../services/hosts/online-rpc.js";
import type { AppDeps } from "../../types.js";
import {
  DEFAULT_PATH_LIST_EXCLUDE_NAMES,
  WORKSPACE_PATH_LIST_INCLUDE_HIDDEN,
} from "../path-list-policy.js";

const DEFAULT_LIST_LIMIT = 1_000;

export function registerHostFileOperationRoutes(
  app: Hono,
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
  resolveHostId: (requested: string | undefined) => string,
): void {
  const endpoints = publicApiRoutes.files;

  const guardedMutationPaths = [
    endpoints.write.path,
    endpoints.mkdir.path,
    endpoints.move.path,
    endpoints.remove.path,
  ];
  for (const routePath of guardedMutationPaths) {
    app.use(routePath, async (context, next) => {
      const denial = browserRequestProblem(context, deps, {
        requireJsonForMutation: true,
      });
      if (denial !== null) {
        throw new ApiError(
          denial.status,
          denial.status === 403 ? "forbidden_origin" : "unsupported_media_type",
          denial.error,
          false,
        );
      }
      await next();
    });
  }

  const runOnHost = async <T>(
    requestedHostId: string | undefined,
    task: (hostId: string) => Promise<T>,
  ): Promise<T> => {
    const hostId = resolveHostId(requestedHostId);
    try {
      return await task(hostId);
    } catch (error) {
      return remapDaemonFileRouteError(error);
    }
  };

  const mutateAndInvalidate = async <TCommand extends HostDaemonRpcCommand>(
    hostId: string,
    command: TCommand,
  ) => {
    try {
      return await callHostOnlineRpcForWork(deps, {
        command,
        hostId,
        timeoutMs: COMMAND_TIMEOUT_MS,
      });
    } finally {
      deps.workspaceReadCaches.invalidateHost(hostId);
    }
  };

  router.post(endpoints.read, (context, payload) =>
    runOnHost(payload.hostId, async (hostId) => {
      const response = await callHostRetryableOnlineRpc(deps, {
        command: {
          path: payload.path,
          type: "host.read_file",
          ...(payload.rootPath !== undefined
            ? { rootPath: payload.rootPath }
            : {}),
        },
        hostId,
        timeoutMs: COMMAND_TIMEOUT_MS,
      });
      return context.json(requireDaemonFileContentResult(response));
    }),
  );

  router.post(endpoints.write, (context, payload) =>
    runOnHost(payload.hostId, async (hostId) =>
      context.json(
        await mutateAndInvalidate(hostId, {
          content: payload.content,
          contentEncoding: payload.contentEncoding ?? "utf8",
          createParents: payload.createParents ?? false,
          path: payload.path,
          type: "host.write_file",
          ...(payload.rootPath !== undefined
            ? { rootPath: payload.rootPath }
            : {}),
          ...(payload.expectedSha256 !== undefined
            ? { expectedSha256: payload.expectedSha256 }
            : {}),
          ...(payload.mode !== undefined ? { mode: payload.mode } : {}),
        }),
      ),
    ),
  );

  router.post(endpoints.list, (context, payload) =>
    runOnHost(payload.hostId, async (hostId) =>
      context.json(
        await callHostRetryableOnlineRpc(deps, {
          command: {
            excludeNames: [
              ...(payload.excludeNames ?? DEFAULT_PATH_LIST_EXCLUDE_NAMES),
            ],
            includeHidden:
              payload.includeHidden ?? WORKSPACE_PATH_LIST_INCLUDE_HIDDEN,
            limit: payload.limit ?? DEFAULT_LIST_LIMIT,
            path: payload.path,
            respectGitIgnore: false,
            type: "host.list_files",
            ...(payload.query !== undefined ? { query: payload.query } : {}),
          },
          hostId,
          timeoutMs: COMMAND_TIMEOUT_MS,
        }),
      ),
    ),
  );

  router.post(endpoints.listPaths, (context, payload) =>
    runOnHost(payload.hostId, async (hostId) =>
      context.json(
        await callHostRetryableOnlineRpc(deps, {
          command: {
            excludeNames: [
              ...(payload.excludeNames ?? DEFAULT_PATH_LIST_EXCLUDE_NAMES),
            ],
            includeDirectories: payload.includeDirectories,
            includeFiles: payload.includeFiles,
            includeHidden:
              payload.includeHidden ?? WORKSPACE_PATH_LIST_INCLUDE_HIDDEN,
            limit: payload.limit ?? DEFAULT_LIST_LIMIT,
            path: payload.path,
            respectGitIgnore: false,
            type: "host.list_paths",
            ...(payload.query !== undefined ? { query: payload.query } : {}),
          },
          hostId,
          timeoutMs: COMMAND_TIMEOUT_MS,
        }),
      ),
    ),
  );

  router.post(endpoints.mkdir, (context, payload) =>
    runOnHost(payload.hostId, async (hostId) =>
      context.json(
        await mutateAndInvalidate(hostId, {
          path: payload.path,
          recursive: payload.recursive ?? false,
          type: "host.mkdir",
          ...(payload.rootPath !== undefined
            ? { rootPath: payload.rootPath }
            : {}),
        }),
      ),
    ),
  );

  router.post(endpoints.move, (context, payload) =>
    runOnHost(payload.hostId, async (hostId) =>
      context.json(
        await mutateAndInvalidate(hostId, {
          destinationPath: payload.destinationPath,
          sourcePath: payload.sourcePath,
          type: "host.move_path",
          ...(payload.rootPath !== undefined
            ? { rootPath: payload.rootPath }
            : {}),
        }),
      ),
    ),
  );

  router.post(endpoints.remove, (context, payload) =>
    runOnHost(payload.hostId, async (hostId) =>
      context.json(
        await mutateAndInvalidate(hostId, {
          path: payload.path,
          recursive: payload.recursive ?? false,
          type: "host.remove_path",
          ...(payload.rootPath !== undefined
            ? { rootPath: payload.rootPath }
            : {}),
        }),
      ),
    ),
  );
}
