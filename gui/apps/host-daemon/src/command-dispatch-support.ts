import type { DesktopBrowserBroker } from "./desktop-browser-broker.js";
import type { AgentRuntimeBridgeLaunch } from "@cloudroom/agent-runtime";
import type { AvailableModel } from "@cloudroom/domain";
import type { EventSink } from "./event-sink.js";
import type {
  EnvironmentHookProgressMessage,
  HostDaemonCommand,
  ProviderHealthResult,
  ProviderUsageResult,
  HostDaemonBridgeLaunch,
  HostDaemonInjectedSkillSource,
  HostDaemonOnlineRpcCommand,
  HostDaemonConnectTunnelIdentity,
  WorkspaceContext,
} from "@cloudroom/host-daemon-contract";
import type {
  ProviderInstallationCommand,
  ProviderInstallationRunResult,
  ProviderInstallationStatus,
} from "@cloudroom/provider-bridge-protocol";
import { ensurePluginProcessDataDir } from "@cloudroom/process-utils";
import type { InteractiveResolveCommandInput } from "./interactive-request-registry.js";
import { RuntimeManager, type RuntimeEntry } from "./runtime-manager.js";
import type { FetchProjectAttachment } from "./project-attachments.js";
import type { FetchSkillTree } from "./skill-trees.js";
import type { HostDaemonLogger } from "./logger.js";
import {
  ensureCachedPluginHostArtifact,
  type FetchPluginHostArtifact,
} from "./plugin-host-artifact-cache.js";

type DispatchCommand = HostDaemonCommand | HostDaemonOnlineRpcCommand;

export type CommandOf<TType extends DispatchCommand["type"]> = Extract<
  DispatchCommand,
  { type: TType }
>;

export const noopEventSink: Pick<EventSink, "emit" | "flush"> = {
  emit: () => undefined,
  flush: async () => undefined,
};

export interface CommandDispatchOptions {
  /** Set for `environment.attach`: aborted by a cancel received after it (#2171). */
  attachCancelSignal?: AbortSignal;
  /** Aborted once the session that sent this command closes (#2858). */
  sessionSignal?: AbortSignal;
  /** An interrupting Stop for this thread is waiting behind the command now running. */
  isThreadStopPending?: (threadId: string) => boolean;
  /** A Stop, archive or delete for this thread arrived after this command. */
  isThreadEnded?: (threadId: string) => boolean;
  emitEnvironmentHookProgress?: (
    message: EnvironmentHookProgressMessage,
  ) => void;
  desktopBrowserBroker?: DesktopBrowserBroker;
  dataDir: string;
  logger: Pick<HostDaemonLogger, "debug" | "warn">;
  fetchProjectAttachment: FetchProjectAttachment;
  fetchSkillTree?: FetchSkillTree;
  fetchPluginHostArtifact?: FetchPluginHostArtifact;
  runtimeManager: RuntimeManager;
  eventSink: Pick<EventSink, "emit" | "flush">;
  listModels: (args: {
    providerId: string;
    bridgeLaunch: AgentRuntimeBridgeLaunch;
    cwd?: string;
    env?: Record<string, string>;
  }) => Promise<{
    models: AvailableModel[];
    selectedOnlyModels: AvailableModel[];
    signedOut?: boolean;
  }>;
  providerHealth: (args: {
    providerId: string;
    bridgeLaunch: AgentRuntimeBridgeLaunch;
    cwd?: string;
  }) => Promise<ProviderHealthResult>;
  providerUsage: (args: {
    providerId: string;
    bridgeLaunch: AgentRuntimeBridgeLaunch;
    cwd?: string;
  }) => Promise<ProviderUsageResult>;
  providerInstallationStatus: (args: {
    providerId: string;
    bridgeLaunch: AgentRuntimeBridgeLaunch;
    cwd?: string;
    requirement?: "thread_rewind";
  }) => Promise<ProviderInstallationStatus>;
  providerInstallationRun: (args: {
    providerId: string;
    action: "install" | "update";
    bridgeLaunch: AgentRuntimeBridgeLaunch;
    cwd?: string;
  }) => Promise<ProviderInstallationRunResult>;
  streamProviderInstallation?: (args: {
    providerId: string;
    plan: ProviderInstallationCommand;
    env?: NodeJS.ProcessEnv;
  }) => ReadableStream<Uint8Array>;
  refreshShellEnv: (options?: { force?: boolean }) => Promise<void>;
  resolveInteractiveRequest?: (
    request: InteractiveResolveCommandInput,
  ) => Promise<void>;
  ensureConnectTunnelIdentity?: () => Promise<HostDaemonConnectTunnelIdentity>;
  threadStorageRootPath: string;
}

export class CommandDispatchError extends Error {
  constructor(
    readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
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
  error: unknown,
): error is ExpectedCommandDispatchError {
  return error instanceof ExpectedCommandDispatchError;
}

const EXPECTED_ONLINE_RPC_FAILURE_CODES = new Set([
  "file_too_large",
  "provision_cancelled",
]);

export function isExpectedOnlineRpcFailureError(error: unknown): boolean {
  return (
    isExpectedCommandDispatchError(error) ||
    EXPECTED_ONLINE_RPC_FAILURE_CODES.has(getErrorCode(error))
  );
}

const MISSING_EXECUTABLE_PATTERN = /\bENOENT\b/;
const SPAWN_PATTERN = /\bspawn\b/;

export async function resolveRuntimeBridgeLaunch(
  bridgeLaunch: HostDaemonBridgeLaunch,
  options: Pick<
    CommandDispatchOptions,
    "dataDir" | "fetchPluginHostArtifact" | "logger"
  >,
): Promise<AgentRuntimeBridgeLaunch> {
  const capabilities = {
    ...bridgeLaunch.capabilities,
    permissionModes: [...bridgeLaunch.capabilities.permissionModes],
  };
  const providerOptions = { ...bridgeLaunch.providerOptions };
  const envPassthrough = [...bridgeLaunch.envPassthrough];
  const dataDir = await ensurePluginProcessDataDir({
    daemonDataDir: options.dataDir,
    pluginId: bridgeLaunch.pluginId,
    kind: "bridge-data",
  });
  if (options.fetchPluginHostArtifact === undefined) {
    throw new CommandDispatchError(
      "provider_bridge_unavailable",
      "This daemon has no plugin host artifact fetcher configured",
    );
  }
  const artifactPath = await ensureCachedPluginHostArtifact({
    dataDir: options.dataDir,
    pluginId: bridgeLaunch.pluginId,
    fetchArtifact: options.fetchPluginHostArtifact,
    digest: bridgeLaunch.source.digest,
    byteLength: bridgeLaunch.source.byteLength,
    logger: options.logger,
  });
  return {
    pluginId: bridgeLaunch.pluginId,
    dataDir,
    source: {
      kind: "artifact",
      digest: bridgeLaunch.source.digest,
      artifactPath,
    },
    capabilities,
    providerOptions,
    envPassthrough,
  };
}

/** Asks provider/installation/status. A busy machine can make one probe miss
 *  the bridge's 30 s request timeout, so it asks once more (#2251). Thread
 *  starts and status reads share this probe through the gate (#2670). */
export async function probeProviderInstallationStatus(
  options: Pick<
    CommandDispatchOptions,
    | "dataDir"
    | "fetchPluginHostArtifact"
    | "logger"
    | "providerInstallationStatus"
  >,
  args: {
    providerId: string;
    bridgeLaunch: HostDaemonBridgeLaunch;
    cwd?: string | undefined;
    requirement?: "thread_rewind" | undefined;
  },
): Promise<ProviderInstallationStatus> {
  const bridgeLaunch = await resolveRuntimeBridgeLaunch(
    args.bridgeLaunch,
    options,
  );
  const probe = () =>
    options.providerInstallationStatus({
      providerId: args.providerId,
      bridgeLaunch,
      ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
      ...(args.requirement !== undefined
        ? { requirement: args.requirement }
        : {}),
    });
  return probe().catch((error: unknown) => {
    if ((error as { code?: unknown } | null)?.code !== "rpc_timeout") {
      throw error;
    }
    return probe();
  });
}

export function getErrorCode(error: unknown): string {
  if (error instanceof CommandDispatchError) {
    return error.code;
  }
  if (isStructuredSpawnMissingExecutableError(error)) {
    return "missing_executable";
  }
  // An agent bridge's own code (`cli_missing`), carried across its JSON-RPC answer.
  if (error instanceof Error && "reason" in error && typeof error.reason === "string" && error.reason) {
    return error.reason;
  }
  if (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  if (isMessageOnlySpawnMissingExecutableError(error)) {
    return "missing_executable";
  }
  return "command_failed";
}

function isStructuredSpawnMissingExecutableError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return (
    "code" in error &&
    error.code === "ENOENT" &&
    "syscall" in error &&
    typeof error.syscall === "string" &&
    error.syscall.startsWith("spawn")
  );
}

function isMessageOnlySpawnMissingExecutableError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return (
    MISSING_EXECUTABLE_PATTERN.test(error.message) &&
    SPAWN_PATTERN.test(error.message)
  );
}

export const busyWorkspaceMessage = (path: string): string =>
  `Threads are still running in ${path}. Try again when they finish.`;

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
  const existing = await runtimeManager.getOrAwait(args.environmentId);
  if (existing) {
    if (existing.path !== args.workspaceContext.workspacePath) {
      const forgotten = await runtimeManager.forgetIdleEnvironment(
        args.environmentId,
        args.targetThreadId,
      );
      throw new ExpectedCommandDispatchError(
        "workspace_type_mismatch",
        `Loaded environment ${args.environmentId} is bound to ${existing.path}, not ${args.workspaceContext.workspacePath}${forgotten ? "" : `. ${busyWorkspaceMessage(existing.path)}`}`,
      );
    }
  }

  return runtimeManager.ensureEnvironment({
    environmentId: args.environmentId,
    ...(args.injectedSkillSources !== undefined
      ? { injectedSkillSources: args.injectedSkillSources }
      : {}),
    ...(args.targetThreadId !== undefined
      ? { targetThreadId: args.targetThreadId }
      : {}),
    ...(args.providerId !== undefined ? { providerId: args.providerId } : {}),
    workspacePath: args.workspaceContext.workspacePath,
  });
}
