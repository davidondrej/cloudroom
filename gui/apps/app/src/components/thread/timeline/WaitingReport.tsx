import { useQuery } from "@tanstack/react-query";
import { waitsForOtherAgents, type ThreadQueuedMessage } from "@cloudroom/domain";
import { Icon } from "@cloudroom/shared-ui/icon";
import { threadQueuedMessagesQueryKey } from "@/hooks/queries/query-keys";
import { useThread } from "@/hooks/queries/thread-queries";
import { useSecondTick } from "@/hooks/useSecondTick";
import { formatQueuedMessageCountdown } from "@/lib/composer/queue";
import { sdk } from "@/lib/net/sdk";
import { timelineRowHeaderClassName } from "./TimelineRowHeader.js";

const reportsOn = (row: ThreadQueuedMessage, threadId: string) =>
  row.content.some(
    (part) =>
      part.type === "text" &&
      part.mentions.some(({ resource }) => resource.kind === "thread" && resource.threadId === threadId),
  );

function Line({ sendAt }: { sendAt: number }) {
  const left = formatQueuedMessageCountdown(sendAt - useSecondTick());
  if (left === null) return null;
  return (
    <div className="w-full pt-3 animate-in fade-in-0 duration-300" data-message-column="">
      <div className={`flex items-center gap-2 text-sm text-subtle-foreground ${timelineRowHeaderClassName("default")}`}>
        <Icon name="Clock" className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />
        <span className="min-w-0 truncate">
          Goes to the main agent once the others finish
          <span className="tabular-nums"> · {left.replace("in ", "")}</span>
        </span>
      </div>
    </div>
  );
}

/** A finished agent's report while it waits for its parent's other agents, as one quiet line under its last message
 *  (docs/scopes/queue.md). Reads the parent's queue without watching it, which would open a Cloud parent's stream. */
export function WaitingReport({ threadId }: { threadId: string }) {
  const parentId = useThread(threadId).data?.parentThreadId ?? "";
  const { data: sendAt } = useQuery({
    queryKey: threadQueuedMessagesQueryKey(parentId),
    queryFn: ({ signal }) => sdk.threads.queuedMessages.list({ signal, threadId: parentId }),
    enabled: parentId !== "",
    select: (rows) => rows.find((row) => !row.mayHaveRun && waitsForOtherAgents(row) && reportsOn(row, threadId))?.sendAt ?? null,
  });
  return sendAt ? <Line sendAt={sendAt} /> : null;
}
