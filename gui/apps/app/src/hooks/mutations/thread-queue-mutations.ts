import { useSetAtom } from "jotai";
import type { ThreadQueuedMessage } from "@cloudroom/domain";
import type {
  CreateQueuedMessageRequest,
  SendQueuedMessageMode,
  SendQueuedMessageResponse,
  ThreadQueuedMessageListResponse,
  UpdateQueuedMessageRequest,
} from "@cloudroom/server-contract";
import { liftActiveProjectAtom } from "@/components/sidebar/sidebarCollapsedAtoms";
import { noteSentPromptAttachments } from "@/lib/autosave-uploads";
import type { QueuedMessageReorderRequest } from "@/lib/composer/queue";
import { RoomHttpError, sdk } from "@/lib/net/sdk";
import {
  applyQueuedMessageCreateResult,
  applyQueuedMessageDeleteResult,
  applyQueuedMessageSendResult,
  applyQueuedMessageUpdateResult,
  applyQueuedMessagesResult,
  beginCreateQueuedMessageTransaction,
  beginRemoveQueuedMessageTransaction,
  beginReorderQueuedMessageTransaction,
  beginSendQueuedMessageTransaction,
  beginUpdateQueuedMessageTransaction,
  rollbackCreateQueuedMessageTransaction,
  rollbackRemoveQueuedMessageTransaction,
  rollbackReorderQueuedMessageTransaction,
  rollbackUpdateQueuedMessageTransaction,
  type CreateQueuedMessageTransaction,
  type RemoveQueuedMessageTransaction,
  type ReorderQueuedMessageTransaction,
  type UpdateQueuedMessageTransaction,
} from "../cache-owners/thread-runtime-cache-owner";
import { useScopedMutation } from "./mutation-helpers";
import {
  enqueueThreadSend,
  reconcileExecutionOverrides,
  resolveThreadSidebarProject,
} from "./thread-send-queue";

interface CreateQueuedMessageInput extends CreateQueuedMessageRequest {
  id: string;
}

interface UpdateQueuedMessageInput extends UpdateQueuedMessageRequest {
  id: string;
  queuedMessageId: string;
}

interface SendQueuedMessageInput {
  id: string;
  mode: SendQueuedMessageMode;
  queuedMessageId: string;
}

interface DeleteQueuedMessageInput {
  id: string;
  queuedMessageId: string;
}

interface ReorderQueuedMessageInput extends QueuedMessageReorderRequest {
  id: string;
}

function isMissingQueuedMessageError(error: unknown): boolean {
  if (
    !(error instanceof RoomHttpError) ||
    error.status !== 404 ||
    error.code !== "invalid_request"
  ) {
    return false;
  }
  const body = error.body;
  return (
    typeof body === "object" &&
    body !== null &&
    "message" in body &&
    body.message === "Queued message not found"
  );
}

export function useCreateThreadQueuedMessage() {
  const liftProject = useSetAtom(liftActiveProjectAtom);

  return useScopedMutation<
    ThreadQueuedMessage,
    CreateQueuedMessageInput,
    CreateQueuedMessageTransaction
  >({
    meta: {
      errorMessage: "Failed to queue message.",
      lifecycleOperation: "queue_message",
      showErrorToast: false,
    },
    mutationFn: (payload, queryClient) =>
      enqueueThreadSend(
        queryClient,
        payload.id,
        async (updated) => {
          const reconciled = reconcileExecutionOverrides(payload, updated);
          return sdk.threads.queuedMessages.create({
            executionInputSources: reconciled.executionInputSources,
            fromComposer: true,
            ...(payload.hardQueue === true ? { hardQueue: true } : {}),
            input: payload.input,
            model: reconciled.model,
            permissionMode: payload.permissionMode,
            reasoningLevel: reconciled.reasoningLevel,
            ...(payload.senderThreadId !== undefined
              ? { senderThreadId: payload.senderThreadId }
              : {}),
            serviceTier: payload.serviceTier,
            threadId: payload.id,
          });
        },
        // Queue writes must still register behind a Stop rather than failing as cancelled sends.
        { cancelOnStop: false },
      ),
    onError: (_error, request, transaction, queryClient) => {
      rollbackCreateQueuedMessageTransaction({
        queryClient,
        request,
        transaction,
      });
    },
    onMutate: async (request, queryClient) => {
      liftProject(() => resolveThreadSidebarProject(queryClient, request.id));
      return beginCreateQueuedMessageTransaction({ queryClient, request });
    },
    onSuccess: (queuedMessage, variables, transaction, queryClient) => {
      applyQueuedMessageCreateResult({
        queryClient,
        queuedMessage,
        threadId: variables.id,
        transaction,
      });
      if (!variables.senderThreadId) {
        noteSentPromptAttachments(
          queryClient,
          resolveThreadSidebarProject(queryClient, variables.id),
          variables.input,
        );
      }
    },
  });
}

export function useUpdateThreadQueuedMessage() {
  return useScopedMutation<
    ThreadQueuedMessage,
    UpdateQueuedMessageInput,
    UpdateQueuedMessageTransaction
  >({
    meta: {
      errorMessage: "Failed to update queued message.",
      lifecycleOperation: "update_queued_message",
      showErrorToast: false,
    },
    mutationFn: ({ expectedUpdatedAt, id, input, queuedMessageId }) =>
      sdk.threads.queuedMessages.update({
        expectedUpdatedAt,
        input,
        queuedMessageId,
        threadId: id,
      }),
    onError: (_error, request, transaction, queryClient) => {
      rollbackUpdateQueuedMessageTransaction({
        queryClient,
        request,
        transaction,
      });
    },
    onMutate: (request, queryClient) =>
      beginUpdateQueuedMessageTransaction({ queryClient, request }),
    onSuccess: (queuedMessage, variables, _context, queryClient) => {
      applyQueuedMessageUpdateResult({
        queryClient,
        queuedMessage,
        threadId: variables.id,
      });
    },
  });
}

export function useSendThreadQueuedMessage() {
  return useScopedMutation<
    SendQueuedMessageResponse,
    SendQueuedMessageInput,
    RemoveQueuedMessageTransaction
  >({
    meta: {
      errorMessage: "Failed to send queued message.",
      lifecycleOperation: "send_queued_message",
      showErrorToast: false,
    },
    mutationFn: ({ id, mode, queuedMessageId }, queryClient) =>
      enqueueThreadSend(queryClient, id, async () =>
        sdk.threads.queuedMessages.send({
          mode,
          queuedMessageId,
          threadId: id,
        }),
      ),
    onError: (_error, request, transaction, queryClient) => {
      rollbackRemoveQueuedMessageTransaction({
        queryClient,
        request,
        transaction,
      });
    },
    onMutate: (request, queryClient) =>
      beginSendQueuedMessageTransaction({ queryClient, request }),
    onSuccess: (result, request, transaction, queryClient) => {
      applyQueuedMessageSendResult({
        queryClient,
        request,
        result,
        transaction,
      });
    },
  });
}

export function useReorderThreadQueuedMessage() {
  return useScopedMutation<
    ThreadQueuedMessageListResponse,
    ReorderQueuedMessageInput,
    ReorderQueuedMessageTransaction
  >({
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
    }) =>
      sdk.threads.queuedMessages.reorder({
        nextQueuedMessageId,
        previousQueuedMessageId,
        queuedMessageId,
        threadId: id,
      }),
    onError: (_error, request, transaction, queryClient) => {
      rollbackReorderQueuedMessageTransaction({
        queryClient,
        request,
        transaction,
      });
    },
    onMutate: (request, queryClient) =>
      beginReorderQueuedMessageTransaction({ queryClient, request }),
    onSuccess: (queuedMessages, request, _context, queryClient) => {
      applyQueuedMessagesResult({ queryClient, queuedMessages, request });
    },
  });
}

export function useDeleteThreadQueuedMessage() {
  return useScopedMutation<
    void,
    DeleteQueuedMessageInput,
    RemoveQueuedMessageTransaction
  >({
    meta: {
      errorMessage: "Failed to delete queued message.",
      showErrorToast: false,
    },
    mutationFn: async ({ id, queuedMessageId }) => {
      try {
        await sdk.threads.queuedMessages.delete({
          queuedMessageId,
          threadId: id,
        });
      } catch (error) {
        if (!isMissingQueuedMessageError(error)) {
          throw error;
        }
      }
    },
    onError: (_error, request, transaction, queryClient) => {
      rollbackRemoveQueuedMessageTransaction({
        queryClient,
        request,
        transaction,
      });
    },
    onMutate: (request, queryClient) =>
      beginRemoveQueuedMessageTransaction({ queryClient, request }),
    onSuccess: (_data, variables, _context, queryClient) => {
      applyQueuedMessageDeleteResult({ queryClient, threadId: variables.id });
    },
  });
}
