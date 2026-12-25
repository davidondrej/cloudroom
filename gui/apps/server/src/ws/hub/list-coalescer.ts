import type {
  ThreadChangeKind,
  ThreadChangeMetadata,
  ThreadEventType,
} from "@cloudroom/domain";

const LIST_THROTTLE_MS = 1_000;
const CRITICAL_THREAD_EVENTS: ReadonlySet<ThreadEventType> = new Set([
  "client/turn/requested",
  "turn/completed",
]);

export type ThreadListDeliveryMode = "immediate" | "throttled";

const IMMEDIATE_PREDICATES: readonly ((
  changes: readonly ThreadChangeKind[],
  metadata?: ThreadChangeMetadata,
) => boolean)[] = [
  (changes) => changes.some((kind) => kind !== "events-appended"),
  (_changes, meta) => meta?.backgroundActivityChanged === true,
  (_changes, meta) => meta?.hasPendingInteraction !== undefined,
  (_changes, meta) => meta?.projectId !== undefined,
  (_changes, meta) =>
    meta?.eventTypes?.some((kind) => CRITICAL_THREAD_EVENTS.has(kind)) ?? false,
];

export function classifyThreadListDelivery(
  changes: readonly ThreadChangeKind[],
  metadata?: ThreadChangeMetadata,
): ThreadListDeliveryMode {
  return IMMEDIATE_PREDICATES.some((check) => check(changes, metadata))
    ? "immediate"
    : "throttled";
}

interface ThrottleSlot {
  batchedEventTypes: Set<ThreadEventType> | null;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Leading-plus-trailing throttle per thread for `events-appended` notifications
 * sent to subscribers that only watch `thread-list`.
 */
export class ThreadListThrottle {
  private readonly slots = new Map<string, ThrottleSlot>();

  enqueue(args: {
    eventTypes: readonly ThreadEventType[];
    onFlushTrailing: (accumulatedTypes: ThreadEventType[]) => void;
    onSendImmediate: () => void;
    threadId: string;
  }): void {
    const active = this.slots.get(args.threadId);
    if (active) {
      if (active.batchedEventTypes === null) {
        active.batchedEventTypes = new Set(args.eventTypes);
      } else {
        for (const kind of args.eventTypes) {
          active.batchedEventTypes.add(kind);
        }
      }
      return;
    }

    args.onSendImmediate();
    const timer = setTimeout(() => {
      const slot = this.slots.get(args.threadId);
      if (!slot) return;
      this.slots.delete(args.threadId);
      if (slot.batchedEventTypes !== null) {
        args.onFlushTrailing([...slot.batchedEventTypes]);
      }
    }, LIST_THROTTLE_MS);
    timer.unref?.();

    this.slots.set(args.threadId, {
      batchedEventTypes: null,
      timer,
    });
  }
}
