import {
  requireThreadEventScopeTurnId,
  type ThreadEvent,
} from "@cloudroom/domain";
import { KeyedWaiterRegistry } from "./runtime/waiter-queue.js";

export class RuntimeTurnState {
  private readonly activeTurns = new Map<string, string>();
  private readonly waiters = new KeyedWaiterRegistry<string | null>();

  clear(): void {
    this.activeTurns.clear();
    this.waiters.settleAll(null);
  }

  clearThread(threadId: string): void {
    this.activeTurns.delete(threadId);
    this.waiters.settleKey(threadId, () => null);
  }

  getActiveTurnId(threadId: string): string | null {
    return this.activeTurns.get(threadId) ?? null;
  }

  getActiveThreadIds(): string[] {
    return Array.from(this.activeTurns.keys());
  }

  waitForActiveTurn({
    threadId,
    timeoutMs,
  }: {
    threadId: string;
    timeoutMs: number;
  }): Promise<string | null> {
    const current = this.activeTurns.get(threadId);
    return current !== undefined
      ? Promise.resolve(current)
      : this.waiters.enqueue(threadId, timeoutMs, null, undefined);
  }

  observe(event: ThreadEvent): void {
    switch (event.type) {
      case "turn/started":
        this.recordTurnStarted(event);
        return;
      case "turn/completed":
        this.recordTurnCompleted(event);
        return;
      default:
        return;
    }
  }

  private recordTurnStarted(
    event: Extract<ThreadEvent, { type: "turn/started" }>,
  ): void {
    if (event.parentToolCallId) return;
    const turnId = requireThreadEventScopeTurnId(event);
    this.activeTurns.set(event.threadId, turnId);
    this.waiters.settleKey(event.threadId, () => turnId);
  }

  private recordTurnCompleted(
    event: Extract<ThreadEvent, { type: "turn/completed" }>,
  ): void {
    const turnId = requireThreadEventScopeTurnId(event);
    if (this.activeTurns.get(event.threadId) === turnId) {
      this.activeTurns.delete(event.threadId);
    }
  }
}
