import { useCallback } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { ServiceTier, Thread } from "@cloudroom/domain";
import type {
  ThreadResponse,
  UpdateThreadRequest,
} from "@cloudroom/server-contract";
import { useCommittedRef } from "@/hooks/useLatestRef";
import type { LifecycleErrorOperation } from "@/lib/display/errors";
import { sdk } from "@/lib/net/sdk";
import {
  applyThreadReadStateResult,
  applyThreadReasoningResult,
  applyThreadUpdateResult,
  beginThreadMetadataTransaction,
  beginThreadReadStateTransaction,
  rollbackThreadListMutationTransaction,
  rollbackThreadReadStateTransaction,
  type ThreadListMutationTransaction,
  type ThreadReadStateTransaction,
} from "../cache-owners/thread-state-cache-owner";
import { threadReasoningSaveKey } from "../queries/query-keys";
import { useScopedMutation } from "./mutation-helpers";
import {
  useUnpinAndMoveThread,
  useUnpinThread,
} from "./thread-membership-mutations";

export {
  useArchiveThreadAndChildren,
  useDeleteThread,
  usePinThread,
  useReorderPinnedThread,
  useUnarchiveThread,
  useUnpinAndMoveThread,
  useUnpinThread,
} from "./thread-membership-mutations";

interface ThreadUpdateInput extends UpdateThreadRequest {
  id: string;
}

interface MoveToSectionInput {
  sectionId: string | null;
  thread: Pick<Thread, "id" | "pinnedAt" | "sectionId">;
}

interface ThreadUpdateHookOptions {
  errorMessage?: string | undefined;
  lifecycleOperation?: LifecycleErrorOperation | undefined;
  reasoning?: boolean;
  threadId?: string;
}

interface ReadStateInput {
  signal?: AbortSignal;
  threadId: string;
}

export const THREAD_STOP_MUTATION_KEY = ["thread-stop"];

function buildThreadUpdateMutationKey(threadId: string | undefined) {
  return ["thread-update", threadId];
}

function didModelOrProviderSwitchFail(
  watched: ReadonlyArray<{
    state: { status: string; variables: unknown };
  }>,
): boolean {
  for (const mutation of watched) {
    if (mutation.state.status !== "error") {
      continue;
    }
    const vars = mutation.state.variables as UpdateThreadRequest | undefined;
    if (vars?.model !== undefined || vars?.providerId !== undefined) {
      return true;
    }
  }
  return false;
}

/**
 * A send waits for the thread's pending reasoning, model, or agent save, so a pick never blocks the composer.
 * It fails when a model or agent switch it waited for failed (the message would go to the wrong model),
 * or when the user pressed Stop meanwhile: the message shows as running, so Stop must drop it.
 */
export function waitForThreadExecutionSave(
  queryClient: QueryClient,
  threadId: string,
): Promise<void> {
  const cache = queryClient.getMutationCache();
  const watched = [
    ...cache.findAll({
      exact: true,
      mutationKey: threadReasoningSaveKey(threadId),
      status: "pending",
    }),
    ...cache.findAll({
      exact: true,
      mutationKey: buildThreadUpdateMutationKey(threadId),
      status: "pending",
    }),
  ];
  if (watched.length === 0) {
    return Promise.resolve();
  }

  const startedWaitingAt = Date.now();
  const wasStoppedSinceWaitStart = (): boolean =>
    cache
      .findAll({ exact: true, mutationKey: THREAD_STOP_MUTATION_KEY })
      .some(
        (mutation) =>
          mutation.state.variables === threadId &&
          mutation.state.submittedAt >= startedWaitingAt,
      );

  return new Promise<void>((resolve, reject) => {
    let stopListening = () => {};
    const evaluate = (): void => {
      if (wasStoppedSinceWaitStart()) {
        stopListening();
        reject(new Error("Stopped before it was sent."));
        return;
      }
      if (watched.some((mutation) => mutation.state.status === "pending")) {
        return;
      }
      stopListening();
      if (didModelOrProviderSwitchFail(watched)) {
        reject(
          new Error("The model switch failed, so this message wasn't sent."),
        );
      } else {
        resolve();
      }
    };
    stopListening = cache.subscribe(evaluate);
    evaluate();
  });
}

/** A Local picker or a same-session shortcut saves through the queue that follow-up sends already wait for. */
export function useSaveThreadModel(
  threadId: string,
  onSaved: (model: string) => void,
) {
  const { isPending, mutateAsync, variables } = useUpdateThread({
    errorMessage: "Failed to save the thread model.",
    threadId,
  });
  const activeThreadRef = useCommittedRef(threadId);
  const save = useCallback(
    async (model: string, shortcutProvider?: string) => {
      const payload: ThreadUpdateInput = shortcutProvider
        ? {
            id: threadId,
            idleSessionOnly: true,
            model,
            providerId: shortcutProvider,
          }
        : { id: threadId, model };
      await mutateAsync(payload, {
        onSuccess: () => {
          if (activeThreadRef.current === threadId) {
            onSaved(model);
          }
        },
      });
    },
    [activeThreadRef, mutateAsync, onSaved, threadId],
  );
  return {
    pendingModel:
      isPending && variables.id === threadId ? variables.model : null,
    save,
  };
}

export function useUpdateThread(options?: ThreadUpdateHookOptions) {
  const threadId = options?.threadId;
  const isReasoning = options?.reasoning === true;

  return useScopedMutation<
    ThreadResponse,
    ThreadUpdateInput,
    ThreadListMutationTransaction | undefined
  >({
    meta: {
      errorMessage: options?.errorMessage ?? "Failed to update thread.",
      ...(options?.lifecycleOperation
        ? { lifecycleOperation: options.lifecycleOperation }
        : {}),
    },
    mutationFn: ({ id, ...fields }) =>
      sdk.threads.update({ threadId: id, ...fields }),
    mutationKey:
      isReasoning && threadId
        ? threadReasoningSaveKey(threadId)
        : buildThreadUpdateMutationKey(threadId),
    onError: (_error, variables, transaction, queryClient) => {
      rollbackThreadListMutationTransaction({
        queryClient,
        threadId: variables.id,
        transaction,
      });
    },
    onMutate: ({ id, parentThreadId, sectionId, title }, queryClient) => {
      if (
        title === undefined &&
        sectionId === undefined &&
        parentThreadId === undefined
      ) {
        return undefined;
      }
      return beginThreadMetadataTransaction({
        parentThreadId,
        queryClient,
        sectionId,
        threadId: id,
        title,
      });
    },
    onSuccess: (thread, request, _context, queryClient) =>
      isReasoning
        ? applyThreadReasoningResult({ queryClient, request, thread })
        : applyThreadUpdateResult({
            executionOptionsChanged:
              "model" in request ||
              "reasoningLevel" in request ||
              "serviceTier" in request,
            queryClient,
            thread,
          }),
    ...(threadId ? { scope: { id: `thread-update:${threadId}` } } : {}),
  });
}

/** Fast belongs to the thread, like effort: a pick shows at once, and sends wait until it is saved. */
export function useThreadSpeed(threadId: string, saved: ServiceTier | undefined) {
  const { isPending, mutate, variables } = useUpdateThread({
    errorMessage: "Failed to save the thread's speed.",
    threadId,
  });
  const pick = useCallback(
    (serviceTier: ServiceTier = "default") => mutate({ id: threadId, serviceTier }),
    [mutate, threadId],
  );
  const picking = isPending && variables.id === threadId;
  return [picking ? variables.serviceTier : saved, pick] as const;
}

export function useMoveThreadToSection() {
  const { mutate: updateThread } = useUpdateThread();
  const { mutate: unpinThread } = useUnpinThread();
  const { mutate: unpinAndMoveThread } = useUnpinAndMoveThread();

  return useCallback(
    ({ sectionId, thread }: MoveToSectionInput) => {
      if (thread.pinnedAt === null) {
        if (thread.sectionId !== sectionId) {
          updateThread({ id: thread.id, sectionId });
        }
        return;
      }
      if (thread.sectionId === sectionId) {
        unpinThread({ id: thread.id });
      } else {
        unpinAndMoveThread({ id: thread.id, sectionId });
      }
    },
    [unpinAndMoveThread, unpinThread, updateThread],
  );
}

function useThreadReadStateMutation(
  mode: "read" | "unread",
  mutationFn: (input: ReadStateInput) => Promise<ThreadResponse>,
) {
  return useScopedMutation<
    ThreadResponse,
    ReadStateInput,
    ThreadReadStateTransaction
  >({
    meta: {
      errorMessage:
        mode === "read"
          ? "Failed to mark thread read."
          : "Failed to mark thread unread.",
      showErrorToast: false,
    },
    mutationFn: (input) => mutationFn(input),
    onError: (_error, input, transaction, queryClient) => {
      rollbackThreadReadStateTransaction({
        queryClient,
        threadId: input.threadId,
        transaction,
      });
    },
    onMutate: (input, queryClient) =>
      beginThreadReadStateTransaction({
        lastReadAt: mode === "read" ? Date.now() : null,
        queryClient,
        threadId: input.threadId,
      }),
    onSuccess: (thread, _input, _context, queryClient) => {
      applyThreadReadStateResult({ queryClient, thread });
    },
  });
}

export function useMarkThreadRead() {
  return useThreadReadStateMutation("read", (input) =>
    sdk.threads.markRead(input),
  );
}

export function useMarkThreadUnread() {
  return useThreadReadStateMutation("unread", (input) =>
    sdk.threads.markUnread(input),
  );
}
