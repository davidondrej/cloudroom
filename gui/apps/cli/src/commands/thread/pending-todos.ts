import type {
  ThreadTimelinePendingTodos,
  ThreadTimelinePendingTodoItemStatus,
} from "@cloudroom/domain";
import { RoomRequestTimeoutError, type RoomSdk } from "@cloudroom/sdk";

const MARKERS: Record<ThreadTimelinePendingTodoItemStatus, string> = {
  in_progress: "[>]",
  pending: "[ ]",
  completed: "[x]",
};

const ORDER: Record<ThreadTimelinePendingTodoItemStatus, number> = {
  in_progress: 0,
  pending: 1,
  completed: 2,
};

export async function fetchThreadPendingTodos(args: {
  sdk: Pick<RoomSdk, "threads">;
  threadId: string;
  signal?: AbortSignal;
}): Promise<ThreadTimelinePendingTodos | null> {
  try {
    const timeline = await args.sdk.threads.timeline({
      threadId: args.threadId,
      summaryOnly: "true",
      signal: args.signal,
    });
    return timeline.pendingTodos;
  } catch (err) {
    if (err instanceof RoomRequestTimeoutError) throw err;
    return null;
  }
}

export function printPendingTodos(
  todos: ThreadTimelinePendingTodos | null,
): void {
  if (!todos || todos.items.length === 0) return;
  const doneCount = todos.items.filter((i) => i.status === "completed").length;
  const totalCount = todos.items.length;

  console.log("");
  console.log(
    doneCount === 0
      ? `TODOs (${totalCount}):`
      : `TODOs (${doneCount}/${totalCount} done):`,
  );

  const sorted = [...todos.items].sort(
    (a, b) => ORDER[a.status] - ORDER[b.status],
  );
  for (const item of sorted) {
    console.log(`  ${MARKERS[item.status]} ${item.text}`);
  }
}
