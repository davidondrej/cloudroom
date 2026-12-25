import type {
  PinThreadRequest,
  PinThreadResponse,
  ReorderPinnedThreadRequest,
  ThreadArchiveAllResponse,
  ThreadResponse,
} from "@cloudroom/server-contract";
import { sdk } from "@/lib/net/sdk";
import { invalidateThreadListQueries } from "../cache-owners/mutation-cache-effects";
import { applyArchivedThreadIds } from "../cache-owners/thread-archive-cache";
import {
  applyReorderPinnedThreadResult,
  applyThreadPinStateResult,
  beginArchiveThreadAndChildrenTransaction,
  beginDeleteThreadTransaction,
  beginPinThreadTransaction,
  beginReorderPinnedThreadTransaction,
  beginUnarchiveThreadTransaction,
  beginUnpinAndMoveThreadTransaction,
  beginUnpinThreadTransaction,
  rollbackArchiveThreadsTransaction,
  rollbackDeleteThreadTransaction,
  rollbackReorderPinnedThreadTransaction,
  rollbackThreadListMutationTransaction,
  settleArchiveThreadsTransaction,
  settleDeleteThreadTransaction,
  settleThreadListMembershipMutation,
  type ArchiveThreadsTransaction,
  type DeleteThreadTransaction,
  type PinnedThreadOrderTransaction,
  type ThreadListMutationTransaction,
} from "../cache-owners/thread-state-cache-owner";
import {
  useScopedMutation,
  type ScopedMutationConfig,
} from "./mutation-helpers";

interface ThreadIdInput {
  id: string;
}

type PinThreadInput = ThreadIdInput & PinThreadRequest & {
  onOptimisticApplied?: () => void;
};

type ReorderPinnedInput = ThreadIdInput & ReorderPinnedThreadRequest;

type UnpinAndMoveInput = ThreadIdInput & {
  sectionId: string | null;
};

interface ArchiveFamilyInput extends ThreadIdInput {
  /** Default true: running children are stopped and archived too. False keeps them open. */
  includeLive?: boolean;
}

interface UnarchiveThreadInput extends ThreadIdInput {
  keepParent?: boolean;
  withChildren?: boolean;
}

interface DeleteThreadInput extends ThreadIdInput {
  childThreadsConfirmed: boolean;
}

function useThreadMembershipMutation<TData, TVariables extends ThreadIdInput>(
  config: Omit<
    ScopedMutationConfig<TData, TVariables, ThreadListMutationTransaction>,
    "onError" | "onSettled"
  >,
) {
  return useScopedMutation<TData, TVariables, ThreadListMutationTransaction>({
    ...config,
    onError: (_error, variables, transaction, queryClient) => {
      rollbackThreadListMutationTransaction({
        queryClient,
        threadId: variables.id,
        transaction,
      });
    },
    onSettled: (_data, _error, variables, _context, queryClient) => {
      settleThreadListMembershipMutation({
        queryClient,
        threadId: variables.id,
      });
    },
  });
}

const applyUnpinnedThreadSuccess: ScopedMutationConfig<
  ThreadResponse,
  ThreadIdInput,
  ThreadListMutationTransaction
>["onSuccess"] = (thread, _variables, _context, queryClient) => {
  applyThreadPinStateResult({ pinSortKey: null, queryClient, thread });
};

export function usePinThread() {
  return useThreadMembershipMutation<PinThreadResponse, PinThreadInput>({
    meta: { errorMessage: "Failed to pin thread." },
    mutationFn: ({ id, detachFromParentId, position }) =>
      sdk.threads.pin({ threadId: id, detachFromParentId, position }),
    onMutate: async ({ id, onOptimisticApplied, ...request }, queryClient) => {
      try {
        return await beginPinThreadTransaction({
          ...request,
          pinnedAt: Date.now(),
          queryClient,
          threadId: id,
        });
      } finally {
        onOptimisticApplied?.();
      }
    },
    onSuccess: ({ pinSortKey, ...thread }, _variables, _context, queryClient) =>
      applyThreadPinStateResult({ pinSortKey, queryClient, thread }),
  });
}

export function useUnpinThread() {
  return useThreadMembershipMutation<ThreadResponse, ThreadIdInput>({
    meta: { errorMessage: "Failed to unpin thread." },
    mutationFn: ({ id }) => sdk.threads.unpin({ threadId: id }),
    onMutate: ({ id }, queryClient) =>
      beginUnpinThreadTransaction({ queryClient, threadId: id }),
    onSuccess: applyUnpinnedThreadSuccess,
  });
}

export function useUnpinAndMoveThread() {
  return useThreadMembershipMutation<ThreadResponse, UnpinAndMoveInput>({
    meta: { errorMessage: "Failed to unpin and move thread." },
    mutationFn: async ({ id, sectionId }) => {
      await sdk.threads.unpin({ threadId: id });
      return sdk.threads.update({ sectionId, threadId: id });
    },
    onMutate: ({ id, sectionId }, queryClient) =>
      beginUnpinAndMoveThreadTransaction({
        queryClient,
        sectionId,
        threadId: id,
      }),
    onSuccess: applyUnpinnedThreadSuccess,
  });
}

export function useReorderPinnedThread() {
  return useScopedMutation<
    Awaited<ReturnType<typeof sdk.threads.reorderPinned>>,
    ReorderPinnedInput,
    PinnedThreadOrderTransaction
  >({
    meta: {
      errorMessage: "Failed to reorder pinned threads.",
      showErrorToast: false,
    },
    mutationFn: ({ id, nextThreadId, previousThreadId }) =>
      sdk.threads.reorderPinned({
        nextThreadId,
        previousThreadId,
        threadId: id,
      }),
    onError: (_error, _variables, transaction, queryClient) => {
      rollbackReorderPinnedThreadTransaction({ queryClient, transaction });
      invalidateThreadListQueries({ queryClient });
    },
    onMutate: (request, queryClient) =>
      beginReorderPinnedThreadTransaction({ queryClient, request }),
    onSuccess: (orderedRoots, _variables, _context, queryClient) => {
      applyReorderPinnedThreadResult({ orderedRoots, queryClient });
    },
  });
}

export function useArchiveThreadAndChildren({
  sidebarAlreadyHidden = false,
} = {}) {
  return useScopedMutation<
    ThreadArchiveAllResponse,
    ArchiveFamilyInput,
    ArchiveThreadsTransaction | undefined
  >({
    meta: {
      errorMessage: "Failed to archive thread and children.",
      lifecycleOperation: "archive_thread",
      showErrorToast: false,
    },
    mutationFn: ({ id, includeLive = true }) =>
      sdk.threads.archiveAll({ includeLive, threadId: id }),
    onError: (_error, _variables, transaction, queryClient) => {
      rollbackArchiveThreadsTransaction({ queryClient, transaction });
    },
    onMutate: async ({ id, includeLive }, queryClient) => {
      // The sidebar hides each pending family separately; its rollback simply drops that filter.
      if (sidebarAlreadyHidden) {
        return undefined;
      }
      return beginArchiveThreadAndChildrenTransaction({
        includeLive,
        queryClient,
        threadId: id,
      });
    },
    onSettled: (response, _error, _variables, transaction, queryClient) => {
      settleArchiveThreadsTransaction({ queryClient, response, transaction });
    },
    onSuccess: ({ archivedThreadIds }, _variables, _context, queryClient) => {
      if (sidebarAlreadyHidden) {
        applyArchivedThreadIds({ queryClient, threadIds: archivedThreadIds });
      }
    },
  });
}

export function useUnarchiveThread() {
  return useThreadMembershipMutation<
    Awaited<ReturnType<typeof sdk.threads.unarchive>>,
    UnarchiveThreadInput
  >({
    meta: { errorMessage: "Failed to unarchive thread." },
    mutationFn: ({ id, keepParent, withChildren }) =>
      sdk.threads.unarchive({ keepParent, threadId: id, withChildren }),
    onMutate: ({ id }, queryClient) =>
      beginUnarchiveThreadTransaction({ queryClient, threadId: id }),
  });
}

export function useDeleteThread() {
  return useScopedMutation<void, DeleteThreadInput, DeleteThreadTransaction>({
    meta: { errorMessage: "Failed to delete thread." },
    mutationFn: async ({ childThreadsConfirmed, id }) => {
      await sdk.threads.delete({ childThreadsConfirmed, threadId: id });
    },
    onError: (_error, variables, transaction, queryClient) => {
      rollbackDeleteThreadTransaction({
        queryClient,
        threadId: variables.id,
        transaction,
      });
    },
    onMutate: ({ id }, queryClient) =>
      beginDeleteThreadTransaction({ queryClient, threadId: id }),
    onSettled: (_data, _error, variables, transaction, queryClient) => {
      settleDeleteThreadTransaction({
        queryClient,
        threadId: variables.id,
        transaction,
      });
    },
  });
}
