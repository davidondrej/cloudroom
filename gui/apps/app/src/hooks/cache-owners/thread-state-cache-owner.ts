import type { QueryClient } from "@tanstack/react-query";
import type {
  ResolvedThreadExecutionOptions,
  ThreadWithRuntime,
} from "@cloudroom/domain";
import type { UpdateThreadRequest } from "@cloudroom/server-contract";
import {
  threadDefaultExecutionOptionsQueryKey,
  threadQueryKey,
} from "../queries/query-keys";
import { invalidateThreadListQueries } from "./mutation-cache-effects";
import {
  applyToCachedThreadListsAndSidebarNavigation,
  getCachedSidebarNavigationThreads,
  getCachedThreadListPlaceholder,
} from "./query-cache";
import {
  rollbackThreadListMutationTransaction,
  runFencedThreadFieldTransaction,
  type ThreadListMutationTransaction,
} from "./thread-field-transaction";

export {
  rollbackThreadListMutationTransaction,
  type ThreadListMutationTransaction,
} from "./thread-field-transaction";
export {
  beginArchiveThreadAndChildrenTransaction,
  beginDeleteThreadTransaction,
  beginUnarchiveThreadTransaction,
  rollbackArchiveThreadsTransaction,
  rollbackDeleteThreadTransaction,
  rollbackUnarchiveThreadTransaction,
  settleArchiveThreadsTransaction,
  settleDeleteThreadTransaction,
  settleThreadListMembershipMutation,
  type ArchiveThreadsTransaction,
  type DeleteThreadTransaction,
} from "./thread-lifecycle-cache-owner";
export {
  applyReorderPinnedThreadResult,
  applyThreadPinStateResult,
  beginPinThreadTransaction,
  beginReorderPinnedThreadTransaction,
  beginUnpinAndMoveThreadTransaction,
  beginUnpinThreadTransaction,
  rollbackReorderPinnedThreadTransaction,
  type PinThreadPosition,
  type PinnedThreadOrderTransaction,
} from "./thread-pin-cache-owner";

export interface ThreadReadStateTransaction extends ThreadListMutationTransaction {
  lastReadAt: number | null;
}

function resolveOptimisticReadTimestamp(
  thread: Pick<ThreadWithRuntime, "latestAttentionAt">,
  requested: number | null,
): number | null {
  return requested === null
    ? null
    : Math.max(requested, thread.latestAttentionAt);
}

function lookupCachedParentSummary(
  queryClient: QueryClient,
  threadId: string,
): Pick<ThreadWithRuntime, "parentThreadId" | "sectionId"> | undefined {
  return (
    queryClient.getQueryData<ThreadWithRuntime>(threadQueryKey(threadId)) ??
    getCachedSidebarNavigationThreads(queryClient).find(
      (entry) => entry.id === threadId,
    ) ??
    getCachedThreadListPlaceholder(queryClient, threadId)
  );
}

export async function applyThreadUpdateResult({
  executionOptionsChanged = false,
  queryClient,
  thread,
}: {
  executionOptionsChanged?: boolean;
  queryClient: QueryClient;
  thread: ThreadWithRuntime;
}): Promise<void> {
  queryClient.setQueryData<ThreadWithRuntime>(
    threadQueryKey(thread.id),
    thread,
  );
  invalidateThreadListQueries({ queryClient });
  if (executionOptionsChanged) {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: threadDefaultExecutionOptionsQueryKey(thread.id),
      }),
      queryClient.invalidateQueries({
        queryKey: ["cloudroom-thread", thread.id],
      }),
    ]);
  }
}

export function applyThreadReasoningResult({
  queryClient,
  request,
  thread,
}: {
  queryClient: QueryClient;
  request: Pick<UpdateThreadRequest, "model" | "reasoningLevel">;
  thread: ThreadWithRuntime;
}): void {
  queryClient.setQueryData<ThreadWithRuntime>(
    threadQueryKey(thread.id),
    thread,
  );
  queryClient.setQueryData<ResolvedThreadExecutionOptions | null>(
    threadDefaultExecutionOptionsQueryKey(thread.id),
    (existing) =>
      existing
        ? {
            ...existing,
            ...(request.model ? { model: request.model } : {}),
            ...(request.reasoningLevel
              ? { reasoningLevel: request.reasoningLevel }
              : {}),
          }
        : existing,
  );
}

export async function beginThreadReadStateTransaction({
  lastReadAt,
  queryClient,
  threadId,
}: {
  lastReadAt: number | null;
  queryClient: QueryClient;
  threadId: string;
}): Promise<ThreadReadStateTransaction> {
  const tx = await runFencedThreadFieldTransaction({
    buildDetailPatch: (thread) => ({
      lastReadAt: resolveOptimisticReadTimestamp(thread, lastReadAt),
    }),
    buildListPatch: (row) => ({
      lastReadAt: resolveOptimisticReadTimestamp(row, lastReadAt),
    }),
    queryClient,
    threadId,
  });
  return { ...tx, lastReadAt };
}

export function rollbackThreadReadStateTransaction({
  queryClient,
  threadId,
  transaction,
}: {
  queryClient: QueryClient;
  threadId: string;
  transaction: ThreadReadStateTransaction | undefined;
}): void {
  rollbackThreadListMutationTransaction({ queryClient, threadId, transaction });
}

export function beginThreadMetadataTransaction({
  parentThreadId,
  queryClient,
  sectionId,
  threadId,
  title,
}: {
  parentThreadId?: string | null;
  queryClient: QueryClient;
  sectionId?: string | null;
  threadId: string;
  title?: string | null;
}): Promise<ThreadListMutationTransaction> {
  let nextParentId = parentThreadId;
  let nextSectionId = sectionId;

  if (nextParentId === null && nextSectionId === undefined) {
    const current = lookupCachedParentSummary(queryClient, threadId);
    if (current?.parentThreadId) {
      const parent = lookupCachedParentSummary(
        queryClient,
        current.parentThreadId,
      );
      if (parent) {
        nextSectionId = parent.sectionId;
      } else {
        nextParentId = undefined;
      }
    }
  }

  const patch: Partial<ThreadWithRuntime> = {
    ...(title !== undefined ? { title } : {}),
    ...(nextSectionId !== undefined ? { sectionId: nextSectionId } : {}),
    ...(nextParentId !== undefined ? { parentThreadId: nextParentId } : {}),
  };

  return runFencedThreadFieldTransaction({
    buildDetailPatch: () => patch,
    buildListPatch: () => patch,
    queryClient,
    threadId,
  });
}

export function applyThreadReadStateResult({
  queryClient,
  thread,
}: {
  queryClient: QueryClient;
  thread: ThreadWithRuntime;
}): void {
  queryClient.setQueryData<ThreadWithRuntime>(
    threadQueryKey(thread.id),
    thread,
  );
  applyToCachedThreadListsAndSidebarNavigation(queryClient, (rows) =>
    rows.map((row) => (row.id === thread.id ? { ...row, ...thread } : row)),
  );
}
