import { listProjectSourcesByHost, listPublicProjects } from "@cloudroom/db";
import { getHostPathComparisonKey } from "@cloudroom/domain";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import {
  callHostOnlineRpcForWork,
  callHostRetryableOnlineRpc,
} from "../../services/hosts/online-rpc.js";
import { assertUsableHostId } from "../../services/hosts/primary-host.js";
import { requirePublicStandardProject } from "../../services/lib/entity-lookup.js";
import type { AppDeps } from "../../types.js";

const FOLDER_PICKER_TIMEOUT_MS = 10 * 60 * 1000;

function indexVisibleHostProjects(
  deps: AppDeps,
  hostId: string,
): ReadonlyMap<string, string> {
  const visible = new Set(listPublicProjects(deps.db).map((row) => row.id));
  const lookup = new Map<string, string>();
  for (const source of listProjectSourcesByHost(deps.db, hostId)) {
    if (!visible.has(source.projectId)) continue;
    const key = getHostPathComparisonKey(source.path);
    if (key !== null) {
      lookup.set(key, source.projectId);
    }
  }
  return lookup;
}

function attachProjectIdIfKnown<
  T extends { path?: string; directory?: string },
>(
  lookup: ReadonlyMap<string, string>,
  pathValue: string,
  target: T,
): T & { projectId?: string } {
  const key = getHostPathComparisonKey(pathValue);
  const projectId = key !== null ? lookup.get(key) : undefined;
  return projectId ? { ...target, projectId } : target;
}

export function registerHostFilesystemRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
): void {
  const endpoints = publicApiRoutes.hosts;

  router.get(endpoints.directory, async (context, query) => {
    const hostId = context.req.param("id");
    assertUsableHostId(deps, { hostId });
    const listing = await callHostRetryableOnlineRpc(deps, {
      command: {
        type: "host.browse_directory",
        ...(query.path ? { path: query.path } : {}),
        ...(query.search !== undefined ? { search: query.search } : {}),
      },
      hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    const projectIndex = indexVisibleHostProjects(deps, hostId);
    const enrichedEntries = listing.entries.map((entry) =>
      attachProjectIdIfKnown(projectIndex, entry.path, entry),
    );
    return context.json(
      attachProjectIdIfKnown(projectIndex, listing.directory, {
        ...listing,
        entries: enrichedEntries,
      }),
    );
  });

  router.get(endpoints.cloneDefaultPath, async (context, query) => {
    const hostId = context.req.param("id");
    assertUsableHostId(deps, { hostId });
    const project = requirePublicStandardProject(deps.db, query.projectId);
    const result = await callHostRetryableOnlineRpc(deps, {
      command: {
        projectSlug: project.name,
        type: "project.clone_default_path",
      },
      hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    return context.json(result);
  });

  router.post(endpoints.pathsExist, async (context, payload) => {
    const hostId = context.req.param("id");
    assertUsableHostId(deps, { hostId });
    const result = await callHostRetryableOnlineRpc(deps, {
      command: { paths: payload.paths, type: "host.paths_exist" },
      hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    return context.json(result);
  });

  router.post(endpoints.pickFolder, async (context, payload) => {
    const hostId = context.req.param("id");
    assertUsableHostId(deps, { hostId });
    if (payload.clientHostId !== hostId) {
      throw new ApiError(
        409,
        "native_picker_unavailable",
        "Native folder picker is only available when the browser helper and work host are on the same machine",
      );
    }
    const picked = await callHostOnlineRpcForWork(deps, {
      command: { type: "host.pick_folder" },
      hostId,
      timeoutMs: FOLDER_PICKER_TIMEOUT_MS,
    });
    return context.json(picked);
  });
}
