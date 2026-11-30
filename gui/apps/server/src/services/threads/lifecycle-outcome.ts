import {
  applyThreadLifecycleEventInTransaction,
  resetQueuedThreadMessageTurnStartWaits,
  type ApplyThreadLifecycleEventArgs,
  type ApplyThreadLifecycleEventOutcome,
  type DbConnection,
  type DbTransaction,
} from "@cloudroom/db";
import type { ServerLogger } from "../../types.js";
import type { NotificationHub } from "../../ws/hub.js";
import {
  emitPluginThreadLifecycleOutcome,
  emitPluginTurnFailed,
} from "../plugins/plugin-thread-events.js";
import type { ProviderRegistryService } from "../providers/provider-registry.js";
import { noteTurnFailed } from "../system/auth-failure-telemetry.js";
import { notePlanLimitStatus } from "../system/plan-limit-telemetry.js";
import { buildThreadStatusChangeMetadata } from "./thread-runtime-display.js";

/**
 * `run.failed` is the only event that lands a thread in `error`, so an applied
 * one is exactly "a turn on this thread just failed" — which is what the
 * `turn.failed` plugin event announces.
 *
 * Deliberately after the failure is fully applied: this is an announcement, not
 * a decision. A listener that wants another attempt asks for one afterwards
 * with `sdk.threads.retry`, so nothing here can change how the failure was
 * handled.
 */
function announceTurnFailed(
  args: ApplyThreadLifecycleEventArgs,
  outcome: ApplyThreadLifecycleEventOutcome,
): void {
  if (outcome.applied) notePlanLimitStatus(args.threadId, outcome.thread.status);
  if (!outcome.applied || args.event.type !== "run.failed") return;
  emitPluginTurnFailed(args.threadId);
  noteTurnFailed(args.threadId);
}

/** Threads whose current failure was already reported; any status change forgets them (#1804). */
const reportedFailureThreadIds = new Set<string>();

/**
 * True once per status change, so a child still in error that fails again
 * doesn't re-notify its parent, while a child a restart moved to error
 * without a notice still gets one (#1804).
 */
export function isFirstFailureReportSinceStatusChange(
  threadId: string,
): boolean {
  if (reportedFailureThreadIds.has(threadId)) return false;
  reportedFailureThreadIds.add(threadId);
  return true;
}

function forgetReportedFailure(
  args: ApplyThreadLifecycleEventArgs,
  outcome: ApplyThreadLifecycleEventOutcome,
): void {
  if (outcome.applied) reportedFailureThreadIds.delete(args.threadId);
  // Leaving `stopping` any way ends tracking its unconfirmed stop (#2690).
  if (outcome.applied && outcome.thread.status !== "stopping") {
    unconfirmedThreadStops.delete(args.threadId);
  }
}

/**
 * Stopping threads whose stop the host never confirmed, mapped to the
 * confirming stop still running, `"immediate"` if a prior stop reached the host
 * and failed, or `"offline"` if the host was unreachable. Such a thread keeps
 * its runtime: a later Stop asks the host again instead of settling it idle (#917).
 * Leaving `stopping`, archive and delete forget it (#2690).
 */
export const unconfirmedThreadStops = new Map<
  string,
  Promise<void> | "immediate" | "offline"
>();

interface ApplyLoggedThreadLifecycleEventDeps {
  db: DbConnection;
  hub: Pick<NotificationHub, "getDaemonSessionIdForHost" | "notifyThread">;
  logger: ServerLogger;
  providerRegistry: ProviderRegistryService;
}

interface ApplyLoggedThreadLifecycleEventTransactionDeps {
  db: DbTransaction;
  /** Needed by a caller whose event can stop or fail the thread. */
  hub?: Pick<NotificationHub, "notifyThread">;
  logger: ServerLogger;
}

/**
 * A Stop or failure means the turn start queued rows wait on isn't coming, so
 * they wait for a turn end again, in the transition's own transaction: Send
 * now works, and a resume sends them after its turn, not into it (#821,
 * #2253). A row a drain holds is reset by that drain's catch.
 */
function resetTurnStartWaits(
  db: DbTransaction,
  outcome: ApplyThreadLifecycleEventOutcome,
): boolean {
  return (
    outcome.applied &&
    (outcome.thread.status === "stopping" ||
      outcome.thread.status === "error") &&
    resetQueuedThreadMessageTurnStartWaits(db, outcome.thread.id)
  );
}

function logUnappliedThreadLifecycleEvent(
  logger: ServerLogger,
  args: ApplyThreadLifecycleEventArgs,
  outcome: ApplyThreadLifecycleEventOutcome,
): void {
  if (outcome.applied) {
    return;
  }
  logger.info(
    {
      detail: outcome.detail,
      event: args.event.type,
      reason: outcome.reason,
      threadId: args.threadId,
    },
    "Thread lifecycle event not applied",
  );
}

export function applyLoggedThreadLifecycleEvent(
  deps: ApplyLoggedThreadLifecycleEventDeps,
  args: ApplyThreadLifecycleEventArgs,
): ApplyThreadLifecycleEventOutcome {
  let queueChanged = false;
  const outcome = deps.db.transaction(
    (tx) => {
      const applied = applyThreadLifecycleEventInTransaction(tx, args);
      queueChanged = resetTurnStartWaits(tx, applied);
      return applied;
    },
    { behavior: "immediate" },
  );
  if (outcome.applied) {
    deps.hub.notifyThread(
      args.threadId,
      queueChanged ? ["status-changed", "queue-changed"] : ["status-changed"],
      buildThreadStatusChangeMetadata(deps, outcome.thread),
    );
  }
  logUnappliedThreadLifecycleEvent(deps.logger, args, outcome);
  forgetReportedFailure(args, outcome);
  emitPluginThreadLifecycleOutcome(outcome);
  announceTurnFailed(args, outcome);
  return outcome;
}

export function applyLoggedThreadLifecycleEventInTransaction(
  deps: ApplyLoggedThreadLifecycleEventTransactionDeps,
  args: ApplyThreadLifecycleEventArgs,
): ApplyThreadLifecycleEventOutcome {
  const outcome = applyThreadLifecycleEventInTransaction(deps.db, args);
  if (resetTurnStartWaits(deps.db, outcome))
    deps.hub?.notifyThread(args.threadId, ["queue-changed"]);
  logUnappliedThreadLifecycleEvent(deps.logger, args, outcome);
  forgetReportedFailure(args, outcome);
  emitPluginThreadLifecycleOutcome(outcome);
  announceTurnFailed(args, outcome);
  return outcome;
}
