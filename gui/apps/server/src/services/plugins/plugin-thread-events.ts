import type { ApplyThreadLifecycleEventOutcome } from "@cloudroom/db";
import type {
  PendingInteraction,
  ProviderRateLimitState,
  Thread,
  ThreadQueuedMessage,
} from "@cloudroom/domain";
import type { TerminalSession } from "@cloudroom/server-contract";
import type { PluginThreadEventEmitter } from "./plugin-service.js";
import { settledWithin } from "./plugin-time-box.js";

const THREAD_EVENTS_DEBOUNCE_MS = 1_000;
const HELD_FAILURES_DEADLINE_MS = 30_000;

const debouncedThreadEventTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();

let activeEmitter: PluginThreadEventEmitter | undefined;
let idleCallback: ((threadId: string) => void) | undefined;
let turnFailedCallback: ((threadId: string) => void) | undefined;

/** Cloud threads whose running or last turn was sent from another computer (#237). */
export const cloudTurnsElsewhere = new Set<string>();

export function setPluginThreadEventEmitter(
  next: PluginThreadEventEmitter | undefined,
): void {
  for (const handle of debouncedThreadEventTimers.values()) {
    clearTimeout(handle);
  }
  debouncedThreadEventTimers.clear();
  activeEmitter = next;
}

export function setThreadIdleListener(
  next: ((threadId: string) => void) | undefined,
): void {
  idleCallback = next;
}

export function setTurnFailedListener(
  next: ((threadId: string) => void) | undefined,
): void {
  turnFailedCallback = next;
}

export function emitPluginThreadCreated(thread: Thread): void {
  activeEmitter?.emitThreadCreated(thread);
}

export function emitPluginThreadArchived(thread: Thread): void {
  activeEmitter?.emitThreadArchived(thread);
}

export function emitPluginThreadUnarchived(thread: Thread): void {
  activeEmitter?.emitThreadUnarchived(thread);
}

export function emitPluginThreadParentChanged(
  thread: Thread,
  previousParentThreadId: string | null,
): void {
  activeEmitter?.emitThreadParentChanged(thread, previousParentThreadId);
}

export function emitPluginThreadDeleted(thread: Thread): void {
  activeEmitter?.emitThreadDeleted(thread);
}

export function emitPluginInteractionPending(
  thread: Thread,
  interaction: PendingInteraction,
): void {
  activeEmitter?.emitInteractionPending(thread, interaction);
}

export function emitPluginMessageQueued(entry: ThreadQueuedMessage): void {
  activeEmitter?.emitMessageQueued(entry);
}

export function emitPluginMessageDispatched(entry: ThreadQueuedMessage): void {
  activeEmitter?.emitMessageDispatched(entry);
}

export function emitPluginMessageCancelled(entry: ThreadQueuedMessage): void {
  activeEmitter?.emitMessageCancelled(entry);
}

export function emitPluginTurnFailed(threadId: string): void {
  announceCloudTurnFailed(threadId);
  activeEmitter?.emitTurnFailed(threadId);
}

/** Core retries Cloud turns itself, so its failures reach Never Stop but no plugin, except a plan limit. */
export function announceCloudTurnFailed(threadId: string): void {
  try {
    turnFailedCallback?.(threadId);
  } catch {
    // Keep turn.failed delivery isolated from synchronous callback failures.
  }
}

export async function waitForHeldTurnFailures(): Promise<void> {
  const settled = activeEmitter?.turnFailuresSettled();
  if (!settled) return;
  await settledWithin(settled, HELD_FAILURES_DEADLINE_MS);
}

export function emitPluginThreadLifecycleOutcome(
  outcome: ApplyThreadLifecycleEventOutcome,
): void {
  if (outcome.applied) {
    emitPluginThreadStatusEntered(outcome.thread);
  }
}

export function emitPluginThreadStatusEntered(thread: Thread): void {
  switch (thread.status) {
    case "active":
      activeEmitter?.emitThreadActive(thread);
      break;
    case "idle":
      activeEmitter?.emitThreadIdle(thread);
      idleCallback?.(thread.id);
      break;
    case "error":
      activeEmitter?.emitThreadFailed(thread);
      break;
    default:
      break;
  }
}

export function emitPluginThreadEvents(threadId: string): void {
  if (!activeEmitter || debouncedThreadEventTimers.has(threadId)) return;
  const handle = setTimeout(() => {
    debouncedThreadEventTimers.delete(threadId);
    activeEmitter?.emitThreadEvents(threadId);
  }, THREAD_EVENTS_DEBOUNCE_MS);
  handle.unref?.();
  debouncedThreadEventTimers.set(threadId, handle);
}

export function emitPluginTerminalInput(terminal: TerminalSession): void {
  activeEmitter?.emitTerminalInput(terminal);
}

export function emitPluginProviderRateLimits(
  threadId: string,
  rateLimits: ProviderRateLimitState,
  observedAtMs: number,
): void {
  activeEmitter?.emitProviderRateLimits(threadId, rateLimits, observedAtMs);
}
