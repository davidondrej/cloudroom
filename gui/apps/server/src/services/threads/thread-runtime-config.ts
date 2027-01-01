import { LOOP_GRANT_ENV, loopGrant } from "@cloudroom/config/caller-proof";
import {
  providerLoginEnvironment,
  resolveHostEnvironment,
  mergeHostAndProviderEnvironment,
} from "../hosts/host-environment.js";
import {
  getAppSettings,
  getEnvironment,
  getHost,
  getProject,
  type EnvironmentRow,
  type ProjectRow,
} from "@cloudroom/db";
import { stripGitUrlCredentials } from "@cloudroom/domain";
import type {
  DynamicTool,
  InstructionMode,
  Thread,
  EnvironmentStatus,
} from "@cloudroom/domain";
import type {
  HostDaemonContributedEnvEntry,
  HostDaemonInjectedSkillSource,
} from "@cloudroom/host-daemon-contract";
import { ApiError } from "../../errors.js";
import { cloudroom } from "../cloudroom/commands.js";
import type { LoggedWorkSessionDeps } from "../../types.js";
import { throwEnvironmentNotReady } from "../lib/lifecycle-api-errors.js";
import { requireLiveThreadStoragePath } from "./thread-storage.js";
import {
  ASK_USER_QUESTION_TOOL_NAME,
  isMachineAllowedPluginAgentTool,
} from "../../machine-access-guard.js";
import {
  isPrimaryHost,
  readPrimaryHostIdFromDataDir,
} from "../hosts/primary-host.js";
import type { PluginAgentConfigurationContext } from "../plugins/plugin-api.js";
import { daemonSpokeSince, silentDaemonSession } from "../hosts/online-rpc.js";
import {
  listPluginAgentTools,
  listPluginInstructionContributions,
  getPluginSkillRootContributions,
  resolvePluginAgentConfiguration,
} from "../plugins/plugin-agent-contributions.js";
import { resolveSkillCatalog } from "../skills/skill-catalog.js";
import { discoverPluginSkillIds } from "../skills/injected-skills.js";
import { resolveWorkspaceProjectSkills } from "../skills/workspace-skills.js";
import { resolveSharedSkills } from "../skills/shared-skills.js";
import { UPDATE_ENVIRONMENT_DIRECTORY_TOOL } from "./thread-environment-directory.js";
import { buildConnectorToolContributions, resolveConnectedConnectorNames } from "./thread-connectors.js";
import {
  DATA_DIR_AGENT_INSTRUCTIONS_RELATIVE_PATH,
  WORKSPACE_AGENT_INSTRUCTIONS_RELATIVE_PATH,
  readDataDirAgentInstructions,
  readWorkspaceAgentInstructions,
} from "./workspace-agent-instructions.js";
import { resolveDeprecatedWorkspaceProvisionType } from "../environments/environment-response.js";

import {
  cloudroomSystemPrompt,
  CUSTOM_INSTRUCTIONS_PLUGIN_ID,
  EMPTY_PLUGIN_METADATA,
  pluginInstructionMaxChars,
  pluginInstructionMetadata,
} from "./custom-instructions.js";

// Claude Code's native question tool and the ask-user-question plugin tool
// share ASK_USER_QUESTION_TOOL_NAME, so one setting hides question cards for every provider.

export function buildPluginAgentConfigurationContext(args: {
  environment: EnvironmentRow;
  host: { id: string; name: string };
  model: string;
  project: ProjectRow;
  providerRegistry: LoggedWorkSessionDeps["providerRegistry"];
  thread: Thread;
}): Omit<PluginAgentConfigurationContext, "pluginMetadata"> {
  return {
    thread: {
      id: args.thread.id,
      title: args.thread.title,
      parentThreadId: args.thread.parentThreadId,
      sourceThreadId: args.thread.sourceThreadId,
    },
    project: {
      id: args.project.id,
      kind: args.project.kind,
      name: args.project.name,
      // Plugins never see a legacy row's username or token (#2190).
      gitRemoteUrl:
        args.project.gitRemoteUrl &&
        stripGitUrlCredentials(args.project.gitRemoteUrl),
    },
    environment: {
      id: args.environment.id,
      name: args.environment.name,
      path: args.environment.path,
      branchName: args.environment.branchName,
      workspaceProvisionType: resolveDeprecatedWorkspaceProvisionType(
        args.environment.environmentProviderId,
      ),
    },
    host: { id: args.host.id, name: args.host.name },
    provider: {
      id: args.thread.providerId,
      model: args.model,
      capabilities: {
        supportsNativeUserQuestion:
          args.providerRegistry.get(args.thread.providerId)?.info.capabilities
            .supportsNativeUserQuestion ?? false,
      },
    },
    origin: {
      kind: args.thread.originKind,
      pluginId: args.thread.originPluginId,
    },
  };
}

const UPDATE_ENVIRONMENT_DIRECTORY_INSTRUCTIONS =
  "If the user asks you to move this thread to a new worktree, run `room-cli thread worktree --carry <the uncommitted files this thread changed>` and end your turn—Cloudroom moves the thread and resumes you there automatically (never carry other agents' files or create a worktree yourself). If they ask to move it to another existing checkout or directory, make sure it exists, then call `update_environment_directory` with its absolute path. After it succeeds, stop work in the current turn; future turns will run in the updated environment. If they ask to move it to another Cloudroom project, run `room-cli thread move --self --project PROJECT` and end your turn.";

export interface ThreadRuntimeCommandEnvironment {
  hostId: string;
  id: string;
  path: string | null;
  status: EnvironmentStatus;
}

interface ResolveThreadRuntimeCommandConfigArgs {
  environment: ThreadRuntimeCommandEnvironment;
  model: string;
  /** A message to a running agent: a slow host gets the thread's last config instead. */
  reuseLastIfSlow?: boolean;
  /** Teleport reads only the instructions: no login is asked for, and the config isn't kept for reuse. */
  instructionsOnly?: boolean;
  thread: Thread;
}

// A busy host can take 30 s per file scan, and a message to a running agent
// waited on all of them before it was even saved (#3493).
const REUSE_LAST_CONFIG_AFTER_MS = 5_000;
const LAST_CONFIGS_MAX = 100;
const lastConfigs = new Map<
  string,
  { at: number; config: ResolvedThreadRuntimeCommandConfig; key: string }
>();

export interface ResolvedThreadRuntimeCommandConfig {
  contributedEnv: HostDaemonContributedEnvEntry[];
  disallowedTools?: string[];
  dynamicTools: DynamicTool[];
  injectedSkillSources: HostDaemonInjectedSkillSource[];
  instructionMode: InstructionMode;
  instructions: string;
  projectId: string;
  providerId: string;
  threadStoragePath: string;
  workspacePath: string;
}

function requireWorkspacePath(
  environment: ThreadRuntimeCommandEnvironment,
): string {
  if (!environment.path) {
    throwEnvironmentNotReady(environment);
  }

  return environment.path;
}

interface DynamicToolContribution {
  tool: DynamicTool;
  instructions: string | null;
  pluginId: string | null;
}

function resolveDynamicTools(
  pluginTools: ReturnType<typeof listPluginAgentTools>,
  connectedConnectors: string[],
): DynamicToolContribution[] {
  return [
    {
      tool: UPDATE_ENVIRONMENT_DIRECTORY_TOOL,
      instructions: UPDATE_ENVIRONMENT_DIRECTORY_INSTRUCTIONS,
      pluginId: null,
    },
    ...buildConnectorToolContributions(connectedConnectors),
    ...pluginTools.map((contribution) => ({
      tool: contribution.tool,
      instructions: contribution.instructions,
      pluginId: contribution.pluginId,
    })),
  ];
}

/** The thread's config as read now. With `reuseLastIfSlow`, a read that takes over 5 s gives the config the thread
 *  last got for the same place and model, if the daemon has spoken since the read began; the read still finishes and
 *  serves the next one. A failed read fails. */
export async function resolveThreadRuntimeCommandConfig(
  deps: LoggedWorkSessionDeps,
  args: ResolveThreadRuntimeCommandConfigArgs,
): Promise<ResolvedThreadRuntimeCommandConfig> {
  if (args.instructionsOnly) return readThreadRuntimeCommandConfig(deps, args);
  const threadId = args.thread.id;
  const key = JSON.stringify([
    args.thread.providerId,
    args.thread.projectId,
    args.environment.id,
    args.environment.hostId,
    args.environment.path,
    args.model,
  ]);
  const at = Date.now();
  const read = readThreadRuntimeCommandConfig(deps, args).then((config) => {
    // An older read that ends late never replaces a newer one.
    if ((lastConfigs.get(threadId)?.at ?? at) <= at) {
      lastConfigs.delete(threadId);
      lastConfigs.set(threadId, { at, config, key });
      const oldest = lastConfigs.keys().next().value;
      if (lastConfigs.size > LAST_CONFIGS_MAX && oldest !== undefined)
        lastConfigs.delete(oldest);
    }
    return config;
  });
  const last = lastConfigs.get(threadId);
  const hostId = args.environment.hostId;
  // A silent daemon wouldn't take the turn either, so the send waits for the
  // read and its error queues the message instead of losing it.
  if (
    !args.reuseLastIfSlow ||
    last?.key !== key ||
    silentDaemonSession(deps, hostId) !== null
  ) {
    return read;
  }
  read.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<ResolvedThreadRuntimeCommandConfig>((resolve) => {
        timer = setTimeout(() => {
          if (daemonSpokeSince(deps, hostId, at)) resolve(last.config);
        }, REUSE_LAST_CONFIG_AFTER_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function readThreadRuntimeCommandConfig(
  deps: LoggedWorkSessionDeps,
  args: ResolveThreadRuntimeCommandConfigArgs,
): Promise<ResolvedThreadRuntimeCommandConfig> {
  const workspacePath = requireWorkspacePath(args.environment);
  const project = getProject(deps.db, args.thread.projectId);
  if (!project) {
    throw new ApiError(404, "project_not_found", "Project not found");
  }
  const environment = getEnvironment(deps.db, args.environment.id);
  if (!environment) {
    throw new ApiError(404, "environment_not_found", "Environment not found");
  }
  const host = getHost(deps.db, args.environment.hostId);
  if (!host) {
    throw new ApiError(404, "host_not_found", "Host not found");
  }

  const [projectSkillSources, sharedSkills, workspaceAgentInstructions] =
    await Promise.all([
      resolveWorkspaceProjectSkills(deps, {
        hostId: args.environment.hostId,
        workspacePath,
      }),
      resolveSharedSkills(deps, {
        hostId: args.environment.hostId,
        cwd: workspacePath,
      }),
      readWorkspaceAgentInstructions(deps, {
        hostId: args.environment.hostId,
        workspacePath,
      }),
    ]);
  const pluginSkillRoots = getPluginSkillRootContributions();
  const skillIdsByPlugin = discoverPluginSkillIds(deps.logger, {
    pluginSkillRoots,
    skillTreeRegistry: deps.skillTreeRegistry,
  });
  const conditionalConfiguration = await resolvePluginAgentConfiguration({
    context: buildPluginAgentConfigurationContext({
      environment,
      host,
      model: args.model,
      project,
      providerRegistry: deps.providerRegistry,
      thread: args.thread,
    }),
    skillIdsByPlugin,
  });
  const contributedEnv = mergeHostAndProviderEnvironment(
    [
      // This app's `~/.deepapi` exists only on this computer, so other computers' threads get the key here (#3119).
      // A machine setting of the same name comes later and wins.
      ...(readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir }) ===
      host.id
        ? []
        : cloudroom(deps).sandboxes.deepapiEnvironment()),
      ...(await resolveHostEnvironment(deps, {
        hostId: host.id,
        projectId: project.id,
      })),
    ],
    args.instructionsOnly
      ? []
      : await providerLoginEnvironment(deps, {
          hostId: host.id,
          providerId: args.thread.providerId,
          threadId: args.thread.id,
          projectId: project.id,
          ...(args.model ? { model: args.model } : {}),
        }),
  );
  const injectedSkillSources = resolveSkillCatalog(deps, {
    projectSkillSources,
    sharedSkillSources: sharedSkills.runtimeSources,
    pluginSkillSelections: conditionalConfiguration.selectedSkillIdsByPlugin,
  }).map((entry) => entry.runtimeSource);
  const dataDirAgentInstructions = readDataDirAgentInstructions(
    deps.logger,
    deps.config.dataDir,
  );
  const primaryHost = isPrimaryHost(deps, host.id);
  // Its sandboxed commands can't prove, so its loop run's report and self-archive go by this grant (#5023).
  const grant = primaryHost
    ? loopGrant(deps.config.dataDir, args.thread.id)
    : null;
  if (grant !== null) {
    contributedEnv.push({
      name: LOOP_GRANT_ENV,
      value: grant,
      reason: "Lets room-cli report this thread's loop run from a sandbox",
      source: { core: "machine-environment" },
    });
  }
  const questionsEnabled = getAppSettings(deps.db).agentQuestionsEnabled;
  const connectedConnectors = primaryHost
    ? await resolveConnectedConnectorNames(deps)
    : [];
  const eligiblePluginTools = conditionalConfiguration.tools.filter(
    (contribution) => {
      if (
        !primaryHost &&
        !isMachineAllowedPluginAgentTool(
          contribution.pluginId,
          contribution.tool.name,
        )
      ) {
        return false;
      }
      if (
        !questionsEnabled &&
        contribution.tool.name === ASK_USER_QUESTION_TOOL_NAME
      ) {
        return false;
      }
      return true;
    },
  );
  const dynamicToolContributions = resolveDynamicTools(
    eligiblePluginTools,
    connectedConnectors,
  );
  const dynamicTools = dynamicToolContributions.map(
    (contribution) => contribution.tool,
  );
  const systemPrompt = cloudroomSystemPrompt(deps.db, "local", {
    uncensored: args.thread.providerId === "uncensored",
    free: cloudroom(deps).sandboxes.currentPlan() === "free",
    harness: args.thread.providerId,
    model: args.model,
  });
  const instructionSections: string[] = systemPrompt ? [systemPrompt] : [];
  for (const contribution of dynamicToolContributions) {
    if (!contribution.instructions) continue;
    if (contribution.pluginId === null) {
      instructionSections.push(contribution.instructions);
    } else {
      instructionSections.push(
        `The following instructions come from the Cloudroom plugin "${contribution.pluginId}" for its tool "${contribution.tool.name}":`,
        contribution.instructions,
      );
    }
  }
  const instructionContributions = listPluginInstructionContributions().filter(
    ({ pluginId }) => pluginId !== CUSTOM_INSTRUCTIONS_PLUGIN_ID,
  );
  const instructionMetadata = pluginInstructionMetadata(
    deps.db,
    args.thread.id,
    instructionContributions.map(({ pluginId }) => pluginId),
  );
  for (const contribution of instructionContributions) {
    let text: string | null;
    try {
      text = contribution.provider({
        threadId: args.thread.id,
        projectId: args.thread.projectId,
        pluginMetadata: instructionMetadata.get(contribution.pluginId) ?? EMPTY_PLUGIN_METADATA,
      });
    } catch (error) {
      deps.logger.warn(
        {
          err: error,
          pluginId: contribution.pluginId,
          threadId: args.thread.id,
        },
        "Plugin instruction contribution threw; skipping",
      );
      continue;
    }
    if (text === null || text.trim().length === 0) continue;
    if (text.length > pluginInstructionMaxChars(contribution.pluginId)) {
      text = text.slice(0, pluginInstructionMaxChars(contribution.pluginId));
    }
    instructionSections.push(
      `The following instructions come from the Cloudroom plugin "${contribution.pluginId}":`,
      text,
    );
  }
  for (const contribution of conditionalConfiguration.dynamicInstructions) {
    instructionSections.push(
      `The following dynamic instructions come from the Cloudroom plugin "${contribution.pluginId}":`,
      contribution.text,
    );
  }
  if (dataDirAgentInstructions) {
    instructionSections.push(
      `The following user instructions come from <dataDir>/${DATA_DIR_AGENT_INSTRUCTIONS_RELATIVE_PATH}:`,
      dataDirAgentInstructions,
    );
  }
  if (workspaceAgentInstructions) {
    instructionSections.push(
      `The following workspace instructions come from ${WORKSPACE_AGENT_INSTRUCTIONS_RELATIVE_PATH}:`,
      workspaceAgentInstructions,
    );
  }
  const instructions = instructionSections.join("\n\n");
  const threadStoragePath = await requireLiveThreadStoragePath(deps, {
    hostId: args.environment.hostId,
    threadId: args.thread.id,
  });
  return {
    contributedEnv,
    ...(questionsEnabled
      ? {}
      : { disallowedTools: [ASK_USER_QUESTION_TOOL_NAME] }),
    dynamicTools,
    injectedSkillSources,
    instructionMode: "append",
    instructions,
    projectId: args.thread.projectId,
    providerId: args.thread.providerId,
    threadStoragePath,
    workspacePath,
  };
}
