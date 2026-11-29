import type { ThreadEvent } from "@cloudroom/domain";

export class RuntimeBackgroundWorkState {
  private readonly openTaskIdsByThreadId = new Map<string, Set<string>>();

  clear(): void {
    this.openTaskIdsByThreadId.clear();
  }

  clearThread(threadId: string): void {
    this.openTaskIdsByThreadId.delete(threadId);
  }

  hasOpenWork(): boolean {
    return this.openTaskIdsByThreadId.size > 0;
  }

  hasOpenThreadWork(threadId: string): boolean {
    return (this.openTaskIdsByThreadId.get(threadId)?.size ?? 0) > 0;
  }

  /** True when this event ended the thread's last open job. */
  observe(event: ThreadEvent): boolean {
    if (event.type === "item/started" || event.type === "item/completed") {
      if (
        event.item.type === "backgroundTask" ||
        event.item.type === "delegation"
      ) {
        return this.setTaskOpen({
          isOpen: event.item.status === "pending",
          taskId: event.item.id,
          threadId: event.threadId,
        });
      }
      return false;
    }

    if (
      event.type === "item/backgroundTask/progress" ||
      event.type === "item/backgroundTask/completed" ||
      event.type === "item/delegation/progress" ||
      event.type === "item/delegation/completed"
    ) {
      return this.setTaskOpen({
        isOpen: event.item.status === "pending",
        taskId: event.item.id,
        threadId: event.threadId,
      });
    }
    return false;
  }

  private setTaskOpen(args: {
    isOpen: boolean;
    taskId: string;
    threadId: string;
  }): boolean {
    const openTaskIds = this.openTaskIdsByThreadId.get(args.threadId);
    if (!args.isOpen) {
      if (!openTaskIds?.delete(args.taskId) || openTaskIds.size > 0) {
        return false;
      }
      this.openTaskIdsByThreadId.delete(args.threadId);
      return true;
    }

    if (openTaskIds) {
      openTaskIds.add(args.taskId);
      return false;
    }
    this.openTaskIdsByThreadId.set(args.threadId, new Set([args.taskId]));
    return false;
  }
}
