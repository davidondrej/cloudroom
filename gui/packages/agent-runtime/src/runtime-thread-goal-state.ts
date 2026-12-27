import {
  LEGACY_CODEX_GOAL_EXTENSION_KIND,
  type ThreadEvent,
} from "@cloudroom/domain";
import { KeyedWaiterRegistry } from "./runtime/waiter-queue.js";

function isGoalClearedNotification(event: ThreadEvent): boolean {
  return (
    event.type === "thread/extensionState/updated" &&
    event.kind === LEGACY_CODEX_GOAL_EXTENSION_KIND &&
    event.payload === null
  );
}

export class RuntimeThreadGoalState {
  private readonly revisions = new Map<string, number>();
  private readonly waiters = new KeyedWaiterRegistry<boolean, number>();

  clear(): void {
    this.revisions.clear();
    this.waiters.settleAll(false);
  }

  clearThread(threadId: string): void {
    this.revisions.delete(threadId);
    this.waiters.settleKey(threadId, () => false);
  }

  getClearRevision(threadId: string): number {
    return this.revisions.get(threadId) ?? 0;
  }

  waitForGoalClear({
    afterRevision,
    threadId,
    timeoutMs,
  }: {
    afterRevision: number;
    threadId: string;
    timeoutMs: number;
  }): Promise<boolean> {
    return this.getClearRevision(threadId) > afterRevision
      ? Promise.resolve(true)
      : this.waiters.enqueue(threadId, timeoutMs, false, afterRevision);
  }

  observe(event: ThreadEvent): void {
    if (!isGoalClearedNotification(event)) return;
    const nextRevision = this.getClearRevision(event.threadId) + 1;
    this.revisions.set(event.threadId, nextRevision);
    this.waiters.settleKey(
      event.threadId,
      (afterRevision) => nextRevision > afterRevision,
    );
  }
}
