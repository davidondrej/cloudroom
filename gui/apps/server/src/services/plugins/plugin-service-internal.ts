import type { DbConnection } from "@cloudroom/db";
import type {
  DynamicTool,
  PendingInteraction,
  ProviderRateLimitState,
  Thread,
  ThreadQueuedMessage,
} from "@cloudroom/domain";
import type {
  HostDaemonConnectTunnelIdentity,
  HostDaemonContributedEnvEntry,
} from "@cloudroom/host-daemon-contract";
import type {
  PluginAiServices,
  PluginClaudeSetupTokenRun,
  PluginInstructionContext,
  PluginRpcContract,
} from "@cloudroom/plugin-sdk";
import type {
  PluginApplyUpdateResult,
  PluginRuntimeStatus,
  TerminalSession,
} from "@cloudroom/server-contract";
import type { ServerLogger } from "../../types.js";
import type { HostSharedPortCoordinator } from "../../ws/host-shared-ports.js";
import type { NotificationHub } from "../../ws/hub.js";
import type { AiServiceRegistry } from "../ai/ai-service-registry.js";
import type { PendingInteractionLifecycle } from "../interactions/pending-interactions.js";
import type { MachineEnrollmentService } from "../machines/machine-services.js";
import type { ProviderRegistryService } from "../providers/provider-registry.js";
import type { TelemetryService } from "../system/telemetry.js";
import type { BundledPluginRegistration } from "./builtin-registry.js";
import type { PluginManifest } from "./manifest.js";
import type {
  PluginApiHandle,
  PluginBackgroundServiceRecord,
  PluginMentionTrigger,
} from "./plugin-api.js";
import type { PluginHostArtifactRegistry } from "./plugin-host-artifact-registry.js";

type PluginServiceState = "running" | "backoff" | "stopped";

export interface ServiceRuntime {
  record: PluginBackgroundServiceRecord;
  state: PluginServiceState;
  controller: AbortController | null;
  current: Promise<void> | null;
  restartTimer: NodeJS.Timeout | null;
  consecutiveCrashes: number;
  startedAt: number;
  disposed: boolean;
}

export interface LoadedPlugin {
  manifest: PluginManifest;
  handle: PluginApiHandle;
  services: ServiceRuntime[];
}

export interface PluginHostArtifactSnapshot {
  path: string;
  byteLength: number;
  digest: string;
  generation: string;
  /** Packaged builtins keep loaded bytes in memory so app updates cannot swap them mid-run. */
  bytes?: Uint8Array<ArrayBuffer>;
}

export interface PluginServiceDeps {
  platform?: NodeJS.Platform;
  machineEnrollments?: MachineEnrollmentService;
  db: DbConnection;
  sharedPorts?: Pick<
    HostSharedPortCoordinator,
    | "declareSharedPorts"
    | "validateSharedPortDeclaration"
    | "replaceDeclarationsForOwner"
    | "clearDeclarationsForOwner"
  >;
  ensureSharedPortTunnel?: (
    hostId: string,
  ) => Promise<HostDaemonConnectTunnelIdentity>;
  providerRegistry?: ProviderRegistryService;
  pluginHostArtifacts?: PluginHostArtifactRegistry;
  aiServices: AiServiceRegistry;
  onSettingsChanged?: (pluginId: string) => void;
  onPluginUnregistered?: (pluginId: string) => void;
  requestQueueDrain?: () => void;
  hub: Pick<
    NotificationHub,
    "getDaemonSessionIdForHost" | "notifyPluginSignal" | "notifySystem"
  >;
  logger: ServerLogger;
  telemetry: TelemetryService;
  pendingInteractions?: Pick<
    PendingInteractionLifecycle,
    | "requestPluginInteraction"
    | "interruptPluginInteractions"
    | "setPluginDirectory"
  >;
  getAppUrl?: () => string | null;
  dataDir: string;
  appVersion: string;
  bundledPlugins?: readonly BundledPluginRegistration[];
  watchBuiltinPluginSources?: boolean;
  loadTimeoutMs?: number;
  installHandlerTimeoutMs?: number;
  serviceStopTimeoutMs?: number;
  serviceRestartBaseMs?: number;
  mentionSearchTimeoutMs?: number;
  mentionResolveTimeoutMs?: number;
  providerEnvResolveTimeoutMs?: number;
  stabilizationWindowMs?: number;
  artifactRetentionMs?: number;
  now?: () => number;
  scheduleStabilizationWindow?: (
    durationMs: number,
    onElapsed: () => void,
  ) => () => void;
  scheduleUpdateCheck?: (
    delayMs: number,
    onElapsed: () => Promise<void>,
  ) => () => void;
  afterPluginRollbackStateRestored?: (args: {
    pluginId: string;
    snapshotId: string;
  }) => Promise<void>;
  afterArtifactPromoted?: (args: {
    pluginId: string;
    artifactId: string;
    path: string;
  }) => Promise<void>;
  onArtifactMaterialize?: (args: { path: string }) => void;
  claudeSetupToken?: () => PluginClaudeSetupTokenRun;
  completeInference?: PluginAiServices["complete"];
  callPluginHost?: (args: {
    pluginId: string;
    contract: PluginRpcContract;
    method: string;
    input: unknown;
    hostId: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    artifact: PluginHostArtifactSnapshot;
  }) => Promise<unknown>;
  disposePluginHost?: (args: {
    pluginId: string;
    generation: string;
  }) => Promise<void>;
}

export interface PluginAgentToolContribution {
  pluginId: string;
  tool: DynamicTool;
  instructions: string | null;
}

export interface PluginInstructionContribution {
  pluginId: string;
  provider: (ctx: PluginInstructionContext) => string | null;
}

export interface PluginResolvedAgentConfiguration {
  tools: PluginAgentToolContribution[];
  selectedSkillIdsByPlugin: ReadonlyMap<string, ReadonlySet<string>>;
  dynamicInstructions: Array<{ pluginId: string; text: string }>;
}

export interface PluginResolvedProviderEnv {
  entries: HostDaemonContributedEnvEntry[];
}

export interface PluginResolvedProviderEnvHealth {
  label: string;
  statusMessage: string;
}

export interface PluginMentionProviderContribution {
  pluginId: string;
  id: string;
  label: string;
  triggers: readonly PluginMentionTrigger[];
}

export interface PluginMentionSearchItem {
  itemId: string;
  title: string;
  subtitle: string | null;
  icon: string | null;
}

export interface PluginMentionSearchGroup {
  pluginId: string;
  providerId: string;
  label: string;
  items: PluginMentionSearchItem[];
}

export type PluginMentionResolveResult =
  | {
      ok: true;
      context: string;
      images: Array<
        | { type: "image"; url: string; context?: string }
        | { type: "localImage"; path: string; context?: string }
      >;
    }
  | { ok: false; error: string };

export interface PluginThreadEventEmitter {
  emitThreadEvents(threadId: string): void;
  emitTerminalInput(terminal: TerminalSession): void;
  emitProviderRateLimits(
    threadId: string,
    rateLimits: ProviderRateLimitState,
    observedAtMs: number,
  ): void;
  emitThreadCreated(thread: Thread): void;
  emitThreadActive(thread: Thread): void;
  emitThreadIdle(thread: Thread): void;
  emitThreadFailed(thread: Thread): void;
  emitThreadArchived(thread: Thread): void;
  emitThreadUnarchived(thread: Thread): void;
  emitThreadParentChanged(
    thread: Thread,
    previousParentThreadId: string | null,
  ): void;
  emitThreadDeleted(thread: Thread): void;
  emitInteractionPending(thread: Thread, interaction: PendingInteraction): void;
  emitMessageQueued(entry: ThreadQueuedMessage): void;
  emitMessageDispatched(entry: ThreadQueuedMessage): void;
  emitMessageCancelled(entry: ThreadQueuedMessage): void;
  emitTurnFailed(threadId: string): void;
  turnFailuresSettled(): Promise<void> | null;
}

export type PluginWireLookup<T> =
  | { outcome: "unknown-plugin" }
  | {
      outcome: "not-running";
      status: PluginRuntimeStatus;
      detail: string | null;
    }
  | { outcome: "not-found" }
  | { outcome: "found"; value: T };

export type PluginApplyUpdateOutcome =
  | { ok: true; result: PluginApplyUpdateResult }
  | { ok: false; error: string };
