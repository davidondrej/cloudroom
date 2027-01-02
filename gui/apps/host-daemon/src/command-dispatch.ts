import type { AgentRuntimeBridgeLaunch } from "@cloudroom/agent-runtime";
import * as semver from "@cloudroom/domain/semver";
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
import { WorkspaceError, type HostWorkspace } from "@cloudroom/host-workspace";
import type {
  ProviderInstallationCommand,
  ProviderInstallationRunResult,
  ProviderInstallationStatus,
  ProviderInstallationVerification,
} from "@cloudroom/provider-bridge-protocol";
import {
  ExpectedCommandDispatchError,
  probeProviderInstallationStatus,
  resolveRuntimeBridgeLaunch,
  type CommandDispatchOptions,
  type CommandOf,
} from "./command-dispatch-support.js";
import { claudeSetupToken } from "./command-handlers/claude-setup-token.js";
import {
  cancelEnvironmentHook,
  runEnvironmentHook,
} from "./command-handlers/environment-hook.js";
import {
  cancelEnvironmentProvision,
  provisionEnvironment,
} from "./command-handlers/environment.js";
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
  resolveHostRealFolder,
  writeHostFile,
} from "./command-handlers/files.js";
import {
  inspectHostGitSource,
  listHostBranchOptions,
} from "./command-handlers/host-branches.js";
import {
  installGlobalSkills,
  readGlobalSkillsStatus,
} from "./command-handlers/install-global-skills.js";
import { resolveInteractiveRequest } from "./command-handlers/interactive.js";
import { listHostCommands } from "./command-handlers/list-commands.js";
import {
  deleteHostSkill,
  listHostSkills,
  writeHostSkill,
} from "./command-handlers/list-skills.js";
import { pickHostFolder } from "./command-handlers/native-folder-picker.js";
import {
  cloneProject,
  inspectProjectPath,
  resolveProjectCloneDefaultPath,
} from "./command-handlers/project.js";
import { runHostScript } from "./command-handlers/run-script.js";
import { captureTeleport } from "./command-handlers/teleport.js";
import {
  deleteThreadStorage,
  discardThreadRewind,
  ensureThreadRuntime,
  prepareThreadRewind,
  startThread,
  submitTurn,
} from "./command-handlers/thread.js";
import { operationEnvironment } from "./operation-environment.js";
import {
  providerInstallationGateKey,
  untilAborted,
} from "./provider-installation-gate.js";
import {
  ProviderInstallationInProgressError,
  streamProviderInstallation,
  withBundledInstaller,
  withPrivateInstallTemp,
  withWindowsGitShell,
} from "./provider-installation.js";
import {
  countThreadProcesses,
  listAgentTree,
  stopThreadProcesses,
} from "./thread-processes.js";
import { userExecutableProcessOptions } from "./user-executable-env.js";
import {
  requireResolvedWorkspaceForCommand,
  resolveWorkspaceForCommand,
  workspaceResolutionFailureFromError,
} from "./workspace-resolution.js";

export {
  CommandDispatchError,
  getErrorCode,
  type CommandDispatchOptions,
} from "./command-dispatch-support.js";

const STOP_ACTIVE_TURN_GRACE_MS = 5_000;
// Covers one probe plus its rpc_timeout retry (#2251).
const INSTALL_STATUS_TIMEOUT_MS = 60_000;

function mapWorkspacePathMissing(caught: unknown): never {
  const missing =
    (caught instanceof WorkspaceError && caught.code === "path_not_found") ||
    (caught instanceof Error &&
      Reflect.get(caught, "code") === "path_not_found");
  if (missing) {
    throw new ExpectedCommandDispatchError(
      "path_not_found",
      (caught as Error).message,
    );
  }
  throw caught;
}

class ProviderInstallCoordinator {
  constructor(
    private readonly command: CommandOf<"provider.installation.run">,
    private readonly options: CommandDispatchOptions,
  ) {}

  async execute(): Promise<
    HostDaemonOnlineRpcResult<"provider.installation.run">
  > {
    try {
      const shellPath = this.options.runtimeManager.getShellEnv().PATH;
      const env = shellPath ? { ...process.env, PATH: shellPath } : process.env;
      const bridgeLaunch = await resolveRuntimeBridgeLaunch(
        this.command.bridgeLaunch,
        this.options,
      );
      const target = {
        bridgeLaunch,
        providerId: this.command.providerId,
        ...(this.command.cwd !== undefined ? { cwd: this.command.cwd } : {}),
      };

      const planResult: ProviderInstallationRunResult =
        await this.options.providerInstallationRun({
          ...target,
          action: this.command.action,
        });
      if (!planResult.available) {
        return this.handleUnavailablePlan(target, planResult.message);
      }

      const attempts = [planResult.command];
      if (planResult.fallback) attempts.push(planResult.fallback);

      const allEvents: ProviderCliInstallEvent[] = [];
      let verifiedStatus: ProviderInstallationStatus | undefined;
      for (const plan of attempts) {
        const outcome = await this.runAndVerifyPlan(
          plan,
          planResult.verification,
          target,
          env,
        );
        allEvents.push(...outcome.events);
        verifiedStatus = outcome.verifiedStatus ?? verifiedStatus;
        if (this.hasCompletedSuccessfully(outcome.events)) break;
      }

      if (this.hasCompletedSuccessfully(allEvents)) {
        await this.options.runtimeManager.invalidateProviderMaintenanceRuntime(
          verifiedStatus
            ? {
                key: providerInstallationGateKey({
                  bridgeLaunch: this.command.bridgeLaunch,
                  providerId: this.command.providerId,
                }),
                status: verifiedStatus,
              }
            : undefined,
        );
      } else {
        this.options.runtimeManager.providerInstallationGate.clear();
      }
      return { events: allEvents };
    } catch (caught) {
      if (caught instanceof ProviderInstallationInProgressError) {
        return {
          events: [
            {
              code: "already_running",
              message: caught.message,
              provider: this.command.providerId,
              type: "error",
            },
          ],
        };
      }
      throw caught;
    }
  }

  private hasCompletedSuccessfully(
    events: readonly ProviderCliInstallEvent[],
  ): boolean {
    return events.some((ev) => ev.type === "completed" && ev.success);
  }

  private async handleUnavailablePlan(
    target: {
      bridgeLaunch: AgentRuntimeBridgeLaunch;
      cwd?: string;
      providerId: string;
    },
    unavailableMessage: string,
  ): Promise<HostDaemonOnlineRpcResult<"provider.installation.run">> {
    let status: ProviderInstallationStatus | null = null;
    try {
      status = (await this.options.providerInstallationStatus(target)) ?? null;
    } catch {
      status = null;
    }

    // Another installer or manual install may have just finished: a working, current CLI means done, not failed (#2623).
    if (
      status !== null &&
      status.installed &&
      status.currentVersion !== null &&
      !status.needsUpdate &&
      !status.versionUnsupported
    ) {
      await this.options.runtimeManager.invalidateProviderMaintenanceRuntime({
        key: providerInstallationGateKey({
          bridgeLaunch: this.command.bridgeLaunch,
          providerId: this.command.providerId,
        }),
        status,
      });
      const label =
        this.command.action === "install"
          ? "Already installed"
          : "Already up to date";
      return {
        events: [
          {
            provider: this.command.providerId,
            stream: "stdout",
            text: `${label} (${status.currentVersion}).\n`,
            type: "output",
          },
          {
            exitCode: 0,
            provider: this.command.providerId,
            signal: null,
            success: true,
            type: "completed",
          },
        ],
      };
    }

    return {
      events: [
        {
          code: "unavailable",
          message: unavailableMessage,
          provider: this.command.providerId,
          type: "error",
        },
      ],
    };
  }

  private async runAndVerifyPlan(
    plan: ProviderInstallationCommand,
    verification: ProviderInstallationVerification,
    target: {
      bridgeLaunch: AgentRuntimeBridgeLaunch;
      cwd?: string;
      providerId: string;
    },
    env: NodeJS.ProcessEnv,
  ): Promise<{
    events: ProviderCliInstallEvent[];
    verifiedStatus?: ProviderInstallationStatus;
  }> {
    const streamFn =
      this.options.streamProviderInstallation ?? streamProviderInstallation;
    const events = await withPrivateInstallTemp(
      this.options.dataDir,
      env,
      async (installEnv) =>
        withBundledInstaller(this.options.dataDir, plan, async (local) => {
          const shellPlan = await withWindowsGitShell({
            env: installEnv,
            plan: local,
          });
          return this.readNdjsonEvents(
            streamFn({ providerId: this.command.providerId, ...shellPlan }),
          );
        }),
    );
    if (!this.hasCompletedSuccessfully(events)) return { events };

    try {
      await this.options.refreshShellEnv({ force: true });
      const status = await this.options.providerInstallationStatus(target);
      if (this.checkVerification(verification, status)) {
        return { events, verifiedStatus: status };
      }
      return {
        events: this.markVerificationFailed(events, {
          actualVersion: status.currentVersion,
          code: "verification_failed",
          installed: status.installed,
          message: `${this.command.providerId} ${this.command.action} exited successfully, but the provider could not verify the installed result.`,
          targetVersion:
            verification.kind === "version_at_least"
              ? verification.version
              : status.latestVersion,
        }),
      };
    } catch {
      return {
        events: this.markVerificationFailed(events, {
          code: "verification_status_error",
          message: `${this.command.providerId} ${this.command.action} exited successfully, but its installation status could not be verified.`,
          targetVersion:
            verification.kind === "version_at_least"
              ? verification.version
              : null,
        }),
      };
    }
  }

  private async readNdjsonEvents(
    stream: ReadableStream<Uint8Array>,
  ): Promise<ProviderCliInstallEvent[]> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const items: ProviderCliInstallEvent[] = [];
    let remainder = "";

    const parseLine = (line: string): void => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return;
      items.push(providerCliInstallEventSchema.parse(JSON.parse(trimmed)));
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      remainder += decoder.decode(value, { stream: true });
      const parts = remainder.split(/\r?\n/u);
      remainder = parts.pop() ?? "";
      for (const part of parts) parseLine(part);
    }
    parseLine(remainder + decoder.decode());
    return items;
  }

  private checkVerification(
    verification: ProviderInstallationVerification,
    status: ProviderInstallationStatus,
  ): boolean {
    switch (verification.kind) {
      case "installed":
        return status.installed;
      case "version_at_least": {
        const cur = status.currentVersion
          ? semver.valid(status.currentVersion)
          : null;
        const req = semver.valid(verification.version);
        return cur !== null && req !== null && semver.gte(cur, req);
      }
      case "version_changed": {
        if (status.currentVersion === null) return false;
        const cur = semver.valid(status.currentVersion);
        const prev = semver.valid(verification.previousVersion);
        return cur !== null && prev !== null
          ? semver.gt(cur, prev)
          : status.currentVersion !== verification.previousVersion;
      }
      default:
        return false;
    }
  }

  private markVerificationFailed(
    events: readonly ProviderCliInstallEvent[],
    detail: {
      actualVersion?: string | null;
      code: "verification_failed" | "verification_status_error";
      installed?: boolean;
      message: string;
      targetVersion?: string | null;
    },
  ): ProviderCliInstallEvent[] {
    const index = events.findIndex(
      (ev) => ev.type === "completed" && ev.success,
    );
    if (index < 0) return [...events];
    const completed = events[index];
    if (!completed || completed.type !== "completed") return [...events];

    const updated = [...events];
    updated[index] = { ...completed, success: false };
    updated.splice(index, 0, {
      code: detail.code,
      message: detail.message,
      provider: this.command.providerId,
      type: "error",
      ...(detail.targetVersion !== undefined
        ? { targetVersion: detail.targetVersion }
        : {}),
      ...(detail.actualVersion !== undefined
        ? { actualVersion: detail.actualVersion }
        : {}),
      ...(detail.installed !== undefined
        ? { installed: detail.installed }
        : {}),
    });
    return updated;
  }
}

async function withThreadRetention<TResult>(
  environmentId: string,
  threadId: string,
  options: CommandDispatchOptions,
  run: () => Promise<TResult>,
): Promise<TResult> {
  const release =
    await options.runtimeManager.retainEnvironmentForThreadCommand(
      environmentId,
      threadId,
    );
  try {
    return await run();
  } finally {
    release();
  }
}

async function stopRuntimeThread(
  command: CommandOf<"thread.stop"> | CommandOf<"thread.storage.delete">,
  options: CommandDispatchOptions,
): Promise<{ providerCheckpointId: string | null }> {
  const displaced =
    await options.runtimeManager.releaseThreadFromOtherEnvironments({
      activeTurn: "interrupt",
      environmentId: command.environmentId,
      threadId: command.threadId,
    });
  let checkpointId = displaced.providerCheckpointId;

  const entry = await options.runtimeManager.getOrAwait(command.environmentId);
  if (!entry || !entry.runtime.hasThread(command.threadId)) {
    await options.eventSink.flush();
    return { providerCheckpointId: checkpointId };
  }

  const isReleaseStop =
    command.type === "thread.stop" &&
    command.intent === "release" &&
    !command.immediate;
  if (
    isReleaseStop &&
    entry.runtime.getActiveTurnId(command.threadId) !== null
  ) {
    await options.eventSink.flush();
    return { providerCheckpointId: checkpointId };
  }

  const keepSession =
    command.type === "thread.stop" &&
    command.keepSession === true &&
    !command.immediate;
  const waitTurn =
    (command.type !== "thread.stop" ||
      (command.intent !== "release" && !command.immediate)) &&
    !(keepSession && entry.runtime.stopsUnopenedTurns?.(command.threadId));

  if (waitTurn) {
    await entry.runtime.waitForActiveTurn(command.threadId, {
      timeoutMs: STOP_ACTIVE_TURN_GRACE_MS,
    });
  }

  const stopped = await entry.runtime.stopThread({
    threadId: command.threadId,
    ...(keepSession ? { keepSession: true } : {}),
  });
  checkpointId = stopped.providerCheckpointId ?? checkpointId;
  await options.eventSink.flush();
  return { providerCheckpointId: checkpointId };
}

async function stopThreadBackgroundProcesses(
  command: CommandOf<"thread.processes.stop">,
  options: CommandDispatchOptions,
): Promise<HostDaemonCommandResult<"thread.processes.stop">> {
  const serverUrl = options.runtimeManager.getShellEnv().ROOM_SERVER_URL;
  const reapTree = await listAgentTree(command.threadId, serverUrl);
  // Archived or stopped, the agent must not wake for a finished job (#4194).
  await options.runtimeManager
    .reapIdleProviderSessions({
      endBackgroundWork: true,
      idleForMs: 0,
      nowMs: Date.now(),
      threadId: command.threadId,
    })
    .catch((err: unknown) => {
      options.logger.warn(
        { err, threadId: command.threadId },
        "Freeing an archived thread's agent session failed",
      );
    });

  const freed = !options.runtimeManager.holdsThreadAgent(command.threadId);
  const stopped =
    (freed ? await reapTree() : 0) +
    (await stopThreadProcesses(command.threadId, serverUrl));
  if (stopped > 0) {
    options.logger.debug(
      { stopped, threadId: command.threadId },
      "Stopped processes an archived thread left running",
    );
  }
  const remaining = freed
    ? await countThreadProcesses(command.threadId, serverUrl)
    : 0;
  if (remaining > 0) {
    options.logger.warn(
      { remaining, threadId: command.threadId },
      "A stopped or archived thread still has processes running",
    );
  }
  return { stopped };
}

async function runGitWorkspaceQuery<TData extends object>(
  command: CommandOf<
    | "workspace.status"
    | "workspace.diff"
    | "workspace.diffFiles"
    | "workspace.diffPatch"
  >,
  options: CommandDispatchOptions,
  query: (workspace: HostWorkspace) => Promise<TData>,
): Promise<
  | ({ outcome: "available" } & TData)
  | { outcome: "unavailable"; failure: WorkspaceResolutionFailure }
> {
  const resolved = await resolveWorkspaceForCommand({
    environmentId: command.environmentId,
    requireGit: true,
    runtimeManager: options.runtimeManager,
    workspaceContext: command.workspaceContext,
  });
  if (!resolved.ok) {
    return { failure: resolved.failure, outcome: "unavailable" };
  }
  try {
    return { ...(await query(resolved.entry.workspace)), outcome: "available" };
  } catch (caught) {
    return {
      failure: workspaceResolutionFailureFromError({
        error: caught,
        workspacePath: command.workspaceContext.workspacePath,
      }),
      outcome: "unavailable",
    };
  }
}

function forwardToDesktopBrowser<TCommand extends DesktopBrowserCommand>(
  command: TCommand,
  options: CommandDispatchOptions,
): Promise<DesktopBrowserResult<TCommand["type"]>> {
  if (!options.desktopBrowserBroker) {
    return Promise.reject(new Error("Desktop browser broker unavailable"));
  }
  return options.desktopBrowserBroker.request(command);
}

function requireTerminals({ terminals }: CommandDispatchOptions) {
  if (!terminals) throw new Error("Terminals are unavailable");
  return terminals;
}

async function dispatchSettledInternal(
  command: HostDaemonCommand,
  options: CommandDispatchOptions,
): Promise<unknown> {
  switch (command.type) {
    case "thread.rewind.discard":
      return withThreadRetention(
        command.environmentId,
        command.threadId,
        options,
        () => discardThreadRewind(command, options),
      );
    case "thread.rewind.prepare":
      return withThreadRetention(
        command.environmentId,
        command.threadId,
        options,
        () => prepareThreadRewind(command, options),
      );
    case "thread.start":
      return withThreadRetention(
        command.environmentId,
        command.threadId,
        options,
        () => startThread(command, options),
      );
    case "turn.submit":
      return withThreadRetention(
        command.environmentId,
        command.threadId,
        options,
        async () => {
          if (options.sessionSignal?.aborted === true) {
            throw new ExpectedCommandDispatchError(
              "session_closed",
              "Server session closed before message was sent.",
            );
          }
          const entry = await ensureThreadRuntime(command, options);
          return submitTurn(command, entry, options);
        },
      );
    case "thread.stop":
      return stopRuntimeThread(command, options);
    case "thread.teleport":
      return captureTeleport(command, options);
    case "thread.storage.delete": {
      const result = await stopRuntimeThread(command, options);
      await deleteThreadStorage(command, options);
      return result;
    }
    case "thread.goal.clear": {
      const entry = await ensureThreadRuntime(command, options);
      const res = await entry.runtime.clearThreadGoal({
        threadId: command.threadId,
      });
      await options.eventSink.flush();
      return res;
    }
    case "thread.goal.set": {
      const entry = await ensureThreadRuntime(command, options);
      await entry.runtime.setThreadGoal({
        threadId: command.threadId,
        ...(command.status ? { status: command.status } : {}),
        ...(command.objective ? { objective: command.objective } : {}),
      });
      await options.eventSink.flush();
      return {};
    }
    case "thread.plan.cancel": {
      const owners = options.runtimeManager.listThreadOwnerEntries(
        command.threadId,
      );
      if (owners.length === 0) {
        throw new ExpectedCommandDispatchError(
          "unknown_thread_runtime",
          `No provider runtime available for thread ${command.threadId}`,
        );
      }
      const target = owners.find(
        (owner) =>
          owner.runtime.getActiveTurnId(command.threadId) ===
          command.expectedTurnId,
      );
      if (!target) return { cancelled: false };
      await target.runtime.stopThread({ threadId: command.threadId });
      await options.eventSink.flush();
      return { cancelled: true };
    }
    case "thread.rename": {
      const entry = await options.runtimeManager.getOrAwait(
        command.environmentId,
      );
      if (entry) {
        await entry.runtime.renameThread({
          threadId: command.threadId,
          title: command.title,
        });
      }
      return {};
    }
    case "thread.archive": {
      const [entry, bridgeLaunch] = await Promise.all([
        requireResolvedWorkspaceForCommand({
          environmentId: command.environmentId,
          runtimeManager: options.runtimeManager,
          workspaceContext: command.workspaceContext,
        }),
        resolveRuntimeBridgeLaunch(command.bridgeLaunch, options),
      ]);
      await entry.runtime.archiveThread({
        bridgeLaunch,
        providerId: command.providerId,
        providerThreadId: command.providerThreadId,
        threadId: command.threadId,
      });
      return {};
    }
    case "thread.processes.stop":
      return stopThreadBackgroundProcesses(command, options);
    case "thread.unarchive": {
      const bridgeLaunch = await resolveRuntimeBridgeLaunch(
        command.bridgeLaunch,
        options,
      );
      await options.runtimeManager.withProviderMaintenanceRuntime(
        {
          dataDir: options.dataDir,
          provider: {
            providerId: command.providerId,
            bridgeLaunch,
          },
        },
        (runtime) =>
          runtime.unarchiveThread({
            bridgeLaunch,
            providerId: command.providerId,
            providerThreadId: command.providerThreadId,
            threadId: command.threadId,
          }),
      );
      return {};
    }
    case "interactive.resolve":
      return resolveInteractiveRequest(command, options);
    case "environment.attach":
      return provisionEnvironment(command, options);
    case "environment.attach.cancel":
      return cancelEnvironmentProvision(command, options);
    case "project.clone": {
      const shellEnv = options.runtimeManager.getShellEnv();
      return cloneProject({
        dataDir: options.dataDir,
        env: operationEnvironment(
          command.contributedEnv,
          { ...process.env, ...shellEnv },
          true,
        ),
        onProgress: (text) =>
          options.emitEnvironmentHookProgress?.({
            entry: { status: null, text, type: "output" },
            operationId: command.operationId,
            type: "environment.hook.progress",
          }),
        projectSlug: command.projectSlug,
        remoteUrl: command.remoteUrl,
        ...userExecutableProcessOptions(shellEnv),
        ...(command.targetPath !== undefined
          ? { targetPath: command.targetPath }
          : {}),
      });
    }
    case "workspace.commit": {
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
    }
    case "workspace.pull_request_action": {
      const entry = await requireResolvedWorkspaceForCommand({
        environmentId: command.environmentId,
        requireGit: true,
        runtimeManager: options.runtimeManager,
        workspaceContext: command.workspaceContext,
      });
      await entry.workspace.runPullRequestAction(
        command.operation === "merge"
          ? { method: command.method, operation: "merge" }
          : { operation: command.operation },
        userExecutableProcessOptions(options.runtimeManager.getShellEnv()),
      );
      return {};
    }
  }
}

async function dispatchOnlineRpcInternal(
  command: HostDaemonOnlineRpcCommand,
  options: CommandDispatchOptions,
): Promise<unknown> {
  switch (command.type) {
    case "environment.hook.run":
      return runEnvironmentHook(command, options);
    case "environment.hook.cancel":
      return cancelEnvironmentHook(command, options);
    case "desktop.browser.list_instances":
    case "desktop.browser.list_tabs":
    case "desktop.browser.create_tab":
    case "desktop.browser.reveal_tab":
    case "desktop.browser.close_tab":
    case "desktop.browser.capture_tab":
    case "desktop.browser.acquire_control":
    case "desktop.browser.open_connection":
    case "desktop.browser.release_control":
    case "desktop.browser.list_import_sources":
    case "desktop.browser.import_cookies":
      return forwardToDesktopBrowser(command, options);
    case "connect-tunnel.ensure-identity":
      if (!options.ensureConnectTunnelIdentity) {
        throw new Error("Cloudroom Connect tunnel identity is unavailable");
      }
      return options.ensureConnectTunnelIdentity();
    case "terminal.open":
      return requireTerminals(options).open(command);
    case "terminal.read":
      return requireTerminals(options).read(command);
    case "terminal.list":
      return requireTerminals(options).list();
    case "host.list_files":
      return listHostFiles(command);
    case "host.list_paths":
      return listHostPaths(command);
    case "host.mkdir":
      return mkdirHostPath(command);
    case "host.run_script":
      return runHostScript(command, options);
    case "claude.setup_token":
      return claudeSetupToken(command, options);
    case "host.move_path":
      return moveHostPath(command);
    case "host.remove_path":
      return removeHostPath(command);
    case "host.browse_directory":
      return browseHostDirectory(command);
    case "host.paths_exist":
      return checkHostPathsExist(command);
    case "project.inspect":
      return inspectProjectPath(
        command.path,
        userExecutableProcessOptions(options.runtimeManager.getShellEnv()),
      );
    case "project.clone_default_path":
      return {
        path: resolveProjectCloneDefaultPath(
          options.dataDir,
          command.projectSlug,
        ),
      };
    case "host.pick_folder":
      return pickHostFolder();
    case "plugin.host.call":
    case "plugin.host.cancel":
    case "plugin.host.dispose":
      throw new Error(`${command.type} must be routed by CommandRouter`);
    case "host.list_commands":
      return listHostCommands(command);
    case "host.list_skills":
      return listHostSkills(command, options);
    case "host.delete_skill":
      return deleteHostSkill(command, options);
    case "host.write_skill":
      return writeHostSkill(command, options);
    case "host.install_global_skills":
      return installGlobalSkills(command, options);
    case "host.global_skills_status":
      return readGlobalSkillsStatus(command, {});
    case "host.inspect_git_source":
      return inspectHostGitSource(command, options);
    case "host.list_branch_options":
      return listHostBranchOptions(command, options);
    case "host.real_folder":
      return resolveHostRealFolder(command);
    case "host.file_metadata":
      return readHostFileMetadata(command);
    case "host.read_file":
      return readHostFile(command, options);
    case "host.read_file_relative":
      return readHostRelativeFile(command);
    case "host.write_file":
      return writeHostFile(command);
    case "provider.list_models": {
      const bridgeLaunch = await resolveRuntimeBridgeLaunch(
        command.bridgeLaunch,
        options,
      );
      return options.listModels({
        bridgeLaunch,
        providerId: command.providerId,
        ...(command.cwd !== undefined ? { cwd: command.cwd } : {}),
        ...(Object.keys(command.env).length > 0 ? { env: command.env } : {}),
        ...(command.fresh ? { fresh: true } : {}),
        ...(command.restart ? { restart: true } : {}),
      });
    }
    case "provider.health": {
      const bridgeLaunch = await resolveRuntimeBridgeLaunch(
        command.bridgeLaunch,
        options,
      );
      return options.providerHealth({
        bridgeLaunch,
        providerId: command.providerId,
        ...(command.cwd !== undefined ? { cwd: command.cwd } : {}),
      });
    }
    case "provider.usage": {
      const bridgeLaunch = await resolveRuntimeBridgeLaunch(
        command.bridgeLaunch,
        options,
      );
      return options.providerUsage({
        bridgeLaunch,
        providerId: command.providerId,
        ...(command.cwd !== undefined ? { cwd: command.cwd } : {}),
      });
    }
    case "provider.installation.status": {
      const probe = () => probeProviderInstallationStatus(options, command);
      if (command.cwd !== undefined) return probe();
      // Share status probes through the per-provider gate so only one probe runs
      // at a time and an installed answer is reused (#2670).
      const signal = AbortSignal.timeout(INSTALL_STATUS_TIMEOUT_MS);
      await untilAborted(options.refreshShellEnv(), signal);
      return options.runtimeManager.providerInstallationGate.read(
        providerInstallationGateKey({
          bridgeLaunch: command.bridgeLaunch,
          providerId: command.providerId,
          requirement: command.requirement,
        }),
        probe,
        signal,
      );
    }
    case "provider.installation.run":
      return new ProviderInstallCoordinator(command, options).execute();
    case "workspace.status":
      return runGitWorkspaceQuery(command, options, async (workspace) => ({
        workspaceStatus: await workspace.getStatus({
          maxUntrackedLineStatBytes: command.maxUntrackedLineStatBytes,
          maxUntrackedLineStatFiles: command.maxUntrackedLineStatFiles,
          mergeBaseBranch: command.mergeBaseBranch,
        }),
      }));
    case "workspace.diff":
      return runGitWorkspaceQuery(command, options, async (workspace) => ({
        diff: await workspace.getDiff({
          maxDiffBytes: command.maxDiffBytes,
          maxFileListBytes: command.maxFileListBytes,
          maxUntrackedFiles: command.maxUntrackedFiles,
          target: command.target,
        }),
      }));
    case "workspace.diffFiles":
      return runGitWorkspaceQuery(command, options, (workspace) =>
        workspace.diffFiles({
          maxFiles: command.maxFiles,
          target: command.target,
        }),
      );
    case "workspace.diffPatch":
      return runGitWorkspaceQuery(command, options, async (workspace) => ({
        patches: await workspace.diffPatch({
          maxBytesPerFile: command.maxBytesPerFile,
          paths: command.paths,
          target: command.target,
        }),
      }));
    case "workspace.pull_request": {
      const resolved = await resolveWorkspaceForCommand({
        environmentId: command.environmentId,
        requireGit: true,
        runtimeManager: options.runtimeManager,
        workspaceContext: command.workspaceContext,
      });
      if (!resolved.ok) {
        return resolved.failure.code === "not_git_repo"
          ? { outcome: "absent" }
          : { message: resolved.failure.message, outcome: "unavailable" };
      }
      const pr = await resolved.entry.workspace.getPullRequest(
        userExecutableProcessOptions(options.runtimeManager.getShellEnv()),
      );
      switch (pr.outcome) {
        case "found":
          return { outcome: "available", pullRequest: pr.pullRequest };
        case "none":
          return { outcome: "absent" };
        default:
          return { message: pr.message, outcome: "unavailable" };
      }
    }
  }
}

export async function dispatchCommand<
  TType extends HostDaemonSettledCommandType,
>(
  command: Extract<HostDaemonCommand, { type: TType }>,
  options: CommandDispatchOptions,
): Promise<HostDaemonCommandResult<TType>> {
  try {
    return (await dispatchSettledInternal(
      command,
      options,
    )) as HostDaemonCommandResult<TType>;
  } catch (caught) {
    mapWorkspacePathMissing(caught);
  }
}

export async function dispatchOnlineRpcCommand<
  TType extends HostDaemonOnlineRpcCommandType,
>(
  command: Extract<HostDaemonOnlineRpcCommand, { type: TType }>,
  options: CommandDispatchOptions,
): Promise<HostDaemonOnlineRpcResult<TType>> {
  try {
    return (await dispatchOnlineRpcInternal(
      command,
      options,
    )) as HostDaemonOnlineRpcResult<TType>;
  } catch (caught) {
    mapWorkspacePathMissing(caught);
  }
}
