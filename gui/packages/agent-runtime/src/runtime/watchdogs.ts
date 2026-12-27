import type { ThreadEvent, ThreadEventItemType } from "@cloudroom/domain";
import { z } from "zod";
import type { RuntimeProviderProcess } from "../runtime-provider-process.js";
import type { AgentRuntimeOptions } from "../types.js";
import {
  describePendingTurnStart,
  formatProviderErrorOneLine,
  getTurnStartFailureMessages,
  reportsFailedWatchdogStop,
} from "./provider-policy.js";
import type {
  OpenTurnActivityRecord,
  PendingTurnStartRecord,
  RuntimeThreadStore,
} from "./thread-store.js";

/**
 * Local tools that work without streaming, so an open one is a real wait
 * (#977, #3600). Background work tracks delegations and tasks. Compaction waits
 * on the model service, which can stall, and Pi never closes it.
 */
const SILENT_WORK_ITEM_TYPES: ReadonlySet<ThreadEventItemType> = new Set([
  "commandExecution",
  "toolCall",
  "fileChange",
  "fileRead",
  "search",
  "webSearch",
  "webFetch",
  "imageView",
  "imageGeneration",
]);

/** A `thread/delta` with no deltas: the bridge's heartbeat (#3600). */
const heartbeatSchema = z.object({
  completedCommand: z
    .object({ providerItemId: z.string(), providerTurnId: z.string() })
    .optional(),
  deltas: z.tuple([]),
});

const compactionProgressSchema = z.object({
  active: z.boolean(),
  requestId: z.number(),
  threadId: z.string(),
});

export class RuntimeWatchdogs {
  readonly startThresholdMs: number;
  readonly startStopAfterMs: number;
  private readonly silenceThresholdMs: number;
  private readonly intervalMs: number;
  private lastTickMs: number;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly options: AgentRuntimeOptions,
    private readonly store: RuntimeThreadStore,
    private readonly stopStalledThread: (threadId: string) => Promise<void>,
  ) {
    this.startThresholdMs = options.turnStartWatchdog?.thresholdMs ?? 120_000;
    this.startStopAfterMs =
      options.turnStartWatchdog?.stopAfterMs ?? 10 * 60_000;
    this.silenceThresholdMs =
      options.turnSilenceWatchdog?.thresholdMs ?? 10 * 60_000;
    this.intervalMs = options.turnStartWatchdog?.intervalMs ?? 15_000;
    this.lastTickMs = Date.now();

    this.timer = setInterval(() => this.onTick(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  observeEvent(event: ThreadEvent): void {
    this.observeOpenTurnActivity(event);
    this.observeSessionIdleAndPendingStart(event);
  }

  handleCompactionProgress(
    proc: RuntimeProviderProcess,
    params: unknown,
  ): void {
    const parsed = compactionProgressSchema.safeParse(params);
    if (!parsed.success) return;
    const { active, requestId, threadId } = parsed.data;
    const pending = this.store.getPendingStart(threadId);
    const rpc = proc.pending.get(requestId);
    if (
      !pending ||
      pending.stopping ||
      !rpc ||
      !proc.identity.threadIds.has(threadId)
    ) {
      return;
    }
    // Pi may be summarizing the previous turn or preparing this one (#4196).
    // Only the outstanding RPC can extend its deadline. The hard stop stays fixed.
    rpc.resetTimeout?.(active ? this.startStopAfterMs + 30_000 : undefined);
    pending.warnAtMs =
      Date.now() + (active ? 5 * 60_000 : this.startThresholdMs);
  }

  tryHandleHeartbeat(
    proc: RuntimeProviderProcess,
    threadId: string,
    params: unknown,
  ): boolean {
    const parsed = heartbeatSchema.safeParse(params);
    if (!parsed.success) return false;
    const activity = this.store.getOpenActivity(threadId);
    if (!activity) return true;

    // Codex can hold a finished command's close until its raw output or
    // the turn ends. Neither may arrive on a silent turn (#3718).
    const completed = parsed.data.completedCommand;
    if (completed) {
      const itemId = proc.adapter.getBbItemId(
        threadId,
        completed.providerItemId,
      );
      const turnId = proc.adapter.getBbTurnId(
        threadId,
        completed.providerTurnId,
      );
      if (!itemId || !turnId || activity.runningItems.get(itemId) !== turnId) {
        return true;
      }
      activity.runningItems.delete(itemId);
    }
    this.recordProgress(activity);
    return true;
  }

  private onTick(): void {
    const nowMs = Date.now();
    // A late tick means this process slept or froze, and timers run before the output that waited meanwhile is
    // read. That time is no provider's silence, so the silence warning doesn't count it (#4495). Skip the whole
    // gap past 2x interval so repeated short DarkWakes do not each charge one interval toward the 10-minute limit.
    // The turn-start clock keeps wall time: its Stop must come before the start request's own timeout.
    const elapsedMs = nowMs - this.lastTickMs;
    const lateMs =
      elapsedMs > this.intervalMs * 2
        ? elapsedMs
        : Math.max(0, elapsedMs - this.intervalMs);
    this.lastTickMs = nowMs;

    this.checkSilentTurns(nowMs, lateMs);
    this.checkPendingTurnStarts(nowMs);
  }

  private checkPendingTurnStarts(nowMs: number): void {
    for (const [threadId, entry] of this.store.entriesPendingStarts()) {
      const waitedMs = nowMs - entry.sinceMs;
      if (waitedMs >= this.startStopAfterMs && !entry.stopping) {
        entry.stopping = true;
        void this.abortStalledTurnStart(threadId, entry);
        continue;
      }
      const warnDeadline =
        entry.warnAtMs ?? entry.sinceMs + this.startThresholdMs;
      if (entry.watchdogFired || nowMs < warnDeadline) {
        continue;
      }
      entry.watchdogFired = true;
      this.options.onEvent({
        code: "provider_turn_start_timeout",
        message: `The provider did not start this turn within ${Math.round(waitedMs / 1000)}s. ${describePendingTurnStart(entry)} The request may be stalled; stopping the thread interrupts it.`,
        scope: { kind: "thread" },
        threadId,
        type: "system/error",
      });
    }
  }

  /**
   * Warns once per silence period when an open turn has sent nothing but
   * retries for the threshold (#977, #1853). Running tools, pending requests,
   * and background work are real waits, so they restart the clock, and
   * `lateMs`, the time this process slept or froze, is not counted (#4495).
   * The turn is never ended here: a slow provider may still answer.
   */
  private checkSilentTurns(nowMs: number, lateMs: number): void {
    for (const [threadId, entry] of this.store.entriesOpenActivities()) {
      const activeTurnId = this.store.turnState.getActiveTurnId(threadId);
      if (activeTurnId === null) {
        this.store.deleteOpenActivity(threadId);
        continue;
      }
      entry.lastEventMs = Math.min(nowMs, entry.lastEventMs + lateMs);
      if (
        entry.runningItems.size > 0 ||
        this.store.hasPendingToolOrInteractiveWait(threadId)
      ) {
        entry.lastEventMs = nowMs;
        continue;
      }
      if (entry.warned || nowMs - entry.lastEventMs < this.silenceThresholdMs) {
        continue;
      }
      entry.warned = true;
      const minutes = Math.round(this.silenceThresholdMs / 60_000);
      const detail =
        entry.retries > 0
          ? `has made no progress for ${minutes} minutes, only ${entry.retries} retries (last: ${entry.lastRetry})`
          : `has sent nothing for ${minutes} minutes`;
      this.options.onEvent({
        code: "provider_turn_silent",
        message: `The provider ${detail}. It may be stalled. Stop the thread, then send the message again.`,
        scope: { kind: "turn", turnId: activeTurnId },
        threadId,
        type: "system/error",
      });
    }
  }

  /**
   * Stops a turn that never started within the long limit, then fails it
   * (#1364). The stop closes the provider session first, so the turn cannot
   * start late, and `thread retry` resumes a fresh session.
   */
  private async abortStalledTurnStart(
    threadId: string,
    entry: PendingTurnStartRecord,
  ): Promise<void> {
    const providerId = this.store.getConfig(threadId)?.providerId ?? "";
    const copy = getTurnStartFailureMessages(providerId);
    try {
      await this.stopStalledThread(threadId);
    } catch (error) {
      this.options.onStderr?.(
        `Could not stop thread "${threadId}" after its turn never started: ${error instanceof Error ? error.message : String(error)}`,
        threadId,
      );
      if (
        reportsFailedWatchdogStop(providerId) &&
        this.store.deletePendingStart(threadId, entry)
      ) {
        this.store.markIdleIfHosted(threadId);
        this.options.onEvent({
          code: "provider_turn_start_failed",
          message: copy.stopFailedAfterTimeout,
          scope: { kind: "thread" },
          threadId,
          type: "system/error",
        });
      }
      return;
    }

    this.options.onEvent({
      code: "provider_turn_start_failed",
      message: `The provider did not start this turn within ${Math.round(this.startStopAfterMs / 60_000)} minutes, so it was stopped. ${describePendingTurnStart(entry)} ${copy.stoppedNextStep}`,
      scope: { kind: "thread" },
      threadId,
      type: "system/error",
    });
  }

  private observeOpenTurnActivity(event: ThreadEvent): void {
    if (this.store.turnState.getActiveTurnId(event.threadId) === null) {
      this.store.deleteOpenActivity(event.threadId);
      return;
    }
    const entry = this.store.ensureOpenActivity(event.threadId, Date.now());
    // A transport retry ("Reconnecting... 2/5") is not progress (#1853).
    if (event.type === "provider/error" && event.willRetry === true) {
      entry.retries += 1;
      entry.lastRetry = formatProviderErrorOneLine(event);
      return;
    }
    this.recordProgress(entry);
    if (
      event.type === "item/started" &&
      SILENT_WORK_ITEM_TYPES.has(event.item.type)
    ) {
      entry.runningItems.set(
        event.item.id,
        event.item.type === "commandExecution" && event.scope.kind === "turn"
          ? event.scope.turnId
          : null,
      );
    } else if (event.type === "item/completed") {
      entry.runningItems.delete(event.item.id);
    }
  }

  private observeSessionIdleAndPendingStart(event: ThreadEvent): void {
    if (event.type === "turn/started") {
      this.store.deletePendingStart(event.threadId);
      this.store.markNotIdle(event.threadId);
      return;
    }
    if (event.type === "turn/completed") {
      this.store.deletePendingStart(event.threadId);
      this.store.markIdleIfHosted(event.threadId);
      return;
    }
    if (event.type !== "provider/error") return;

    const pending = this.store.getPendingStart(event.threadId);
    if (pending) {
      pending.lastReason = formatProviderErrorOneLine(event);
    }
    if (event.willRetry !== true) {
      // A thread error, such as Pi's failed compaction, does not end a turn start: the bridge's own `error` does (#2690).
      if (event.scope.kind === "turn") {
        this.store.deletePendingStart(event.threadId);
      }
      this.store.markIdleIfHosted(event.threadId);
    }
  }

  private recordProgress(entry: OpenTurnActivityRecord): void {
    entry.lastEventMs = Date.now();
    entry.warned = false;
    entry.retries = 0;
  }
}
