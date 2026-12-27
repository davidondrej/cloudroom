import type { ThreadEvent } from "@cloudroom/domain";

type TrackedItemStatus = {
  isOpen: boolean;
  key: string;
  threadId: string;
};

function compositeTaskKey(threadId: string, taskId: string): string {
  return `${threadId}\0${taskId}`;
}

function readTrackedItem(event: ThreadEvent): TrackedItemStatus | null {
  switch (event.type) {
    case "item/started":
    case "item/completed":
      return event.item.type === "backgroundTask" ||
        event.item.type === "delegation"
        ? {
            isOpen: event.item.status === "pending",
            key: compositeTaskKey(event.threadId, event.item.id),
            threadId: event.threadId,
          }
        : null;
    case "item/backgroundTask/progress":
    case "item/backgroundTask/completed":
    case "item/delegation/progress":
    case "item/delegation/completed":
      return {
        isOpen: event.item.status === "pending",
        key: compositeTaskKey(event.threadId, event.item.id),
        threadId: event.threadId,
      };
    default:
      return null;
  }
}

export class RuntimeBackgroundWorkState {
  private readonly openTasksByKey = new Map<string, string>();
  private readonly countsByThread = new Map<string, number>();

  clear(): void {
    this.openTasksByKey.clear();
    this.countsByThread.clear();
  }

  clearThread(threadId: string): void {
    if (!this.countsByThread.delete(threadId)) return;
    for (const [key, owner] of this.openTasksByKey) {
      if (owner === threadId) {
        this.openTasksByKey.delete(key);
      }
    }
  }

  hasOpenWork(): boolean {
    return this.openTasksByKey.size > 0;
  }

  hasOpenThreadWork(threadId: string): boolean {
    return (this.countsByThread.get(threadId) ?? 0) > 0;
  }

  /** True when this event ended the thread's last open job. */
  observe(event: ThreadEvent): boolean {
    const tracked = readTrackedItem(event);
    if (!tracked) return false;
    return tracked.isOpen
      ? this.markOpen(tracked.threadId, tracked.key)
      : this.markClosed(tracked.threadId, tracked.key);
  }

  private markOpen(threadId: string, key: string): false {
    if (!this.openTasksByKey.has(key)) {
      this.openTasksByKey.set(key, threadId);
      this.countsByThread.set(
        threadId,
        (this.countsByThread.get(threadId) ?? 0) + 1,
      );
    }
    return false;
  }

  private markClosed(threadId: string, key: string): boolean {
    if (!this.openTasksByKey.delete(key)) return false;
    const remaining = (this.countsByThread.get(threadId) ?? 1) - 1;
    if (remaining > 0) {
      this.countsByThread.set(threadId, remaining);
      return false;
    }
    this.countsByThread.delete(threadId);
    return true;
  }
}
