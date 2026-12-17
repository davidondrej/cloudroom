import { operationEnvironment } from "./operation-environment.js";
import {
  runEnvironmentHook,
  cancelEnvironmentHook,
} from "./command-handlers/environment-hook.js";
import {
  providerCliInstallEventSchema,
  type DesktopBrowserCommand,
  type DesktopBrowserResult,
  type HostDaemonCommand,
  type HostDaemonCommandResult,
  type HostDaemonOnlineRpcCommand,
  type HostDaemonOnlineRpcCommandType,
  type HostDaemonOnlineRpcResult,
  type HostDaemonSettledCommandType,
  type ProviderCliInstallEvent,
  type WorkspaceResolutionFailure,
} from "@cloudroom/host-daemon-contract";
import type { AgentRuntimeBridgeLaunch } from "@cloudroom/agent-runtime";
import * as semver from "@cloudroom/domain/semver";
import {
  ExpectedCommandDispatchError,
  probeProviderInstallationStatus,
  resolveRuntimeBridgeLaunch,
  type CommandOf,
  type CommandDispatchOptions,
} from "./command-dispatch-support.js";
import {
  cancelEnvironmentProvision,
  provisionEnvironment,
} from "./command-handlers/environment.js";
import {
  inspectHostGitSource,
  listHostBranchOptions,
} from "./command-handlers/host-branches.js";
import {
  installGlobalSkills,
  readGlobalSkillsStatus,
} from "./command-handlers/install-global-skills.js";
import { listHostCommands } from "./command-handlers/list-commands.js";
import {
  deleteHostSkill,
  listHostSkills,
  writeHostSkill,
} from "./command-handlers/list-skills.js";
import {
  browseHostDirectory,
  checkHostPathsExist,
  listHostFiles,
  listHostPaths,
  mkdirHostPath,
  moveHostPath,
  readHostFile,
  readHostFileMetadata,
  readHostRelativeFile,
  removeHostPath,
  writeHostFile,
} from "./command-handlers/files.js";
import { claudeSetupToken } from "./command-handlers/claude-setup-token.js";
import { resolveInteractiveRequest } from "./command-handlers/interactive.js";
import { pickHostFolder } from "./command-handlers/native-folder-picker.js";
import {
  ProviderInstallationInProgressError,
  streamProviderInstallation,
  withPrivateInstallTemp,
  withWindowsGitShell,
} from "./provider-installation.js";
import type {
  ProviderInstallationCommand,
  ProviderInstallationStatus,
  ProviderInstallationVerification,
} from "@cloudroom/provider-bridge-protocol";
import {
  discardThreadRewind,
  deleteThreadStorage,
  ensureThreadRuntime,
  prepareThreadRewind,
  startThread,
  submitTurn,
} from "./command-handlers/thread.js";
import { WorkspaceError, type HostWorkspace } from "@cloudroom/host-workspace";
import {
  cloneProject,
  inspectProjectPath,
  resolveProjectCloneDefaultPath,
} from "./command-handlers/project.js";
import {
  requireResolvedWorkspaceForCommand,
  resolveWorkspaceForCommand,
  workspaceResolutionFailureFromError,
} from "./workspace-resolution.js";
import { userExecutableProcessOptions } from "./user-executable-env.js";

import { captureTeleport } from "./command-handlers/teleport.js";

const THREAD_STOP_ACTIVE_TURN_WAIT_MS = 5_000;

type RuntimeStopCommand =
  | CommandOf<"thread.stop">
  | CommandOf<"thread.storage.delete">;

async function stopThreadRuntime(
  command: RuntimeStopCommand,
  options: CommandDispatchOptions,
): Promise<{ providerCheckpointId: string | null }> {
  const released =
    await options.runtimeManager.releaseThreadFromOtherEnvironments({
      activeTurn: "interrupt",
      environmentId: command.environmentId,
      threadId: command.threadId,
    });
  const entry = await options.runtimeManager.getOrAwait(command.environmentId);
  if (!entry) {
    await options.eventSink.flush();
    return { providerCheckpointId: released.providerCheckpointId };
  }
  let providerCheckpointId = released.providerCheckpointId;
  if (entry.runtime.hasThread(command.threadId)) {
    if (
      command.type === "thread.stop" &&
      command.intent === "release" &&
      !command.immediate &&
      entry.runtime.getActiveTurnId(command.threadId) !== null
    ) {
      await options.eventSink.flush();
      return { providerCheckpointId };
    }
    const keepSession =
      command.type === "thread.stop" && command.keepSession === true && !command.immediate;
    // A turn sent just before this Stop may not have opened yet. Most agents
    // can only interrupt it once it has.
    if (
      (command.type !== "thread.stop" || (command.intent !== "release" && !command.immediate)) &&
      !(keepSession && entry.runtime.stopsUnopenedTurns?.(command.threadId))
    ) {
      await entry.runtime.waitForActiveTurn(command.threadId, {
        timeoutMs: THREAD_STOP_ACTIVE_TURN_WAIT_MS,
      });
    }
    const result = await entry.runtime.stopThread({
      threadId: command.threadId,
      ...(keepSession ? { keepSession: true } : {}),
    });
    providerCheckpointId = result.providerCheckpointId ?? providerCheckpointId;
  }
  await options.eventSink.flush();
  return { providerCheckpointId };
}

export {
  CommandDispatchError,
  getErrorCode,
  type CommandDispatchOptions,
} from "./command-dispatch-support.js";
import {
  countThreadProcesses,
  listAgentTree,
  stopThreadProcesses,
} from "./thread-processes.js";
import {
  providerInstallationGateKey,
  untilAborted,
} from "./provider-installation-gate.js";

// Covers one probe plus its rpc_timeout retry (#2251).
const PROVIDER_STATUS_READ_TIMEOUT_MS = 60_000;

type CommandHandlerMap = {
  [TType in HostDaemonSettledCommandType]: (
    command: Extract<HostDaemonCommand, { type: TType }>,
    options: CommandDispatchOptions,
  ) => Promise<HostDaemonCommandResult<TType>>;
};

type OnlineRpcHandlerMap = {
  [TType in HostDaemonOnlineRpcCommandType]: (
    command: Extract<HostDaemonOnlineRpcCommand, { type: TType }>,
    options: CommandDispatchOptions,
  ) => Promise<HostDaemonOnlineRpcResult<TType>>;
};

function throwExpectedWorkspacePathNotFoundOrRethrow(error: unknown): never {
  if (
    (error instanceof WorkspaceError && error.code === "path_not_found") ||
    (error instanceof Error &&
      (error as { code?: unknown }).code === "path_not_found")
  ) {
    throw new ExpectedCommandDispatchError("path_not_found", error.message);
  }
  throw error;
}

function providerCliEnvFromShellEnv(
  shellEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return shellEnv.PATH ? { ...process.env, PATH: shellEnv.PATH } : process.env;
}

function handleProviderCliInstallEventLine(
  line: string,
  events: ProviderCliInstallEvent[],
): void {
  const trimmedLine = line.trim();
  if (trimmedLine.length === 0) {
    return;
  }
  events.push(providerCliInstallEventSchema.parse(JSON.parse(trimmedLine)));
}

function collectProviderCliInstallEventLines(
  buffer: string,
  events: ProviderCliInstallEvent[],
): string {
  const lines = buffer.split(/\r?\n/u);
  const lastLine = lines.pop();
  for (const line of lines) {
    handleProviderCliInstallEventLine(line, events);
  }
  return lastLine ?? "";
}

async function readProviderCliInstallEvents(
  stream: ReadableStream<Uint8Array>,
): Promise<ProviderCliInstallEvent[]> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const events: ProviderCliInstallEvent[] = [];
  let buffer = "";

  while (true) {
    const result = await reader.read();
    if (result.done) {
      break;
    }
    buffer += decoder.decode(result.value, { stream: true });
    buffer = collectProviderCliInstallEventLines(buffer, events);
  }

  buffer += decoder.decode();
  handleProviderCliInstallEventLine(buffer, events);
  return events;
}

function failProviderInstallationVerification(args: {
  providerId: string;
  events: ProviderCliInstallEvent[];
  message: string;
  code: "verification_failed" | "verification_status_error";
  targetVersion?: string | null;
  actualVersion?: string | null;
  installed?: boolean;
}): ProviderCliInstallEvent[] {
  const verifiedEvents = [...args.events];
  const completedIndex = verifiedEvents.findIndex(
    (event) => event.type === "completed" && event.success,
  );
  const completedEvent = verifiedEvents[completedIndex];
  if (completedEvent?.type !== "completed") {
    return args.events;
  }
  verifiedEvents[completedIndex] = { ...completedEvent, success: false };
  verifiedEvents.splice(completedIndex, 0, {
    type: "error",
    provider: args.providerId,
    message: args.message,
    code: args.code,
    ...(args.targetVersion !== undefined
      ? { targetVersion: args.targetVersion }
      : {}),
    ...(args.actualVersion !== undefined
      ? { actualVersion: args.actualVersion }
      : {}),
    ...(args.installed !== undefined ? { installed: args.installed } : {}),
  });
  return verifiedEvents;
}

function installationVerificationPassed(
  verification: ProviderInstallationVerification,
  status: ProviderInstallationStatus,
): boolean {
  switch (verification.kind) {
    case "installed":
      return status.installed;
    case "version_at_least": {
      const actual =
        status.currentVersion === null
          ? null
          : semver.valid(status.currentVersion);
      const expected = semver.valid(verification.version);
      return (
        actual !== null && expected !== null && semver.gte(actual, expected)
      );
    }
    case "version_changed": {
      const actual = status.currentVersion;
      if (actual === null) return false;
      const parsedActual = semver.valid(actual);
      const parsedPrevious = semver.valid(verification.previousVersion);
      return parsedActual !== null && parsedPrevious !== null
        ? semver.gt(parsedActual, parsedPrevious)
        : actual !== verification.previousVersion;
    }
  }
  return false;
}

async function runProviderInstallationOnHost(
  command: CommandOf<"provider.installation.run">,
  options: CommandDispatchOptions,
): Promise<HostDaemonOnlineRpcResult<"provider.installation.run">> {
  try {
    const env = providerCliEnvFromShellEnv(
      options.runtimeManager.getShellEnv(),
    );
    const bridgeLaunch = await resolveRuntimeBridgeLaunch(
      command.bridgeLaunch,
      options,
    );
    const maintenanceArgs = {
      providerId: command.providerId,
      ...(command.cwd !== undefined ? { cwd: command.cwd } : {}),
      bridgeLaunch,
    };
    const run = await options.providerInstallationRun({
      ...maintenanceArgs,
      action: command.action,
    });
    if (!run.available) {
      // Another install or update (auto-update, Connect, a second click) may
      // have just finished: a working, current CLI means done, not failed (#2623).
      let status: ProviderInstallationStatus | null = null;
      try {
        status = await options.providerInstallationStatus(maintenanceArgs);
      } catch {
        // Unreadable status: report the refusal below.
      }
      if (
        status?.installed &&
        status.currentVersion !== null &&
        !status.needsUpdate &&
        !status.versionUnsupported
      ) {
        // The CLI changed without us: drop answers about the old one.
        await options.runtimeManager.invalidateProviderMaintenanceRuntime({
          key: providerInstallationGateKey({
            providerId: command.providerId,
            bridgeLaunch: command.bridgeLaunch,
          }),
          status,
        });
        return {
          events: [
            {
              type: "output",
              provider: command.providerId,
              stream: "stdout",
              text: `${command.action === "install" ? "Already installed" : "Already up to date"} (${status.currentVersion}).\n`,
            },
            {
              type: "completed",
              provider: command.providerId,
              exitCode: 0,
              signal: null,
              success: true,
            },
          ],
        };
      }
      return {
        events: [
          {
            type: "error",
            provider: command.providerId,
            code: "unavailable",
            message: run.message,
          },
        ],
      };
    }
    const stream =
      options.streamProviderInstallation ?? streamProviderInstallation;
    const succeeded = (events: ProviderCliInstallEvent[]) =>
      events.some((event) => event.type === "completed" && event.success);
    let verifiedStatus: ProviderInstallationStatus | undefined;
    const runVerified = async (
      plan: ProviderInstallationCommand,
    ): Promise<ProviderCliInstallEvent[]> => {
      const events = await withPrivateInstallTemp(
        options.dataDir,
        env,
        async (installEnv) =>
          readProviderCliInstallEvents(
            stream({
              providerId: command.providerId,
              ...(await withWindowsGitShell({ plan, env: installEnv })),
            }),
          ),
      );
      if (!succeeded(events)) return events;
      try {
        await options.refreshShellEnv({ force: true });
        const status =
          await options.providerInstallationStatus(maintenanceArgs);
        if (installationVerificationPassed(run.verification, status)) {
          verifiedStatus = status;
          return events;
        }
        return failProviderInstallationVerification({
          providerId: command.providerId,
          events,
          code: "verification_failed",
          targetVersion:
            run.verification.kind === "version_at_least"
              ? run.verification.version
              : status.latestVersion,
          actualVersion: status.currentVersion,
          installed: status.installed,
          message: `${command.providerId} ${command.action} exited successfully, but the provider could not verify the installed result.`,
        });
      } catch {
        return failProviderInstallationVerification({
          providerId: command.providerId,
          events,
          code: "verification_status_error",
          targetVersion:
            run.verification.kind === "version_at_least"
              ? run.verification.version
              : null,
          message: `${command.providerId} ${command.action} exited successfully, but its installation status could not be verified.`,
        });
      }
    };
    let events = await runVerified(run.command);
    // A tangled setup (two npm prefixes, a root-owned folder) can defeat the
    // normal command; the provider's own installer is the repair path.
    if (!succeeded(events) && run.fallback !== undefined) {
      events = [...events, ...(await runVerified(run.fallback))];
    }
    if (succeeded(events)) {
      await options.runtimeManager.invalidateProviderMaintenanceRuntime(
        verifiedStatus === undefined
          ? undefined
          : {
              key: providerInstallationGateKey({
                providerId: command.providerId,
                bridgeLaunch: command.bridgeLaunch,
              }),
              status: verifiedStatus,
            },
      );
    } else {
      // A failed run may still have changed the CLI: check it again.
      options.runtimeManager.providerInstallationGate.clear();
    }
    return { events };
  } catch (error) {
    if (error instanceof ProviderInstallationInProgressError) {
      return {
        events: [
          {
            type: "error",
            provider: command.providerId,
            code: "already_running",
            message: error.message,
          },
        ],
      };
    }
    throw error;
  }
}

async function withRetainedThreadEnvironment<TResult>(
  command: CommandOf<
    | "thread.rewind.discard"
    | "thread.rewind.prepare"
    | "thread.start"
    | "turn.submit"
  >,
  options: CommandDispatchOptions,
  work: () => Promise<TResult>,
): Promise<TResult> {
  const release =
    await options.runtimeManager.retainEnvironmentForThreadCommand(
      command.environmentId,
      command.threadId,
    );
  try {
    return await work();
  } finally {
    release();
  }
}

async function forwardDesktopBrowserCommand<
  TCommand extends DesktopBrowserCommand,
>(
  command: TCommand,
  options: CommandDispatchOptions,
): Promise<DesktopBrowserResult<TCommand["type"]>> {
  if (!options.desktopBrowserBroker)
    throw new Error("Desktop browser broker unavailable");
  return options.desktopBrowserBroker.request(command);
}

async function withResolvedBridgeLaunch<TResult>(
  command: CommandOf<
    "provider.list_models" | "provider.health" | "provider.usage"
  >,
  options: CommandDispatchOptions,
  call: (args: {
    providerId: string;
    bridgeLaunch: AgentRuntimeBridgeLaunch;
    cwd?: string;
  }) => Promise<TResult>,
): Promise<TResult> {
  const bridgeLaunch = await resolveRuntimeBridgeLaunch(
    command.bridgeLaunch,
    options,
  );
  return call({
    providerId: command.providerId,
    ...(command.cwd !== undefined ? { cwd: command.cwd } : {}),
    bridgeLaunch,
  });
}

async function readAvailableWorkspace<TAvailable extends object>(
  command: CommandOf<
    | "workspace.status"
    | "workspace.diff"
    | "workspace.diffFiles"
    | "workspace.diffPatch"
  >,
  options: CommandDispatchOptions,
  read: (workspace: HostWorkspace) => Promise<TAvailable>,
): Promise<
  | ({ outcome: "available" } & TAvailable)
  | { outcome: "unavailable"; failure: WorkspaceResolutionFailure }
> {
  const resolution = await resolveWorkspaceForCommand({
    environmentId: command.environmentId,
    requireGit: true,
    runtimeManager: options.runtimeManager,
    workspaceContext: command.workspaceContext,
  });
  if (!resolution.ok) {
    return { outcome: "unavailable", failure: resolution.failure };
  }
  try {
    return {
      outcome: "available",
      ...(await read(resolution.entry.workspace)),
    };
  } catch (error) {
    return {
      outcome: "unavailable",
      failure: workspaceResolutionFailureFromError({
        error,
        workspacePath: command.workspaceContext.workspacePath,
      }),
    };
  }
}

const commandHandlers: CommandHandlerMap = {
  "thread.rewind.discard": (command, options) =>
    withRetainedThreadEnvironment(command, options, () =>
      discardThreadRewind(command, options),
    ),
  "thread.rewind.prepare": (command, options) =>
    withRetainedThreadEnvironment(command, options, () =>
      prepareThreadRewind(command, options),
    ),
  "thread.start": (command, options) =>
    withRetainedThreadEnvironment(command, options, () =>
      startThread(command, options),
    ),
  "turn.submit": (command, options) =>
    withRetainedThreadEnvironment(command, options, async () => {
      if (options.sessionSignal?.aborted === true) {
        throw new ExpectedCommandDispatchError(
          "session_closed",
          "Server session closed before message was sent.",
        );
      }
      const entry = await ensureThreadRuntime(command, options);
      return submitTurn(command, entry, options);
    }),
  "thread.stop": stopThreadRuntime,
  "thread.teleport": captureTeleport,
  "thread.storage.delete": async (command, options) => {
    const result = await stopThreadRuntime(command, options);
    await deleteThreadStorage(command, options);
    return result;
  },
  "thread.goal.clear": async (command, options) => {
    const entry = await ensureThreadRuntime(command, options);
    const result = await entry.runtime.clearThreadGoal({
      threadId: command.threadId,
    });
    await options.eventSink.flush();
    return result;
  },
  "thread.goal.set": async (command, options) => {
    const entry = await ensureThreadRuntime(command, options);
    await entry.runtime.setThreadGoal({
      threadId: command.threadId,
      ...(command.status ? { status: command.status } : {}),
      ...(command.objective ? { objective: command.objective } : {}),
    });
    await options.eventSink.flush();
    return {};
  },
  "thread.plan.cancel": async (command, options) => {
    const owners = options.runtimeManager.listThreadOwnerEntries(
      command.threadId,
    );
    if (owners.length === 0) {
      throw new ExpectedCommandDispatchError(
        "unknown_thread_runtime",
        `No provider runtime available for thread ${command.threadId}`,
      );
    }
    const owner = owners.find(
      (entry) =>
        entry.runtime.getActiveTurnId(command.threadId) ===
        command.expectedTurnId,
    );
    if (!owner) {
      return { cancelled: false };
    }
    await owner.runtime.stopThread({ threadId: command.threadId });
    await options.eventSink.flush();
    return { cancelled: true };
  },
  "thread.rename": async (command, options) => {
    const entry = await options.runtimeManager.getOrAwait(
      command.environmentId,
    );
    if (!entry) {
      return {};
    }
    await entry.runtime.renameThread({
      threadId: command.threadId,
      title: command.title,
    });
    return {};
  },
  "thread.archive": async (command, options) => {
    const entry = await requireResolvedWorkspaceForCommand({
      environmentId: command.environmentId,
      runtimeManager: options.runtimeManager,
      workspaceContext: command.workspaceContext,
    });
    const bridgeLaunch = await resolveRuntimeBridgeLaunch(
      command.bridgeLaunch,
      options,
    );
    await entry.runtime.archiveThread({
      threadId: command.threadId,
      providerId: command.providerId,
      providerThreadId: command.providerThreadId,
      bridgeLaunch,
    });
    return {};
  },
  "thread.processes.stop": async (command, options) => {
    const serverUrl = options.runtimeManager.getShellEnv().ROOM_SERVER_URL;
    const endAgentTree = await listAgentTree(command.threadId, serverUrl);
    await options.runtimeManager
      .reapIdleProviderSessions({
        // Archived or stopped, the agent must not wake for a finished job (#4194).
        endBackgroundWork: true,
        idleForMs: 0,
        nowMs: Date.now(),
        threadId: command.threadId,
      })
      .catch((error: unknown) =>
        options.logger.warn(
          { err: error, threadId: command.threadId },
          "Freeing an archived thread's agent session failed",
        ),
      );
    // A session kept for a running command still runs, and so does a message
    // edit's staged rewind until it is discarded.
    const freed = !options.runtimeManager.holdsThreadAgent(command.threadId);
    const stopped =
      (freed ? await endAgentTree() : 0) +
      (await stopThreadProcesses(command.threadId, serverUrl));
    if (stopped > 0) {
      options.logger.debug(
        { threadId: command.threadId, stopped },
        "Stopped processes an archived thread left running",
      );
    }
    const remaining = freed
      ? await countThreadProcesses(command.threadId, serverUrl)
      : 0;
    if (remaining > 0) {
      options.logger.warn(
        { threadId: command.threadId, remaining },
        "A stopped or archived thread still has processes running",
      );
    }
    return { stopped };
  },
  "thread.unarchive": async (command, options) => {
    const bridgeLaunch = await resolveRuntimeBridgeLaunch(
      command.bridgeLaunch,
      options,
    );
    await options.runtimeManager.withProviderMaintenanceRuntime(
      { dataDir: options.dataDir },
      (runtime) =>
        runtime.unarchiveThread({
          threadId: command.threadId,
          providerId: command.providerId,
          providerThreadId: command.providerThreadId,
          bridgeLaunch,
        }),
    );
    return {};
  },
  "interactive.resolve": resolveInteractiveRequest,
  "environment.attach": provisionEnvironment,
  "project.clone": (command, options) =>
    cloneProject({
      dataDir: options.dataDir,
      projectSlug: command.projectSlug,
      env: operationEnvironment(
        command.contributedEnv,
        {
          ...process.env,
          ...options.runtimeManager.getShellEnv(),
        },
        true,
      ),
      remoteUrl: command.remoteUrl,
      onProgress: (text) =>
        options.emitEnvironmentHookProgress?.({
          type: "environment.hook.progress",
          operationId: command.operationId,
          entry: { type: "output", text, status: null },
        }),
      ...userExecutableProcessOptions(options.runtimeManager.getShellEnv()),
      ...(command.targetPath !== undefined
        ? { targetPath: command.targetPath }
        : {}),
    }),
  "environment.attach.cancel": cancelEnvironmentProvision,
  "workspace.commit": async (command, options) => {
    const entry = await requireResolvedWorkspaceForCommand({
      environmentId: command.environmentId,
      requireGit: true,
      runtimeManager: options.runtimeManager,
      workspaceContext: command.workspaceContext,
    });
    return entry.workspace.commit({
      message: command.message,
      noVerify: true,
    });
  },
  "workspace.pull_request_action": async (command, options) => {
    const entry = await requireResolvedWorkspaceForCommand({
      environmentId: command.environmentId,
      requireGit: true,
      runtimeManager: options.runtimeManager,
      workspaceContext: command.workspaceContext,
    });
    await entry.workspace.runPullRequestAction(
      command.operation === "merge"
        ? { operation: "merge", method: command.method }
        : { operation: command.operation },
      userExecutableProcessOptions(options.runtimeManager.getShellEnv()),
    );
    return {};
  },
};

const onlineRpcHandlers: OnlineRpcHandlerMap = {
  "environment.hook.run": runEnvironmentHook,
  "environment.hook.cancel": cancelEnvironmentHook,
  "desktop.browser.list_instances": forwardDesktopBrowserCommand,
  "desktop.browser.list_tabs": forwardDesktopBrowserCommand,
  "desktop.browser.create_tab": forwardDesktopBrowserCommand,
  "desktop.browser.reveal_tab": forwardDesktopBrowserCommand,
  "desktop.browser.close_tab": forwardDesktopBrowserCommand,
  "desktop.browser.capture_tab": forwardDesktopBrowserCommand,
  "desktop.browser.acquire_control": forwardDesktopBrowserCommand,
  "desktop.browser.open_connection": forwardDesktopBrowserCommand,
  "desktop.browser.release_control": forwardDesktopBrowserCommand,
  "desktop.browser.list_import_sources": forwardDesktopBrowserCommand,
  "desktop.browser.import_cookies": forwardDesktopBrowserCommand,
  "connect-tunnel.ensure-identity": async (_command, options) => {
    if (!options.ensureConnectTunnelIdentity) {
      throw new Error("Cloudroom Connect tunnel identity is unavailable");
    }
    return options.ensureConnectTunnelIdentity();
  },
  "host.list_files": listHostFiles,
  "host.list_paths": listHostPaths,
  "host.mkdir": mkdirHostPath,
  "claude.setup_token": claudeSetupToken,
  "host.move_path": moveHostPath,
  "host.remove_path": removeHostPath,
  "host.browse_directory": browseHostDirectory,
  "host.paths_exist": checkHostPathsExist,
  "project.inspect": async (command, options) =>
    inspectProjectPath(
      command.path,
      userExecutableProcessOptions(options.runtimeManager.getShellEnv()),
    ),
  "project.clone_default_path": async (command, options) => ({
    path: resolveProjectCloneDefaultPath(options.dataDir, command.projectSlug),
  }),
  "host.pick_folder": pickHostFolder,
  "plugin.host.call": async () => {
    throw new Error("plugin.host.call must be routed by CommandRouter");
  },
  "plugin.host.cancel": async () => {
    throw new Error("plugin.host.cancel must be routed by CommandRouter");
  },
  "plugin.host.dispose": async () => {
    throw new Error("plugin.host.dispose must be routed by CommandRouter");
  },
  "host.list_commands": listHostCommands,
  "host.list_skills": listHostSkills,
  "host.delete_skill": deleteHostSkill,
  "host.write_skill": writeHostSkill,
  "host.install_global_skills": installGlobalSkills,
  "host.global_skills_status": async (command) =>
    readGlobalSkillsStatus(command, {}),
  "host.inspect_git_source": inspectHostGitSource,
  "host.list_branch_options": listHostBranchOptions,
  "host.file_metadata": readHostFileMetadata,
  "host.read_file": readHostFile,
  "host.read_file_relative": readHostRelativeFile,
  "host.write_file": writeHostFile,
  "provider.list_models": (command, options) =>
    withResolvedBridgeLaunch(command, options, (args) =>
      options.listModels({
        ...args,
        ...(Object.keys(command.env).length > 0 ? { env: command.env } : {}),
        ...(command.restart ? { restart: true } : {}),
        ...(command.fresh ? { fresh: true } : {}),
      }),
    ),
  "provider.health": (command, options) =>
    withResolvedBridgeLaunch(command, options, (args) =>
      options.providerHealth(args),
    ),
  "provider.usage": (command, options) =>
    withResolvedBridgeLaunch(command, options, (args) =>
      options.providerUsage(args),
    ),
  "provider.installation.status": async (command, options) => {
    const probe = () => probeProviderInstallationStatus(options, command);
    // Every app window and CLI read shares the thread-start gate: one probe
    // at a time and an installed answer reused (#2670). A failed probe fails
    // the read; the server decides what to report. Its key has no cwd.
    if (command.cwd !== undefined) return probe();
    // Like a thread start: refresh the shell env first, so a PATH change
    // clears the cache, and bound the wait, so retries can't run forever.
    const signal = AbortSignal.timeout(PROVIDER_STATUS_READ_TIMEOUT_MS);
    await untilAborted(options.refreshShellEnv(), signal);
    return options.runtimeManager.providerInstallationGate.read(
      providerInstallationGateKey({
        providerId: command.providerId,
        bridgeLaunch: command.bridgeLaunch,
        requirement: command.requirement,
      }),
      probe,
      signal,
    );
  },
  "provider.installation.run": runProviderInstallationOnHost,
  "workspace.status": (command, options) =>
    readAvailableWorkspace(command, options, async (workspace) => ({
      workspaceStatus: await workspace.getStatus({
        mergeBaseBranch: command.mergeBaseBranch,
        maxUntrackedLineStatFiles: command.maxUntrackedLineStatFiles,
        maxUntrackedLineStatBytes: command.maxUntrackedLineStatBytes,
      }),
    })),
  "workspace.diff": (command, options) =>
    readAvailableWorkspace(command, options, async (workspace) => ({
      diff: await workspace.getDiff({
        target: command.target,
        maxDiffBytes: command.maxDiffBytes,
        maxFileListBytes: command.maxFileListBytes,
        maxUntrackedFiles: command.maxUntrackedFiles,
      }),
    })),
  "workspace.diffFiles": (command, options) =>
    readAvailableWorkspace(command, options, (workspace) =>
      workspace.diffFiles({
        target: command.target,
        maxFiles: command.maxFiles,
      }),
    ),
  "workspace.diffPatch": (command, options) =>
    readAvailableWorkspace(command, options, async (workspace) => ({
      patches: await workspace.diffPatch({
        target: command.target,
        paths: command.paths,
        maxBytesPerFile: command.maxBytesPerFile,
      }),
    })),
  "workspace.pull_request": async (command, options) => {
    const resolution = await resolveWorkspaceForCommand({
      environmentId: command.environmentId,
      requireGit: true,
      runtimeManager: options.runtimeManager,
      workspaceContext: command.workspaceContext,
    });
    if (!resolution.ok) {
      return resolution.failure.code === "not_git_repo"
        ? { outcome: "absent" }
        : { outcome: "unavailable", message: resolution.failure.message };
    }
    const lookup = await resolution.entry.workspace.getPullRequest(
      userExecutableProcessOptions(options.runtimeManager.getShellEnv()),
    );
    switch (lookup.outcome) {
      case "found":
        return { outcome: "available", pullRequest: lookup.pullRequest };
      case "none":
        return { outcome: "absent" };
      case "unavailable":
        return { outcome: "unavailable", message: lookup.message };
    }
  },
};

export async function dispatchCommand<
  TType extends HostDaemonSettledCommandType,
>(
  command: Extract<HostDaemonCommand, { type: TType }>,
  options: CommandDispatchOptions,
): Promise<HostDaemonCommandResult<TType>> {
  try {
    return await commandHandlers[command.type](command, options);
  } catch (error) {
    throwExpectedWorkspacePathNotFoundOrRethrow(error);
  }
}

export async function dispatchOnlineRpcCommand<
  TType extends HostDaemonOnlineRpcCommandType,
>(
  command: Extract<HostDaemonOnlineRpcCommand, { type: TType }>,
  options: CommandDispatchOptions,
): Promise<HostDaemonOnlineRpcResult<TType>> {
  try {
    return await onlineRpcHandlers[command.type](command, options);
  } catch (error) {
    throwExpectedWorkspacePathNotFoundOrRethrow(error);
  }
}
