import type { QueryClient } from "@tanstack/react-query";
import { OPTIMISTIC_TIMELINE_ROW_ID_PREFIX } from "@cloudroom/client-core";
import type {
  PromptHistoryEntry,
  ResolvedThreadExecutionOptions,
  ThreadListEntry,
  ThreadQueuedMessage,
  ThreadWithRuntime,
} from "@cloudroom/domain";
import type {
  CreateQueuedMessageRequest,
  PromptHistoryResponse,
  ThreadQueuedMessageListResponse,
  ThreadResponse,
  TimelineConversationAttachments,
  TimelineRow,
} from "@cloudroom/server-contract";
import {
  collectPromptAttachments,
  prependPromptHistoryEntry,
} from "@/lib/composer/inputs";
import { randomId } from "@/lib/random-id";
import type { SendThreadMessageMutationRequest } from "../mutations/mutation-request-types";
import {
  threadPromptHistoryQueryKey,
  threadQueryKey,
  threadQueuedMessagesQueryKey,
  threadTimelineQueryKeyPrefix,
  threadTimelineTurnSummaryDetailsQueryKeyPrefix,
} from "../queries/query-keys";
import { threadDefaultExecutionOptionsQueryKey } from "../queries/thread-default-execution-options-query";
import {
  applyToCachedThreadListsAndSidebarNavigation,
  insertOptimisticTimelineRow,
  removeOptimisticTimelineRow,
  updateCachedThread,
} from "./query-cache";

export const OPTIMISTIC_QUEUED_MESSAGE_ID_PREFIX = "optimistic-queued-";

export function isOptimisticQueuedMessageId(id: string): boolean {
  return id.startsWith(OPTIMISTIC_QUEUED_MESSAGE_ID_PREFIX);
}

export type OptimisticQueueCreateInput = CreateQueuedMessageRequest & {
  id: string;
  sendAt?: number;
};

export interface CreateQueuedMessageTransaction {
  optimisticCreatedAt: number;
  optimisticQueuedMessageId: string;
}

export async function cancelThreadTurnQueries(
  queryClient: QueryClient,
  threadId: string,
): Promise<void> {
  const keys = [
    threadQueryKey(threadId),
    threadQueuedMessagesQueryKey(threadId),
    threadTimelineQueryKeyPrefix(threadId),
    threadTimelineTurnSummaryDetailsQueryKeyPrefix(threadId),
  ];
  await Promise.all(
    keys.map((queryKey) => queryClient.cancelQueries({ queryKey })),
  );
}

export function prependThreadPromptHistory(
  queryClient: QueryClient,
  threadId: string,
  entry: PromptHistoryEntry,
): void {
  queryClient.setQueryData<PromptHistoryResponse>(
    threadPromptHistoryQueryKey(threadId),
    (existing) => prependPromptHistoryEntry(existing, entry),
  );
}

function resolveTurnRequestKind(
  mode: SendThreadMessageMutationRequest["mode"],
  status: ThreadWithRuntime["status"] | null,
): "message" | "steer" {
  const isExplicitSteer = mode === "steer" || mode === "steer-if-active";
  const isAutoSteer = mode === "auto" && status === "active";
  return isExplicitSteer || isAutoSteer ? "steer" : "message";
}

function collectVisiblePromptText(
  parts: SendThreadMessageMutationRequest["input"],
): string {
  const chunks: string[] = [];
  for (const part of parts) {
    if (part.type === "text" && part.visibility !== "agent-only") {
      chunks.push(part.text);
    }
  }
  return chunks.join("\n\n");
}

function buildConversationAttachments(
  input: SendThreadMessageMutationRequest["input"],
): TimelineConversationAttachments | null {
  const parsed = collectPromptAttachments(input);
  if (!parsed) {
    return null;
  }
  return {
    imageUrls: parsed.imageUrls ?? [],
    localFilePaths: parsed.localFilePaths ?? [],
    localFiles: parsed.localFiles,
    localImagePaths: parsed.localImagePaths ?? [],
    localImages: parsed.localImages,
    webImages: parsed.webImages,
  };
}

export function buildOptimisticUserMessageRow(args: {
  createdAt: number;
  input: SendThreadMessageMutationRequest["input"];
  mode: SendThreadMessageMutationRequest["mode"];
  threadId: string;
  threadStatus: ThreadWithRuntime["status"] | null;
}): TimelineRow {
  return {
    attachments: buildConversationAttachments(args.input),
    createdAt: args.createdAt,
    id: `${OPTIMISTIC_TIMELINE_ROW_ID_PREFIX}${randomId()}`,
    initiator: "user",
    kind: "conversation",
    mentions: [],
    role: "user",
    senderThreadId: null,
    sourceSeqEnd: 0,
    sourceSeqStart: 0,
    startedAt: args.createdAt,
    systemMessageKind: "unlabeled",
    systemMessageSubject: null,
    text: collectVisiblePromptText(args.input),
    threadId: args.threadId,
    turnId: null,
    turnRequest: {
      isGrouped: false,
      kind: resolveTurnRequestKind(args.mode, args.threadStatus),
      status: "pending",
    },
  };
}

function markRuntimeActive<
  T extends Pick<ThreadListEntry, "runtime" | "status" | "updatedAt">,
>(record: T, timestamp: number): T {
  const preserveHostBanner =
    record.runtime.displayStatus === "host-reconnecting" ||
    record.runtime.displayStatus === "waiting-for-host";
  return {
    ...record,
    runtime: {
      ...record.runtime,
      displayStatus: preserveHostBanner
        ? record.runtime.displayStatus
        : "active",
    },
    status: "active",
    updatedAt: Math.max(record.updatedAt, timestamp),
  };
}

export function applyOptimisticAcceptedTurnThreadState(args: {
  createdAt: number;
  queryClient: QueryClient;
  threadId: string;
}): void {
  const { createdAt, queryClient, threadId } = args;
  updateCachedThread(queryClient, threadId, (thread) =>
    markRuntimeActive(thread, createdAt),
  );
  applyToCachedThreadListsAndSidebarNavigation(queryClient, (rows) =>
    rows.map((row) =>
      row.id === threadId ? markRuntimeActive(row, createdAt) : row,
    ),
  );
}

export function stageOptimisticAcceptedTurn({
  createdAt = Date.now(),
  input,
  mode,
  queryClient,
  threadId,
  threadStatus,
}: {
  createdAt?: number;
  input: SendThreadMessageMutationRequest["input"];
  mode: SendThreadMessageMutationRequest["mode"];
  queryClient: QueryClient;
  threadId: string;
  threadStatus: ThreadWithRuntime["status"] | null;
}) {
  applyOptimisticAcceptedTurnThreadState({ createdAt, queryClient, threadId });
  const row = buildOptimisticUserMessageRow({
    createdAt,
    input,
    mode,
    threadId,
    threadStatus,
  });
  insertOptimisticTimelineRow(queryClient, threadId, row);
  return {
    optimisticCreatedAt: createdAt,
    optimisticRowId: row.id,
    optimisticThreadDataUpdateCount:
      queryClient.getQueryState(threadQueryKey(threadId))?.dataUpdateCount ??
      null,
  };
}

export function restoreOptimisticThreadSnapshotIfUnchanged(args: {
  optimisticThreadDataUpdateCount: number | null;
  previousThread: ThreadResponse | undefined;
  queryClient: QueryClient;
  threadId: string;
}): void {
  const {
    optimisticThreadDataUpdateCount,
    previousThread,
    queryClient,
    threadId,
  } = args;
  if (
    optimisticThreadDataUpdateCount === null ||
    previousThread === undefined
  ) {
    return;
  }
  const key = threadQueryKey(threadId);
  const currentCount = queryClient.getQueryState(key)?.dataUpdateCount;
  if (currentCount === optimisticThreadDataUpdateCount) {
    queryClient.setQueryData<ThreadResponse>(key, previousThread);
  }
}

export function revertOptimisticTurnSubmission(args: {
  optimisticRowId: string | null;
  optimisticThreadDataUpdateCount: number | null;
  previousThread: ThreadResponse | undefined;
  queryClient: QueryClient;
  threadId: string;
}): void {
  if (args.optimisticRowId !== null) {
    removeOptimisticTimelineRow(
      args.queryClient,
      args.threadId,
      args.optimisticRowId,
    );
  }
  restoreOptimisticThreadSnapshotIfUnchanged({
    optimisticThreadDataUpdateCount: args.optimisticThreadDataUpdateCount,
    previousThread: args.previousThread,
    queryClient: args.queryClient,
    threadId: args.threadId,
  });
}

export function insertOptimisticQueuedMessage(args: {
  queryClient: QueryClient;
  request: OptimisticQueueCreateInput;
}): CreateQueuedMessageTransaction {
  const { queryClient, request } = args;
  const createdAt = Date.now();
  const defaults =
    queryClient.getQueryData<ResolvedThreadExecutionOptions | null>(
      threadDefaultExecutionOptionsQueryKey(request.id),
    );
  const sendAt =
    request.sendAt !== undefined && request.sendAt > createdAt
      ? request.sendAt
      : null;
  const draft: ThreadQueuedMessage = {
    content: request.input,
    createdAt,
    editable: true,
    failureReason: null,
    hardQueue: request.hardQueue === true,
    id: `${OPTIMISTIC_QUEUED_MESSAGE_ID_PREFIX}${randomId()}`,
    initiator: "user",
    model: request.model ?? defaults?.model ?? "pending",
    payload: { kind: "inline" },
    permissionMode:
      request.permissionMode ?? defaults?.permissionMode ?? "auto",
    reasoningLevel:
      request.reasoningLevel ?? defaults?.reasoningLevel ?? "medium",
    sendAt,
    senderThreadId: null,
    serviceTier: request.serviceTier ?? defaults?.serviceTier ?? "default",
    threadId: request.id,
    updatedAt: createdAt,
    waitingOn: sendAt === null ? null : { kind: "time" },
  };

  queryClient.setQueryData<ThreadQueuedMessageListResponse>(
    threadQueuedMessagesQueryKey(request.id),
    (list = []) => {
      // As the server does: ahead of what agents left at the end, unless it's hard-queued.
      const at = draft.hardQueue
        ? list.length
        : list.findLastIndex((row) => row.initiator === "user") + 1;
      return [...list.slice(0, at), draft, ...list.slice(at)];
    },
  );
  return {
    optimisticCreatedAt: createdAt,
    optimisticQueuedMessageId: draft.id,
  };
}

export function removeOptimisticQueuedMessage(
  queryClient: QueryClient,
  threadId: string,
  optimisticId: string,
): boolean {
  let removed = false;
  queryClient.setQueryData<ThreadQueuedMessageListResponse>(
    threadQueuedMessagesQueryKey(threadId),
    (list) => {
      if (!list) {
        return list;
      }
      const next = list.filter((entry) => entry.id !== optimisticId);
      removed = next.length !== list.length;
      return removed ? next : list;
    },
  );
  return removed;
}

export function reconcileAuthoritativeQueuedMessage(args: {
  insertWhenMissing: boolean;
  optimisticQueuedMessageId: string | null;
  queryClient: QueryClient;
  queuedMessage: ThreadQueuedMessage;
  threadId: string;
}): void {
  const {
    insertWhenMissing,
    optimisticQueuedMessageId,
    queryClient,
    queuedMessage,
    threadId,
  } = args;
  queryClient.setQueryData<ThreadQueuedMessageListResponse>(
    threadQueuedMessagesQueryKey(threadId),
    (list) => {
      if (!list) {
        return insertWhenMissing ? [queuedMessage] : list;
      }
      const replaceAt = (index: number): ThreadQueuedMessageListResponse => {
        const clone = list.slice();
        clone[index] = queuedMessage;
        return clone;
      };
      const existingIndex = list.findIndex(
        (item) => item.id === queuedMessage.id,
      );
      if (existingIndex >= 0) {
        return replaceAt(existingIndex);
      }
      if (optimisticQueuedMessageId !== null) {
        const draftIndex = list.findIndex(
          (item) => item.id === optimisticQueuedMessageId,
        );
        if (draftIndex >= 0) {
          return replaceAt(draftIndex);
        }
      }
      return insertWhenMissing ? [...list, queuedMessage] : list;
    },
  );
}
