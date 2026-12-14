import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useSetAtom } from "jotai";
import type { ReasoningLevel, ThreadQueuedMessage } from "@cloudroom/domain";
import type {
  CreateQueuedMessageRequest,
  SendQueuedMessageMode,
  SendQueuedMessageResponse,
  ThreadQueuedMessageListResponse,
  ThreadResponse,
  UpdateQueuedMessageRequest,
  UpdateThreadRequest,
} from "@cloudroom/server-contract";
import {
  resolveSidebarProjectId,
  type AppCreateThreadRequest,
} from "@cloudroom/client-core";
import { liftActiveProjectAtom } from "@/components/sidebar/sidebarCollapsedAtoms";
import { RoomHttpError, sdk } from "@/lib/sdk";
import { recoverRemoteCloudSend } from "@/cloud/remote-cloud-send";
import { retryTransient } from "@/lib/retry-transient";
import { wsManager } from "@/lib/ws";
import type { QueuedMessageReorderRequest } from "@/lib/queued-message-reorder";
import type {
  EditMessageMutationRequest,
  SendThreadMessageMutationRequest,
} from "./mutation-request-types";
import {
  THREAD_STOP_MUTATION_KEY,
  waitForThreadExecutionSave,
} from "./thread-state-mutations";
import { getCachedSidebarNavigationThreads } from "../cache-owners/query-cache";
import { threadQueryKey, threadReasoningSaveKey } from "../queries/query-keys";
import {
  applyCreateThreadResult,
  applyQueuedMessageCreateResult,
  applyQueuedMessageDeleteResult,
  applyQueuedMessagesResult,
  applyQueuedMessageSendResult,
  applyQueuedMessageUpdateResult,
  applySendThreadMessageSuccess,
  applyThreadGoalClearResult,
  applyThreadPlanCancellationResult,
  beginCreateQueuedMessageTransaction,
  beginCreateThreadTransaction,
  beginRemoveQueuedMessageTransaction,
  beginReorderQueuedMessageTransaction,
  beginSendQueuedMessageTransaction,
  beginSendThreadMessageTransaction,
  beginStopThreadTransaction,
  beginUpdateQueuedMessageTransaction,
  prefetchThreadQueuedMessages,
  rollbackCreateQueuedMessageTransaction,
  rollbackRemoveQueuedMessageTransaction,
  rollbackReorderQueuedMessageTransaction,
  rollbackSendThreadMessageTransaction,
  rollbackStopThreadTransaction,
  rollbackUpdateQueuedMessageTransaction,
  settleStopThreadTransaction,
  type CreateQueuedMessageTransaction,
  type RemoveQueuedMessageTransaction,
  type ReorderQueuedMessageTransaction,
  type SendThreadMessageTransaction,
  type StopThreadTransaction,
  type UpdateQueuedMessageTransaction,
} from "../cache-owners/thread-runtime-cache-owner";
import {
  invalidateThreadBannerQueries,
  invalidateThreadHistoryRewriteQueries,
} from "../cache-owners/mutation-cache-effects";

interface CreateThreadQueuedMessageMutationRequest extends CreateQueuedMessageRequest {
  id: string;
}

interface UpdateThreadQueuedMessageMutationRequest extends UpdateQueuedMessageRequest {
  id: string;
  queuedMessageId: string;
}

interface SendThreadQueuedMessageMutationRequest {
  id: string;
  mode: SendQueuedMessageMode;
  queuedMessageId: string;
}

interface DeleteThreadQueuedMessageMutationRequest {
  id: string;
  queuedMessageId: string;
}

interface ReorderThreadQueuedMessageMutationRequest extends QueuedMessageReorderRequest {
  id: string;
}

function getHttpErrorBodyMessage(error: RoomHttpError): string | null {
  const body = error.body;
  if (
    typeof body !== "object" ||
    body === null ||
    !("message" in body) ||
    typeof body.message !== "string"
  ) {
    return null;
  }
  return body.message;
}

function isQueuedMessageNotFoundError(error: unknown): boolean {
  return (
    error instanceof RoomHttpError &&
    error.status === 404 &&
    error.code === "invalid_request" &&
    getHttpErrorBodyMessage(error) === "Queued message not found"
  );
}

async function deleteThreadQueuedMessageOrConfirmMissing({
  id,
  queuedMessageId,
}: DeleteThreadQueuedMessageMutationRequest): Promise<void> {
  try {
    await sdk.threads.queuedMessages.delete({ threadId: id, queuedMessageId });
  } catch (error) {
    if (isQueuedMessageNotFoundError(error)) {
      return;
    }
    throw error;
  }
}

function isHostNotConnectedRefusal(error: unknown): boolean {
  return (
    error instanceof RoomHttpError &&
    error.code === "host_unavailable" &&
    (error.body as { retryable?: unknown } | null)?.retryable === true
  );
}

function getThreadSidebarProjectId(queryClient: QueryClient, threadId?: string) {
  if (!threadId) return undefined;
  const thread = queryClient.getQueryData<ThreadResponse>(threadQueryKey(threadId));
  if (thread?.parentThreadId === null) return thread.projectId;

  // A child can belong to a different project than its row in the sidebar.
  const byId = new Map(
    getCachedSidebarNavigationThreads(queryClient).map((entry) => [entry.id, entry]),
  );
  const row = byId.get(threadId) ??
    (thread?.parentThreadId && byId.get(thread.parentThreadId));
  return row ? resolveSidebarProjectId(row, byId) : thread?.projectId;
}

export function useCreateThread() {
  const queryClient = useQueryClient();
  const moveProjectToTop = useSetAtom(liftActiveProjectAtom);

  return useMutation({
    meta: {
      errorMessage: "Failed to create thread.",
      lifecycleOperation: "create_thread",
    },
    mutationFn: (request: AppCreateThreadRequest) =>
      retryTransient(
        () =>
          sdk.threads.spawn({
            ...request,
            origin: request.origin ?? "app",
            originKind: request.originKind ?? null,
            startedOnBehalfOf: request.startedOnBehalfOf ?? null,
          }),
        request.requestId || !request.originKind ? 3 : 1,
        // Without a request ID only a refusal that made nothing reruns; a fork
        // snapshots its source before the host check, so it never does (#2733).
        request.requestId ? undefined : isHostNotConnectedRefusal,
      ),
    onMutate: async (request) => {
      moveProjectToTop(
        () => getThreadSidebarProjectId(queryClient, request.parentThreadId) ?? request.projectId,
      );
      return beginCreateThreadTransaction({ queryClient });
    },
    onSuccess: (thread, variables) => {
      if (thread.queuedMessageCount > 0) {
        void prefetchThreadQueuedMessages({
          queryClient,
          threadId: thread.id,
          load: (signal) =>
            sdk.threads.queuedMessages.list({
              threadId: thread.id,
              signal,
            }),
        });
      }
      applyCreateThreadResult({
        queryClient,
        request: variables,
        thread,
      });
    },
  });
}

const threadSendQueues = new Map<string, Promise<unknown>>();

function pendingExecutionMutations(queryClient: QueryClient, threadId: string) {
  const cache = queryClient.getMutationCache();
  return [
    ...cache.findAll({ mutationKey: ["thread-update", threadId], exact: true, status: "pending" }),
    ...cache.findAll({ mutationKey: threadReasoningSaveKey(threadId), exact: true, status: "pending" }),
  ];
}

function hasPendingExecutionSave(queryClient: QueryClient, threadId: string): boolean {
  return pendingExecutionMutations(queryClient, threadId).length > 0;
}

interface SettledExecutionUpdate {
  model?: string;
  reasoningLevel?: ReasoningLevel;
  /** True when a waited-on switch omitted/cleared reasoningLevel so the server's reconciled effort should apply. */
  useServerReasoning?: boolean;
}

/** Captures the latest saved model/reasoning from switches that this send waited on or that landed while it waited. */
function latestExecutionUpdateForWait(
  queryClient: QueryClient,
  threadId: string,
  since: number,
  waitedOn: ReadonlySet<unknown>,
): SettledExecutionUpdate {
  const cache = queryClient.getMutationCache();
  const settled = [
    ...cache.findAll({ mutationKey: ["thread-update", threadId], exact: true, status: "success" }),
    ...cache.findAll({ mutationKey: threadReasoningSaveKey(threadId), exact: true, status: "success" }),
  ]
    .filter(
      (mutation) =>
        waitedOn.has(mutation) || mutation.state.submittedAt >= since,
    )
    .sort(
      (a, b) =>
        a.state.submittedAt - b.state.submittedAt ||
        a.mutationId - b.mutationId,
    );
  let model: string | undefined;
  let reasoningLevel: ReasoningLevel | undefined;
  let useServerReasoning = false;
  for (const mutation of settled) {
    const vars = mutation.state.variables as UpdateThreadRequest | ReasoningLevel | undefined;
    if (typeof vars === "string") {
      reasoningLevel = vars;
      useServerReasoning = false;
    } else if (vars && typeof vars === "object") {
      if (typeof vars.model === "string") model = vars.model;
      if (typeof vars.reasoningLevel === "string") {
        reasoningLevel = vars.reasoningLevel;
        useServerReasoning = false;
      } else if (
        vars.reasoningLevel === null ||
        typeof vars.providerId === "string" ||
        typeof vars.model === "string"
      ) {
        reasoningLevel = undefined;
        useServerReasoning = true;
      }
    }
  }
  return { model, reasoningLevel, useServerReasoning };
}

/** Runs follow-up sends and queue writes for one thread in submit order, without locking the composer. */
function enqueueThreadSend<T>(
  queryClient: QueryClient,
  threadId: string,
  task: (updated: SettledExecutionUpdate) => Promise<T>,
): Promise<T> {
  // Capture the active switch and Stop timestamp at submit time so queued sends also abort on failure or Stop.
  const submitTime = Date.now();
  const waitedOn = new Set<unknown>(pendingExecutionMutations(queryClient, threadId));
  const initialExecutionReady = waitForThreadExecutionSave(queryClient, threadId);
  void initialExecutionReady.catch(() => {});
  const previous = threadSendQueues.get(threadId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    await initialExecutionReady;
    while (hasPendingExecutionSave(queryClient, threadId)) {
      for (const mutation of pendingExecutionMutations(queryClient, threadId)) {
        waitedOn.add(mutation);
      }
      await waitForThreadExecutionSave(queryClient, threadId);
    }
    return task(latestExecutionUpdateForWait(queryClient, threadId, submitTime, waitedOn));
  });
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  threadSendQueues.set(threadId, settled);
  void settled.finally(() => {
    if (threadSendQueues.get(threadId) === settled) {
      threadSendQueues.delete(threadId);
    }
  });
  return next;
}

export function useSendThreadMessage() {
  const queryClient = useQueryClient();
  const moveProjectToTop = useSetAtom(liftActiveProjectAtom);

  return useMutation({
    meta: {
      errorMessage: "Failed to send message.",
      lifecycleOperation: "send_message",
      showErrorToast: false,
    },
    mutationFn: async ({
      id,
      requestId,
      recoverCloudDelivery,
      input,
      model,
      serviceTier,
      reasoningLevel,
      permissionMode,
      mode,
      sendAt,
      senderThreadId,
      pluginSubmission,
      executionInputSources,
    }: SendThreadMessageMutationRequest) =>
      enqueueThreadSend(queryClient, id, async (updated) => {
        const resolvedModel = model !== undefined ? (updated.model ?? model) : model;
        const resolvedReasoning = updated.useServerReasoning
          ? undefined
          : (updated.reasoningLevel ?? reasoningLevel);
        const resolvedExecutionInputSources =
          updated.useServerReasoning &&
          executionInputSources?.reasoningLevel !== undefined
            ? { ...executionInputSources, reasoningLevel: undefined }
            : executionInputSources;
        const send = () => sdk.threads.send({
          threadId: id,
          ...(requestId ? { requestId } : {}),
          input,
          model: resolvedModel,
          serviceTier,
          reasoningLevel: resolvedReasoning,
          permissionMode,
          ...(sendAt === undefined ? {} : { sendAt }),
          ...(pluginSubmission === undefined ? {} : { pluginSubmission }),
          executionInputSources: resolvedExecutionInputSources,
          mode,
          ...(senderThreadId !== undefined ? { senderThreadId } : {}),
          // Only the message boxes send through here; scripts and agents can still be held as repeats (#264).
          fromComposer: true,
        });
        return recoverCloudDelivery && requestId ? recoverRemoteCloudSend(id, requestId, send) : send();
      }),
    onMutate: async (variables): Promise<SendThreadMessageTransaction> => {
      moveProjectToTop(() => getThreadSidebarProjectId(queryClient, variables.id));
      return beginSendThreadMessageTransaction({
        queryClient,
        request: variables,
      });
    },
    onError: (_error, variables, context) => {
      rollbackSendThreadMessageTransaction({
        queryClient,
        request: variables,
        transaction: context,
      });
    },
    onSuccess: (data, variables, context) => {
      applySendThreadMessageSuccess({
        queryClient,
        realtimeConnected: wsManager.getConnectionState() === "connected",
        request: variables,
        result: data,
        transaction: context,
      });
    },
  });
}

export function useEditThreadMessage() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: {
      errorMessage: "Failed to edit the message.",
      lifecycleOperation: "edit_message",
      showErrorToast: false,
    },
    mutationFn: ({ id, ...request }: EditMessageMutationRequest) =>
      sdk.threads.editMessage({ threadId: id, ...request }),
    onSuccess: (_result, variables) => {
      if (wsManager.getConnectionState() === "connected") {
        return;
      }
      invalidateThreadHistoryRewriteQueries({
        queryClient,
        threadId: variables.id,
      });
    },
  });
}

export function useCreateThreadQueuedMessage() {
  const queryClient = useQueryClient();
  const moveProjectToTop = useSetAtom(liftActiveProjectAtom);

  return useMutation({
    meta: {
      errorMessage: "Failed to queue message.",
      lifecycleOperation: "queue_message",
      showErrorToast: false,
    },
    mutationFn: async ({
      id,
      input,
      model,
      serviceTier,
      reasoningLevel,
      permissionMode,
      senderThreadId,
      executionInputSources,
      hardQueue,
    }: CreateThreadQueuedMessageMutationRequest): Promise<ThreadQueuedMessage> =>
      enqueueThreadSend(queryClient, id, async (updated) => {
        const resolvedReasoning = updated.useServerReasoning
          ? undefined
          : (updated.reasoningLevel ?? reasoningLevel);
        const resolvedExecutionInputSources =
          updated.useServerReasoning &&
          executionInputSources?.reasoningLevel !== undefined
            ? { ...executionInputSources, reasoningLevel: undefined }
            : executionInputSources;
        return sdk.threads.queuedMessages.create({
          threadId: id,
          input,
          model: model !== undefined ? (updated.model ?? model) : model,
          serviceTier,
          reasoningLevel: resolvedReasoning,
          permissionMode,
          executionInputSources: resolvedExecutionInputSources,
          ...(senderThreadId !== undefined ? { senderThreadId } : {}),
          ...(hardQueue === true ? { hardQueue } : {}),
          fromComposer: true,
        });
      }),
    onMutate: async (variables): Promise<CreateQueuedMessageTransaction> => {
      moveProjectToTop(() => getThreadSidebarProjectId(queryClient, variables.id));
      return beginCreateQueuedMessageTransaction({
        queryClient,
        request: variables,
      });
    },
    onError: (_error, variables, context) => {
      rollbackCreateQueuedMessageTransaction({
        queryClient,
        request: variables,
        transaction: context,
      });
    },
    onSuccess: (queuedMessage, variables, context) => {
      applyQueuedMessageCreateResult({
        queryClient,
        queuedMessage,
        threadId: variables.id,
        transaction: context,
      });
    },
  });
}

export function useUpdateThreadQueuedMessage() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: {
      errorMessage: "Failed to update queued message.",
      lifecycleOperation: "update_queued_message",
      showErrorToast: false,
    },
    mutationFn: ({
      expectedUpdatedAt,
      id,
      input,
      queuedMessageId,
    }: UpdateThreadQueuedMessageMutationRequest): Promise<ThreadQueuedMessage> =>
      sdk.threads.queuedMessages.update({
        expectedUpdatedAt,
        input,
        queuedMessageId,
        threadId: id,
      }),
    onMutate: async (variables): Promise<UpdateQueuedMessageTransaction> =>
      beginUpdateQueuedMessageTransaction({
        queryClient,
        request: variables,
      }),
    onError: (_error, variables, context) => {
      rollbackUpdateQueuedMessageTransaction({
        queryClient,
        request: variables,
        transaction: context,
      });
    },
    onSuccess: (queuedMessage, variables) => {
      applyQueuedMessageUpdateResult({
        queryClient,
        queuedMessage,
        threadId: variables.id,
      });
    },
  });
}

export function useSendThreadQueuedMessage() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: {
      errorMessage: "Failed to send queued message.",
      lifecycleOperation: "send_queued_message",
      showErrorToast: false,
    },
    mutationFn: async ({
      id,
      mode,
      queuedMessageId,
    }: SendThreadQueuedMessageMutationRequest): Promise<SendQueuedMessageResponse> =>
      enqueueThreadSend(queryClient, id, async () =>
        sdk.threads.queuedMessages.send({ threadId: id, queuedMessageId, mode }),
      ),
    onMutate: async (variables): Promise<RemoveQueuedMessageTransaction> =>
      beginSendQueuedMessageTransaction({
        queryClient,
        request: variables,
      }),
    onError: (_error, variables, context) => {
      rollbackRemoveQueuedMessageTransaction({
        queryClient,
        request: variables,
        transaction: context,
      });
    },
    onSuccess: (data, variables, transaction) => {
      applyQueuedMessageSendResult({
        queryClient,
        request: variables,
        result: data,
        transaction,
      });
    },
  });
}

export function useReorderThreadQueuedMessage() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: {
      errorMessage: "Failed to reorder queued message.",
      lifecycleOperation: "reorder_queued_message",
      showErrorToast: false,
    },
    mutationFn: ({
      id,
      nextQueuedMessageId,
      previousQueuedMessageId,
      queuedMessageId,
    }: ReorderThreadQueuedMessageMutationRequest): Promise<ThreadQueuedMessageListResponse> =>
      sdk.threads.queuedMessages.reorder({
        threadId: id,
        queuedMessageId,
        previousQueuedMessageId,
        nextQueuedMessageId,
      }),
    onMutate: async (variables): Promise<ReorderQueuedMessageTransaction> =>
      beginReorderQueuedMessageTransaction({
        queryClient,
        request: variables,
      }),
    onError: (_error, variables, context) => {
      rollbackReorderQueuedMessageTransaction({
        queryClient,
        request: variables,
        transaction: context,
      });
    },
    onSuccess: (queuedMessages, variables) => {
      applyQueuedMessagesResult({
        queryClient,
        queuedMessages,
        request: variables,
      });
    },
  });
}

export function useDeleteThreadQueuedMessage() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: {
      errorMessage: "Failed to delete queued message.",
      showErrorToast: false,
    },
    mutationFn: deleteThreadQueuedMessageOrConfirmMissing,
    onMutate: async (variables): Promise<RemoveQueuedMessageTransaction> =>
      beginRemoveQueuedMessageTransaction({
        queryClient,
        request: variables,
      }),
    onError: (_error, variables, context) => {
      rollbackRemoveQueuedMessageTransaction({
        queryClient,
        request: variables,
        transaction: context,
      });
    },
    onSuccess: (_data, variables) => {
      applyQueuedMessageDeleteResult({
        queryClient,
        threadId: variables.id,
      });
    },
  });
}

export function useStopThread() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: THREAD_STOP_MUTATION_KEY,
    meta: {
      errorMessage: "Failed to stop thread.",
      lifecycleOperation: "stop_thread",
    },
    mutationFn: async (threadId: string) => {
      await sdk.threads.stop({ threadId });
    },
    onMutate: async (threadId): Promise<StopThreadTransaction> =>
      beginStopThreadTransaction({
        queryClient,
        requestedAt: Date.now(),
        threadId,
      }),
    onError: (_error, threadId, context) => {
      rollbackStopThreadTransaction({
        queryClient,
        threadId,
        transaction: context,
      });
    },
    onSettled: (_data, _error, threadId) => {
      settleStopThreadTransaction({ queryClient, threadId });
    },
  });
}

/** Compacts now, or right after the turn a busy agent is on. */
export function useCompactThread() {
  return useMutation({
    meta: { errorMessage: "Failed to compact the thread." },
    mutationFn: (threadId: string) => sdk.threads.compact({ threadId }),
  });
}

export function useCancelThreadPlan() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: { errorMessage: "Failed to exit Plan mode." },
    mutationFn: async (threadId: string) => {
      await sdk.threads.cancelPlan({ threadId });
    },
    onSuccess: (_data, threadId) => {
      applyThreadPlanCancellationResult({ queryClient, threadId });
      invalidateThreadBannerQueries({ queryClient, threadId });
    },
  });
}

export function useClearThreadGoal() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: { errorMessage: "Failed to clear Goal." },
    mutationFn: async (threadId: string) => {
      await sdk.threads.clearGoal({ threadId });
    },
    onSuccess: (_data, threadId) => {
      applyThreadGoalClearResult({ queryClient, threadId });
      invalidateThreadBannerQueries({ queryClient, threadId });
    },
  });
}

export function useSetThreadGoalStatus() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: { errorMessage: "Failed to update the Goal." },
    mutationFn: async (args: { threadId: string; status: "active" | "paused" }) => {
      await sdk.threads.setGoal(args);
    },
    onSuccess: (_data, { threadId }) => {
      invalidateThreadBannerQueries({ queryClient, threadId });
    },
  });
}
