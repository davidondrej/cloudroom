import type {
  PermissionMode,
  AvailableModel,
  ClientTurnRequestId,
  DynamicTool,
  InstructionMode,
  JsonObject,
  PendingInteractionCreate,
  PendingInteractionResolution,
  PromptInput,
  ProviderFork,
  ProviderRecoveryKind,
  RuntimeThreadExecutionOptions,
  ThreadEvent,
  ToolCallRequest,
  ToolCallResponse,
} from "@cloudroom/domain";
import type {
  ProviderHealthResult,
  ProviderInstallationRunResult,
  ProviderInstallationStatus,
  ProviderUsageResult,
  SkillsConfigureRoot,
} from "@cloudroom/provider-bridge-protocol";

export type AgentRuntimeShellEnvironment = Record<string, string>;

export interface AgentRuntimeContributedEnvEntry {
  name: string;
  value: string | { serverPath: string };
  source: { plugin: string } | { core: "machine-git" | "machine-environment" };
  reason: string;
  /** Cloudroom's DeepAPI key, dropped when this computer has its own (#3119). */
  deepapiFallback?: true;
}

export type AgentRuntimeExecutionOptions = RuntimeThreadExecutionOptions;

export type AgentRuntimeSkillRoot = SkillsConfigureRoot;

export interface AgentRuntimeProcessExitThreadState {
  activeTurnId: string | null;
  pendingTurnStart: boolean;
  providerThreadId: string | null;
  threadId: string;
}

export interface AgentRuntimeProcessExitInfo {
  providerId: string;
  pid?: number;
  threads: AgentRuntimeProcessExitThreadState[];
  code: number | null;
  expected: boolean;
  signal: string | null;
  stderr: string | null;
}

export interface AgentRuntimeOptions {
  workspacePath: string;

  additionalWorkspaceWriteRoots?: readonly string[];

  env?: Record<string, string>;

  shellEnv?: AgentRuntimeShellEnvironment;

  threadStorageRootPath?: string;

  bridgeBundleDir?: string;
  turnStartWatchdog?: {
    thresholdMs?: number;
    intervalMs?: number;
    stopAfterMs?: number;
  };
  /** Checked on the turn-start watchdog's interval. */
  turnSilenceWatchdog?: { thresholdMs?: number };
  rateLimitRetry?: { delaysMs?: readonly number[] };
  threadCreation?: { requestTimeoutMs?: number };

  skillRoots?: readonly AgentRuntimeSkillRoot[];

  onEvent: (event: ThreadEvent) => void;

  onToolCall: (
    request: ToolCallRequest,
    signal?: AbortSignal,
  ) => Promise<ToolCallResponse>;

  onInteractiveRequest?: (
    request: PendingInteractionCreate,
    signal?: AbortSignal,
  ) => Promise<PendingInteractionResolution>;

  onStderr?: (line: string, threadId?: string) => void;

  /** One line worth a host log, such as Windows blocking a bridge launch. */
  onWarning?: (message: string) => void;

  /** A configuration warning for a new session, such as Git too old for Cloudroom's commit hook (#3480). */
  sessionWarning?: (args: {
    providerId: string;
    env: Readonly<Record<string, string>>;
  }) => string | null;

  onProcessExit?: (info: AgentRuntimeProcessExitInfo) => void;

  onProviderRecovery?: (hint: AgentRuntimeProviderRecoveryHint) => void;
}

export interface AgentRuntimeProviderRecoveryHint {
  providerId: string;
  threadId?: string;
  kind: ProviderRecoveryKind;
  message: string;
  retryable: boolean;
}

export interface AgentRuntimeBridgeLaunch {
  pluginId: string;
  dataDir: string;
  source: { kind: "artifact"; digest: string; artifactPath: string };
  capabilities: {
    providerInstallation: boolean;
    supportsServiceTier: boolean;
    permissionModes: PermissionMode[];
    supportsThreadArchive: boolean;
    supportsThreadRename: boolean;
    fork: ProviderFork;
  };
  providerOptions: JsonObject;
  envPassthrough: readonly string[];
}

export interface EnsureProviderArgs {
  bridgeLaunch: AgentRuntimeBridgeLaunch;
  providerId: string;
}

export interface StartThreadArgs {
  bridgeLaunch: AgentRuntimeBridgeLaunch;
  environmentId: string;
  threadId: string;
  projectId: string;
  providerId: string;
  contributedEnv?: readonly AgentRuntimeContributedEnvEntry[];
  clientRequestId?: ClientTurnRequestId;
  input?: PromptInput[];
  options: AgentRuntimeExecutionOptions;
  instructions?: string;
  dynamicTools?: DynamicTool[];
  disallowedTools?: readonly string[];
  instructionMode?: InstructionMode;
  fork?: {
    sourceProviderThreadId: string;
    sourceProviderCheckpointId?: string;
  };
  /** A message edit replaces this native session and keeps its Goal (#857). */
  replacesProviderThreadId?: string;
}

export interface StartThreadResult {
  providerThreadId: string;
}

interface PrepareThreadRewindArgs {
  bridgeLaunch: AgentRuntimeBridgeLaunch;
  environmentId: string;
  threadId: string;
  leaseId: string;
  projectId: string;
  providerId: string;
  contributedEnv?: readonly AgentRuntimeContributedEnvEntry[];
  sourceProviderThreadId: string;
  retainThroughProviderCheckpoint: string;
  options: AgentRuntimeExecutionOptions;
  instructions?: string;
  dynamicTools?: DynamicTool[];
  disallowedTools?: readonly string[];
  instructionMode?: InstructionMode;
}

interface PrepareThreadRewindResult {
  providerThreadId: string;
}

interface DiscardThreadRewindArgs {
  leaseId: string;
}

export interface ResumeThreadArgs {
  bridgeLaunch: AgentRuntimeBridgeLaunch;
  environmentId: string;
  threadId: string;
  projectId?: string;
  providerThreadId?: string;
  providerId: string;
  contributedEnv?: readonly AgentRuntimeContributedEnvEntry[];
  options: AgentRuntimeExecutionOptions;
  instructions?: string;
  dynamicTools?: DynamicTool[];
  disallowedTools?: readonly string[];
  instructionMode?: InstructionMode;
}

export interface ResumeThreadResult {
  providerThreadId: string;
}

export interface RunTurnArgs {
  threadId: string;
  input: PromptInput[];
  clientRequestId: ClientTurnRequestId;
  options: AgentRuntimeExecutionOptions;
  contributedEnv?: readonly AgentRuntimeContributedEnvEntry[];
  instructions?: string;
}

export interface SteerTurnArgs {
  threadId: string;
  expectedTurnId: string;
  input: PromptInput[];
  clientRequestId: ClientTurnRequestId;
  options: AgentRuntimeExecutionOptions;
  contributedEnv?: readonly AgentRuntimeContributedEnvEntry[];
  instructions?: string;
  /** Interrupt the active turn immediately (human steers); false/omitted soft-queues (e.g. child notices). */
  interrupt?: boolean;
}

interface SteerTurnAppliedResult {
  status: "steered";
}

interface SteerTurnStaleResult {
  status: "stale";
  activeTurnId: string | null;
}

export type SteerTurnResult = SteerTurnAppliedResult | SteerTurnStaleResult;

export interface StopThreadArgs {
  threadId: string;
  /** The provider may stay alive, ready for the thread's next turn. */
  keepSession?: boolean;
}

export interface StopThreadResult {
  providerCheckpointId: string | null;
}

export interface AgentRuntimeProviderSession {
  providerId: string;
  providerThreadId: string;
}

export interface WaitForActiveTurnArgs {
  timeoutMs: number;
}

export interface ReapIdleProviderSessionsArgs {
  idleForMs: number;
  nowMs: number;
  threadId?: string;
  /** Archive's cleanup: free the session even while its background commands run, ending them (#4194). */
  endBackgroundWork?: true;
  /** True keeps the thread's session like open background work: a wake will prompt it again (#4475). */
  keepsSession?: (threadId: string) => boolean;
  runThreadExclusive?: (
    threadId: string,
    work: () => Promise<ReapedIdleProviderSession | null>,
  ) => Promise<ReapedIdleProviderSession | null>;
}

export interface ReapedIdleProviderSession {
  idleForMs: number;
  providerId: string;
  providerThreadId: string;
  threadId: string;
}

export interface ReapIdleProviderSessionsResult {
  reapedSessions: ReapedIdleProviderSession[];
}

export interface RenameThreadArgs {
  threadId: string;
  title: string;
}

interface ClearThreadGoalArgs {
  threadId: string;
}

export interface SetThreadGoalArgs {
  threadId: string;
  status?: "active" | "paused";
  objective?: string;
}

interface ArchiveThreadArgs {
  bridgeLaunch: AgentRuntimeBridgeLaunch;
  providerId: string;
  providerThreadId: string;
  threadId: string;
}

interface UnarchiveThreadArgs {
  bridgeLaunch: AgentRuntimeBridgeLaunch;
  providerId: string;
  providerThreadId: string;
  threadId: string;
}

export interface ListModelsArgs {
  providerId: string;
  bridgeLaunch: AgentRuntimeBridgeLaunch;
  cwd?: string;
  restart?: boolean;
  /** Skips the bridge's own cached list (#1236). */
  fresh?: boolean;
  /** The login to list with. */
  env?: Record<string, string>;
}

interface ProviderMaintenanceArgs {
  providerId: string;
  bridgeLaunch: AgentRuntimeBridgeLaunch;
  cwd?: string;
}

interface ProviderInstallationStatusArgs extends ProviderMaintenanceArgs {
  requirement?: "thread_rewind";
}

export interface AgentRuntime {
  ensureProvider(args: EnsureProviderArgs): Promise<void>;

  startThread(args: StartThreadArgs): Promise<StartThreadResult>;

  prepareThreadRewind(
    args: PrepareThreadRewindArgs,
  ): Promise<PrepareThreadRewindResult>;

  discardThreadRewind(args: DiscardThreadRewindArgs): Promise<void>;

  resumeThread(args: ResumeThreadArgs): Promise<ResumeThreadResult>;

  runTurn(args: RunTurnArgs): Promise<void>;

  steerTurn(args: SteerTurnArgs): Promise<SteerTurnResult>;

  stopThread(args: StopThreadArgs): Promise<StopThreadResult>;

  clearThreadGoal(args: ClearThreadGoalArgs): Promise<{ cleared: boolean }>;

  setThreadGoal(args: SetThreadGoalArgs): Promise<void>;

  renameThread(args: RenameThreadArgs): Promise<void>;

  archiveThread(args: ArchiveThreadArgs): Promise<void>;

  unarchiveThread(args: UnarchiveThreadArgs): Promise<void>;

  listModels(args: ListModelsArgs): Promise<{
    models: AvailableModel[];
    selectedOnlyModels: AvailableModel[];
    signedOut?: boolean;
  }>;

  providerHealth(args: ProviderMaintenanceArgs): Promise<ProviderHealthResult>;

  providerUsage(args: ProviderMaintenanceArgs): Promise<ProviderUsageResult>;

  providerInstallationStatus(
    args: ProviderInstallationStatusArgs,
  ): Promise<ProviderInstallationStatus>;

  providerInstallationRun(
    args: ProviderMaintenanceArgs & { action: "install" | "update" },
  ): Promise<ProviderInstallationRunResult>;

  listRunningProviders(): string[];

  /** Releases maintenance-only provider bridges while preserving provider sessions that own threads. */
  shutdownIdleMaintenanceProviders?(): Promise<void>;

  /** Shuts down one idle provider bridge process without tearing down the rest of the runtime. */
  shutdownProvider?(args: {
    providerId: string;
    bridgeLaunch: AgentRuntimeBridgeLaunch;
  }): Promise<void>;

  /** Sends a provider's newer skill catalog to its running bridges and to later ones (#4264). */
  configureSkillRoots?(args: {
    providerId: string;
    roots: readonly AgentRuntimeSkillRoot[];
  }): Promise<void>;

  getActiveTurnId(threadId: string): string | null;

  waitForActiveTurn(
    threadId: string,
    args: WaitForActiveTurnArgs,
  ): Promise<string | null>;

  getProviderSession(threadId: string): AgentRuntimeProviderSession | null;

  reapIdleProviderSessions(
    args: ReapIdleProviderSessionsArgs,
  ): Promise<ReapIdleProviderSessionsResult>;

  hasThread(threadId: string): boolean;

  /**
   * Tells the thread's bridge that a Stop or Archive waits behind its current
   * command. `stop`: a Stop, so a turn that reaches the bridge first must not run.
   */
  notifyThreadStopRequested?(threadId: string, stop?: boolean): void;

  /** Whether a keep-session stop also ends a turn that was sent but has not opened yet. */
  stopsUnopenedTurns?(threadId: string): boolean;

  getLiveThreadIds(): string[];

  hasOpenBackgroundWork(): boolean;

  /** A message edit's staged copy of the thread's agent, until it is discarded (#607). */
  hasStagedRewind?(threadId: string): boolean;

  shutdown(): Promise<void>;
}
