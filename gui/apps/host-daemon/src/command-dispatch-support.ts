import type { AgentRuntimeBridgeLaunch } from "@cloudroom/agent-runtime";
import type { AvailableModel } from "@cloudroom/domain";
import type {
  EnvironmentHookProgressMessage,
  HostDaemonBridgeLaunch,
  HostDaemonCommand,
  HostDaemonConnectTunnelIdentity,
  HostDaemonInjectedSkillSource,
  HostDaemonOnlineRpcCommand,
  HostDaemonOnlineRpcCommandType,
  ProviderHealthResult,
  ProviderUsageResult,
  WorkspaceContext,
} from "@cloudroom/host-daemon-contract";
import { ensurePluginProcessDataDir } from "@cloudroom/process-utils";
import type {
  ProviderInstallationCommand,
  ProviderInstallationRunResult,
  ProviderInstallationStatus,
} from "@cloudroom/provider-bridge-protocol";
import type { DesktopBrowserBroker } from "./desktop-browser-broker.js";
import type { EventSink } from "./event-sink.js";
import type { InteractiveResolveCommandInput } from "./interactive-request-registry.js";
import type { HostDaemonLogger } from "./logger.js";
import {
  ensureCachedPluginHostArtifact,
  type FetchPluginHostArtifact,
} from "./plugin-host-artifact-cache.js";
import type { FetchProjectAttachment } from "./project-attachments.js";
import type { RuntimeEntry, RuntimeManager } from "./runtime-manager.js";
import type { FetchSkillTree } from "./skill-trees.js";
import type { TerminalManager } from "./terminals/terminal-manager.js";

type DaemonCommandUnion = HostDaemonCommand | HostDaemonOnlineRpcCommand;

export type CommandOf<K extends DaemonCommandUnion["type"]> = Extract<
  DaemonCommandUnion,
  { type: K }
>;

export type OnlineRpcCommandType = HostDaemonOnlineRpcCommandType;

export const noopEventSink: Pick<EventSink, "emit" | "flush"> = {
  emit() {},
  async flush() {},
};

export interface CommandDispatchOptions {
  /** Set for `environment.attach`: aborted by a cancel received after it (#2171). */
  attachCancelSignal?: AbortSignal;
  /** Aborted once the session that sent this command closes (#2858). */
  sessionSignal?: AbortSignal;
  dataDir: string;
  desktopBrowserBroker?: DesktopBrowserBroker;
  emitEnvironmentHookProgress?: (
    message: EnvironmentHookProgressMessage,
  ) => void;
  ensureConnectTunnelIdentity?: () => Promise<HostDaemonConnectTunnelIdentity>;
  eventSink: Pick<EventSink, "emit" | "flush">;
  fetchPluginHostArtifact?: FetchPluginHostArtifact;
  fetchProjectAttachment: FetchProjectAttachment;
  fetchSkillTree?: FetchSkillTree;
  isThreadEnded?: (threadId: string) => boolean;
  isThreadStopPending?: (threadId: string) => boolean;
  listModels: (args: {
    bridgeLaunch: AgentRuntimeBridgeLaunch;
    cwd?: string;
    env?: Record<string, string>;
    fresh?: boolean;
    providerId: string;
    restart?: boolean;
  }) => Promise<{
    models: AvailableModel[];
    selectedOnlyModels: AvailableModel[];
    signedOut?: boolean;
  }>;
  logger: Pick<HostDaemonLogger, "debug" | "warn">;
  providerHealth: (args: {
    bridgeLaunch: AgentRuntimeBridgeLaunch;
    cwd?: string;
    providerId: string;
  }) => Promise<ProviderHealthResult>;
  providerInstallationRun: (args: {
    action: "install" | "update";
    bridgeLaunch: AgentRuntimeBridgeLaunch;
    cwd?: string;
    providerId: string;
  }) => Promise<ProviderInstallationRunResult>;
  providerInstallationStatus: (args: {
    bridgeLaunch: AgentRuntimeBridgeLaunch;
    cwd?: string;
    providerId: string;
    requirement?: "thread_rewind";
  }) => Promise<ProviderInstallationStatus>;
  providerUsage: (args: {
    bridgeLaunch: AgentRuntimeBridgeLaunch;
    cwd?: string;
    providerId: string;
  }) => Promise<ProviderUsageResult>;
  refreshShellEnv: (options?: { force?: boolean }) => Promise<void>;
  resolveInteractiveRequest?: (
    request: InteractiveResolveCommandInput,
  ) => Promise<void>;
  runtimeManager: RuntimeManager;
  streamProviderInstallation?: (args: {
    env?: NodeJS.ProcessEnv;
    plan: ProviderInstallationCommand;
    providerId: string;
  }) => ReadableStream<Uint8Array>;
  terminals?: Pick<TerminalManager, "list" | "open" | "read">;
  threadStorageRootPath: string;
}

export class CommandDispatchError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.name = "CommandDispatchError";
  }
}

export class ExpectedCommandDispatchError extends CommandDispatchError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = "ExpectedCommandDispatchError";
  }
}

export function isExpectedCommandDispatchError(
  thrown: unknown,
): thrown is ExpectedCommandDispatchError {
  return thrown instanceof ExpectedCommandDispatchError;
}

export function isExpectedOnlineRpcFailureError(thrown: unknown): boolean {
  if (isExpectedCommandDispatchError(thrown)) return true;
  const code = getErrorCode(thrown);
  return code === "file_too_large" || code === "provision_cancelled";
}

function readStringProperty(target: object, key: string): string | null {
  const value: unknown = Reflect.get(target, key);
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function getErrorCode(thrown: unknown): string {
  if (thrown instanceof CommandDispatchError) return thrown.code;
  if (!(thrown instanceof Error)) return "command_failed";

  const code = readStringProperty(thrown, "code");
  const syscall = readStringProperty(thrown, "syscall");
  if (code === "ENOENT" && syscall?.startsWith("spawn")) {
    return "missing_executable";
  }

  const reason = readStringProperty(thrown, "reason");
  if (reason !== null) return reason;
  if (code !== null) return code;

  if (/\bENOENT\b/.test(thrown.message) && /\bspawn\b/.test(thrown.message)) {
    return "missing_executable";
  }
  return "command_failed";
}

export function busyWorkspaceMessage(workspacePath: string): string {
  return `Threads are still running in ${workspacePath}. Try again when they finish.`;
}

export async function resolveRuntimeBridgeLaunch(
  bridgeLaunch: HostDaemonBridgeLaunch,
  options: Pick<
    CommandDispatchOptions,
    "dataDir" | "fetchPluginHostArtifact" | "logger"
  >,
): Promise<AgentRuntimeBridgeLaunch> {
  if (!options.fetchPluginHostArtifact) {
    throw new CommandDispatchError(
      "provider_bridge_unavailable",
      "This daemon has no plugin host artifact fetcher configured",
    );
  }

  const [dataDir, artifactPath] = await Promise.all([
    ensurePluginProcessDataDir({
      daemonDataDir: options.dataDir,
      kind: "bridge-data",
      pluginId: bridgeLaunch.pluginId,
    }),
    ensureCachedPluginHostArtifact({
      byteLength: bridgeLaunch.source.byteLength,
      dataDir: options.dataDir,
      digest: bridgeLaunch.source.digest,
      fetchArtifact: options.fetchPluginHostArtifact,
      logger: options.logger,
      pluginId: bridgeLaunch.pluginId,
    }),
  ]);

  return {
    capabilities: {
      ...bridgeLaunch.capabilities,
      permissionModes: [...bridgeLaunch.capabilities.permissionModes],
    },
    dataDir,
    envPassthrough: [...bridgeLaunch.envPassthrough],
    pluginId: bridgeLaunch.pluginId,
    providerOptions: { ...bridgeLaunch.providerOptions },
    source: {
      artifactPath,
      digest: bridgeLaunch.source.digest,
      kind: "artifact",
    },
  };
}

/**
 * Probes a provider's CLI installation status. A cold bridge start can hit
 * the bridge's 30 s request timeout, so it asks once more (#2251). Thread
 * starts and status reads share this probe through the gate (#2670).
 */
export async function probeProviderInstallationStatus(
  options: Pick<
    CommandDispatchOptions,
    | "dataDir"
    | "fetchPluginHostArtifact"
    | "logger"
    | "providerInstallationStatus"
  >,
  args: {
    bridgeLaunch: HostDaemonBridgeLaunch;
    cwd?: string | undefined;
    providerId: string;
    requirement?: "thread_rewind" | undefined;
  },
): Promise<ProviderInstallationStatus> {
  const bridgeLaunch = await resolveRuntimeBridgeLaunch(
    args.bridgeLaunch,
    options,
  );
  const payload = {
    bridgeLaunch,
    providerId: args.providerId,
    ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
    ...(args.requirement !== undefined
      ? { requirement: args.requirement }
      : {}),
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await options.providerInstallationStatus(payload);
    } catch (caught) {
      const isTimeout =
        typeof caught === "object" &&
        caught !== null &&
        Reflect.get(caught, "code") === "rpc_timeout";
      if (!isTimeout || attempt === 1) throw caught;
    }
  }
  throw new Error("Unreachable provider installation probe state");
}

export async function requireWorkspaceEnvironment(
  args: {
    environmentId: string;
    injectedSkillSources?: readonly HostDaemonInjectedSkillSource[];
    providerId?: string;
    targetThreadId?: string;
    workspaceContext: WorkspaceContext;
  },
  runtimeManager: RuntimeManager,
): Promise<RuntimeEntry> {
  const mismatch = (path: string, hint = "") =>
    new ExpectedCommandDispatchError(
      "workspace_type_mismatch",
      `Loaded environment ${args.environmentId} is bound to ${path}, not ${args.workspaceContext.workspacePath}${hint}`,
    );
  const current = await runtimeManager.getOrAwait(args.environmentId);
  if (current && current.path !== args.workspaceContext.workspacePath) {
    const forgot = await runtimeManager.forgetIdleEnvironment(
      args.environmentId,
      args.targetThreadId,
    );
    // Threads follow a renamed project folder (#5685). A different existing folder is still a mismatch.
    if (
      !forgot ||
      args.targetThreadId === undefined ||
      (await runtimeManager.workspacePathExists(current.path))
    ) {
      const hint = forgot ? "" : `. ${busyWorkspaceMessage(current.path)}`;
      throw mismatch(current.path, hint);
    }
  }

  const entry = await runtimeManager.ensureEnvironment({
    environmentId: args.environmentId,
    workspacePath: args.workspaceContext.workspacePath,
    ...(args.injectedSkillSources !== undefined
      ? { injectedSkillSources: args.injectedSkillSources }
      : {}),
    ...(args.providerId !== undefined ? { providerId: args.providerId } : {}),
    ...(args.targetThreadId !== undefined
      ? { targetThreadId: args.targetThreadId }
      : {}),
  });
  // Another command can load the environment while the old runtime shuts down.
  if (entry.path !== args.workspaceContext.workspacePath) {
    throw mismatch(entry.path);
  }
  return entry;
}
