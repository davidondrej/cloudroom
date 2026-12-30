import { eq } from "drizzle-orm";
import {
  isOrdinaryTurnEndQueuedMessage,
  isThreadQueueAutoSendPaused,
  queuedThreadMessages,
  type DbQueryConnection,
  type QueuedThreadMessageRow,
} from "@cloudroom/db";
import {
  isHeldReport,
  promptInputSchema,
  queuedMessageWaitingOnSchema,
  threadQueuedMessageSchema,
} from "@cloudroom/domain";
import type {
  PermissionMode,
  PromptInput,
  QueuedMessagePayload,
  QueuedMessagePayloadKind,
  QueuedMessageWaitingOn,
  ThreadQueuedMessage,
} from "@cloudroom/domain";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import { loadSenderThreadsById } from "./sender-threads.js";

interface StoredQueuedThreadMessageRow {
  claimedAt: number | null;
  content: string;
  createdAt: number;
  failureReason: string | null;
  fromComposer: boolean;
  id: string;
  hardQueue: boolean;
  model: string;
  payloadKind: QueuedMessagePayloadKind;
  reasoningLevel: string;
  retryAttempt: number | null;
  retryOfTurnRequestId: string | null;
  retryReason: string | null;
  permissionMode: PermissionMode;
  sendAt: number | null;
  serviceTier: string;
  senderThreadId: string | null;
  systemNotice: string | null;
  threadId: string;
  updatedAt: number;
  waitingOn: string | null;
}

function parseStoredQueuedThreadMessageContent(
  row: Pick<StoredQueuedThreadMessageRow, "content" | "id" | "threadId">,
): PromptInput[] {
  let content: unknown;
  try {
    content = JSON.parse(row.content);
  } catch {
    throw new ApiError(
      500,
      "internal_error",
      `Stored queued message ${row.id} for thread ${row.threadId} is not valid JSON`,
    );
  }

  const parsed = z.array(promptInputSchema).min(1).safeParse(content);
  if (!parsed.success) {
    throw new ApiError(
      500,
      "internal_error",
      `Stored queued message ${row.id} for thread ${row.threadId} is malformed`,
    );
  }

  return parsed.data;
}

export function parseStoredQueuedThreadMessageWaitingOn(
  row: Pick<StoredQueuedThreadMessageRow, "id" | "threadId" | "waitingOn">,
): QueuedMessageWaitingOn | null {
  if (row.waitingOn === null) return null;

  let waitingOn: unknown;
  try {
    waitingOn = JSON.parse(row.waitingOn);
  } catch {
    throw new ApiError(
      500,
      "internal_error",
      `Stored queued message ${row.id} for thread ${row.threadId} has a malformed wait`,
    );
  }

  // Legacy rows created before `turn-starting` and `repeated-message` were
  // removed still read cleanly so existing databases never fail with 500.
  if (
    typeof waitingOn === "object" &&
    waitingOn !== null &&
    "kind" in waitingOn
  ) {
    if (waitingOn.kind === "turn-starting") {
      return { kind: "thread-busy" };
    }
    if (waitingOn.kind === "repeated-message") {
      return null;
    }
  }

  const parsed = queuedMessageWaitingOnSchema.safeParse(waitingOn);
  if (!parsed.success) {
    throw new ApiError(
      500,
      "internal_error",
      `Stored queued message ${row.id} for thread ${row.threadId} has a malformed wait`,
    );
  }
  return parsed.data;
}

/**
 * Assemble the row's retry columns into the payload union. A `retry` row that
 * is missing either column is a write-side bug, not a shape a reader should
 * paper over, so it fails loudly rather than degrading to `inline`.
 */
function toQueuedMessagePayload(
  row: StoredQueuedThreadMessageRow,
): QueuedMessagePayload {
  if (row.payloadKind === "inline") {
    return row.fromComposer
      ? { kind: "inline", fromComposer: true }
      : { kind: "inline" };
  }
  if (
    row.retryOfTurnRequestId === null ||
    row.retryAttempt === null ||
    row.retryReason === null
  ) {
    throw new ApiError(
      500,
      "internal_error",
      `Stored queued message ${row.id} for thread ${row.threadId} is a retry with no original request`,
    );
  }
  return {
    kind: "retry",
    retryOfTurnRequestId: row.retryOfTurnRequestId,
    attempt: row.retryAttempt,
    reason: row.retryReason,
  };
}

export function toThreadQueuedMessage(
  row: StoredQueuedThreadMessageRow,
): ThreadQueuedMessage {
  return threadQueuedMessageSchema.parse({
    id: row.id,
    initiator:
      row.systemNotice !== null
        ? "system"
        : row.senderThreadId !== null
          ? "agent"
          : "user",
    senderThreadId: row.senderThreadId,
    threadId: row.threadId,
    content: parseStoredQueuedThreadMessageContent(row),
    model: row.model,
    reasoningLevel: row.reasoningLevel,
    permissionMode: row.permissionMode,
    serviceTier: row.serviceTier,
    hardQueue: row.hardQueue,
    sendAt: row.sendAt,
    waitingOn: parseStoredQueuedThreadMessageWaitingOn(row),
    failureReason: row.failureReason,
    payload: toQueuedMessagePayload(row),
    // An `inline` draft stops being editable the moment the drain claims it:
    // the row is on its way to a provider and a rewrite would be lost.
    editable: row.payloadKind === "inline" && row.claimedAt === null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export function attachQueuedMessageSenderTitles(
  db: DbQueryConnection,
  messages: ThreadQueuedMessage[],
): ThreadQueuedMessage[] {
  const senderIds = messages
    .map((message) => message.senderThreadId)
    .filter((id): id is string => id !== null);
  if (senderIds.length === 0) return messages;
  const sendersById = loadSenderThreadsById(db, senderIds);
  return messages.map((message) =>
    message.senderThreadId === null
      ? message
      : {
          ...message,
          senderThreadTitle:
            sendersById.get(message.senderThreadId)?.title ?? null,
        },
  );
}

export function toListedThreadQueuedMessages(
  db: DbQueryConnection,
  rows: QueuedThreadMessageRow[],
): ThreadQueuedMessage[] {
  const pausedThreads = new Map<string, boolean>();
  return attachQueuedMessageSenderTitles(
    db,
    rows.map((row) => {
      let paused = pausedThreads.get(row.threadId);
      if (paused === undefined) {
        paused = isThreadQueueAutoSendPaused(db, row.threadId);
        pausedThreads.set(row.threadId, paused);
      }
      return {
        ...toThreadQueuedMessage(row),
        pausedByStop:
          paused &&
          row.failureReason === null &&
          isOrdinaryTurnEndQueuedMessage(row),
      };
    }),
  );
}

/**
 * Queued rows block a message edit, except held reports (#821). A
 * claimed row is mid-send, so it always blocks.
 */
export function hasQueuedMessagesBlockingEdit(
  db: DbQueryConnection,
  threadId: string,
): boolean {
  const rows = db
    .select()
    .from(queuedThreadMessages)
    .where(eq(queuedThreadMessages.threadId, threadId))
    .all();
  if (rows.length === 0) return false;
  if (rows.some((row) => row.claimedAt !== null || row.claimToken !== null)) {
    return true;
  }
  return !toListedThreadQueuedMessages(db, rows).every(isHeldReport);
}
