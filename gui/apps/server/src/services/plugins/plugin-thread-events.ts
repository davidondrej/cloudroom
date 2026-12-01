import type { ApplyThreadLifecycleEventOutcome } from "@cloudroom/db";
import type { PendingInteraction, Thread } from "@cloudroom/domain";
import type { ThreadQueuedMessage } from "@cloudroom/domain";
import type { PluginThreadEventEmitter } from "./plugin-service.js";

const pendingThreadEvents = new Map<string, ReturnType<typeof setTimeout>>();

let emitter: PluginThreadEventEmitter | undefined;
let onThreadIdle: ((threadId: string) => void) | undefined;

export function setPluginThreadEventEmitter(
  next: PluginThreadEventEmitter | undefined,
): void {
  for (const timer of pendingThreadEvents.values()) clearTimeout(timer);
  pendingThreadEvents.clear();
  emitter = next;
}

export function setThreadIdleListener(
  next: ((threadId: string) => void) | undefined,
): void {
  onThreadIdle = next;
}

export function emitPluginThreadCreated(thread: Thread): void {
  emitter?.emitThreadCreated(thread);
}

/**
 * Called after a thread is archived (archiveThreadWithLifecycleEffects),
 * including cascade archives.
 */
export function emitPluginThreadArchived(thread: Thread): void {
  emitter?.emitThreadArchived(thread);
}

export function emitPluginThreadUnarchived(thread: Thread): void {
  emitter?.emitThreadUnarchived(thread);
}

/** Called after a `threads.update` that moved the thread to another parent commits. */
export function emitPluginThreadParentChanged(
  thread: Thread,
  previousParentThreadId: string | null,
): void {
  emitter?.emitThreadParentChanged(thread, previousParentThreadId);
}

export function emitPluginThreadDeleted(thread: Thread): void {
  emitter?.emitThreadDeleted(thread);
}

export function emitPluginInteractionPending(
  thread: Thread,
  interaction: PendingInteraction,
): void {
  emitter?.emitInteractionPending(thread, interaction);
}

/** Called after a dispatch attempt is queued as a row (recordQueuedMessageWait). */
export function emitPluginMessageQueued(entry: ThreadQueuedMessage): void {
  emitter?.emitMessageQueued(entry);
}

/** Called after a queued row's waits cleared and it dispatched. */
export function emitPluginMessageDispatched(entry: ThreadQueuedMessage): void {
  emitter?.emitMessageDispatched(entry);
}

export function emitPluginMessageCancelled(entry: ThreadQueuedMessage): void {
  emitter?.emitMessageCancelled(entry);
}

/**
 * Called after an applied `run.failed` lifecycle event, from the same seam
 * that announces the thread's move into `error`.
 *
 * `thread.failed` says the thread stopped; this says which turn stopped it and
 * why, which is what a retry policy decides on. Both are announcements — the
 * failure stands either way — so neither can block the seam.
 */
export function emitPluginTurnFailed(threadId: string): void {
  emitter?.emitTurnFailed(threadId);
}

const HELD_TURN_FAILURES_WAIT_MS = 30_000;

/**
 * Waits, at most 30 s, until turns that failed while plugins were starting have reached their handlers, so a
 * restart's retry is already queued when a parent hears that its child failed. Resolves at once otherwise.
 */
export async function waitForHeldTurnFailures(): Promise<void> {
  const settled = emitter?.turnFailuresSettled();
  if (!settled) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    settled,
    new Promise<void>(
      (resolve) => (timer = setTimeout(resolve, HELD_TURN_FAILURES_WAIT_MS)),
    ),
  ]);
  clearTimeout(timer);
}

/**
 * Called with every lifecycle-event outcome; forwards applied transitions
 * into `active`/`idle`/`error` as their curated plugin lifecycle events.
 * Those statuses have no self-transitions in THREAD_LIFECYCLE, so an applied
 * outcome landing there always means the thread just entered the state.
 *
 * These, plus archive and delete above, are the fanout a plugin whose waits
 * depend on capacity subscribes to; it answers by calling
 * `bb.experimental_hooks.recheck()`. Core deliberately does not derive
 * "a slot freed" here itself: the wait is the plugin's, and so is the
 * condition that ends it.
 */
export function emitPluginThreadLifecycleOutcome(
  outcome: ApplyThreadLifecycleEventOutcome,
): void {
  if (outcome.applied) emitPluginThreadStatusEntered(outcome.thread);
}

/** Cloud threads whose running or last turn another computer sent (#237, docs/scopes/cloud-threads.md). That computer
 *  notifies, writes the thread's purpose and counts a failure; here its idle and failed events say `notify: false`. */
export const cloudTurnsElsewhere = new Set<string>();

export function emitPluginThreadStatusEntered(thread: Thread): void {
  if (thread.status === "active") {
    emitter?.emitThreadActive(thread);
  } else if (thread.status === "idle") {
    emitter?.emitThreadIdle(thread);
    onThreadIdle?.(thread.id);
  } else if (thread.status === "error") {
    emitter?.emitThreadFailed(thread);
  }
}

export function emitPluginThreadEvents(threadId: string): void {
  if (emitter === undefined || pendingThreadEvents.has(threadId)) return;
  const timer = setTimeout(() => {
    pendingThreadEvents.delete(threadId);
    emitter?.emitThreadEvents(threadId);
  }, 1_000);
  timer.unref?.();
  pendingThreadEvents.set(threadId, timer);
}

export function emitPluginTerminalInput(
  terminal: import("@cloudroom/server-contract").TerminalSession,
): void {
  emitter?.emitTerminalInput(terminal);
}
