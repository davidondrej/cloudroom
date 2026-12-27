import type {
  DynamicTool,
  InstructionMode,
  ThreadEvent,
} from "@cloudroom/domain";
import { ThreadEventGrammar } from "@cloudroom/provider-bridge-protocol";
import { RuntimeBackgroundWorkState } from "../runtime-background-work-state.js";
import { RuntimeToolCalls } from "../runtime-provider-requests.js";
import { RuntimeThreadGoalState } from "../runtime-thread-goal-state.js";
import {
  RuntimeThreadIdentityRegistry,
  type RuntimeProviderIdentityState,
} from "../runtime-thread-identity.js";
import { RuntimeTurnState } from "../runtime-turn-state.js";
import type {
  AgentRuntimeBridgeLaunch,
  AgentRuntimeContributedEnvEntry,
  AgentRuntimeExecutionOptions,
  AgentRuntimeProcessExitThreadState,
  AgentRuntimeProviderRecoveryHint,
  AgentRuntimeProviderSession,
} from "../types.js";
import { AgentRuntimeTurnBusyError } from "./errors.js";

export interface ThreadRuntimeConfig {
  bridgeLaunch: AgentRuntimeBridgeLaunch;
  contributedEnv: readonly AgentRuntimeContributedEnvEntry[];
  disallowedTools?: readonly string[];
  dynamicTools?: DynamicTool[];
  envVars: Record<string, string>;
  environmentId: string;
  instructionMode: InstructionMode;
  instructions?: string;
  options: AgentRuntimeExecutionOptions;
  processKey: string;
  projectId?: string;
  providerId: string;
  sessionRestorable: boolean;
}

/** Turns sent but not started: whether the provider acknowledged the request, and its last error since (#3202). */
export interface PendingTurnStartRecord {
  accepted: boolean;
  lastReason: string;
  sinceMs: number;
  stopping: boolean;
  warnAtMs?: number;
  watchdogFired: boolean;
}

/** Open turns: when the provider last made progress, its retries since, and its running tools (#977, #1853, #3600). */
export interface OpenTurnActivityRecord {
  lastEventMs: number;
  lastRetry: string;
  retries: number;
  /** Command id to its turn id. Other running tools wait for item/completed. */
  runningItems: Map<string, string | null>;
  warned: boolean;
}

interface ThreadSlot {
  config: ThreadRuntimeConfig | null;
  idleSinceMs: number | null;
  inFlightOps: number;
  openActivity: OpenTurnActivityRecord | null;
  pendingRestartHint: AgentRuntimeProviderRecoveryHint | null;
  pendingStart: PendingTurnStartRecord | null;
  retryRestartOnIdle: boolean;
}

function emptyThreadSlot(): ThreadSlot {
  return {
    config: null,
    idleSinceMs: null,
    inFlightOps: 0,
    openActivity: null,
    pendingRestartHint: null,
    pendingStart: null,
    retryRestartOnIdle: false,
  };
}

function isSlotEmpty(slot: ThreadSlot): boolean {
  return (
    slot.config === null &&
    slot.idleSinceMs === null &&
    slot.inFlightOps === 0 &&
    slot.openActivity === null &&
    slot.pendingRestartHint === null &&
    slot.pendingStart === null &&
    !slot.retryRestartOnIdle
  );
}

/**
 * Single owner of per-thread runtime state and thread teardown.
 * All `.clearThread(`, `.forgetThread(`, and `.cancelThread(` calls live here
 * so no thread container can be forgotten on teardown.
 */
export class RuntimeThreadStore {
  readonly identity = new RuntimeThreadIdentityRegistry();
  readonly turnState = new RuntimeTurnState();
  readonly goalState = new RuntimeThreadGoalState();
  readonly backgroundWork = new RuntimeBackgroundWorkState();
  readonly toolCalls = new RuntimeToolCalls();
  readonly interactiveRequests = new RuntimeToolCalls();
  readonly grammar = new ThreadEventGrammar();

  private readonly slots = new Map<string, ThreadSlot>();
  private readonly suppressedEventThreadIds = new Set<string>();

  private ensureSlot(threadId: string): ThreadSlot {
    let slot = this.slots.get(threadId);
    if (!slot) {
      slot = emptyThreadSlot();
      this.slots.set(threadId, slot);
    }
    return slot;
  }

  private pruneSlot(threadId: string): void {
    const slot = this.slots.get(threadId);
    if (slot && isSlotEmpty(slot)) {
      this.slots.delete(threadId);
    }
  }

  // --- Config & identity accessors ---

  getConfig(threadId: string): ThreadRuntimeConfig | undefined {
    return this.slots.get(threadId)?.config ?? undefined;
  }

  setConfig(threadId: string, config: ThreadRuntimeConfig): void {
    this.ensureSlot(threadId).config = config;
  }

  updateExecutionOptions(
    threadId: string,
    options: AgentRuntimeExecutionOptions,
  ): void {
    const slot = this.slots.get(threadId);
    if (slot?.config) {
      slot.config = { ...slot.config, options };
    }
  }

  updateSessionRestorable(
    threadId: string,
    sessionRestorable: boolean | undefined,
  ): void {
    if (sessionRestorable === undefined) return;
    const slot = this.slots.get(threadId);
    if (slot?.config) {
      slot.config = { ...slot.config, sessionRestorable };
    }
  }

  getConfiguredThreadIds(): string[] {
    const result: string[] = [];
    for (const [threadId, slot] of this.slots) {
      if (slot.config !== null) result.push(threadId);
    }
    return result;
  }

  hasProcessHostingThreads(processKey: string): boolean {
    for (const slot of this.slots.values()) {
      if (slot.config?.processKey === processKey) {
        return true;
      }
    }
    return false;
  }

  getProviderSession(threadId: string): AgentRuntimeProviderSession | null {
    return this.identity.getProviderSession(threadId);
  }

  requireProviderThreadId(threadId: string): string {
    const providerThreadId = this.identity.getProviderThreadId(threadId);
    if (!providerThreadId) {
      throw new Error(`No provider thread id available for ${threadId}`);
    }
    return providerThreadId;
  }

  captureExitState(threadId: string): AgentRuntimeProcessExitThreadState {
    return {
      activeTurnId: this.turnState.getActiveTurnId(threadId),
      pendingTurnStart: this.hasPendingStart(threadId),
      providerThreadId: this.identity.getProviderThreadId(threadId) ?? null,
      threadId,
    };
  }

  // --- Operation reference counting ---

  beginOperation(threadId: string): void {
    this.ensureSlot(threadId).inFlightOps += 1;
  }

  finishOperation(threadId: string): boolean {
    const slot = this.slots.get(threadId);
    if (!slot || slot.inFlightOps <= 1) {
      if (slot) {
        slot.inFlightOps = 0;
        this.pruneSlot(threadId);
      }
      return true;
    }
    slot.inFlightOps -= 1;
    return false;
  }

  hasInFlightOperation(threadId: string): boolean {
    return (this.slots.get(threadId)?.inFlightOps ?? 0) > 0;
  }

  // --- Pending turn start & activity ---

  getPendingStart(threadId: string): PendingTurnStartRecord | undefined {
    return this.slots.get(threadId)?.pendingStart ?? undefined;
  }

  hasPendingStart(threadId: string): boolean {
    return (
      this.slots.get(threadId)?.pendingStart !== null &&
      this.slots.get(threadId)?.pendingStart !== undefined
    );
  }

  setPendingStart(threadId: string, entry: PendingTurnStartRecord): void {
    const slot = this.ensureSlot(threadId);
    slot.pendingStart = entry;
    slot.idleSinceMs = null;
  }

  deletePendingStart(
    threadId: string,
    expected?: PendingTurnStartRecord,
  ): boolean {
    const slot = this.slots.get(threadId);
    if (!slot?.pendingStart) return false;
    if (expected !== undefined && slot.pendingStart !== expected) return false;
    slot.pendingStart = null;
    this.pruneSlot(threadId);
    return true;
  }

  entriesPendingStarts(): Array<[string, PendingTurnStartRecord]> {
    const out: Array<[string, PendingTurnStartRecord]> = [];
    for (const [threadId, slot] of this.slots) {
      if (slot.pendingStart) out.push([threadId, slot.pendingStart]);
    }
    return out;
  }

  assertCanStartTurn(threadId: string): void {
    if (
      this.turnState.getActiveTurnId(threadId) !== null ||
      this.hasPendingStart(threadId)
    ) {
      throw new AgentRuntimeTurnBusyError(threadId);
    }
  }

  getOpenActivity(threadId: string): OpenTurnActivityRecord | undefined {
    return this.slots.get(threadId)?.openActivity ?? undefined;
  }

  ensureOpenActivity(threadId: string, nowMs: number): OpenTurnActivityRecord {
    const slot = this.ensureSlot(threadId);
    if (!slot.openActivity) {
      slot.openActivity = {
        lastEventMs: nowMs,
        lastRetry: "",
        retries: 0,
        runningItems: new Map(),
        warned: false,
      };
    }
    return slot.openActivity;
  }

  deleteOpenActivity(threadId: string): void {
    const slot = this.slots.get(threadId);
    if (!slot) return;
    slot.openActivity = null;
    this.pruneSlot(threadId);
  }

  entriesOpenActivities(): Array<[string, OpenTurnActivityRecord]> {
    const out: Array<[string, OpenTurnActivityRecord]> = [];
    for (const [threadId, slot] of this.slots) {
      if (slot.openActivity) out.push([threadId, slot.openActivity]);
    }
    return out;
  }

  // --- Idle tracking ---

  getIdleSinceMs(threadId: string): number | undefined {
    return this.slots.get(threadId)?.idleSinceMs ?? undefined;
  }

  markNotIdle(threadId: string): void {
    const slot = this.slots.get(threadId);
    if (!slot) return;
    slot.idleSinceMs = null;
    this.pruneSlot(threadId);
  }

  markIdleIfHosted(threadId: string, nowMs = Date.now()): void {
    if (
      this.identity.getProviderSession(threadId) === null ||
      this.turnState.getActiveTurnId(threadId) !== null ||
      this.hasPendingStart(threadId)
    ) {
      return;
    }
    const slot = this.ensureSlot(threadId);
    if (slot.idleSinceMs === null) {
      slot.idleSinceMs = nowMs;
    }
  }

  refreshIdleClockIfIdle(threadId: string, nowMs = Date.now()): void {
    const slot = this.slots.get(threadId);
    if (slot && slot.idleSinceMs !== null) {
      slot.idleSinceMs = nowMs;
    }
  }

  // --- Bridge restart hints ---

  getPendingRestartHint(
    threadId: string,
  ): AgentRuntimeProviderRecoveryHint | undefined {
    return this.slots.get(threadId)?.pendingRestartHint ?? undefined;
  }

  setPendingRestartHint(
    threadId: string,
    hint: AgentRuntimeProviderRecoveryHint,
  ): void {
    this.ensureSlot(threadId).pendingRestartHint = hint;
  }

  clearPendingRestartHint(threadId: string): void {
    const slot = this.slots.get(threadId);
    if (!slot) return;
    slot.pendingRestartHint = null;
    this.pruneSlot(threadId);
  }

  isRetryingRestartOnIdle(threadId: string): boolean {
    return this.slots.get(threadId)?.retryRestartOnIdle === true;
  }

  setRetryRestartOnIdle(threadId: string, value: boolean): void {
    if (value) {
      this.ensureSlot(threadId).retryRestartOnIdle = true;
      return;
    }
    const slot = this.slots.get(threadId);
    if (!slot) return;
    slot.retryRestartOnIdle = false;
    this.pruneSlot(threadId);
  }

  // --- Suppressed staging threads ---

  suppressThreadEvents(threadId: string): void {
    this.suppressedEventThreadIds.add(threadId);
  }

  unsuppressThreadEvents(threadId: string): void {
    this.suppressedEventThreadIds.delete(threadId);
  }

  isThreadEventSuppressed(threadId: string): boolean {
    return this.suppressedEventThreadIds.has(threadId);
  }

  // --- Live queries ---

  getLiveThreadIds(): string[] {
    const live = new Set(this.turnState.getActiveThreadIds());
    for (const [threadId, slot] of this.slots) {
      if (slot.pendingStart) live.add(threadId);
    }
    return [...live];
  }

  hasPendingToolOrInteractiveWait(threadId: string): boolean {
    return (
      this.toolCalls.hasThread(threadId) ||
      this.interactiveRequests.hasThread(threadId) ||
      this.backgroundWork.hasOpenThreadWork(threadId)
    );
  }

  // --- Single owner for ALL thread teardown & cancellation calls ---

  cancelThreadToolCalls(threadId: string, turnId?: string): void {
    this.toolCalls.cancelThread(threadId, turnId);
  }

  cancelScopedProviderRequest(scope: string, requestId: string | number): void {
    this.toolCalls.cancel(scope, requestId);
    this.interactiveRequests.cancel(scope, requestId);
  }

  clearStaleTurn(threadId: string, expectedTurnId: string): string | null {
    if (this.turnState.getActiveTurnId(threadId) === expectedTurnId) {
      this.turnState.clearThread(threadId);
      this.deleteOpenActivity(threadId);
    }
    return this.turnState.getActiveTurnId(threadId);
  }

  onSessionKeptStop(threadId: string): void {
    this.deletePendingStart(threadId);
    this.backgroundWork.clearThread(threadId);
    this.markIdleIfHosted(threadId);
  }

  observeNormalizedEvent(event: ThreadEvent): void {
    if (event.type === "turn/completed" && event.scope.kind === "turn") {
      this.toolCalls.cancelThread(event.threadId, event.scope.turnId);
    }
    this.turnState.observe(event);
    // A job that ends while the session is idle makes Claude start its own turn a moment later. Restart the idle
    // clock, or the reaper can stop Claude before that turn opens and the thread never wakes (#1114).
    if (this.backgroundWork.observe(event)) {
      this.refreshIdleClockIfIdle(event.threadId);
    }
  }

  /**
   * Single teardown function for forgetting a thread's runtime state.
   * Used for process detachment, stop/archive release, failed construction, and rewind discard.
   */
  teardownThread(
    threadId: string,
    opts?: {
      cancelToolCalls?: boolean;
      providerState?: RuntimeProviderIdentityState;
    },
  ): void {
    if (opts?.cancelToolCalls) {
      this.toolCalls.cancelThread(threadId);
      this.interactiveRequests.cancelThread(threadId);
    }
    if (opts?.providerState) {
      this.identity.forgetThread({
        providerState: opts.providerState,
        threadId,
      });
    } else {
      this.identity.clearThread(threadId);
    }

    const slot = this.slots.get(threadId);
    if (slot) {
      slot.config = null;
      slot.pendingRestartHint = null;
      slot.retryRestartOnIdle = false;
      slot.idleSinceMs = null;
      slot.pendingStart = null;
      slot.openActivity = null;
      this.pruneSlot(threadId);
    }

    this.goalState.clearThread(threadId);
    this.turnState.clearThread(threadId);
    this.backgroundWork.clearThread(threadId);
    this.grammar.clearThread(threadId);
  }

  clearAll(): void {
    this.slots.clear();
    this.suppressedEventThreadIds.clear();
    this.goalState.clear();
    this.turnState.clear();
    this.backgroundWork.clear();
    this.grammar.clear();
  }
}
