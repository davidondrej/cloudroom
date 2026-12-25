import type {
  CallerAuthMode,
  CallerProofIssuer,
} from "@cloudroom/config/caller-proof";
import type { CustomProviderModel } from "@cloudroom/config/app-managed-config";
import type {
  AsyncSearchIndex,
  CloudHistoryCache,
  DbConnection,
  LiveStreamBuffer,
  ThreadHistoryStore,
} from "@cloudroom/db";
import type { FeatureFlags, ProviderNativeSkillRoots } from "@cloudroom/domain";
import type { Logger } from "@cloudroom/logger";
import type { PendingInteractionLifecycle } from "./services/interactions/pending-interactions.js";
import type { MachineAuthService } from "./services/machine-auth.js";
import type { AppVersionService } from "./services/system/app-version.js";
import type { RoomAppManagedConfigReloader } from "./services/system/app-managed-config.js";
import type { TelemetryService } from "./services/system/telemetry.js";
import type { TerminalSessionLifecycle } from "./services/terminals/terminal-session-lifecycle.js";
import type { LifecycleDedupers } from "./lifecycle-dedupers.js";
import type { NotificationHub } from "./ws/hub.js";
import type { WatchInterestCoordinator } from "./ws/watch-interests.js";
import type { WorkspaceReadCaches } from "./services/environments/workspace-read-cache.js";
import type { HostSharedPortCoordinator } from "./ws/host-shared-ports.js";
import type { SkillTreeRegistry } from "./services/skills/injected-skills.js";
import type { ProviderRegistryService } from "./services/providers/provider-registry.js";
import type { AiServiceRegistry } from "./services/ai/ai-service-registry.js";
import type { PluginHostArtifactRegistry } from "./services/plugins/plugin-host-artifact-registry.js";
import type { ProviderNativeRootsCache } from "./services/providers/native-roots.js";

export type ServerLogger = Pick<Logger, "debug" | "error" | "info" | "warn">;

export interface ServerRuntimeConfig {
  appVersion: string;
  builtinSkillsRootPath: string;
  callerAuthMode: CallerAuthMode;
  customModels: CustomProviderModel[];
  dataDir: string;
  featureFlags: FeatureFlags;
  hostDaemonPort: number;
  /** The desktop app's public key for human clicks (ADR 0260). Unset when the app didn't start this server. */
  humanClickPublicKey?: string;
  inheritedSkillsRootPaths: string[];
  inferenceFallbackModel: string;
  inferenceModel: string;
  isDevelopment: boolean;
  marketplaceUrl: string;
  openAiApiKey: string;
  serverPort: number;
  sharedSkillRoots: ProviderNativeSkillRoots;
  /** False when opted out via ROOM_TELEMETRY=false, CLOUDROOM_TELEMETRY=false, or DO_NOT_TRACK=1. */
  telemetryAllowed?: boolean;
  transcriptionModel: string;
  /** Cloudroom's own user skills folder, `~/.cloudroom/skills`. */
  userSkillsRootPath: string;
  appUrl?: string;
  devAppPort?: number;
  launchId?: string;
}

export interface AppDeps {
  config: ServerRuntimeConfig;
  db: DbConnection;
  hub: NotificationHub;
  lifecycleDedupers: LifecycleDedupers;
  logger: ServerLogger;
  machineAuth: MachineAuthService;
  pendingInteractions: PendingInteractionLifecycle;
  providerRegistry: ProviderRegistryService;
  pluginHostArtifacts: PluginHostArtifactRegistry;
  providerNativeRoots: ProviderNativeRootsCache;
  aiServices: AiServiceRegistry;
  skillTreeRegistry: SkillTreeRegistry;
  telemetry: TelemetryService;
  terminalSessions: TerminalSessionLifecycle;
  watchInterests: WatchInterestCoordinator;
  sharedPorts: HostSharedPortCoordinator;
  workspaceReadCaches: WorkspaceReadCaches;
  historyStore?: ThreadHistoryStore;
  liveStreamBuffer?: LiveStreamBuffer;
  cloudHistoryCache?: CloudHistoryCache;
  searchIndex?: AsyncSearchIndex;
}

export interface ServerAppDeps extends AppDeps {
  appVersion: AppVersionService;
  roomAppManagedConfig: RoomAppManagedConfigReloader;
  callerProofs: CallerProofIssuer;
}

export type WorkSessionDeps = Pick<
  AppDeps,
  | "config"
  | "db"
  | "hub"
  | "logger"
  | "lifecycleDedupers"
  | "machineAuth"
  | "providerRegistry"
  | "pluginHostArtifacts"
  | "aiServices"
  | "skillTreeRegistry"
  | "telemetry"
  | "historyStore"
  | "liveStreamBuffer"
  | "cloudHistoryCache"
  | "searchIndex"
>;

export type LoggedWorkSessionDeps = WorkSessionDeps & Pick<AppDeps, "logger">;

export type LoggedPendingInteractionWorkSessionDeps = WorkSessionDeps &
  Pick<AppDeps, "logger" | "pendingInteractions" | "terminalSessions">;
