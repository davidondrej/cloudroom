// What a queued message's row says: why it waits, until when, and what the user can do.
import { applyNeighborReorder } from "@cloudroom/client-core";
import type {
  QueuedMessagePayload,
  QueuedMessageWaitingOn,
} from "@cloudroom/domain";
import type { IconName } from "@cloudroom/shared-ui/icon";
import { formatScheduledTime } from "@/lib/threads/time";

export interface QueuedMessageReorderRequest {
  queuedMessageId: string;
  previousQueuedMessageId: string | null;
  nextQueuedMessageId: string | null;
}

export const applyQueuedMessageReorder = <Item extends { id: string }>({
  queuedMessages,
  request,
}: {
  queuedMessages: readonly Item[];
  request: QueuedMessageReorderRequest;
}): Item[] =>
  applyNeighborReorder({
    items: queuedMessages,
    request: {
      itemId: request.queuedMessageId,
      previousItemId: request.previousQueuedMessageId,
      nextItemId: request.nextQueuedMessageId,
    },
  });

/** Every wait must be listed here. `canSendNow`: trying again now could clear it. */
const WAITS: Record<
  QueuedMessageWaitingOn["kind"],
  { canSendNow: boolean; icon: IconName | null }
> = {
  time: { canSendNow: true, icon: "TimeSchedule" },
  "thread-busy": { canSendNow: true, icon: null },
  stopping: { canSendNow: false, icon: "TimeSchedule" },
  provisioning: { canSendNow: false, icon: "Folder" },
  "host-offline": { canSendNow: false, icon: "CloudOff" },
  interaction: { canSendNow: false, icon: "CircleQuestion" },
  "repeated-message": { canSendNow: true, icon: "AlertCircle" },
  plugin: { canSendNow: true, icon: null },
};

interface QueuedMessageState {
  failureReason: string | null;
  payload: QueuedMessagePayload;
  waitingOn: QueuedMessageWaitingOn | null;
}

const COUNTDOWN_UNITS = [
  ["d", 86_400_000],
  ["h", 3_600_000],
  ["m", 60_000],
] as const;

export function formatQueuedMessageCountdown(
  remainingMs: number,
): string | null {
  if (remainingMs <= 0) return null;
  for (const [unit, unitMs] of COUNTDOWN_UNITS) {
    if (remainingMs >= unitMs)
      return `in ${Math.floor(remainingMs / unitMs)}${unit}`;
  }
  return `in ${Math.ceil(remainingMs / 1000)}s`;
}

export const isQueuedMessageSendNowAllowed = (
  waitingOn: QueuedMessageWaitingOn | null,
): boolean => waitingOn === null || WAITS[waitingOn.kind].canSendNow;

export const queuedMessageHasWaitLine = ({
  failureReason,
  payload,
  waitingOn,
}: QueuedMessageState): boolean =>
  failureReason !== null ||
  payload.kind === "retry" ||
  (waitingOn !== null && waitingOn.kind !== "thread-busy");

export function queuedMessageWaitIcon({
  failureReason,
  payload,
  waitingOn,
}: QueuedMessageState): IconName | null {
  if (failureReason !== null) return "AlertCircle";
  if (payload.kind === "retry") return "RotateCcw";
  return waitingOn && WAITS[waitingOn.kind].icon;
}

export const queuedMessageFallbackTitle = ({
  createdAt,
  now,
  payload,
}: {
  createdAt: number;
  now: number;
  payload: QueuedMessagePayload;
}): string =>
  payload.kind === "retry"
    ? `Retry failed turn from ${formatScheduledTime({ now, timestamp: createdAt })}`
    : "Queued message";

export function describeQueuedMessageWait({
  failureReason,
  fromSystem,
  now,
  payload,
  pluginDisplayName,
  sendAt,
  waitingOn,
}: QueuedMessageState & {
  fromSystem: boolean;
  now: number;
  pluginDisplayName: string | null;
  sendAt: number | null;
}): string | null {
  if (failureReason !== null) return failureReason;
  const time =
    sendAt === null ? null : formatScheduledTime({ now, timestamp: sendAt });
  const holder =
    waitingOn?.kind === "plugin"
      ? `held by ${pluginDisplayName ?? waitingOn.pluginId} · ${waitingOn.reason}`
      : null;
  if (payload.kind === "retry") {
    const retryAt = time && `retrying at ${time}`;
    return [payload.reason, holder, retryAt, `attempt ${payload.attempt}`]
      .filter((part) => part !== null)
      .join(" · ");
  }
  switch (waitingOn?.kind) {
    case undefined:
    case "thread-busy":
      return null;
    case "stopping":
      return "Sending when the thread stops";
    case "time":
      // An agent's report goes sooner, once the other agents are done.
      if (fromSystem && time)
        return `Waiting for the other agents until ${time}`;
      return time ? `Scheduled for ${time}` : "Scheduled";
    case "provisioning":
      return "Waiting for workspace";
    case "host-offline":
      return `Waiting for ${waitingOn.hostName} to be ready`;
    case "interaction":
      return "Waiting for your reply";
    case "repeated-message":
      return "Held: same message sent many times in a row";
    case "plugin":
      return holder && `H${holder.slice(1)}`;
  }
}

/** The instant a row counts down to: only a message scheduled by time, not a retry. */
export const queuedMessageCountdownInstant = ({
  payload,
  sendAt,
  waitingOn,
}: {
  payload: QueuedMessagePayload;
  sendAt: number | null;
  waitingOn: QueuedMessageWaitingOn | null;
}): number | null =>
  payload.kind !== "retry" && waitingOn?.kind === "time" ? sendAt : null;
