import { readlinkSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import {
  FNM_SHELL_LINK,
  createAgentRuntime,
  type AgentRuntime,
  type AgentRuntimeBridgeLaunch,
  type AgentRuntimeOptions,
  type AgentRuntimeProcessExitInfo,
  type AgentRuntimeSkillRoot,
  type ReapedIdleProviderSession,
} from "@cloudroom/agent-runtime";
import {
  threadScope,
  turnScope,
  type PendingInteractionCreate,
  type PendingInteractionResolution,
  type ThreadEvent,
} from "@cloudroom/domain";
import type {
  HostDaemonActiveThread,
  HostDaemonContributedEnvEntry,
  HostDaemonInjectedSkillSource,
  HostDaemonLoadedEnvironment,
} from "@cloudroom/host-daemon-contract";
import type {
  DataDirSkillsWatchError,
  HostWatcher,
  InjectedSkillsObservedChange,
} from "@cloudroom/host-watcher";
import {
  WorkspaceError,
  provisionWorkspace,
  type HostWorkspace,
  type ProvisionWorkspaceArgs,
} from "@cloudroom/host-workspace";
import type { Logger } from "@cloudroom/logger";
import {
  sanitizeInheritedChildProcessEnv,
  withoutSecureTransportCurl,
} from "@cloudroom/process-utils";
import { withoutBridgeRuntimeEnv } from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { captureEnvironmentHookScripts } from "./environment-hook-scripts.js";
import { runSetupScript } from "./environment-lifecycle-script.js";
import { summarizeError } from "./error-utils.js";
import {
  EMPTY_SKILL_CATALOG_HASH,
  cleanupInjectedSkillStagingDirs,
  stageInjectedSkillSources,
} from "./injected-skills.js";
import {
  PROVIDER_INSTALLATION_GATE_TTL_MS,
  createProviderInstallationGate,
  type ProviderInstallationGate,
} from "./provider-installation-gate.js";
import { runInSerialLane } from "./serial-lane.js";
import type { FetchSkillTree } from "./skill-trees.js";
import { userExecutableProcessOptions } from "./user-executable-env.js";

type StopWatcher = () => void | Promise<void>;
type ShellEnvMap = NonNullable<AgentRuntimeOptions["shellEnv"]>;

const NOOP_STOP_WATCHER: StopWatcher = () => undefined;
const MAINTENANCE_WORKSPACE_DIR = "provider-maintenance-workspace";
const DEFAULT_MAINTENANCE_IDLE_TIMEOUT_MS = 60_000;
// Release each individual maintenance bridge shortly after its own probe finishes so startup
// discovery does not keep 10+ bridges pinned in RAM under the shared 60 s runtime timer.
const DEFAULT_MAINTENANCE_PROVIDER_IDLE_TIMEOUT_MS = 250;
const MAX_EXIT_STDERR_CHARS = 4_000;
const TERMINATION_SIGNALS = new Set([
  "SIGKILL",
  "SIGTERM",
  "SIGINT",
  "SIGHUP",
  "SIGQUIT",
]);

interface StagedSkillConfig {
  readonly catalogHash: string;
  readonly skillRoots: readonly AgentRuntimeSkillRoot[];
}

export class SkillCatalogConflictError extends Error {
  constructor(args: {
    readonly environmentId: string;
    readonly activeCatalogHash: string | null;
    readonly requestedCatalogHash: string;
  }) {
    super(
      `Daemon bug: a command targeting no thread carried injected skill sources into busy environment ${args.environmentId} (active catalog ${args.activeCatalogHash ?? "none"}, requested ${args.requestedCatalogHash})`,
    );
    this.name = "SkillCatalogConflictError";
  }
}

export interface RuntimeEntry {
  environmentId: string;
  runtime: AgentRuntime;
  skillCatalogHash: string | null;
  lastWarnedStaleSkillCatalogHash: string | null;
  /** Per provider (#4264): newer catalog delivered to its bridges, and last failed hash warned once. */
  resentSkillCatalogs: Map<
    string,
    { sent: string | null; failed: string | null }
  >;
  /** All catalogs pushed to this runtime so they remain staged while active. */
  resentSkillCatalogHashes: Set<string>;
  workspace: HostWorkspace;
  path: string;
  terminals: Set<string>;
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
  /** Target thread's provider: a newer skill catalog goes to its bridges only (#4264). */
  providerId?: string;
  workspacePath?: string;
  provision?: ProvisionWorkspaceArgs;
  /** Aborted by a cancel that arrived before this provision registered (#2171). */
  cancelSignal?: AbortSignal;
}

export interface RuntimeManagerOptions {
  bridgeBundleDir?: AgentRuntimeOptions["bridgeBundleDir"];
  providerEnv?: AgentRuntimeOptions["providerEnv"];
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
  providerMaintenanceProviderIdleTimeoutMs?: number;
  shellEnv?: AgentRuntimeOptions["shellEnv"];
  /** Filtered vars from the user's login shell, such as provider API keys. */
  providerUserEnv?: () => Record<string, string>;
  sessionWarning?: AgentRuntimeOptions["sessionWarning"];
  applyMachineEnvironment?: (shell: ShellEnvMap) => ShellEnvMap;
  onEvent?: (args: { environmentId: string; event: ThreadEvent }) => void;
  threadStorageRootPath?: string | null;
  onInjectedSkillsChanged?: (args: {
    changedPaths: string[];
    sourceType: InjectedSkillsObservedChange["sourceType"];
  }) => void;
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

export interface ProviderMaintenanceProviderTarget {
  providerId: string;
  bridgeLaunch: AgentRuntimeBridgeLaunch;
}

interface ProviderMaintenanceProviderSlot {
  active: number;
  generation: number;
  provider: ProviderMaintenanceProviderTarget;
  timer: ReturnType<typeof setTimeout> | null;
}

function providerMaintenanceSlotKey(
  provider: ProviderMaintenanceProviderTarget,
): string {
  const launch = provider.bridgeLaunch;
  return `${provider.providerId}\0${launch.pluginId}\0${launch.source.digest}\0${launch.source.artifactPath}`;
}

export interface RuntimeManagerReapIdleProviderSessionsArgs {
  idleForMs: number;
  nowMs: number;
  threadId?: string;
  endBackgroundWork?: true;
  keepsSession?: (threadId: string) => boolean;
}

export interface RuntimeManagerReapIdleProviderSessionsResult {
  reapedSessions: Array<ReapedIdleProviderSession & { environmentId: string }>;
}

interface CreatingPhase {
  readonly kind: "creating";
  readonly generation: number;
  readonly catalogHash: string | null;
  readonly abortController: AbortController;
  readonly promise: Promise<RuntimeEntry>;
  readonly settlement: Promise<void>;
}

interface ReadyPhase {
  readonly kind: "ready";
  readonly generation: number;
  readonly entry: RuntimeEntry;
}

type EnvironmentSlotPhase =
  | { readonly kind: "empty" }
  | CreatingPhase
  | ReadyPhase;

interface EnvironmentSlot {
  readonly environmentId: string;
  generation: number;
  phase: EnvironmentSlotPhase;
  workspaceRefresh: Promise<HostWorkspace> | null;
  /** Thread ID -> in-flight command completion promises pinning this environment. */
  readonly threadRetentions: Map<string, Set<Promise<void>>>;
  /** Serializes synchronous slot state transitions without holding across slow I/O. */
  transitionTail: Promise<void> | null;
}

interface PendingMaintenanceRuntime {
  readonly generation: number;
  readonly promise: Promise<AgentRuntime>;
}

type CompatibilityDecision =
  | {
      readonly kind: "reuse";
      readonly entry: RuntimeEntry;
      readonly resend: {
        readonly providerId: string;
        readonly skillConfig: StagedSkillConfig;
      } | null;
    }
  | {
      readonly kind: "replace";
      readonly replacedEntry: RuntimeEntry;
    };

function createEnvironmentSlot(environmentId: string): EnvironmentSlot {
  return {
    environmentId,
    generation: 0,
    phase: { kind: "empty" },
    workspaceRefresh: null,
    threadRetentions: new Map(),
    transitionTail: null,
  };
}

function makeProvisionCancelledError(): WorkspaceError {
  return new WorkspaceError(
    "provision_cancelled",
    "Environment provisioning was cancelled",
  );
}

// fnm creates a new per-shell symlink in PATH on every login shell run;
// compare the Node target it selects so only a real Node change triggers eviction (#1026).
function normalizeFnmLinks(value: string | undefined): string | undefined {
  return value?.replace(FNM_SHELL_LINK, (link) => {
    try {
      return readlinkSync(link);
    } catch {
      return link;
    }
  });
}

function areShellEnvsEquivalent(a: ShellEnvMap, b: ShellEnvMap): boolean {
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  return keysA.every(
    (key) => normalizeFnmLinks(a[key]) === normalizeFnmLinks(b[key]),
  );
}

function deriveProviderProcessEnv(
  shellEnv: ShellEnvMap,
  userEnv: Record<string, string>,
): Record<string, string> | null {
  const merged: Record<string, string> = { ...userEnv };
  if (shellEnv.PATH) merged.PATH = shellEnv.PATH;
  const recordDir = process.env.ROOM_PROVIDER_BRIDGE_RECORD_DIR;
  if (recordDir) merged.ROOM_PROVIDER_BRIDGE_RECORD_DIR = recordDir;
  return Object.keys(merged).length > 0 ? merged : null;
}

async function defaultWorkspaceDirectoryExists(
  workspacePath: string,
): Promise<boolean> {
  try {
    return (await stat(workspacePath)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

// One provider process serves every thread in an environment, so signal exits name the
// process and thread count without leaking stderr into parent-visible messages.
function formatUnexpectedExitMessage(
  info: AgentRuntimeProcessExitInfo,
): string {
  if (!info.signal) {
    const status = info.code !== null ? `code ${info.code}` : "unknown status";
    return `Provider "${info.providerId}" exited unexpectedly with ${status}`;
  }
  const threadCount = info.threads.length;
  const proc = info.pid === undefined ? "its process" : `process ${info.pid}`;
  const owner = `${proc}, shared by ${threadCount} thread${threadCount === 1 ? "" : "s"},`;
  return TERMINATION_SIGNALS.has(info.signal)
    ? `Provider "${info.providerId}" exited unexpectedly: ${owner} was killed with ${info.signal} (sender unknown).`
    : `Provider "${info.providerId}" exited unexpectedly: ${owner} crashed with ${info.signal}.`;
}

function buildUnexpectedExitEvents(
  info: AgentRuntimeProcessExitInfo,
): ThreadEvent[] {
  const message = formatUnexpectedExitMessage(info);
  const detail = info.stderr
    ? `stderr:\n${info.stderr.slice(-MAX_EXIT_STDERR_CHARS)}`
    : undefined;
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
    if (thread.providerThreadId === null) continue;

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

export class RuntimeManager {
  private readonly createRuntime;
  private readonly hostWatcher;
  private readonly provisionWorkspace;
  readonly workspacePathExists;
  private baseShellEnv: ShellEnvMap;
  private providerUserEnv: Record<string, string>;

  /** Single lifecycle owner per environment ID. */
  private readonly slots = new Map<string, EnvironmentSlot>();
  private readonly threadControlTails = new Map<string, Promise<void>>();

  private providerMaintenanceRuntime: AgentRuntime | null = null;
  private pendingMaintenance: PendingMaintenanceRuntime | null = null;
  private maintenanceGeneration = 0;
  private maintenanceActiveCount = 0;
  private maintenanceIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly maintenanceProviderSlots = new Map<
    string,
    ProviderMaintenanceProviderSlot
  >();

  readonly providerInstallationGate: ProviderInstallationGate;
  private stopSkillsWatcher: StopWatcher = NOOP_STOP_WATCHER;

  constructor(private readonly options: RuntimeManagerOptions = {}) {
    this.createRuntime = options.createRuntime ?? createAgentRuntime;
    this.hostWatcher = options.hostWatcher;
    this.provisionWorkspace = options.provisionWorkspace ?? provisionWorkspace;
    this.workspacePathExists =
      options.workspacePathExists ??
      (options.provisionWorkspace
        ? async () => true
        : defaultWorkspaceDirectoryExists);
    this.baseShellEnv = { ...(options.shellEnv ?? {}) };
    this.providerUserEnv = options.providerUserEnv?.() ?? {};
    this.providerInstallationGate = createProviderInstallationGate({
      ttlMs:
        options.providerInstallationGateTtlMs ??
        PROVIDER_INSTALLATION_GATE_TTL_MS,
    });
    this.startDataDirSkillsWatcher();
  }

  get(environmentId: string): RuntimeEntry | undefined {
    const slot = this.slots.get(environmentId);
    return slot?.phase.kind === "ready" ? slot.phase.entry : undefined;
  }

  async getOrAwait(environmentId: string): Promise<RuntimeEntry | undefined> {
    const slot = this.slots.get(environmentId);
    if (slot === undefined) return undefined;
    if (slot.phase.kind === "ready") return slot.phase.entry;
    if (slot.phase.kind === "creating") return slot.phase.promise;
    return undefined;
  }

  listThreadOwnerEntries(threadId: string): RuntimeEntry[] {
    const owners: RuntimeEntry[] = [];
    for (const entry of this.readyEntries()) {
      if (entry.runtime.hasThread(threadId)) owners.push(entry);
    }
    return owners;
  }

  /** Its session, or a message edit's staged copy, still holds the thread's agent (#607). */
  holdsThreadAgent(threadId: string): boolean {
    for (const entry of this.readyEntries()) {
      if (
        entry.runtime.hasThread(threadId) ||
        entry.runtime.hasStagedRewind?.(threadId) === true
      ) {
        return true;
      }
    }
    return false;
  }

  markTerminalActive(environmentId: string, terminalId: string): void {
    this.get(environmentId)?.terminals.add(terminalId);
  }

  markTerminalInactive(environmentId: string, terminalId: string): void {
    this.get(environmentId)?.terminals.delete(terminalId);
  }

  listActiveThreads(): HostDaemonActiveThread[] {
    const active: HostDaemonActiveThread[] = [];
    for (const entry of this.readyEntries()) {
      for (const threadId of entry.runtime.getLiveThreadIds()) {
        active.push({ threadId });
      }
    }
    return active;
  }

  listLoadedEnvironments(): HostDaemonLoadedEnvironment[] {
    const loaded: HostDaemonLoadedEnvironment[] = [];
    for (const entry of this.readyEntries()) {
      loaded.push({ environmentId: entry.environmentId });
    }
    return loaded;
  }

  getShellEnv(): ShellEnvMap {
    return (
      this.options.applyMachineEnvironment?.(this.baseShellEnv) ?? {
        ...this.baseShellEnv,
      }
    );
  }

  async replaceBaseShellEnv(shellEnv: ShellEnvMap): Promise<void> {
    const nextUserEnv = this.options.providerUserEnv?.() ?? {};
    if (
      areShellEnvsEquivalent(this.baseShellEnv, shellEnv) &&
      areShellEnvsEquivalent(this.providerUserEnv, nextUserEnv)
    ) {
      return;
    }

    this.baseShellEnv = { ...shellEnv };
    this.providerUserEnv = nextUserEnv;
    this.providerInstallationGate.clear();
    await this.shutdownProviderMaintenanceRuntime();
    await this.evictIdleEnvironments();
  }

  async retainEnvironmentForThreadCommand(
    environmentId: string,
    threadId: string,
  ): Promise<() => void> {
    return this.enqueueThreadControl(threadId, () => {
      const slot = this.getOrCreateSlot(environmentId);
      let resolveCompletion!: () => void;
      const completion = new Promise<void>((resolve) => {
        resolveCompletion = resolve;
      });
      let set = slot.threadRetentions.get(threadId);
      if (set === undefined) {
        set = new Set();
        slot.threadRetentions.set(threadId, set);
      }
      set.add(completion);

      let released = false;
      return () => {
        if (released) return;
        released = true;
        const active = slot.threadRetentions.get(threadId);
        active?.delete(completion);
        if (active?.size === 0) {
          slot.threadRetentions.delete(threadId);
        }
        this.pruneSlotIfEmpty(slot);
        resolveCompletion();
      };
    });
  }

  async releaseThreadFromOtherEnvironments(args: {
    activeTurn: "interrupt" | "keep";
    environmentId: string;
    threadId: string;
  }): Promise<{
    activeTurnEnvironmentIds: string[];
    providerCheckpointId: string | null;
    releasedEnvironmentIds: string[];
  }> {
    await this.waitForForeignThreadRetentions(
      args.environmentId,
      args.threadId,
    );
    return this.enqueueThreadControl(args.threadId, async () => {
      const stale = this.readyEntries().filter(
        (entry) =>
          entry.environmentId !== args.environmentId &&
          entry.runtime.hasThread(args.threadId),
      );
      const kept =
        args.activeTurn === "interrupt"
          ? []
          : stale.filter(
              (entry) => entry.runtime.getActiveTurnId(args.threadId) !== null,
            );
      const released = stale.filter((entry) => !kept.includes(entry));

      const results = await Promise.all(
        released.map((entry) =>
          entry.runtime.stopThread({ threadId: args.threadId }),
        ),
      );
      const checkpoints = new Set(
        results
          .map((res) => res.providerCheckpointId)
          .filter((id): id is string => id !== null),
      );

      return {
        activeTurnEnvironmentIds: kept.map((entry) => entry.environmentId),
        providerCheckpointId:
          checkpoints.size === 1
            ? (checkpoints.values().next().value ?? null)
            : null,
        releasedEnvironmentIds: released.map((entry) => entry.environmentId),
      };
    });
  }

  async reapIdleProviderSessions(
    args: RuntimeManagerReapIdleProviderSessionsArgs,
  ): Promise<RuntimeManagerReapIdleProviderSessionsResult> {
    const outcomes = await Promise.allSettled(
      this.readyEntries().map(async ({ environmentId, runtime }) => {
        const slot = this.slots.get(environmentId);
        const { reapedSessions } = await runtime.reapIdleProviderSessions({
          ...args,
          runThreadExclusive: (threadId, work) =>
            this.enqueueThreadControl(threadId, () => {
              if (slot?.threadRetentions.has(threadId)) return null;
              return work();
            }),
        });
        return reapedSessions.map((session) => ({ ...session, environmentId }));
      }),
    );
    return {
      reapedSessions: outcomes.flatMap((outcome) =>
        outcome.status === "fulfilled" ? outcome.value : [],
      ),
    };
  }

  /** What a bridge gives its Codex, without a thread's own tags: a pooled one serves many threads. */
  getCodexPoolEnv(): NodeJS.ProcessEnv {
    const shellEnv = this.getShellEnv();
    return withoutBridgeRuntimeEnv(
      withoutSecureTransportCurl({
        ...sanitizeInheritedChildProcessEnv({ env: process.env }),
        ...deriveProviderProcessEnv(shellEnv, this.providerUserEnv),
        ROOM_SERVER_URL: shellEnv.ROOM_SERVER_URL,
      }),
    );
  }

  async ensureEnvironment(args: EnsureEnvironmentArgs): Promise<RuntimeEntry> {
    const skillConfig = await this.stageRequestedSkills(args);

    for (;;) {
      // Check workspace directory existence outside the slot lock so stat never blocks transitions.
      const snapshot = this.slots.get(args.environmentId);
      if (snapshot?.phase.kind === "ready") {
        const candidate = snapshot.phase.entry;
        const observedGen = snapshot.phase.generation;
        if (!(await this.workspacePathExists(candidate.path))) {
          await this.evictMissingWorkspaceEntry(
            args.environmentId,
            candidate,
            observedGen,
            args.targetThreadId,
          );
          throw new WorkspaceError(
            "path_not_found",
            `This thread's folder no longer exists: ${candidate.path}. Recreate the folder, or continue in another folder with \`room-cli thread fork\`.`,
          );
        }
      }

      // Always re-acquire the live slot via runEnvironmentTransition (never reuse a pruned slot).
      const step = await this.runEnvironmentTransition(
        args.environmentId,
        (slot) => {
          if (slot.phase.kind === "ready") {
            const decision = this.evaluateReadyEntryCompatibility({
              slot,
              entry: slot.phase.entry,
              skillConfig,
              targetThreadId: args.targetThreadId,
              providerId: args.providerId,
            });
            if (decision.kind === "reuse") {
              return decision;
            }
            const creating = this.startSlotCreation(
              slot,
              args,
              skillConfig,
              decision.replacedEntry,
            );
            return { kind: "started" as const, creating };
          }

          if (slot.phase.kind === "creating") {
            return { kind: "await-creating" as const, creating: slot.phase };
          }

          const creating = this.startSlotCreation(
            slot,
            args,
            skillConfig,
            null,
          );
          return { kind: "started" as const, creating };
        },
      );

      if (step.kind === "reuse") {
        if (step.resend !== null) {
          await this.pushSkillCatalogToBusyRuntime(
            step.entry,
            step.resend.providerId,
            step.resend.skillConfig,
          );
        }
        return step.entry;
      }

      if (step.kind === "started") {
        return step.creating.promise;
      }

      try {
        await step.creating.promise;
      } catch (error) {
        if (
          args.cancelSignal?.aborted ||
          skillConfig === null ||
          step.creating.catalogHash === skillConfig.catalogHash
        ) {
          throw error;
        }
      }
    }
  }

  async refreshEnvironmentWorkspace(args: {
    environmentId: string;
    provision: ProvisionWorkspaceArgs;
    workspacePath: string;
  }): Promise<HostWorkspace> {
    const slot = this.getOrCreateSlot(args.environmentId);
    if (slot.workspaceRefresh !== null) {
      return slot.workspaceRefresh;
    }

    const refresh = this.executeWorkspaceRefresh(args).finally(() => {
      if (slot.workspaceRefresh === refresh) {
        slot.workspaceRefresh = null;
        this.pruneSlotIfEmpty(slot);
      }
    });
    slot.workspaceRefresh = refresh;
    return refresh;
  }

  async cancelEnvironmentProvision(args: {
    environmentId: string;
  }): Promise<{ aborted: boolean }> {
    const slot = this.slots.get(args.environmentId);
    if (slot?.phase.kind !== "creating") {
      return { aborted: false };
    }
    const { abortController } = slot.phase;
    slot.generation += 1;
    slot.phase = { kind: "empty" };
    this.pruneSlotIfEmpty(slot);
    abortController.abort(makeProvisionCancelledError());
    return { aborted: true };
  }

  async forgetEnvironment(environmentId: string): Promise<void> {
    if (!this.slots.has(environmentId)) return;

    const detached = await this.runEnvironmentTransition(
      environmentId,
      (slot) => {
        if (slot.phase.kind === "ready") {
          const entry = slot.phase.entry;
          slot.generation += 1;
          slot.phase = { kind: "empty" };
          return { kind: "ready" as const, entry };
        }
        if (slot.phase.kind === "creating") {
          const creating = slot.phase;
          slot.generation += 1;
          slot.phase = { kind: "empty" };
          return { kind: "creating" as const, creating };
        }
        return { kind: "noop" as const };
      },
    );

    if (detached.kind === "ready") {
      await detached.entry.runtime.shutdown();
      await this.cleanupUnusedSkillStages([]);
    } else if (detached.kind === "creating") {
      await detached.creating.settlement;
      await this.cleanupUnusedSkillStages([]);
    }
  }

  /** Keeps runtimes with running turns, background work, or another thread's command (#912). */
  async forgetIdleEnvironment(
    environmentId: string,
    excludingThreadId?: string,
  ): Promise<boolean> {
    for (;;) {
      const existing = this.slots.get(environmentId);
      if (existing === undefined) return true;
      if (existing.phase.kind === "creating") {
        await existing.phase.promise.catch(() => undefined);
        continue;
      }

      const outcome = await this.runEnvironmentTransition(
        environmentId,
        (slot) => {
          if (slot.phase.kind === "empty") {
            return { kind: "empty" as const };
          }
          if (slot.phase.kind === "creating") {
            return {
              kind: "retry-creating" as const,
              promise: slot.phase.promise,
            };
          }
          const entry = slot.phase.entry;
          if (
            entry.runtime.getLiveThreadIds().length > 0 ||
            entry.runtime.hasOpenBackgroundWork() ||
            this.slotHasOtherThreadRetention(slot, excludingThreadId)
          ) {
            return { kind: "busy" as const };
          }
          slot.generation += 1;
          slot.phase = { kind: "empty" };
          return { kind: "evicted" as const, entry };
        },
      );

      if (outcome.kind === "busy") return false;
      if (outcome.kind === "empty") return true;
      if (outcome.kind === "retry-creating") {
        await outcome.promise.catch(() => undefined);
        continue;
      }

      await outcome.entry.runtime.shutdown();
      await this.cleanupUnusedSkillStages([]);
      return true;
    }
  }

  async shutdownAll(): Promise<void> {
    const readyToShutdown: RuntimeEntry[] = [];
    const pendingSettlements: Promise<void>[] = [];

    for (const slot of [...this.slots.values()]) {
      if (slot.phase.kind === "ready") {
        readyToShutdown.push(slot.phase.entry);
      } else if (slot.phase.kind === "creating") {
        pendingSettlements.push(slot.phase.settlement);
      }
      slot.generation += 1;
      slot.phase = { kind: "empty" };
      this.pruneSlotIfEmpty(slot);
    }

    // Together: each waits for its agents' CLIs to exit, often up to 1 s, and quitting the app waits for all of them.
    // One that fails must not cut the others short.
    await Promise.allSettled([
      ...readyToShutdown.map((entry) => entry.runtime.shutdown()),
      this.shutdownProviderMaintenanceRuntime(),
    ]);
    await Promise.allSettled(pendingSettlements);
    // One that a request started meanwhile.
    await this.shutdownProviderMaintenanceRuntime();
    await this.stopSkillsWatcher();
    this.stopSkillsWatcher = NOOP_STOP_WATCHER;
    await this.cleanupUnusedSkillStages([]);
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

  async ensureProviderMaintenanceRuntime(args: {
    dataDir: string;
  }): Promise<AgentRuntime> {
    if (this.providerMaintenanceRuntime !== null) {
      return this.providerMaintenanceRuntime;
    }
    if (this.pendingMaintenance !== null) {
      return this.pendingMaintenance.promise;
    }

    const generation = this.maintenanceGeneration;
    let pending!: PendingMaintenanceRuntime;
    const promise = Promise.resolve()
      .then(() => this.createProviderMaintenanceRuntime(args))
      .then((runtime) => {
        if (
          this.pendingMaintenance === pending &&
          this.maintenanceGeneration === generation
        ) {
          this.providerMaintenanceRuntime = runtime;
        }
        return runtime;
      })
      .finally(() => {
        if (this.pendingMaintenance === pending) {
          this.pendingMaintenance = null;
        }
      });
    pending = { generation, promise };
    this.pendingMaintenance = pending;
    return promise;
  }

  async withProviderMaintenanceRuntime<TResult>(
    args: {
      dataDir: string;
      provider?: ProviderMaintenanceProviderTarget;
    },
    request: (runtime: AgentRuntime) => Promise<TResult>,
  ): Promise<TResult> {
    this.clearMaintenanceIdleTimer();
    this.maintenanceActiveCount += 1;
    const providerKey = args.provider
      ? providerMaintenanceSlotKey(args.provider)
      : null;
    let slot: ProviderMaintenanceProviderSlot | null = null;
    if (providerKey !== null && args.provider !== undefined) {
      slot = this.maintenanceProviderSlots.get(providerKey) ?? {
        active: 0,
        generation: 0,
        provider: args.provider,
        timer: null,
      };
      if (slot.timer !== null) {
        clearTimeout(slot.timer);
        slot.timer = null;
      }
      slot.provider = args.provider;
      slot.active += 1;
      slot.generation += 1;
      this.maintenanceProviderSlots.set(providerKey, slot);
    }
    const runtimeGeneration = this.maintenanceGeneration;
    try {
      const runtime = await this.ensureProviderMaintenanceRuntime(args);
      return await request(runtime);
    } finally {
      this.maintenanceActiveCount -= 1;
      if (slot !== null && providerKey !== null) {
        slot.active = Math.max(0, slot.active - 1);
        if (slot.active === 0) {
          const capturedSlot = slot;
          const capturedSlotGeneration = capturedSlot.generation;
          const providerTimeoutMs =
            this.options.providerMaintenanceProviderIdleTimeoutMs ??
            Math.min(
              DEFAULT_MAINTENANCE_PROVIDER_IDLE_TIMEOUT_MS,
              this.options.providerMaintenanceIdleTimeoutMs ??
                DEFAULT_MAINTENANCE_IDLE_TIMEOUT_MS,
            );
          capturedSlot.timer = setTimeout(() => {
            capturedSlot.timer = null;
            if (
              capturedSlot.active > 0 ||
              capturedSlot.generation !== capturedSlotGeneration ||
              this.maintenanceGeneration !== runtimeGeneration
            ) {
              return;
            }
            if (this.maintenanceProviderSlots.get(providerKey) === capturedSlot) {
              this.maintenanceProviderSlots.delete(providerKey);
            }
            const runtime = this.providerMaintenanceRuntime;
            if (!runtime?.shutdownProvider) return;
            void runtime
              .shutdownProvider(capturedSlot.provider)
              .catch((error) => {
                this.options.logger?.warn(
                  { err: error, providerId: capturedSlot.provider.providerId },
                  "Failed to shut down idle provider maintenance bridge",
                );
              });
          }, providerTimeoutMs);
          capturedSlot.timer.unref();
        }
      }
      if (this.maintenanceActiveCount === 0) {
        this.scheduleMaintenanceIdleShutdown();
      }
    }
  }

  private getOrCreateSlot(environmentId: string): EnvironmentSlot {
    let slot = this.slots.get(environmentId);
    if (slot === undefined) {
      slot = createEnvironmentSlot(environmentId);
      this.slots.set(environmentId, slot);
    }
    return slot;
  }

  private pruneSlotIfEmpty(slot: EnvironmentSlot): void {
    if (
      slot.phase.kind === "empty" &&
      slot.workspaceRefresh === null &&
      slot.threadRetentions.size === 0 &&
      slot.transitionTail === null
    ) {
      if (this.slots.get(slot.environmentId) === slot) {
        this.slots.delete(slot.environmentId);
      }
    }
  }

  /**
   * Serializes state transitions for `environmentId` on the currently live slot.
   * Re-acquires the live slot synchronously so callers can never mutate a pruned slot.
   */
  private runEnvironmentTransition<T>(
    environmentId: string,
    work: (slot: EnvironmentSlot) => T | Promise<T>,
  ): Promise<T> {
    const slot = this.getOrCreateSlot(environmentId);
    const previous = slot.transitionTail ?? Promise.resolve();
    const execution = previous.then(
      () => work(slot),
      () => work(slot),
    );
    const tail = execution.then(
      () => undefined,
      () => undefined,
    );
    slot.transitionTail = tail;
    void tail.finally(() => {
      if (slot.transitionTail === tail) {
        slot.transitionTail = null;
        this.pruneSlotIfEmpty(slot);
      }
    });
    return execution;
  }

  private readyEntries(): RuntimeEntry[] {
    const result: RuntimeEntry[] = [];
    for (const slot of this.slots.values()) {
      if (slot.phase.kind === "ready") {
        result.push(slot.phase.entry);
      }
    }
    return result;
  }

  private enqueueThreadControl<T>(
    threadId: string,
    work: () => T | PromiseLike<T>,
  ): Promise<T> {
    return runInSerialLane(this.threadControlTails, threadId, work);
  }

  private async waitForForeignThreadRetentions(
    environmentId: string,
    threadId: string,
  ): Promise<void> {
    for (;;) {
      const pending: Promise<void>[] = [];
      for (const slot of this.slots.values()) {
        if (slot.environmentId === environmentId) continue;
        const retentions = slot.threadRetentions.get(threadId);
        if (retentions !== undefined) {
          for (const completion of retentions) pending.push(completion);
        }
      }
      if (pending.length === 0) return;
      await Promise.all(pending);
    }
  }

  private hasActiveRuntimeWork(entry: RuntimeEntry): boolean {
    return (
      entry.terminals.size > 0 ||
      entry.runtime.getLiveThreadIds().length > 0 ||
      entry.runtime.hasOpenBackgroundWork()
    );
  }

  private slotHasOtherThreadRetention(
    slot: EnvironmentSlot,
    excludingThreadId?: string,
  ): boolean {
    for (const threadId of slot.threadRetentions.keys()) {
      if (threadId !== excludingThreadId) return true;
    }
    return false;
  }

  // Keep a busy runtime alive so a read-only workspace check doesn't kill a live turn (#912).
  private async evictMissingWorkspaceEntry(
    environmentId: string,
    candidate: RuntimeEntry,
    expectedGeneration: number,
    targetThreadId?: string,
  ): Promise<void> {
    const evicted = await this.runEnvironmentTransition(
      environmentId,
      (slot) => {
        if (
          slot.phase.kind !== "ready" ||
          slot.phase.generation !== expectedGeneration ||
          slot.phase.entry !== candidate
        ) {
          return null;
        }
        if (
          candidate.runtime.getLiveThreadIds().length > 0 ||
          candidate.runtime.hasOpenBackgroundWork() ||
          this.slotHasOtherThreadRetention(slot, targetThreadId)
        ) {
          return null;
        }
        slot.generation += 1;
        slot.phase = { kind: "empty" };
        return candidate;
      },
    );
    if (evicted !== null) {
      await evicted.runtime.shutdown();
      await this.cleanupUnusedSkillStages([]);
    }
  }

  private evaluateReadyEntryCompatibility(args: {
    readonly slot: EnvironmentSlot;
    readonly entry: RuntimeEntry;
    readonly skillConfig: StagedSkillConfig | null;
    readonly targetThreadId?: string;
    readonly providerId?: string;
  }): CompatibilityDecision {
    const { slot, entry, skillConfig, targetThreadId, providerId } = args;
    const resent =
      providerId === undefined
        ? null
        : (entry.resentSkillCatalogs.get(providerId)?.sent ?? null);

    if (
      skillConfig === null ||
      ((resent === null || resent === skillConfig.catalogHash) &&
        (entry.skillCatalogHash === skillConfig.catalogHash ||
          (entry.skillCatalogHash === null &&
            skillConfig.skillRoots.length === 0)))
    ) {
      return { kind: "reuse", entry, resend: null };
    }

    const isBusy =
      this.hasActiveRuntimeWork(entry) ||
      this.slotHasOtherThreadRetention(slot, targetThreadId);

    if (isBusy) {
      if (targetThreadId === undefined) {
        throw new SkillCatalogConflictError({
          environmentId: entry.environmentId,
          activeCatalogHash: entry.skillCatalogHash,
          requestedCatalogHash: skillConfig.catalogHash,
        });
      }
      if (entry.lastWarnedStaleSkillCatalogHash !== skillConfig.catalogHash) {
        entry.lastWarnedStaleSkillCatalogHash = skillConfig.catalogHash;
        this.options.logger?.warn(
          {
            environmentId: entry.environmentId,
            threadId: targetThreadId,
            activeCatalogHash: entry.skillCatalogHash,
            requestedCatalogHash: skillConfig.catalogHash,
          },
          "Deferring injected skill catalog refresh for busy runtime",
        );
      }
      const needsResend =
        providerId !== undefined &&
        (resent ?? entry.skillCatalogHash) !== skillConfig.catalogHash;
      return {
        kind: "reuse",
        entry,
        resend: needsResend ? { providerId, skillConfig } : null,
      };
    }

    return { kind: "replace", replacedEntry: entry };
  }

  /** Lets a busy runtime's chats use skills added since it started (#4264). */
  private async pushSkillCatalogToBusyRuntime(
    entry: RuntimeEntry,
    providerId: string,
    skillConfig: StagedSkillConfig,
  ): Promise<void> {
    if (entry.runtime.configureSkillRoots === undefined) return;
    entry.resentSkillCatalogHashes.add(skillConfig.catalogHash);
    let record = entry.resentSkillCatalogs.get(providerId);
    if (record === undefined) {
      record = { sent: null, failed: null };
      entry.resentSkillCatalogs.set(providerId, record);
    }
    try {
      await entry.runtime.configureSkillRoots({
        providerId,
        roots: skillConfig.skillRoots,
      });
      record.sent = skillConfig.catalogHash;
      record.failed = null;
    } catch (error) {
      if (record.failed === skillConfig.catalogHash) return;
      record.failed = skillConfig.catalogHash;
      this.options.logger?.warn(
        {
          environmentId: entry.environmentId,
          providerId,
          requestedCatalogHash: skillConfig.catalogHash,
          reason: summarizeError(error).errorMessage,
        },
        "Failed to send a newer injected skill catalog to a busy runtime",
      );
    }
  }

  private startSlotCreation(
    slot: EnvironmentSlot,
    args: EnsureEnvironmentArgs,
    skillConfig: StagedSkillConfig | null,
    replacedEntry: RuntimeEntry | null,
  ): CreatingPhase {
    const generation = ++slot.generation;
    const abortController = new AbortController();
    if (args.cancelSignal?.aborted) {
      abortController.abort(makeProvisionCancelledError());
    }

    let resolveSettlement!: () => void;
    const settlement = new Promise<void>((resolve) => {
      resolveSettlement = resolve;
    });

    const isStillCurrent = (): boolean =>
      this.slots.get(slot.environmentId) === slot &&
      slot.phase.kind === "creating" &&
      slot.phase.generation === generation;

    const promise = Promise.resolve()
      .then(async () => {
        if (replacedEntry !== null) {
          await replacedEntry.runtime.shutdown();
          await this.cleanupUnusedSkillStages(
            skillConfig === null ? [] : [skillConfig.catalogHash],
          );
        }
        return this.buildEnvironmentEntry({
          ...args,
          generation,
          provisionSignal: abortController.signal,
          skillConfig,
        });
      })
      .then(async (entry) => {
        if (!isStillCurrent()) {
          await entry.runtime.shutdown().catch(() => undefined);
          if (abortController.signal.aborted) {
            throw abortController.signal.reason instanceof Error
              ? abortController.signal.reason
              : makeProvisionCancelledError();
          }
          return entry;
        }
        slot.phase = { kind: "ready", generation, entry };
        return entry;
      })
      .catch((error) => {
        if (isStillCurrent()) {
          slot.phase = { kind: "empty" };
          this.pruneSlotIfEmpty(slot);
        }
        throw error;
      })
      .finally(() => {
        resolveSettlement();
      });

    const creating: CreatingPhase = {
      kind: "creating",
      generation,
      catalogHash: skillConfig?.catalogHash ?? null,
      abortController,
      promise,
      settlement,
    };
    slot.phase = creating;
    return creating;
  }

  private async buildEnvironmentEntry(
    args: Omit<
      EnsureEnvironmentArgs,
      "injectedSkillSources" | "targetThreadId"
    > & {
      readonly generation: number;
      readonly provisionSignal: AbortSignal;
      readonly skillConfig: StagedSkillConfig | null;
    },
  ): Promise<RuntimeEntry> {
    args.provisionSignal.throwIfAborted();
    const provision =
      args.provision ??
      (args.workspacePath ? { path: args.workspacePath } : null);
    if (provision === null) {
      throw new Error(
        `Missing workspace path for environment ${args.environmentId}`,
      );
    }

    if (args.setupScriptTimeoutMs != null) {
      const dataDir = args.hookDataDir ?? this.options.dataDir;
      if (dataDir === undefined) {
        throw new Error("Environment setup needs the host data folder");
      }
      // First setup of a provider-owned folder: capture hooks from Git now so only those copies run.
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
    args.provisionSignal.throwIfAborted();

    const additionalWorkspaceWriteRoots = [
      ...new Set(await workspace.getAdditionalWorkspaceWriteRoots()),
    ];
    args.provisionSignal.throwIfAborted();

    const shellEnv = this.getShellEnv();
    const providerEnv = deriveProviderProcessEnv(
      shellEnv,
      this.providerUserEnv,
    );
    let runtime: AgentRuntime | null = null;
    runtime = this.createRuntime({
      workspacePath: workspace.path,
      additionalWorkspaceWriteRoots,
      ...(args.skillConfig ? { skillRoots: args.skillConfig.skillRoots } : {}),
      ...(providerEnv ? { env: providerEnv } : {}),
      providerEnv: this.options.providerEnv,
      shellEnv,
      threadStorageRootPath: this.options.threadStorageRootPath ?? undefined,
      bridgeBundleDir: this.options.bridgeBundleDir,
      sessionWarning: this.options.sessionWarning,
      onEvent: (event) => {
        this.options.onEvent?.({ environmentId: args.environmentId, event });
      },
      onToolCall:
        this.options.onToolCall ??
        (async () => ({ contentItems: [], success: true })),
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
          for (const event of buildUnexpectedExitEvents(info)) {
            this.options.onEvent?.({
              environmentId: args.environmentId,
              event,
            });
          }
        }
        const slot = this.slots.get(args.environmentId);
        if (
          !info.expected &&
          slot?.phase.kind === "ready" &&
          slot.phase.generation === args.generation &&
          slot.phase.entry.runtime === runtime &&
          runtime.listRunningProviders().length === 0
        ) {
          slot.generation += 1;
          slot.phase = { kind: "empty" };
          this.pruneSlotIfEmpty(slot);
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
      resentSkillCatalogHashes: new Set(),
      terminals: new Set(),
      workspace,
      path: workspace.path,
    };
  }

  private async executeWorkspaceRefresh(args: {
    environmentId: string;
    provision: ProvisionWorkspaceArgs;
    workspacePath: string;
  }): Promise<HostWorkspace> {
    const observed = await this.runEnvironmentTransition(
      args.environmentId,
      (slot) => {
        if (slot.phase.kind === "ready") {
          return { kind: "ready" as const, entry: slot.phase.entry };
        }
        if (slot.phase.kind === "creating") {
          return { kind: "creating" as const, promise: slot.phase.promise };
        }
        return { kind: "empty" as const };
      },
    );

    const entry =
      observed.kind === "ready"
        ? observed.entry
        : observed.kind === "creating"
          ? await observed.promise
          : undefined;

    if (entry !== undefined && entry.path !== args.workspacePath) {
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

    // Commit refreshed workspace through the slot lock so stale/forgotten entries are never mutated.
    await this.runEnvironmentTransition(args.environmentId, (slot) => {
      if (
        slot.phase.kind === "ready" &&
        slot.phase.entry.path === args.workspacePath
      ) {
        slot.phase.entry.workspace = workspace;
      }
    });
    return workspace;
  }

  private async stageRequestedSkills(
    args: EnsureEnvironmentArgs,
  ): Promise<StagedSkillConfig | null> {
    if (args.injectedSkillSources === undefined) return null;
    if (args.injectedSkillSources.length === 0) {
      return { catalogHash: EMPTY_SKILL_CATALOG_HASH, skillRoots: [] };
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
      logger: this.options.logger,
    });
  }

  private async cleanupUnusedSkillStages(
    extraKeepHashes: readonly string[],
  ): Promise<void> {
    if (!this.options.dataDir) return;

    const keepCatalogHashes: string[] = [...extraKeepHashes];
    for (const slot of this.slots.values()) {
      if (slot.phase.kind === "creating" && slot.phase.catalogHash !== null) {
        keepCatalogHashes.push(slot.phase.catalogHash);
      } else if (slot.phase.kind === "ready") {
        if (slot.phase.entry.skillCatalogHash !== null) {
          keepCatalogHashes.push(slot.phase.entry.skillCatalogHash);
        }
        for (const hash of slot.phase.entry.resentSkillCatalogHashes) {
          keepCatalogHashes.push(hash);
        }
      }
    }

    try {
      await cleanupInjectedSkillStagingDirs({
        dataDir: this.options.dataDir,
        keepCatalogHashes,
        logger: this.options.logger,
      });
    } catch (error) {
      const msg = summarizeError(error).errorMessage.trim();
      this.options.logger?.warn(
        {
          reason:
            msg.length > 0
              ? msg
              : "Unable to clean injected skill staging directories",
        },
        "Failed to clean injected skill staging directories",
      );
    }
  }

  private async evictIdleEnvironments(): Promise<void> {
    const evicted: RuntimeEntry[] = [];
    for (const slot of [...this.slots.values()]) {
      if (
        slot.phase.kind === "ready" &&
        !this.hasActiveRuntimeWork(slot.phase.entry) &&
        !this.slotHasOtherThreadRetention(slot)
      ) {
        evicted.push(slot.phase.entry);
        slot.generation += 1;
        slot.phase = { kind: "empty" };
        this.pruneSlotIfEmpty(slot);
      }
    }
    await Promise.all(evicted.map((entry) => entry.runtime.shutdown()));
    await this.cleanupUnusedSkillStages([]);
  }

  private async createProviderMaintenanceRuntime(args: {
    dataDir: string;
  }): Promise<AgentRuntime> {
    const workspacePath = path.join(args.dataDir, MAINTENANCE_WORKSPACE_DIR);
    await mkdir(workspacePath, { recursive: true });

    const shellEnv = this.getShellEnv();
    const providerEnv = deriveProviderProcessEnv(
      shellEnv,
      this.providerUserEnv,
    );
    let runtime: AgentRuntime | null = null;
    runtime = this.createRuntime({
      workspacePath,
      additionalWorkspaceWriteRoots: [],
      ...(providerEnv ? { env: providerEnv } : {}),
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
        (async () => ({ contentItems: [], success: true })),
      onInteractiveRequest: this.options.onInteractiveRequest,
      onStderr: this.options.onStderr,
      onWarning: (message) => this.options.logger?.warn(message),
      onProcessExit: (info) => {
        if (
          runtime !== null &&
          this.providerMaintenanceRuntime === runtime &&
          this.maintenanceActiveCount === 0 &&
          runtime.listRunningProviders().length === 0
        ) {
          this.providerMaintenanceRuntime = null;
        }
        this.options.onProcessExit?.(info);
      },
    });
    return runtime;
  }

  private clearMaintenanceProviderSlots(): void {
    for (const slot of this.maintenanceProviderSlots.values()) {
      if (slot.timer !== null) {
        clearTimeout(slot.timer);
        slot.timer = null;
      }
    }
    this.maintenanceProviderSlots.clear();
  }

  private async shutdownProviderMaintenanceRuntime(): Promise<void> {
    this.clearMaintenanceIdleTimer();
    this.clearMaintenanceProviderSlots();
    const current = this.providerMaintenanceRuntime;
    const pending = this.pendingMaintenance;
    this.maintenanceGeneration += 1;
    this.providerMaintenanceRuntime = null;
    if (this.pendingMaintenance === pending) {
      this.pendingMaintenance = null;
    }

    const resolvedPending =
      pending !== null ? await pending.promise.catch(() => null) : null;
    if (
      resolvedPending !== null &&
      this.providerMaintenanceRuntime === resolvedPending
    ) {
      this.providerMaintenanceRuntime = null;
    }

    const unique = [...new Set([current, resolvedPending])];
    await Promise.all(
      unique.map((runtime) => runtime?.shutdown() ?? Promise.resolve()),
    );
  }

  private clearMaintenanceIdleTimer(): void {
    if (this.maintenanceIdleTimer === null) return;
    clearTimeout(this.maintenanceIdleTimer);
    this.maintenanceIdleTimer = null;
  }

  private scheduleMaintenanceIdleShutdown(): void {
    this.clearMaintenanceIdleTimer();
    if (
      this.maintenanceActiveCount > 0 ||
      (this.providerMaintenanceRuntime === null &&
        this.pendingMaintenance === null)
    ) {
      return;
    }

    const timeoutMs =
      this.options.providerMaintenanceIdleTimeoutMs ??
      DEFAULT_MAINTENANCE_IDLE_TIMEOUT_MS;
    this.maintenanceIdleTimer = setTimeout(() => {
      this.maintenanceIdleTimer = null;
      if (this.maintenanceActiveCount > 0) return;
      void this.shutdownProviderMaintenanceRuntime().catch((error) => {
        this.options.logger?.warn(
          { err: error },
          "Failed to shut down idle provider maintenance runtime",
        );
      });
    }, timeoutMs);
    this.maintenanceIdleTimer.unref();
  }

  private provisionHostWorkspace(
    provision: ProvisionWorkspaceArgs,
  ): Promise<HostWorkspace> {
    return this.provisionWorkspace({
      ...provision,
      ...userExecutableProcessOptions(this.getShellEnv()),
    });
  }

  private startDataDirSkillsWatcher(): void {
    if (
      !this.hostWatcher?.watchDataDirSkillsRoot ||
      this.stopSkillsWatcher !== NOOP_STOP_WATCHER
    ) {
      return;
    }
    const rootPath = this.options.dataDirSkillsRootPath;
    if (!rootPath) return;

    this.stopSkillsWatcher = this.hostWatcher.watchDataDirSkillsRoot({
      dataDirSkillsRootPath: rootPath,
      onChange: (event) => {
        this.options.onInjectedSkillsChanged?.({
          changedPaths: event.changedPaths,
          sourceType: event.sourceType,
        });
      },
      onWatchError: (error) => {
        this.options.onDataDirSkillsWatchError?.({ error });
      },
    });
  }
}
