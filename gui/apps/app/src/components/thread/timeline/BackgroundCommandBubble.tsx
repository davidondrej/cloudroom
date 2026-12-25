import { isBackgroundCommandTaskType } from "@cloudroom/domain";
import type { TimelineWorkflowWorkRow } from "@cloudroom/server-contract";
import { durationToCompactString } from "@cloudroom/thread-view";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { GpuOffer } from "./GpuOffer";
import { LiveDurationText } from "./LiveDurationText";
import { MemoryOffer, useMemoryOffer } from "./MemoryOffer";

const STATUS_LABEL = {
  pending: "running",
  completed: "finished",
  error: "failed",
  interrupted: "stopped",
} as const;

/** How long a finished command ran: Cloud reports it, since its start record is gone by then. */
function finishedMs(row: TimelineWorkflowWorkRow): number {
  if (row.usage) return row.usage.durationMs;
  return row.completedAt === null ? 0 : row.completedAt - row.startedAt;
}

/** Quiet hairline divider for a background command, lined up with the command rows: name left, time right, one gray line
 *  between them, dashed while the agent waits on it and solid where it ended. Claude starts a turn by itself when one
 *  ends, so this separates the reply and says why without looking like a user message. */
export function BackgroundCommandBubble({
  row,
}: {
  row: TimelineWorkflowWorkRow;
}) {
  const waiting = row.status === "pending";
  const failed = row.status === "error";
  const ms = waiting ? 0 : finishedMs(row);
  const rawName = row.description.trim() || "Background command";
  const name = rawName.replace(/\s+/g, " ");
  const statusLabel = STATUS_LABEL[row.status];
  const memoryOffer = useMemoryOffer(row.id);

  return (
    <div
      role="separator"
      aria-label={`${name} ${statusLabel}`}
      // pr-6: command rows keep room for their arrow after the time, so the times line up.
      className="my-1.5 flex w-full items-center gap-1.5 pr-6 pl-2 text-[11px]"
      data-message-column=""
    >
      <Icon
        name="Terminal"
        className={cn(
          "size-3.5 shrink-0",
          failed ? "text-destructive" : "text-muted-foreground/40",
        )}
        aria-hidden="true"
      />
      <span
        title={rawName}
        className="min-w-0 max-w-[min(80%,28rem)] truncate text-muted-foreground/90"
      >
        {name}
      </span>
      {waiting ? (
        <GpuOffer
          threadId={row.threadId}
          itemId={row.itemId}
          startedAt={row.startedAt}
          className="-my-0.5"
        />
      ) : memoryOffer ? (
        <MemoryOffer
          threadId={row.threadId}
          offer={memoryOffer}
          className="-my-0.5"
        />
      ) : null}
      <span
        className={cn(
          "mx-1 min-w-6 flex-1",
          waiting
            ? "h-0 border-t border-dashed border-foreground/18"
            : "h-px bg-foreground/12",
        )}
        aria-hidden="true"
      />
      <span
        className={cn(
          "shrink-0",
          failed ? "text-destructive" : "text-muted-foreground/55",
        )}
      >
        {statusLabel}
      </span>
      {waiting ? (
        <span className="shrink-0 tabular-nums text-muted-foreground/45 empty:hidden before:mr-1 before:content-['·']">
          <LiveDurationText startedAt={row.startedAt} />
        </span>
      ) : ms > 0 ? (
        <span className="shrink-0 tabular-nums text-muted-foreground/45">
          · {durationToCompactString(ms)}
        </span>
      ) : null}
    </div>
  );
}

/** The background commands the agent is waiting on, last in the chat. */
export function BackgroundCommandBubbles({
  rows,
}: {
  rows: readonly TimelineWorkflowWorkRow[];
}) {
  return rows
    .filter((row) => isBackgroundCommandTaskType(row.taskType))
    .map((row) => <BackgroundCommandBubble key={row.id} row={row} />);
}
