import type { QueryClient } from "@tanstack/react-query";
import type { ThreadQueuedMessage } from "@cloudroom/domain";
import type {
  SendQueuedMessageMode,
  SendQueuedMessageResponse,
  ThreadQueuedMessageListResponse,
  ThreadResponse,
  UpdateQueuedMessageRequest,
} from "@cloudroom/server-contract";
import {
  applyQueuedMessageReorder,
  type QueuedMessageReorderRequest,
} from "@/lib/queued-message-reorder";
import {
  threadQueryKey,
  threadQueuedMessagesQueryKey,
} from "../queries/query-keys";
import {
  invalidateThreadQueueQueries,
  invalidateThreadQueuedMessageSendQueries,
} from "./mutation-cache-effects";
import { insertOptimisticTimelineRow } from "./query-cache";
import {
  applyOptimisticAcceptedTurnThreadState,
  buildOptimisticUserMessageRow,
  cancelThreadTurnQueries,
  insertOptimisticQueuedMessage,
  prependThreadPromptHistory,
  reconcileAuthoritativeQueuedMessage,
  removeOptimisticQueuedMessage,
  revertOptimisticTurnSubmission,
  type CreateQueuedMessageTransaction,
  type OptimisticQueueCreateInput,
} from "./thread-runtime-cache-shared";

export {
  OPTIMISTIC_QUEUED_MESSAGE_ID_PREFIX,
  isOptimisticQueuedMessageId,
  type CreateQueuedMessageTransaction,
} from "./thread-runtime-cache-shared";

export interface UpdateQueuedMessageTransaction {
  optimisticUpdatedAt: number | null;
  previousQueuedMessage: ThreadQueuedMessage | undefined;
}

export interface RemoveQueuedMessageTransaction {
  optimisticCreatedAt: number | null;
  optimisticQueueDataUpdateCount: number;
  optimisticRowId: string | null;
  optimisticThreadDataUpdateCount: number | null;
  previousQueuedMessages: ThreadQueuedMessageListResponse | undefined;
  previousThread: ThreadResponse | undefined;
}

export interface ReorderQueuedMessageTransaction {
  optimisticQueueDataUpdateCount: number;
  previousQueuedMessages: ThreadQueuedMessageListResponse | undefined;
}

interface UpdateQueueInput extends UpdateQueuedMessageRequest {
  id: string;
  queuedMessageId: string;
}

interface RemoveQueueInput {
  id: string;
  queuedMessageId: string;
}

interface SendQueueInput extends RemoveQueueInput {
  mode: SendQueuedMessageMode;
}

type ReorderQueueInput = QueuedMessageReorderRequest & { id: string };

function readQueueSnapshot(queryClient: QueryClient, threadId: string) {
  const key = threadQueuedMessagesQueryKey(threadId);
  return {
    data: queryClient.getQueryData<ThreadQueuedMessageListResponse>(key),
    key,
    updateCount: () => queryClient.getQueryState(key)?.dataUpdateCount ?? 0,
  };
}

function restoreQueueAtFence(
  queryClient: QueryClient,
  threadId: string,
  expectedCount: number,
  previous: ThreadQueuedMessageListResponse | undefined,
): boolean {
  const snap = readQueueSnapshot(queryClient, threadId);
  if (snap.updateCount() !== expectedCount) {
    return false;
  }
  queryClient.setQueryData<ThreadQueuedMessageListResponse>(
    snap.key,
    previous ?? [],
  );
  return true;
}

function dropMessageFromCachedQueue(
  queryClient: QueryClient,
  threadId: string,
  queuedMessageId: string,
): {
  countAfterDrop: number;
  previousList: ThreadQueuedMessageListResponse | undefined;
  removedItem: ThreadQueuedMessage | undefined;
} {
  const snap = readQueueSnapshot(queryClient, threadId);
  const removedItem = snap.data?.find((item) => item.id === queuedMessageId);
  queryClient.setQueryData<ThreadQueuedMessageListResponse>(snap.key, (list) =>
    list?.filter((item) => item.id !== queuedMessageId),
  );
  return {
    countAfterDrop: snap.updateCount(),
    previousList: snap.data,
    removedItem,
  };
}

export function prefetchThreadQueuedMessages(args: {
  load: (signal: AbortSignal) => Promise<ThreadQueuedMessageListResponse>;
  queryClient: QueryClient;
  threadId: string;
}): Promise<void> {
  return args.queryClient.prefetchQuery<ThreadQueuedMessageListResponse>({
    queryFn: ({ signal }) => args.load(signal),
    queryKey: threadQueuedMessagesQueryKey(args.threadId),
  });
}

export async function beginCreateQueuedMessageTransaction(args: {
  queryClient: QueryClient;
  request: OptimisticQueueCreateInput;
}): Promise<CreateQueuedMessageTransaction> {
  await args.queryClient.cancelQueries({
    queryKey: threadQueuedMessagesQueryKey(args.request.id),
  });
  return insertOptimisticQueuedMessage(args);
}

export function rollbackCreateQueuedMessageTransaction(args: {
  queryClient: QueryClient;
  request: OptimisticQueueCreateInput;
  transaction: CreateQueuedMessageTransaction | undefined;
}): void {
  if (!args.transaction) {
    return;
  }
  removeOptimisticQueuedMessage(
    args.queryClient,
    args.request.id,
    args.transaction.optimisticQueuedMessageId,
  );
}

export function applyQueuedMessageCreateResult(args: {
  queryClient: QueryClient;
  queuedMessage: ThreadQueuedMessage;
  threadId: string;
  transaction: CreateQueuedMessageTransaction | undefined;
}): void {
  const { queryClient, queuedMessage, threadId, transaction } = args;
  reconcileAuthoritativeQueuedMessage({
    insertWhenMissing: true,
    optimisticQueuedMessageId: transaction?.optimisticQueuedMessageId ?? null,
    queryClient,
    queuedMessage,
    threadId,
  });
  prependThreadPromptHistory(queryClient, threadId, {
    createdAt: queuedMessage.createdAt,
    id: `queued-message:${queuedMessage.id}`,
    input: queuedMessage.content,
  });
  invalidateThreadQueueQueries({ queryClient, threadId });
}

export async function beginUpdateQueuedMessageTransaction(args: {
  queryClient: QueryClient;
  request: UpdateQueueInput;
}): Promise<UpdateQueuedMessageTransaction> {
  const { queryClient, request } = args;
  const snap = readQueueSnapshot(queryClient, request.id);
  await queryClient.cancelQueries({ queryKey: snap.key });

  const prior = queryClient
    .getQueryData<ThreadQueuedMessageListResponse>(snap.key)
    ?.find((item) => item.id === request.queuedMessageId);
  const stamp = prior ? Math.max(Date.now(), prior.updatedAt + 1) : null;

  queryClient.setQueryData<ThreadQueuedMessageListResponse>(snap.key, (list) =>
    list?.map((item) =>
      item.id === request.queuedMessageId
        ? {
            ...item,
            content: request.input,
            updatedAt: stamp ?? item.updatedAt,
          }
        : item,
    ),
  );
  return { optimisticUpdatedAt: stamp, previousQueuedMessage: prior };
}

export function rollbackUpdateQueuedMessageTransaction(args: {
  queryClient: QueryClient;
  request: UpdateQueueInput;
  transaction: UpdateQueuedMessageTransaction | undefined;
}): void {
  const { queryClient, request, transaction } = args;
  const prior = transaction?.previousQueuedMessage;
  const stamp = transaction?.optimisticUpdatedAt;
  if (prior !== undefined && stamp != null) {
    queryClient.setQueryData<ThreadQueuedMessageListResponse>(
      threadQueuedMessagesQueryKey(request.id),
      (list) =>
        list?.map((item) =>
          item.id === request.queuedMessageId && item.updatedAt === stamp
            ? { ...item, content: prior.content, updatedAt: prior.updatedAt }
            : item,
        ),
    );
  }
  invalidateThreadQueueQueries({ queryClient, threadId: request.id });
}

export function applyQueuedMessageUpdateResult(args: {
  queryClient: QueryClient;
  queuedMessage: ThreadQueuedMessage;
  threadId: string;
}): void {
  const { queryClient, queuedMessage, threadId } = args;
  queryClient.setQueryData<ThreadQueuedMessageListResponse>(
    threadQueuedMessagesQueryKey(threadId),
    (list) =>
      list
        ? list.map((item) =>
            item.id === queuedMessage.id ? queuedMessage : item,
          )
        : [queuedMessage],
  );
  invalidateThreadQueueQueries({ queryClient, threadId });
}

export async function beginRemoveQueuedMessageTransaction(args: {
  queryClient: QueryClient;
  request: RemoveQueueInput;
}): Promise<RemoveQueuedMessageTransaction> {
  const { queryClient, request } = args;
  await queryClient.cancelQueries({
    queryKey: threadQueuedMessagesQueryKey(request.id),
  });
  const dropped = dropMessageFromCachedQueue(
    queryClient,
    request.id,
    request.queuedMessageId,
  );
  return {
    optimisticCreatedAt: null,
    optimisticQueueDataUpdateCount: dropped.countAfterDrop,
    optimisticRowId: null,
    optimisticThreadDataUpdateCount: null,
    previousQueuedMessages: dropped.previousList,
    previousThread: undefined,
  };
}

export async function beginSendQueuedMessageTransaction(args: {
  queryClient: QueryClient;
  request: SendQueueInput;
}): Promise<RemoveQueuedMessageTransaction> {
  const { queryClient, request } = args;
  await cancelThreadTurnQueries(queryClient, request.id);

  const priorThread = queryClient.getQueryData<ThreadResponse>(
    threadQueryKey(request.id),
  );
  const dropped = dropMessageFromCachedQueue(
    queryClient,
    request.id,
    request.queuedMessageId,
  );
  if (!dropped.removedItem) {
    return {
      optimisticCreatedAt: null,
      optimisticQueueDataUpdateCount: dropped.countAfterDrop,
      optimisticRowId: null,
      optimisticThreadDataUpdateCount: null,
      previousQueuedMessages: dropped.previousList,
      previousThread: priorThread,
    };
  }

  const createdAt = Date.now();
  applyOptimisticAcceptedTurnThreadState({
    createdAt,
    queryClient,
    threadId: request.id,
  });
  const row = buildOptimisticUserMessageRow({
    createdAt,
    input: dropped.removedItem.content,
    mode: request.mode,
    threadId: request.id,
    threadStatus: priorThread?.status ?? null,
  });
  insertOptimisticTimelineRow(queryClient, request.id, row);

  return {
    optimisticCreatedAt: createdAt,
    optimisticQueueDataUpdateCount: dropped.countAfterDrop,
    optimisticRowId: row.id,
    optimisticThreadDataUpdateCount:
      queryClient.getQueryState(threadQueryKey(request.id))?.dataUpdateCount ??
      null,
    previousQueuedMessages: dropped.previousList,
    previousThread: priorThread,
  };
}

export function rollbackRemoveQueuedMessageTransaction(args: {
  queryClient: QueryClient;
  request: RemoveQueueInput;
  transaction: RemoveQueuedMessageTransaction | undefined;
}): void {
  const { queryClient, request, transaction } = args;
  if (!transaction) {
    return;
  }
  revertOptimisticTurnSubmission({
    optimisticRowId: transaction.optimisticRowId,
    optimisticThreadDataUpdateCount:
      transaction.optimisticThreadDataUpdateCount,
    previousThread: transaction.previousThread,
    queryClient,
    threadId: request.id,
  });
  const restored = restoreQueueAtFence(
    queryClient,
    request.id,
    transaction.optimisticQueueDataUpdateCount,
    transaction.previousQueuedMessages,
  );
  if (!restored) {
    invalidateThreadQueueQueries({ queryClient, threadId: request.id });
  }
}

export function applyQueuedMessageSendResult(args: {
  queryClient: QueryClient;
  request: SendQueueInput;
  result: SendQueuedMessageResponse;
  transaction: RemoveQueuedMessageTransaction | undefined;
}): void {
  const { queryClient, request, result, transaction } = args;
  if (result.delivery === "queued") {
    const restoredPreviousQueue =
      transaction !== undefined &&
      restoreQueueAtFence(
        queryClient,
        request.id,
        transaction.optimisticQueueDataUpdateCount,
        transaction.previousQueuedMessages,
      );
    reconcileAuthoritativeQueuedMessage({
      insertWhenMissing: transaction === undefined || restoredPreviousQueue,
      optimisticQueuedMessageId: null,
      queryClient,
      queuedMessage: result.queuedMessage,
      threadId: request.id,
    });
    if (transaction) {
      revertOptimisticTurnSubmission({
        optimisticRowId: transaction.optimisticRowId,
        optimisticThreadDataUpdateCount:
          transaction.optimisticThreadDataUpdateCount,
        previousThread: transaction.previousThread,
        queryClient,
        threadId: request.id,
      });
    }
  }
  invalidateThreadQueuedMessageSendQueries({
    queryClient,
    threadId: request.id,
  });
}

export async function beginReorderQueuedMessageTransaction(args: {
  queryClient: QueryClient;
  request: ReorderQueueInput;
}): Promise<ReorderQueuedMessageTransaction> {
  const { queryClient, request } = args;
  const snap = readQueueSnapshot(queryClient, request.id);
  queryClient.setQueryData<ThreadQueuedMessageListResponse>(snap.key, (list) =>
    list ? applyQueuedMessageReorder({ queuedMessages: list, request }) : list,
  );
  const count = snap.updateCount();
  await queryClient.cancelQueries({ queryKey: snap.key });
  return {
    optimisticQueueDataUpdateCount: count,
    previousQueuedMessages: snap.data,
  };
}

export function rollbackReorderQueuedMessageTransaction(args: {
  queryClient: QueryClient;
  request: ReorderQueueInput;
  transaction: ReorderQueuedMessageTransaction | undefined;
}): void {
  const { queryClient, request, transaction } = args;
  if (transaction?.previousQueuedMessages !== undefined) {
    restoreQueueAtFence(
      queryClient,
      request.id,
      transaction.optimisticQueueDataUpdateCount,
      transaction.previousQueuedMessages,
    );
  }
  invalidateThreadQueueQueries({ queryClient, threadId: request.id });
}

export function applyQueuedMessagesResult(args: {
  queryClient: QueryClient;
  queuedMessages: ThreadQueuedMessageListResponse;
  request: Pick<ReorderQueueInput, "id">;
}): void {
  args.queryClient.setQueryData<ThreadQueuedMessageListResponse>(
    threadQueuedMessagesQueryKey(args.request.id),
    args.queuedMessages,
  );
  invalidateThreadQueueQueries({
    queryClient: args.queryClient,
    threadId: args.request.id,
  });
}

export const applyQueuedMessageDeleteResult = (args: {
  queryClient: QueryClient;
  threadId: string;
}): void => invalidateThreadQueueQueries(args);
