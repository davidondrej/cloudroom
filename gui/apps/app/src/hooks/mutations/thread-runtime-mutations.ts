import { useSetAtom } from "jotai";
import type { AppCreateThreadRequest } from "@cloudroom/client-core";
import { recoverRemoteCloudSend } from "@/cloud/remote-cloud-send";
import { liftActiveProjectAtom } from "@/components/sidebar/sidebarCollapsedAtoms";
import { noteSentPromptAttachments } from "@/lib/autosave-uploads";
import { retryTransient } from "@/lib/retry-transient";
import { RoomHttpError, sdk } from "@/lib/net/sdk";
import { wsManager } from "@/lib/net/socket";
import {
  invalidateThreadBannerQueries,
  invalidateThreadHistoryRewriteQueries,
} from "../cache-owners/mutation-cache-effects";
import {
  applyCreateThreadResult,
  applySendThreadMessageSuccess,
  applyThreadGoalClearResult,
  applyThreadPlanCancellationResult,
  beginCreateThreadTransaction,
  beginSendThreadMessageTransaction,
  beginStopThreadTransaction,
  prefetchThreadQueuedMessages,
  rollbackSendThreadMessageTransaction,
  rollbackStopThreadTransaction,
  settleStopThreadTransaction,
  type SendThreadMessageTransaction,
  type StopThreadTransaction,
} from "../cache-owners/thread-runtime-cache-owner";
import { useScopedMutation } from "./mutation-helpers";
import type {
  EditMessageMutationRequest,
  SendThreadMessageMutationRequest,
} from "./mutation-request-types";
import {
  enqueueThreadSend,
  reconcileExecutionOverrides,
  resolveThreadSidebarProject,
} from "./thread-send-queue";
import { THREAD_STOP_MUTATION_KEY } from "./thread-state-mutations";

export {
  useCreateThreadQueuedMessage,
  useDeleteThreadQueuedMessage,
  useReorderThreadQueuedMessage,
  useSendThreadQueuedMessage,
  useUpdateThreadQueuedMessage,
} from "./thread-queue-mutations";

function isRetryableHostUnavailable(error: unknown): boolean {
  return (
    error instanceof RoomHttpError &&
    error.code === "host_unavailable" &&
    (error.body as { retryable?: unknown } | null)?.retryable === true
  );
}

export function useCreateThread() {
  const liftProject = useSetAtom(liftActiveProjectAtom);

  return useScopedMutation({
    meta: {
      errorMessage: "Failed to create thread.",
      lifecycleOperation: "create_thread",
    },
    mutationFn: (payload: AppCreateThreadRequest) => {
      const maxAttempts = payload.requestId || !payload.originKind ? 3 : 1;
      // Without a request ID only a refusal that made nothing reruns; a fork
      // snapshots its source before the host check, so it never does (#2733).
      const retryPredicate = payload.requestId
        ? undefined
        : isRetryableHostUnavailable;
      return retryTransient(
        () =>
          sdk.threads.spawn({
            ...payload,
            origin: payload.origin ?? "app",
            originKind: payload.originKind ?? null,
            startedOnBehalfOf: payload.startedOnBehalfOf ?? null,
          }),
        maxAttempts,
        retryPredicate,
      );
    },
    onMutate: async (payload, queryClient) => {
      liftProject(
        () =>
          resolveThreadSidebarProject(queryClient, payload.parentThreadId) ??
          payload.projectId,
      );
      return beginCreateThreadTransaction({ queryClient });
    },
    onSuccess: (thread, request, _context, queryClient) => {
      if (thread.queuedMessageCount > 0) {
        void prefetchThreadQueuedMessages({
          load: (signal) =>
            sdk.threads.queuedMessages.list({ signal, threadId: thread.id }),
          queryClient,
          threadId: thread.id,
        });
      }
      applyCreateThreadResult({ queryClient, request, thread });
      if (request.input && !request.originKind) {
        noteSentPromptAttachments(queryClient, thread.projectId, request.input);
      }
    },
  });
}

export function useSendThreadMessage() {
  const liftProject = useSetAtom(liftActiveProjectAtom);

  return useScopedMutation<
    Awaited<ReturnType<typeof sdk.threads.send>>,
    SendThreadMessageMutationRequest,
    SendThreadMessageTransaction
  >({
    meta: {
      errorMessage: "Failed to send message.",
      lifecycleOperation: "send_message",
      showErrorToast: false,
    },
    mutationFn: (payload, queryClient) =>
      enqueueThreadSend(queryClient, payload.id, async (updated) => {
        const reconciled = reconcileExecutionOverrides(payload, updated);
        const executeSend = () =>
          sdk.threads.send({
            executionInputSources: reconciled.executionInputSources,
            // Only the message boxes send through here; scripts and agents can still be held as repeats (#264).
            fromComposer: true,
            input: payload.input,
            mode: payload.mode,
            model: reconciled.model,
            permissionMode: payload.permissionMode,
            ...(payload.pluginSubmission !== undefined
              ? { pluginSubmission: payload.pluginSubmission }
              : {}),
            reasoningLevel: reconciled.reasoningLevel,
            ...(payload.requestId ? { requestId: payload.requestId } : {}),
            ...(payload.sendAt !== undefined ? { sendAt: payload.sendAt } : {}),
            ...(payload.senderThreadId !== undefined
              ? { senderThreadId: payload.senderThreadId }
              : {}),
            serviceTier: payload.serviceTier,
            threadId: payload.id,
          });
        return payload.recoverCloudDelivery && payload.requestId
          ? recoverRemoteCloudSend(payload.id, payload.requestId, executeSend)
          : executeSend();
      }),
    onError: (_error, request, transaction, queryClient) => {
      rollbackSendThreadMessageTransaction({
        queryClient,
        request,
        transaction,
      });
    },
    onMutate: async (request, queryClient) => {
      liftProject(() => resolveThreadSidebarProject(queryClient, request.id));
      return beginSendThreadMessageTransaction({ queryClient, request });
    },
    onSuccess: (result, request, transaction, queryClient) => {
      applySendThreadMessageSuccess({
        queryClient,
        realtimeConnected: wsManager.getConnectionState() === "connected",
        request,
        result,
        transaction,
      });
      if (!request.senderThreadId) {
        noteSentPromptAttachments(
          queryClient,
          resolveThreadSidebarProject(queryClient, request.id),
          request.input,
        );
      }
    },
  });
}

export function useEditThreadMessage() {
  return useScopedMutation({
    meta: {
      errorMessage: "Failed to edit the message.",
      lifecycleOperation: "edit_message",
      showErrorToast: false,
    },
    mutationFn: ({ id, ...fields }: EditMessageMutationRequest) =>
      sdk.threads.editMessage({ threadId: id, ...fields }),
    onSuccess: (_result, variables, _context, queryClient) => {
      if (wsManager.getConnectionState() !== "connected") {
        invalidateThreadHistoryRewriteQueries({
          queryClient,
          threadId: variables.id,
        });
      }
    },
  });
}

export function useStopThread() {
  return useScopedMutation<void, string, StopThreadTransaction>({
    meta: {
      errorMessage: "Failed to stop thread.",
      lifecycleOperation: "stop_thread",
    },
    mutationFn: async (threadId) => {
      await sdk.threads.stop({ threadId });
    },
    mutationKey: THREAD_STOP_MUTATION_KEY,
    onError: (_error, threadId, transaction, queryClient) => {
      rollbackStopThreadTransaction({ queryClient, threadId, transaction });
    },
    onMutate: (threadId, queryClient) =>
      beginStopThreadTransaction({
        queryClient,
        requestedAt: Date.now(),
        threadId,
      }),
    onSettled: (_data, _error, threadId, _context, queryClient) => {
      settleStopThreadTransaction({ queryClient, threadId });
    },
  });
}

/** Compacts now, or right after the turn a busy agent is on. */
export function useCompactThread() {
  return useScopedMutation({
    meta: { errorMessage: "Failed to compact the thread." },
    mutationFn: (threadId: string) => sdk.threads.compact({ threadId }),
  });
}

export function useCancelThreadPlan() {
  return useScopedMutation<void, string>({
    meta: { errorMessage: "Failed to exit Plan mode." },
    mutationFn: async (threadId) => {
      await sdk.threads.cancelPlan({ threadId });
    },
    onSuccess: (_data, threadId, _context, queryClient) => {
      applyThreadPlanCancellationResult({ queryClient, threadId });
      invalidateThreadBannerQueries({ queryClient, threadId });
    },
  });
}

export function useClearThreadGoal() {
  return useScopedMutation<void, string>({
    meta: { errorMessage: "Failed to clear Goal." },
    mutationFn: async (threadId) => {
      await sdk.threads.clearGoal({ threadId });
    },
    onSuccess: (_data, threadId, _context, queryClient) => {
      applyThreadGoalClearResult({ queryClient, threadId });
      invalidateThreadBannerQueries({ queryClient, threadId });
    },
  });
}

export function useSetThreadGoalStatus() {
  return useScopedMutation<
    void,
    { status: "active" | "paused"; threadId: string }
  >({
    meta: { errorMessage: "Failed to update the Goal." },
    mutationFn: async (args) => {
      await sdk.threads.setGoal(args);
    },
    onSuccess: (_data, { threadId }, _context, queryClient) => {
      invalidateThreadBannerQueries({ queryClient, threadId });
    },
  });
}
