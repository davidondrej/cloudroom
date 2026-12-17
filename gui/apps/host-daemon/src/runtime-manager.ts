import { readlinkSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import {
  FNM_SHELL_LINK,
  createAgentRuntime,
  type AgentRuntime,
  type AgentRuntimeOptions,
  type AgentRuntimeSkillRoot,
  type AgentRuntimeProcessExitInfo,
  type ReapedIdleProviderSession,
} from "@cloudroom/agent-runtime";
import type { Logger } from "@cloudroom/logger";
import type {
  PendingInteractionCreate,
  PendingInteractionResolution,
  ThreadEvent,
} from "@cloudroom/domain";
import { threadScope, turnScope } from "@cloudroom/domain";
import type {
  HostDaemonActiveThread,
  HostDaemonContributedEnvEntry,
  HostDaemonLoadedEnvironment,
  HostDaemonInjectedSkillSource,
} from "@cloudroom/host-daemon-contract";
import type {
  DataDirSkillsWatchError,
  HostWatcher,
  InjectedSkillsObservedChange,
} from "@cloudroom/host-watcher";
import {
  provisionWorkspace,
  WorkspaceError,
  type HostWorkspace,
  type ProvisionWorkspaceArgs,
} from "@cloudroom/host-workspace";
import {
  cleanupInjectedSkillStagingDirs,
  EMPTY_SKILL_CATALOG_HASH,
  stageInjectedSkillSources,
  type InjectedSkillsLogger,
} from "./injected-skills.js";
import {
  createProviderInstallationGate,
  PROVIDER_INSTALLATION_GATE_TTL_MS,
  type ProviderInstallationGate,
} from "./provider-installation-gate.js";
import type { FetchSkillTree } from "./skill-trees.js";
import { userExecutableProcessOptions } from "./user-executable-env.js";
import { captureEnvironmentHookScripts } from "./environment-hook-scripts.js";
import { runSetupScript } from "./environment-lifecycle-script.js";
import { runInSerialLane } from "./serial-lane.js";

type StopWatching = () => void | Promise<void>;

const STOP_WATCHING: StopWatching = () => undefined;
const PROVIDER_MAINTENANCE_WORKSPACE_DIR = "provider-maintenance-workspace";
const PROVIDER_MAINTENANCE_IDLE_TIMEOUT_MS = 60_000;
const PROVIDER_PROCESS_EXIT_DETAIL_MAX_LENGTH = 4000;

interface RuntimeSkillConfig {
  catalogHash: string;
  skillRoots: readonly AgentRuntimeSkillRoot[];
}

interface CreateEntryArgs extends Omit<
  EnsureEnvironmentArgs,
  "injectedSkillSources" | "targetThreadId"
> {
  provisionSignal: AbortSignal;
  skillConfig: RuntimeSkillConfig | null;
}

interface EnsureCompatibleEntryArgs {
  entry: RuntimeEntry;
  providerId?: string;
  skillConfig: RuntimeSkillConfig | null;
  targetThreadId?: string;
}

interface ReplaceEntryForSkillCatalogArgs {
  entry: RuntimeEntry;
  skillConfig: RuntimeSkillConfig;
  targetThreadId?: string;
}

interface SkillCatalogConflictErrorArgs {
  environmentId: string;
  activeCatalogHash: string | null;
  requestedCatalogHash: string;
}

export class SkillCatalogConflictError extends Error {
  constructor(args: SkillCatalogConflictErrorArgs) {
    super(
      `Daemon bug: a command targeting no thread carried injected skill sources into busy environment ${args.environmentId} (active catalog ${args.activeCatalogHash ?? "none"}, requested ${args.requestedCatalogHash})`,
    );
    this.name = "SkillCatalogConflictError";
  }
}

function formatProviderProcessExitStatus(
  info: AgentRuntimeProcessExitInfo,
): string {
  if (info.signal) {
    return `signal ${info.signal}`;
  }
  if (info.code !== null) {
    return `code ${info.code}`;
  }
  return "unknown status";
}

const KILL_SIGNALS = new Set([
  "SIGKILL",
  "SIGTERM",
  "SIGINT",
  "SIGHUP",
  "SIGQUIT",
]);

// One process serves every thread of an environment on a provider, so a signal
// exit names it and how many threads it took down. The sender is not known:
// any program, the system or a Cloudroom cleanup can send a kill, and other
// signals (SIGABRT, SIGSEGV...) mean the process crashed. The message reaches
// parent threads, so it never carries stderr.
function buildProviderProcessExitMessage(
  info: AgentRuntimeProcessExitInfo,
): string {
  if (!info.signal) {
    return `Provider "${info.providerId}" exited unexpectedly with ${formatProviderProcessExitStatus(info)}`;
  }
  const count = info.threads.length;
  const owner = `${info.pid === undefined ? "its process" : `process ${info.pid}`}, shared by ${count} thread${count === 1 ? "" : "s"},`;
  return KILL_SIGNALS.has(info.signal)
    ? `Provider "${info.providerId}" exited unexpectedly: ${owner} was killed with ${info.signal} (sender unknown).`
    : `Provider "${info.providerId}" exited unexpectedly: ${owner} crashed with ${info.signal}.`;
}

function buildProviderProcessExitDetail(
  info: AgentRuntimeProcessExitInfo,
): string | undefined {
  if (!info.stderr) {
    return undefined;
  }
  return `stderr:\n${info.stderr.slice(-PROVIDER_PROCESS_EXIT_DETAIL_MAX_LENGTH)}`;
}

export interface RuntimeEntry {
  environmentId: string;
  runtime: AgentRuntime;
  skillCatalogHash: string | null;
  lastWarnedStaleSkillCatalogHash: string | null;
  /** Per provider (#4264): the newer catalog its bridges took, and the last one that failed to send (warned once). */
  resentSkillCatalogs: Map<
    string,
    { sent: string | null; failed: string | null }
  >;
  /** Each catalog sent to it: its chats may still use them, so they stay on disk while it runs. */
  resentSkillCatalogHashes: Set<string>;
  workspace: HostWorkspace;
  path: string;
  terminals: Set<string>;
}

interface InjectedSkillsChangedNotification {
  changedPaths: string[];
  sourceType: InjectedSkillsObservedChange["sourceType"];
}

export interface EnsureEnvironmentArgs {
  environmentId: string;
  injectedSkillSources?: readonly HostDaemonInjectedSkillSource[];
  setupScriptTimeoutMs?: number | null;
  setupContributedEnv?: readonly HostDaemonContributedEnvEntry[];
  /** Hooks are read from Git at the merge base of HEAD and this branch; null is the default branch. */
  hookBaseBranch?: string | null;
  /** Where the hooks read for this environment are saved; the daemon's data folder by default. */
  hookDataDir?: string;
  targetThreadId?: string;
  /** The target thread's provider: a newer skill catalog goes to its bridges only (#4264). */
  providerId?: string;
  workspacePath?: string;
  provision?: ProvisionWorkspaceArgs;
  /** Aborted by a cancel that arrived before this provision registered (#2171). */
  cancelSignal?: AbortSignal;
}

interface CancelEnvironmentProvisionArgs {
  environmentId: string;
}

interface CancelEnvironmentProvisionResult {
  aborted: boolean;
}

interface RefreshEnvironmentWorkspaceArgs {
  environmentId: string;
  provision: ProvisionWorkspaceArgs;
  workspacePath: string;
}

export interface RuntimeManagerOptions {
  bridgeBundleDir?: AgentRuntimeOptions["bridgeBundleDir"];
  createRuntime?: (options: AgentRuntimeOptions) => AgentRuntime;
  dataDir?: string;
  dataDirSkillsRootPath?: string | null;
  fetchSkillTree?: FetchSkillTree;
  hostWatcher?: HostWatcher;
  logger?: Pick<Logger, "debug" | "warn">;
  provisionWorkspace?: (
    options: ProvisionWorkspaceArgs,
  ) => Promise<HostWorkspace>;
  workspacePathExists?: (workspacePath: string) => Promise<boolean>;
  providerInstallationGateTtlMs?: number;
  providerMaintenanceIdleTimeoutMs?: number;
  shellEnv?: AgentRuntimeOptions["shellEnv"];
  /** Filtered vars from the user's login shell, such as provider API keys. */
  providerUserEnv?: () => Record<string, string>;
  sessionWarning?: AgentRuntimeOptions["sessionWarning"];
  applyMachineEnvironment?: (
    shell: NonNullable<AgentRuntimeOptions["shellEnv"]>,
  ) => NonNullable<AgentRuntimeOptions["shellEnv"]>;
  onEvent?: (args: { environmentId: string; event: ThreadEvent }) => void;
  threadStorageRootPath?: string | null;
  onInjectedSkillsChanged?: (args: InjectedSkillsChangedNotification) => void;
  onDataDirSkillsWatchError?: (args: {
    error: DataDirSkillsWatchError;
  }) => void;
  onInteractiveRequest?: (
    request: PendingInteractionCreate,
    signal?: AbortSignal,
  ) => Promise<PendingInteractionResolution>;
  onToolCall?: AgentRuntimeOptions["onToolCall"];
  onStderr?: AgentRuntimeOptions["onStderr"];
  onProcessExit?: AgentRuntimeOptions["onProcessExit"];
}

export interface RuntimeManagerReapIdleProviderSessionsArgs {
  idleForMs: number;
  nowMs: number;
  threadId?: string;
  endBackgroundWork?: true;
  keepsSession?: (threadId: string) => boolean;
}

interface RuntimeManagerReapedIdleProviderSession extends ReapedIdleProviderSession {
  environmentId: string;
}

export interface RuntimeManagerReapIdleProviderSessionsResult {
  reapedSessions: RuntimeManagerReapedIdleProviderSession[];
}

type ReleaseThreadActiveTurnPolicy = "interrupt" | "keep";

interface ReleaseThreadFromOtherEnvironmentsResult {
  activeTurnEnvironmentIds: string[];
  providerCheckpointId: string | null;
  releasedEnvironmentIds: string[];
}

interface RuntimeWorkspaceWriteRootsArgs {
  threadStorageRootPath: string | null | undefined;
  workspaceRoots: readonly string[];
}

interface PendingEnvironmentProvision {
  abortController: AbortController;
  done: Promise<unknown>;
}

interface PendingProviderMaintenanceRuntime {
  generation: number;
  promise: Promise<AgentRuntime>;
}

function shellEnvEquals(
  left: NonNullable<AgentRuntimeOptions["shellEnv"]>,
  right: NonNullable<AgentRuntimeOptions["shellEnv"]>,
): boolean {
  const leftEntries = Object.entries(left);
  const rightEntries = Object.entries(right);
  if (leftEntries.length !== rightEntries.length) {
    return false;
  }
  // fnm puts a new per-shell link in PATH on every run: compare the Node it
  // selects, so only a different Node is a change (#1026).
  const fnmTarget = (value: string | undefined) =>
    value?.replace(FNM_SHELL_LINK, (link) => {
      try {
        return readlinkSync(link);
      } catch {
        return link;
      }
    });
  return leftEntries.every(
    ([key, value]) => fnmTarget(right[key]) === fnmTarget(value),
  );
}

function providerProcessEnvFromShellEnv(
  shellEnv: NonNullable<AgentRuntimeOptions["shellEnv"]>,
  userEnv: Record<string, string>,
): Record<string, string> | null {
  const env: Record<string, string> = { ...userEnv };
  if (shellEnv.PATH) {
    env.PATH = shellEnv.PATH;
  }
  const recordDir = process.env.ROOM_PROVIDER_BRIDGE_RECORD_DIR;
  if (recordDir) {
    env.ROOM_PROVIDER_BRIDGE_RECORD_DIR = recordDir;
  }
  return Object.keys(env).length > 0 ? env : null;
}

function provisionCancelledError(): WorkspaceError {
  return new WorkspaceError(
    "provision_cancelled",
    "Environment provisioning was cancelled",
  );
}

async function workspaceDirectoryExists(
  workspacePath: string,
): Promise<boolean> {
  try {
    return (await stat(workspacePath)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

function missingWorkspaceFolderMessage(workspacePath: string): string {
  return `This thread's folder no longer exists: ${workspacePath}. Recreate the folder, or continue in another folder with \`room-cli thread fork\`.`;
}

export class RuntimeManager {
  private readonly createRuntime;
  private readonly hostWatcher;
  private readonly provisionWorkspace;
  private readonly workspacePathExists;
  private baseShellEnv;
  private providerUserEnv: Record<string, string>;
  private readonly entries = new Map<string, RuntimeEntry>();
  private readonly pendingEntries = new Map<string, Promise<RuntimeEntry>>();
  private readonly pendingCatalogHashes = new Map<string, string>();
  private readonly pendingEnvironmentProvisions = new Map<
    string,
    PendingEnvironmentProvision
  >();
  private readonly pendingWorkspaceRefreshes = new Map<
    string,
    Promise<HostWorkspace>
  >();
  private readonly inFlightThreadCommandsByEnvironmentId = new Map<
    string,
    Map<string, number>
  >();
  private readonly inFlightThreadCommandCompletionsByEnvironmentId = new Map<
    string,
    Map<string, Set<Promise<void>>>
  >();
  private readonly threadControlTails = new Map<string, Promise<void>>();
  private providerMaintenanceRuntime: AgentRuntime | null = null;
  private pendingProviderMaintenanceRuntime: PendingProviderMaintenanceRuntime | null =
    null;
  private providerMaintenanceRuntimeGeneration = 0;
  private providerMaintenanceActiveRequests = 0;
  private providerMaintenanceIdleTimer: ReturnType<typeof setTimeout> | null =
    null;
  readonly providerInstallationGate: ProviderInstallationGate;
  private stopWatchingDataDirSkillsRoot: StopWatching = STOP_WATCHING;

  constructor(private readonly options: RuntimeManagerOptions = {}) {
    this.createRuntime = options.createRuntime ?? createAgentRuntime;
    this.hostWatcher = options.hostWatcher;
    this.provisionWorkspace = options.provisionWorkspace ?? provisionWorkspace;
    this.workspacePathExists =
      options.workspacePathExists ??
      (options.provisionWorkspace
        ? async () => true
        : workspaceDirectoryExists);
    this.baseShellEnv = { ...(options.shellEnv ?? {}) };
    this.providerUserEnv = options.providerUserEnv?.() ?? {};
    this.providerInstallationGate = createProviderInstallationGate({
      ttlMs:
        options.providerInstallationGateTtlMs ??
        PROVIDER_INSTALLATION_GATE_TTL_MS,
    });
    this.ensureDataDirSkillsWatcher();
  }

  private runtimeWorkspaceWriteRoots(
    args: RuntimeWorkspaceWriteRootsArgs,
  ): string[] {
    const roots = [...args.workspaceRoots];
    if (args.threadStorageRootPath) {
      roots.push(args.threadStorageRootPath);
    }
    return [...new Set(roots)];
  }

  get(environmentId: string): RuntimeEntry | undefined {
    return this.entries.get(environmentId);
  }

  async getOrAwait(environmentId: string): Promise<RuntimeEntry | undefined> {
    const existing = this.entries.get(environmentId);
    if (existing) {
      return existing;
    }

    const pending = this.pendingEntries.get(environmentId);
    if (pending) {
      return pending;
    }

    return undefined;
  }

  private enqueueThreadControl<T>(
    threadId: string,
    work: () => T | PromiseLike<T>,
  ): Promise<T> {
    return runInSerialLane(this.threadControlTails, threadId, work);
  }

  async releaseThreadFromOtherEnvironments(args: {
    activeTurn: ReleaseThreadActiveTurnPolicy;
    environmentId: string;
    threadId: string;
  }): Promise<ReleaseThreadFromOtherEnvironmentsResult> {
    await this.waitForThreadCommandsInOtherEnvironments(args);
    return this.enqueueThreadControl(args.threadId, () =>
      this.releaseThreadFromOtherEnvironmentsOnce(args),
    );
  }

  private async waitForThreadCommandsInOtherEnvironments(args: {
    environmentId: string;
    threadId: string;
  }): Promise<void> {
    for (;;) {
      const inFlightOldCommands = [
        ...this.inFlightThreadCommandCompletionsByEnvironmentId.entries(),
      ].flatMap(([environmentId, commandsByThreadId]) =>
        environmentId === args.environmentId
          ? []
          : [...(commandsByThreadId.get(args.threadId) ?? [])],
      );
      if (inFlightOldCommands.length === 0) {
        return;
      }
      await Promise.all(inFlightOldCommands);
    }
  }

  private async releaseThreadFromOtherEnvironmentsOnce(args: {
    activeTurn: ReleaseThreadActiveTurnPolicy;
    environmentId: string;
    threadId: string;
  }): Promise<ReleaseThreadFromOtherEnvironmentsResult> {
    const staleEntries = [...this.entries.values()].filter(
      (entry) =>
        entry.environmentId !== args.environmentId &&
        entry.runtime.hasThread(args.threadId),
    );
    const keptEntries =
      args.activeTurn === "interrupt"
        ? []
        : staleEntries.filter(
            (entry) => entry.runtime.getActiveTurnId(args.threadId) !== null,
          );
    const releasedEntries = staleEntries.filter(
      (entry) => !keptEntries.includes(entry),
    );

    const stopResults = await Promise.all(
      releasedEntries.map((entry) =>
        entry.runtime.stopThread({ threadId: args.threadId }),
      ),
    );
    const providerCheckpointIds = new Set(
      stopResults.flatMap((result) =>
        result.providerCheckpointId === null
          ? []
          : [result.providerCheckpointId],
      ),
    );
    return {
      activeTurnEnvironmentIds: keptEntries.map((entry) => entry.environmentId),
      providerCheckpointId:
        providerCheckpointIds.size === 1
          ? (providerCheckpointIds.values().next().value ?? null)
          : null,
      releasedEnvironmentIds: releasedEntries.map(
        (entry) => entry.environmentId,
      ),
    };
  }

  listThreadOwnerEntries(threadId: string): RuntimeEntry[] {
    return [...this.entries.values()].filter((entry) =>
      entry.runtime.hasThread(threadId),
    );
  }

  /** Its session, or a message edit's staged copy, still holds the thread's agent (#607). */
  holdsThreadAgent(threadId: string): boolean {
    return [...this.entries.values()].some(
      (entry) =>
        entry.runtime.hasThread(threadId) ||
        entry.runtime.hasStagedRewind?.(threadId) === true,
    );
  }

  markTerminalActive(environmentId: string, terminalId: string): void {
    this.entries.get(environmentId)?.terminals.add(terminalId);
  }

  markTerminalInactive(environmentId: string, terminalId: string): void {
    this.entries.get(environmentId)?.terminals.delete(terminalId);
  }

  async retainEnvironmentForThreadCommand(
    environmentId: string,
    threadId: string,
  ): Promise<() => void> {
    return this.enqueueThreadControl(threadId, () => {
      const commandsByThreadId =
        this.inFlightThreadCommandsByEnvironmentId.get(environmentId) ??
        new Map<string, number>();
      commandsByThreadId.set(
        threadId,
        (commandsByThreadId.get(threadId) ?? 0) + 1,
      );
      this.inFlightThreadCommandsByEnvironmentId.set(
        environmentId,
        commandsByThreadId,
      );

      let resolveCompletion!: () => void;
      const completion = new Promise<void>((resolve) => {
        resolveCompletion = resolve;
      });
      const completionsByThreadId =
        this.inFlightThreadCommandCompletionsByEnvironmentId.get(
          environmentId,
        ) ?? new Map<string, Set<Promise<void>>>();
      const completions =
        completionsByThreadId.get(threadId) ?? new Set<Promise<void>>();
      completions.add(completion);
      completionsByThreadId.set(threadId, completions);
      this.inFlightThreadCommandCompletionsByEnvironmentId.set(
        environmentId,
        completionsByThreadId,
      );

      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;

        const activeCommands =
          this.inFlightThreadCommandsByEnvironmentId.get(environmentId);
        if (activeCommands) {
          const count = activeCommands.get(threadId) ?? 0;
          if (count <= 1) {
            activeCommands.delete(threadId);
          } else {
            activeCommands.set(threadId, count - 1);
          }
          if (activeCommands.size === 0) {
            this.inFlightThreadCommandsByEnvironmentId.delete(environmentId);
          }
        }

        const activeCompletions =
          this.inFlightThreadCommandCompletionsByEnvironmentId.get(
            environmentId,
          );
        const threadCompletions = activeCompletions?.get(threadId);
        threadCompletions?.delete(completion);
        if (threadCompletions?.size === 0) {
          activeCompletions?.delete(threadId);
        }
        if (activeCompletions?.size === 0) {
          this.inFlightThreadCommandCompletionsByEnvironmentId.delete(
            environmentId,
          );
        }
        resolveCompletion();
      };
    });
  }

  listActiveThreads(): HostDaemonActiveThread[] {
    const activeThreads: HostDaemonActiveThread[] = [];
    for (const entry of this.entries.values()) {
      for (const threadId of entry.runtime.getLiveThreadIds()) {
        activeThreads.push({
          threadId,
        });
      }
    }
    return activeThreads;
  }

  listLoadedEnvironments(): HostDaemonLoadedEnvironment[] {
    return [...this.entries.keys()].map((environmentId) => ({
      environmentId,
    }));
  }

  async reapIdleProviderSessions(
    args: RuntimeManagerReapIdleProviderSessionsArgs,
  ): Promise<RuntimeManagerReapIdleProviderSessionsResult> {
    const reapedSessions: RuntimeManagerReapedIdleProviderSession[] = [];
    for (const entry of this.entries.values()) {
      const result = await entry.runtime.reapIdleProviderSessions({
        ...args,
        runThreadExclusive: (threadId, work) =>
          this.enqueueThreadControl(threadId, () => {
            if (this.entryHasInFlightThreadCommand(entry, threadId)) {
              return null;
            }
            return work();
          }),
      });
      for (const session of result.reapedSessions) {
        reapedSessions.push({
          ...session,
          environmentId: entry.environmentId,
        });
      }
    }
    return { reapedSessions };
  }

  getShellEnv(): NonNullable<AgentRuntimeOptions["shellEnv"]> {
    return (
      this.options.applyMachineEnvironment?.(this.baseShellEnv) ?? {
        ...this.baseShellEnv,
      }
    );
  }

  async replaceBaseShellEnv(
    shellEnv: NonNullable<AgentRuntimeOptions["shellEnv"]>,
  ): Promise<void> {
    const providerUserEnv = this.options.providerUserEnv?.() ?? {};
    if (
      shellEnvEquals(this.baseShellEnv, shellEnv) &&
      shellEnvEquals(this.providerUserEnv, providerUserEnv)
    ) {
      return;
    }

    this.baseShellEnv = { ...shellEnv };
    this.providerUserEnv = providerUserEnv;
    this.providerInstallationGate.clear();
    await this.shutdownProviderMaintenanceRuntime();
    await this.evictIdleRuntimeEntries();
  }

  private getInjectedSkillsLogger(): InjectedSkillsLogger | undefined {
    return this.options.logger;
  }

  private async resolveRuntimeSkillConfig(
    args: EnsureEnvironmentArgs,
  ): Promise<RuntimeSkillConfig | null> {
    if (args.injectedSkillSources === undefined) {
      return null;
    }
    if (args.injectedSkillSources.length === 0) {
      return {
        catalogHash: EMPTY_SKILL_CATALOG_HASH,
        skillRoots: [],
      };
    }
    if (!this.options.dataDir) {
      throw new Error("Runtime skill staging requires a host dataDir");
    }
    return stageInjectedSkillSources({
      dataDir: this.options.dataDir,
      injectedSkillSources: args.injectedSkillSources,
      ...(this.options.fetchSkillTree !== undefined
        ? { fetchSkillTree: this.options.fetchSkillTree }
        : {}),
      logger: this.getInjectedSkillsLogger(),
    });
  }

  private entryHasActiveRuntimeWork(entry: RuntimeEntry): boolean {
    return (
      entry.terminals.size > 0 ||
      entry.runtime.getLiveThreadIds().length > 0 ||
      entry.runtime.hasOpenBackgroundWork()
    );
  }

  private hasInFlightThreadCommand(
    entry: RuntimeEntry,
    excludingThreadId?: string,
  ): boolean {
    const commandsByThreadId = this.inFlightThreadCommandsByEnvironmentId.get(
      entry.environmentId,
    );
    if (!commandsByThreadId) {
      return false;
    }
    return [...commandsByThreadId.keys()].some(
      (threadId) => threadId !== excludingThreadId,
    );
  }

  private entryHasInFlightThreadCommand(
    entry: RuntimeEntry,
    threadId: string,
  ): boolean {
    return (
      this.inFlightThreadCommandsByEnvironmentId
        .get(entry.environmentId)
        ?.has(threadId) ?? false
    );
  }

  private entryHasActiveEnvironmentWork(entry: RuntimeEntry): boolean {
    return (
      this.entryHasActiveRuntimeWork(entry) ||
      this.hasInFlightThreadCommand(entry)
    );
  }

  private async cleanupUnusedInjectedSkillStagingDirs(
    pendingCatalogHashes: readonly string[],
  ): Promise<void> {
    if (!this.options.dataDir) {
      return;
    }
    try {
      await cleanupInjectedSkillStagingDirs({
        dataDir: this.options.dataDir,
        keepCatalogHashes: [
          ...pendingCatalogHashes,
          ...this.pendingCatalogHashes.values(),
          ...[...this.entries.values()].flatMap((entry) => [
            ...(entry.skillCatalogHash === null
              ? []
              : [entry.skillCatalogHash]),
            ...entry.resentSkillCatalogHashes,
          ]),
        ],
        logger: this.getInjectedSkillsLogger(),
      });
    } catch (error) {
      this.options.logger?.warn(
        {
          reason:
            error instanceof Error && error.message.trim().length > 0
              ? error.message
              : "Unable to clean injected skill staging directories",
        },
        "Failed to clean injected skill staging directories",
      );
    }
  }

  private async replaceEntryForSkillCatalog(
    args: ReplaceEntryForSkillCatalogArgs,
  ): Promise<void> {
    if (
      this.entryHasActiveRuntimeWork(args.entry) ||
      this.hasInFlightThreadCommand(args.entry, args.targetThreadId)
    ) {
      throw new SkillCatalogConflictError({
        environmentId: args.entry.environmentId,
        activeCatalogHash: args.entry.skillCatalogHash,
        requestedCatalogHash: args.skillConfig.catalogHash,
      });
    }

    this.entries.delete(args.entry.environmentId);
    await args.entry.runtime.shutdown();
    await this.cleanupUnusedInjectedSkillStagingDirs([
      args.skillConfig.catalogHash,
    ]);
  }

  private async ensureCompatibleEntry(
    args: EnsureCompatibleEntryArgs,
  ): Promise<RuntimeEntry | null> {
    const resent =
      args.providerId === undefined
        ? null
        : (args.entry.resentSkillCatalogs.get(args.providerId)?.sent ?? null);
    if (
      args.skillConfig === null ||
      ((resent === null || resent === args.skillConfig.catalogHash) &&
        (args.entry.skillCatalogHash === args.skillConfig.catalogHash ||
          (args.entry.skillCatalogHash === null &&
            args.skillConfig.skillRoots.length === 0)))
    ) {
      return args.entry;
    }

    if (
      args.targetThreadId !== undefined &&
      (this.entryHasActiveRuntimeWork(args.entry) ||
        this.hasInFlightThreadCommand(args.entry, args.targetThreadId))
    ) {
      if (
        args.entry.lastWarnedStaleSkillCatalogHash !==
        args.skillConfig.catalogHash
      ) {
        args.entry.lastWarnedStaleSkillCatalogHash =
          args.skillConfig.catalogHash;
        this.options.logger?.warn(
          {
            environmentId: args.entry.environmentId,
            threadId: args.targetThreadId,
            activeCatalogHash: args.entry.skillCatalogHash,
            requestedCatalogHash: args.skillConfig.catalogHash,
          },
          "Deferring injected skill catalog refresh for busy runtime",
        );
      }
      if (
        args.providerId !== undefined &&
        (resent ?? args.entry.skillCatalogHash) !== args.skillConfig.catalogHash
      ) {
        await this.resendSkillCatalog(
          args.entry,
          args.providerId,
          args.skillConfig,
        );
      }
      return args.entry;
    }

    await this.replaceEntryForSkillCatalog({
      entry: args.entry,
      skillConfig: args.skillConfig,
      ...(args.targetThreadId !== undefined
        ? { targetThreadId: args.targetThreadId }
        : {}),
    });
    return null;
  }

  /** Lets a busy runtime's chats use skills added since it started (#4264). */
  private async resendSkillCatalog(
    entry: RuntimeEntry,
    providerId: string,
    skillConfig: RuntimeSkillConfig,
  ): Promise<void> {
    if (entry.runtime.configureSkillRoots === undefined) return;
    entry.resentSkillCatalogHashes.add(skillConfig.catalogHash);
    const state = entry.resentSkillCatalogs.get(providerId) ?? {
      sent: null,
      failed: null,
    };
    entry.resentSkillCatalogs.set(providerId, state);
    try {
      await entry.runtime.configureSkillRoots({
        providerId,
        roots: skillConfig.skillRoots,
      });
      state.sent = skillConfig.catalogHash;
      state.failed = null;
    } catch (error) {
      // Not recorded as sent, so the next turn sends it again.
      if (state.failed === skillConfig.catalogHash) return;
      state.failed = skillConfig.catalogHash;
      this.options.logger?.warn(
        {
          environmentId: entry.environmentId,
          providerId,
          requestedCatalogHash: skillConfig.catalogHash,
          reason: error instanceof Error ? error.message : String(error),
        },
        "Failed to send a newer injected skill catalog to a busy runtime",
      );
    }
  }

  /** After an install or update: the CLI changed, so saved answers go. */
  async invalidateProviderMaintenanceRuntime(
    verified?: Parameters<ProviderInstallationGate["reset"]>[0],
  ): Promise<void> {
    this.providerInstallationGate.reset(verified);
    try {
      await this.shutdownProviderMaintenanceRuntime();
    } catch (error) {
      this.options.logger?.warn(
        { err: error },
        "Failed to shut down provider maintenance runtime during invalidation",
      );
    }
  }

  private async shutdownProviderMaintenanceRuntime(): Promise<void> {
    this.clearProviderMaintenanceIdleTimer();
    const existingRuntime = this.providerMaintenanceRuntime;
    const pendingRuntime = this.pendingProviderMaintenanceRuntime;
    this.providerMaintenanceRuntimeGeneration += 1;
    this.providerMaintenanceRuntime = null;
    if (this.pendingProviderMaintenanceRuntime === pendingRuntime) {
      this.pendingProviderMaintenanceRuntime = null;
    }

    const resolvedPendingRuntime = pendingRuntime
      ? await pendingRuntime.promise.catch(() => null)
      : null;
    if (
      resolvedPendingRuntime &&
      this.providerMaintenanceRuntime === resolvedPendingRuntime
    ) {
      this.providerMaintenanceRuntime = null;
    }

    const runtimes = [...new Set([existingRuntime, resolvedPendingRuntime])];
    await Promise.all(
      runtimes.map((runtime) => runtime?.shutdown() ?? Promise.resolve()),
    );
  }

  private clearProviderMaintenanceIdleTimer(): void {
    if (this.providerMaintenanceIdleTimer === null) return;
    clearTimeout(this.providerMaintenanceIdleTimer);
    this.providerMaintenanceIdleTimer = null;
  }

  private scheduleProviderMaintenanceIdleShutdown(): void {
    this.clearProviderMaintenanceIdleTimer();
    if (
      this.providerMaintenanceActiveRequests > 0 ||
      (this.providerMaintenanceRuntime === null &&
        this.pendingProviderMaintenanceRuntime === null)
    ) {
      return;
    }

    const timeoutMs =
      this.options.providerMaintenanceIdleTimeoutMs ??
      PROVIDER_MAINTENANCE_IDLE_TIMEOUT_MS;
    this.providerMaintenanceIdleTimer = setTimeout(() => {
      this.providerMaintenanceIdleTimer = null;
      if (this.providerMaintenanceActiveRequests > 0) return;
      void this.shutdownProviderMaintenanceRuntime().catch((error) => {
        this.options.logger?.warn(
          { err: error },
          "Failed to shut down idle provider maintenance runtime",
        );
      });
    }, timeoutMs);
    this.providerMaintenanceIdleTimer.unref();
  }

  private async evictIdleRuntimeEntries(): Promise<void> {
    const idleEntries = [...this.entries.values()].filter(
      (entry) => !this.entryHasActiveEnvironmentWork(entry),
    );

    for (const entry of idleEntries) {
      this.entries.delete(entry.environmentId);
    }

    await Promise.all(idleEntries.map((entry) => entry.runtime.shutdown()));
    await this.cleanupUnusedInjectedSkillStagingDirs([]);
  }

  async ensureProviderMaintenanceRuntime(args: {
    dataDir: string;
  }): Promise<AgentRuntime> {
    if (this.providerMaintenanceRuntime) {
      return this.providerMaintenanceRuntime;
    }
    if (this.pendingProviderMaintenanceRuntime) {
      return this.pendingProviderMaintenanceRuntime.promise;
    }

    const generation = this.providerMaintenanceRuntimeGeneration;
    let pendingRuntime!: PendingProviderMaintenanceRuntime;
    const promise = Promise.resolve()
      .then(() => this.createProviderMaintenanceRuntime(args))
      .then((runtime) => {
        if (
          this.pendingProviderMaintenanceRuntime === pendingRuntime &&
          this.providerMaintenanceRuntimeGeneration === generation
        ) {
          this.providerMaintenanceRuntime = runtime;
        }
        return runtime;
      })
      .finally(() => {
        if (this.pendingProviderMaintenanceRuntime === pendingRuntime) {
          this.pendingProviderMaintenanceRuntime = null;
        }
      });
    pendingRuntime = {
      generation,
      promise,
    };
    this.pendingProviderMaintenanceRuntime = pendingRuntime;
    return promise;
  }

  async withProviderMaintenanceRuntime<TResult>(
    args: { dataDir: string },
    request: (runtime: AgentRuntime) => Promise<TResult>,
  ): Promise<TResult> {
    this.clearProviderMaintenanceIdleTimer();
    this.providerMaintenanceActiveRequests += 1;
    try {
      const runtime = await this.ensureProviderMaintenanceRuntime(args);
      return await request(runtime);
    } finally {
      this.providerMaintenanceActiveRequests -= 1;
      if (this.providerMaintenanceActiveRequests === 0) {
        this.scheduleProviderMaintenanceIdleShutdown();
      }
    }
  }

  private async assertExistingWorkspacePath(
    entry: RuntimeEntry,
    targetThreadId?: string,
  ): Promise<void> {
    if (await this.workspacePathExists(entry.path)) {
      return;
    }
    // Keep a busy runtime alive so a read-only workspace check doesn't kill a live turn (#912).
    if (this.entries.get(entry.environmentId) === entry) {
      await this.forgetIdleEnvironment(entry.environmentId, targetThreadId);
    }
    throw new WorkspaceError(
      "path_not_found",
      missingWorkspaceFolderMessage(entry.path),
    );
  }

  async ensureEnvironment(args: EnsureEnvironmentArgs): Promise<RuntimeEntry> {
    const skillConfig = await this.resolveRuntimeSkillConfig(args);
    const existing = this.entries.get(args.environmentId);
    if (existing) {
      await this.assertExistingWorkspacePath(existing, args.targetThreadId);
      const compatible = await this.ensureCompatibleEntry({
        entry: existing,
        skillConfig,
        ...(args.targetThreadId !== undefined
          ? { targetThreadId: args.targetThreadId }
          : {}),
        ...(args.providerId !== undefined
          ? { providerId: args.providerId }
          : {}),
      });
      if (compatible) {
        return compatible;
      }
    }

    const pending = this.pendingEntries.get(args.environmentId);
    if (pending) {
      const entry = await pending;
      await this.assertExistingWorkspacePath(entry, args.targetThreadId);
      const compatible = await this.ensureCompatibleEntry({
        entry,
        skillConfig,
        ...(args.targetThreadId !== undefined
          ? { targetThreadId: args.targetThreadId }
          : {}),
        ...(args.providerId !== undefined
          ? { providerId: args.providerId }
          : {}),
      });
      if (compatible) {
        return compatible;
      }
    }

    const pendingProvision = this.createPendingEnvironmentProvision(
      args.environmentId,
    );
    if (args.cancelSignal?.aborted) {
      pendingProvision.abortController.abort(provisionCancelledError());
    }
    const creation = Promise.resolve()
      .then(() =>
        this.createEntry({
          ...args,
          provisionSignal: pendingProvision.abortController.signal,
          skillConfig,
        }),
      )
      .then((entry) => {
        this.entries.set(args.environmentId, entry);
        return entry;
      })
      .finally(() => {
        this.pendingEntries.delete(args.environmentId);
        this.pendingCatalogHashes.delete(args.environmentId);
        this.clearPendingEnvironmentProvision(
          args.environmentId,
          pendingProvision,
        );
      });
    pendingProvision.done = creation;
    this.pendingEntries.set(args.environmentId, creation);
    if (skillConfig !== null) {
      this.pendingCatalogHashes.set(
        args.environmentId,
        skillConfig.catalogHash,
      );
    }

    return creation;
  }

  async refreshEnvironmentWorkspace(
    args: RefreshEnvironmentWorkspaceArgs,
  ): Promise<HostWorkspace> {
    const pending = this.pendingWorkspaceRefreshes.get(args.environmentId);
    if (pending) {
      return pending;
    }

    const refresh = this.refreshEnvironmentWorkspaceOnce(args).finally(() => {
      if (this.pendingWorkspaceRefreshes.get(args.environmentId) === refresh) {
        this.pendingWorkspaceRefreshes.delete(args.environmentId);
      }
    });
    this.pendingWorkspaceRefreshes.set(args.environmentId, refresh);
    return refresh;
  }

  private async refreshEnvironmentWorkspaceOnce(
    args: RefreshEnvironmentWorkspaceArgs,
  ): Promise<HostWorkspace> {
    const entry = await this.getOrAwait(args.environmentId);
    if (entry && entry.path !== args.workspacePath) {
      throw new Error(
        `Cannot refresh environment ${args.environmentId} at ${args.workspacePath}; it is bound to ${entry.path}`,
      );
    }

    const workspace = await this.provisionHostWorkspace(args.provision);
    if (workspace.path !== args.workspacePath) {
      throw new Error(
        `Workspace refresh for ${args.environmentId} returned ${workspace.path}, not ${args.workspacePath}`,
      );
    }
    if (entry) {
      entry.workspace = workspace;
    }
    return workspace;
  }

  async cancelEnvironmentProvision(
    args: CancelEnvironmentProvisionArgs,
  ): Promise<CancelEnvironmentProvisionResult> {
    const pending = this.pendingEnvironmentProvisions.get(args.environmentId);
    if (!pending) {
      return { aborted: false };
    }

    pending.abortController.abort(provisionCancelledError());
    return { aborted: true };
  }

  private createPendingEnvironmentProvision(
    environmentId: string,
  ): PendingEnvironmentProvision {
    const pending: PendingEnvironmentProvision = {
      abortController: new AbortController(),
      done: Promise.resolve(),
    };
    this.pendingEnvironmentProvisions.set(environmentId, pending);
    return pending;
  }

  private clearPendingEnvironmentProvision(
    environmentId: string,
    pending: PendingEnvironmentProvision,
  ): void {
    if (this.pendingEnvironmentProvisions.get(environmentId) === pending) {
      this.pendingEnvironmentProvisions.delete(environmentId);
    }
  }

  private async shutDownEntry(
    environmentId: string,
  ): Promise<RuntimeEntry | undefined> {
    const existing = this.entries.get(environmentId);
    const pending = this.pendingEntries.get(environmentId);
    let entry = existing;
    if (!entry && pending) {
      try {
        entry = await pending;
      } catch {
        entry = undefined;
      }
    }

    if (!entry) {
      return undefined;
    }

    this.entries.delete(environmentId);
    await entry.runtime.shutdown();
    return entry;
  }

  async forgetEnvironment(environmentId: string): Promise<void> {
    const entry = await this.shutDownEntry(environmentId);
    if (!entry) {
      return;
    }
    await this.cleanupUnusedInjectedSkillStagingDirs([]);
  }

  /** For a changed folder: keeps a runtime with running turns, tasks or another thread's command, since shutdown ends them with no notice (#912). */
  async forgetIdleEnvironment(
    environmentId: string,
    excludingThreadId?: string,
  ): Promise<boolean> {
    const entry = await this.getOrAwait(environmentId);
    if (
      entry &&
      (entry.runtime.getLiveThreadIds().length > 0 ||
        entry.runtime.hasOpenBackgroundWork() ||
        this.hasInFlightThreadCommand(entry, excludingThreadId))
    ) {
      return false;
    }
    await this.forgetEnvironment(environmentId);
    return true;
  }

  async shutdownAll(): Promise<void> {
    const entries = [...this.entries.values()];
    for (const pending of this.pendingEntries.values()) {
      try {
        entries.push(await pending);
      } catch {}
    }
    this.entries.clear();
    this.pendingEntries.clear();

    for (const entry of entries) {
      await entry.runtime.shutdown();
    }
    await this.shutdownProviderMaintenanceRuntime();
    await this.stopWatchingDataDirSkillsRoot();
    this.stopWatchingDataDirSkillsRoot = STOP_WATCHING;
    await this.cleanupUnusedInjectedSkillStagingDirs([]);
  }

  private buildUnexpectedProviderExitEvents(
    info: AgentRuntimeProcessExitInfo,
  ): ThreadEvent[] {
    const message = buildProviderProcessExitMessage(info);
    const detail = buildProviderProcessExitDetail(info);
    const events: ThreadEvent[] = [];

    for (const thread of info.threads) {
      if (thread.activeTurnId === null) {
        if (thread.pendingTurnStart) {
          events.push({
            type: "system/error",
            threadId: thread.threadId,
            scope: threadScope(),
            code: "provider_process_exited",
            message,
            ...(detail ? { detail } : {}),
          });
        }
        continue;
      }

      if (thread.providerThreadId === null) {
        continue;
      }

      events.push({
        type: "turn/completed",
        threadId: thread.threadId,
        providerThreadId: thread.providerThreadId,
        scope: turnScope(thread.activeTurnId),
        status: "failed",
        error: { message },
      });
      events.push({
        type: "system/error",
        threadId: thread.threadId,
        scope: turnScope(thread.activeTurnId),
        code: "provider_process_exited",
        message,
        ...(detail ? { detail } : {}),
      });
    }

    return events;
  }

  private async createProviderMaintenanceRuntime(args: {
    dataDir: string;
  }): Promise<AgentRuntime> {
    const workspacePath = path.join(
      args.dataDir,
      PROVIDER_MAINTENANCE_WORKSPACE_DIR,
    );
    await mkdir(workspacePath, { recursive: true });

    let runtime: AgentRuntime | null = null;
    const shellEnv = this.getShellEnv();
    const providerProcessEnv = providerProcessEnvFromShellEnv(
      shellEnv,
      this.providerUserEnv,
    );
    runtime = this.createRuntime({
      workspacePath,
      additionalWorkspaceWriteRoots: [],
      ...(providerProcessEnv ? { env: providerProcessEnv } : {}),
      shellEnv,
      threadStorageRootPath: this.options.threadStorageRootPath ?? undefined,
      bridgeBundleDir: this.options.bridgeBundleDir,
      onEvent: (event) => {
        this.options.onStderr?.(
          `Dropping provider maintenance event ${event.type}; no environment owns provider-only maintenance commands.`,
          event.threadId,
        );
      },
      onToolCall:
        this.options.onToolCall ??
        (async () => ({
          contentItems: [],
          success: true,
        })),
      onInteractiveRequest: this.options.onInteractiveRequest,
      onStderr: this.options.onStderr,
      onWarning: (message) => this.options.logger?.warn(message),
      onProcessExit: (info) => {
        if (
          runtime &&
          this.providerMaintenanceRuntime === runtime &&
          this.providerMaintenanceActiveRequests === 0 &&
          runtime.listRunningProviders().length === 0
        ) {
          this.providerMaintenanceRuntime = null;
        }
        this.options.onProcessExit?.(info);
      },
    });
    return runtime;
  }

  private async createEntry(args: CreateEntryArgs): Promise<RuntimeEntry> {
    args.provisionSignal.throwIfAborted();
    const provision =
      args.provision ??
      (args.workspacePath ? { path: args.workspacePath } : null);

    if (!provision) {
      throw new Error(
        `Missing workspace path for environment ${args.environmentId}`,
      );
    }

    if (args.setupScriptTimeoutMs != null) {
      const dataDir = args.hookDataDir ?? this.options.dataDir;
      if (dataDir === undefined)
        throw new Error("Environment setup needs the host data folder");
      // First setup of a provider-owned folder, before any agent runs in it:
      // the hooks are read from Git now, and only these copies ever run.
      const scripts = await captureEnvironmentHookScripts({
        dataDir,
        environmentId: args.environmentId,
        workspacePath: provision.path,
        baseBranch: args.hookBaseBranch ?? null,
        shellPath: this.getShellEnv().PATH,
        signal: args.provisionSignal,
        onProgress: provision.onProgress,
      });
      await runSetupScript({
        workspacePath: provision.path,
        script: scripts.setup,
        dataDir,
        timeoutMs: args.setupScriptTimeoutMs,
        contributedEnv: args.setupContributedEnv,
        shellPath: this.getShellEnv().PATH,
        signal: args.provisionSignal,
        onProgress: provision.onProgress,
      });
    }

    const workspace = await this.provisionHostWorkspace({
      ...provision,
      signal: args.provisionSignal,
    });
    const workspaceWriteRoots =
      await workspace.getAdditionalWorkspaceWriteRoots();
    const additionalWorkspaceWriteRoots = this.runtimeWorkspaceWriteRoots({
      threadStorageRootPath: this.options.threadStorageRootPath,
      workspaceRoots: workspaceWriteRoots,
    });
    let runtime: AgentRuntime | null = null;
    const shellEnv = this.getShellEnv();
    const providerProcessEnv = providerProcessEnvFromShellEnv(
      shellEnv,
      this.providerUserEnv,
    );
    runtime = this.createRuntime({
      workspacePath: workspace.path,
      additionalWorkspaceWriteRoots,
      ...(args.skillConfig ? { skillRoots: args.skillConfig.skillRoots } : {}),
      ...(providerProcessEnv ? { env: providerProcessEnv } : {}),
      shellEnv,
      threadStorageRootPath: this.options.threadStorageRootPath ?? undefined,
      bridgeBundleDir: this.options.bridgeBundleDir,
      sessionWarning: this.options.sessionWarning,
      onEvent: (event) => {
        this.options.onEvent?.({
          environmentId: args.environmentId,
          event,
        });
      },
      onToolCall:
        this.options.onToolCall ??
        (async () => ({
          contentItems: [],
          success: true,
        })),
      onInteractiveRequest: this.options.onInteractiveRequest,
      onStderr: this.options.onStderr,
      onWarning: (message) => this.options.logger?.warn(message),
      onProviderRecovery: (hint) => {
        this.options.logger?.debug(
          {
            environmentId: args.environmentId,
            providerId: hint.providerId,
            threadId: hint.threadId,
            kind: hint.kind,
            retryable: hint.retryable,
            message: hint.message,
          },
          "Provider bridge raised a recovery hint",
        );
      },
      onProcessExit: (info) => {
        if (!info.expected) {
          for (const event of this.buildUnexpectedProviderExitEvents(info)) {
            this.options.onEvent?.({
              environmentId: args.environmentId,
              event,
            });
          }
        }
        const current = this.entries.get(args.environmentId);
        if (
          !info.expected &&
          current?.runtime === runtime &&
          runtime.listRunningProviders().length === 0
        ) {
          this.entries.delete(args.environmentId);
        }
        this.options.onProcessExit?.(info);
      },
    });

    return {
      environmentId: args.environmentId,
      runtime,
      skillCatalogHash: args.skillConfig?.catalogHash ?? null,
      lastWarnedStaleSkillCatalogHash: null,
      resentSkillCatalogs: new Map(),
      resentSkillCatalogHashes: new Set<string>(),
      terminals: new Set<string>(),
      workspace,
      path: workspace.path,
    };
  }

  private provisionHostWorkspace(
    provision: ProvisionWorkspaceArgs,
  ): Promise<HostWorkspace> {
    return this.provisionWorkspace({
      ...provision,
      ...userExecutableProcessOptions(this.getShellEnv()),
    });
  }

  private ensureDataDirSkillsWatcher(): void {
    if (
      !this.hostWatcher?.watchDataDirSkillsRoot ||
      this.stopWatchingDataDirSkillsRoot !== STOP_WATCHING
    ) {
      return;
    }

    const dataDirSkillsRootPath = this.options.dataDirSkillsRootPath;
    if (!dataDirSkillsRootPath) {
      return;
    }

    this.stopWatchingDataDirSkillsRoot =
      this.hostWatcher.watchDataDirSkillsRoot({
        dataDirSkillsRootPath,
        onChange: (event) => {
          this.options.onInjectedSkillsChanged?.({
            changedPaths: event.changedPaths,
            sourceType: event.sourceType,
          });
        },
        onWatchError: (error) => {
          this.options.onDataDirSkillsWatchError?.({
            error,
          });
        },
      });
  }
}
