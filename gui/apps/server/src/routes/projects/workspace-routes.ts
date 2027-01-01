import { getInstalledPlugin, getThread } from "@cloudroom/db";
import {
  CLOUDROOM_COMMANDS,
  publicApiRoutes,
  typedRoutes,
  type ProjectBranchesQuery,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import path from "node:path";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import { cloudroom, isCloudThread } from "../../services/cloudroom/commands.js";
import {
  createDaemonFileContentResponse,
  serveDaemonFileContent,
} from "../../services/hosts/daemon-file-response.js";
import { callHostRetryableOnlineRpc } from "../../services/hosts/online-rpc.js";
import {
  requirePublicProject,
  requirePublicStandardProject,
} from "../../services/lib/entity-lookup.js";
import { findProjectLogo } from "../../services/projects/project-logo.js";
import {
  resolveProjectCommandWorkspace,
  resolveProjectWorkspaceTarget,
} from "../../services/projects/project-workspace.js";
import { resolveDefaultWorktreeBaseBranch } from "../../services/projects/worktree-base-branch.js";
import { listCommandUsage } from "../../services/prompt-history.js";
import {
  providerHasNativeRootSurface,
  scanProviderNativeRoots,
} from "../../services/providers/native-roots.js";
import { resolveSharedSkills } from "../../services/skills/shared-skills.js";
import {
  getCommandCatalogRevision,
  invalidateCommandCatalog,
  resolveSkillCatalog,
} from "../../services/skills/skill-catalog.js";
import {
  deleteProjectSkill,
  listProjectSkillFiles,
  listProjectSkills,
  readProjectSkill,
  writeProjectSkill,
} from "../../services/skills/skill-listing.js";
import {
  listSandboxSkills,
  resolveWorkspaceProjectSkills,
} from "../../services/skills/workspace-skills.js";
import {
  buildCommandListResponse,
  providerHasCommandSurface,
} from "../../services/threads/provider-command-typeahead.js";
import type { AppDeps } from "../../types.js";
import {
  normalizeBranchQuery,
  parseBranchListLimit,
} from "../branch-list-query.js";
import { parseFileListLimit } from "../file-list-query.js";
import { parsePathKindInclusion } from "../path-list-inclusion.js";
import {
  DEFAULT_PATH_LIST_EXCLUDE_NAMES,
  WORKSPACE_PATH_LIST_INCLUDE_HIDDEN,
} from "../path-list-policy.js";
import { parseSafeRelativeRoutePath } from "../relative-route-path.js";

const COMMAND_CACHE_TTL_MS = 20_000;
const COMMAND_CACHE_CAPACITY = 32;
const TELEPORT_CAPABLE_PROVIDERS: ReadonlySet<string> = new Set([
  "codex",
  "pi",
  "claude-code",
  "acp-opencode",
]);

interface CachedCommandCatalog {
  commands: Parameters<typeof buildCommandListResponse>[0]["commands"];
  skillCatalog: ReturnType<typeof resolveSkillCatalog>;
}

class ProjectCommandCatalogCache {
  private readonly entries = new Map<
    string,
    { expiresAt: number; pending: Promise<CachedCommandCatalog> }
  >();
  private revision = getCommandCatalogRevision();

  clear(): void {
    this.entries.clear();
  }

  getOrLoad(
    key: string,
    catalogRevision: number,
    loader: () => Promise<CachedCommandCatalog>,
  ): Promise<CachedCommandCatalog> {
    if (catalogRevision !== this.revision) {
      this.entries.clear();
      this.revision = catalogRevision;
    }

    const now = Date.now();
    const existing = this.entries.get(key);
    if (existing && existing.expiresAt > now) {
      return existing.pending;
    }

    const pending = loader();
    const slot = { expiresAt: now + COMMAND_CACHE_TTL_MS, pending };
    if (this.entries.size >= COMMAND_CACHE_CAPACITY && !this.entries.has(key)) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) {
        this.entries.delete(oldest);
      }
    }
    this.entries.set(key, slot);

    void pending.then(
      () => {
        if (this.entries.get(key) === slot) {
          slot.expiresAt = Date.now() + COMMAND_CACHE_TTL_MS;
        }
      },
      () => {
        if (this.entries.get(key) === slot) {
          this.entries.delete(key);
        }
      },
    );

    return pending;
  }
}

export function registerProjectWorkspaceRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
): void {
  const endpoints = publicApiRoutes.projects;
  const catalogCache = new ProjectCommandCatalogCache();

  const resolveSkillWorkspace = (
    projectId: string,
    environmentId: string | null,
  ) => {
    requirePublicProject(deps.db, projectId);
    return resolveProjectCommandWorkspace(deps, {
      environmentId: environmentId ?? undefined,
      projectId,
    });
  };

  const fetchBranchCatalog = async (
    projectId: string,
    query: ProjectBranchesQuery,
    refreshMode: "background" | "blocking",
  ) => {
    requirePublicStandardProject(deps.db, projectId);
    const target = resolveProjectWorkspaceTarget(deps, {
      hostId: query.hostId,
      projectId,
    });
    const search = normalizeBranchQuery(query.query);
    const selected = normalizeBranchQuery(query.selectedBranch);

    const inspectPromise = callHostRetryableOnlineRpc(deps, {
      command: {
        path: target.path,
        remoteRefresh: refreshMode,
        type: "host.inspect_git_source",
      },
      hostId: target.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });

    const loadOptions = () =>
      callHostRetryableOnlineRpc(deps, {
        command: {
          limit: parseBranchListLimit(query.limit),
          path: target.path,
          remoteRefresh: "none",
          type: "host.list_branch_options",
          ...(search ? { query: search } : {}),
          ...(selected ? { selectedBranch: selected } : {}),
        },
        hostId: target.hostId,
        timeoutMs: COMMAND_TIMEOUT_MS,
      });

    const optionsPromise =
      refreshMode === "background"
        ? loadOptions()
        : inspectPromise.then(loadOptions);
    const [inspection, options] = await Promise.all([
      inspectPromise,
      optionsPromise,
    ]);
    const combined = { ...inspection, ...options };
    return {
      ...combined,
      defaultWorktreeBaseBranch: resolveDefaultWorktreeBaseBranch(combined),
    };
  };

  router.get(endpoints.files, async (context, query) => {
    const projectId = context.req.param("id");
    requirePublicProject(deps.db, projectId);
    const limit = parseFileListLimit(query.limit);
    const target = resolveProjectWorkspaceTarget(deps, {
      environmentId: query.environmentId,
      hostId: query.hostId,
      projectId,
    });

    const listed = await callHostRetryableOnlineRpc(deps, {
      command: {
        excludeNames: [...DEFAULT_PATH_LIST_EXCLUDE_NAMES],
        includeHidden: WORKSPACE_PATH_LIST_INCLUDE_HIDDEN,
        limit,
        path: target.path,
        respectGitIgnore: true,
        type: "host.list_files",
        ...(query.query ? { query: query.query } : {}),
      },
      hostId: target.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    return context.json({ files: listed.files, truncated: listed.truncated });
  });

  router.get(endpoints.fileContent, async (context, query) => {
    const projectId = context.req.param("id");
    requirePublicProject(deps.db, projectId);
    const target = resolveProjectWorkspaceTarget(deps, {
      environmentId: query.environmentId,
      hostId: query.hostId,
      projectId,
    });
    const { relativePath } = parseSafeRelativeRoutePath(query.path);
    const isGet = context.req.method === "GET";
    const ifNoneMatch = context.req.header("if-none-match");
    const ifRange = isGet ? context.req.header("if-range") : undefined;
    const range = isGet ? context.req.header("range") : undefined;

    return serveDaemonFileContent(
      deps,
      {
        hostId: target.hostId,
        ifNoneMatch,
        path: path.join(target.path, relativePath),
        rootPath: target.path,
      },
      (result) =>
        createDaemonFileContentResponse(result, {
          headers: {
            "x-bb-content-encoding": result.contentEncoding,
            "x-room-content-encoding": result.contentEncoding,
          },
          ifNoneMatch,
          ifRange,
          range,
        }),
      {
        directLocal: {
          ifRange,
          includeContentEncodingHeader: true,
          range,
        },
      },
    );
  });

  router.get(endpoints.logo, async (context) => {
    const projectId = context.req.param("id");
    requirePublicProject(deps.db, projectId);
    const logo = await findProjectLogo(deps, projectId);
    if (logo === null) {
      throw new ApiError(404, "not_found", "Project has no logo", false);
    }
    const ifNoneMatch = context.req.header("if-none-match");
    return serveDaemonFileContent(
      deps,
      { ...logo, ifNoneMatch },
      (result) => createDaemonFileContentResponse(result, { ifNoneMatch }),
      {
        directLocal: {
          headers: { "cache-control": "private, max-age=300" },
        },
      },
    );
  });

  router.get(endpoints.paths, async (context, query) => {
    const projectId = context.req.param("id");
    requirePublicProject(deps.db, projectId);
    const limit = parseFileListLimit(query.limit);
    const target = resolveProjectWorkspaceTarget(deps, {
      environmentId: query.environmentId,
      hostId: query.hostId,
      projectId,
    });
    const inclusion = parsePathKindInclusion({
      includeDirectories: query.includeDirectories,
      includeFiles: query.includeFiles,
    });

    const listed = await callHostRetryableOnlineRpc(deps, {
      command: {
        excludeNames: [...DEFAULT_PATH_LIST_EXCLUDE_NAMES],
        includeDirectories: inclusion.includeDirectories,
        includeFiles: inclusion.includeFiles,
        includeHidden: WORKSPACE_PATH_LIST_INCLUDE_HIDDEN,
        limit,
        path: target.path,
        respectGitIgnore: true,
        type: "host.list_paths",
        ...(query.query ? { query: query.query } : {}),
      },
      hostId: target.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    return context.json({ paths: listed.paths, truncated: listed.truncated });
  });

  router.get(endpoints.commands, async (context, query) => {
    const projectId = context.req.param("id");
    requirePublicProject(deps.db, projectId);

    const registration = deps.providerRegistry.get(query.provider);
    if (!registration || !providerHasCommandSurface(registration)) {
      return context.json({ commands: [] });
    }

    const catalogRevision = getCommandCatalogRevision();
    const workspace = resolveProjectCommandWorkspace(deps, {
      environmentId: query.environmentId,
      hostId: query.hostId,
      projectId,
    });

    const candidateThread =
      query.threadId !== undefined && query.environmentId === undefined
        ? getThread(deps.db, query.threadId)
        : undefined;
    const sandboxSkillsPromise =
      candidateThread &&
      isCloudThread(candidateThread) &&
      candidateThread.projectId === projectId
        ? listSandboxSkills({
            roots: registration.nativeSkillRoots,
            run: (script) =>
              cloudroom(deps).runInCheckout(candidateThread.id, script),
            threadId: candidateThread.id,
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

    const { commands, skillCatalog } = await catalogCache.getOrLoad(
      cacheKey,
      catalogRevision,
      async () => {
        const providerScan = providerHasNativeRootSurface(registration)
          ? scanProviderNativeRoots(deps, {
              cwd: workspace.cwd,
              hostId: workspace.hostId,
              registration,
              type: "host.list_commands",
            })
          : Promise.resolve({ commands: [] });

        const projectSkills =
          workspace.cwd === null
            ? Promise.resolve([])
            : resolveWorkspaceProjectSkills(deps, {
                hostId: workspace.hostId,
                workspacePath: workspace.cwd,
              });

        const sharedSkills = resolveSharedSkills(deps, {
          cwd: workspace.cwd,
          hostId: workspace.hostId,
        });

        const [scanned, projectSources, shared] = await Promise.all([
          providerScan,
          projectSkills,
          sharedSkills,
        ]);
        return {
          commands: scanned.commands,
          skillCatalog: resolveSkillCatalog(deps, {
            includeTreeHash: false,
            projectSkillSources: projectSources,
            sharedSkillSources: shared.runtimeSources,
          }),
        };
      },
    );

    const enabledCloudroomCommands = CLOUDROOM_COMMANDS.filter(
      (cmd) =>
        !("pluginId" in cmd) ||
        getInstalledPlugin(deps.db, cmd.pluginId)?.enabled,
    );

    return context.json(
      buildCommandListResponse({
        cloudroomCommands: enabledCloudroomCommands,
        commandUsage: listCommandUsage(deps),
        commands,
        includeBuiltinCompact: deps.providerRegistry.supportsManualCompaction(
          query.provider,
        ),
        includeBuiltinContext: query.provider === "claude-code",
        includeBuiltinTeleport: TELEPORT_CAPABLE_PROVIDERS.has(query.provider),
        providerId: query.provider,
        sandboxCommands: await sandboxSkillsPromise,
        skillCatalog,
      }),
    );
  });

  router.get(endpoints.skills, async (context, query) => {
    const workspace = resolveSkillWorkspace(
      context.req.param("id"),
      query.environmentId,
    );
    const skills = await listProjectSkills(deps, { workspace });
    return context.json({ skills });
  });

  router.del(endpoints.deleteSkill, async (context, payload) => {
    const workspace = resolveSkillWorkspace(
      context.req.param("id"),
      payload.environmentId,
    );
    const deletedPath = await deleteProjectSkill(deps, {
      skillId: payload.skillId,
      workspace,
    });
    invalidateCommandCatalog();
    catalogCache.clear();
    return context.json({ deletedPath });
  });

  router.get(endpoints.skillContent, async (context, query) => {
    const workspace = resolveSkillWorkspace(
      context.req.param("id"),
      query.environmentId,
    );
    return context.json(
      await readProjectSkill(deps, {
        path: query.path,
        skillId: query.skillId,
        workspace,
      }),
    );
  });

  router.get(endpoints.skillFiles, async (context, query) => {
    const workspace = resolveSkillWorkspace(
      context.req.param("id"),
      query.environmentId,
    );
    return context.json(
      await listProjectSkillFiles(deps, { skillId: query.skillId, workspace }),
    );
  });

  router.patch(endpoints.updateSkill, async (context, payload) => {
    const workspace = resolveSkillWorkspace(
      context.req.param("id"),
      payload.environmentId,
    );
    const updated = await writeProjectSkill(deps, {
      content: payload.content,
      revision: payload.revision,
      skillId: payload.skillId,
      workspace,
    });
    invalidateCommandCatalog();
    catalogCache.clear();
    return context.json(updated);
  });

  router.get(endpoints.branches, async (context, query) =>
    context.json(
      await fetchBranchCatalog(context.req.param("id"), query, "blocking"),
    ),
  );

  router.get(endpoints.branchOptions, async (context, query) =>
    context.json(
      await fetchBranchCatalog(context.req.param("id"), query, "background"),
    ),
  );
}
