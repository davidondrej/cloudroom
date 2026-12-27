import type { QueryClient } from "@tanstack/react-query";
import type { ThreadWithRuntime } from "@cloudroom/domain";
import type { ThreadArchiveAllResponse } from "@cloudroom/server-contract";
import {
  sidebarNavigationQueryKey,
  threadQueryKey,
  threadSearchQueryKeyPrefix,
  threadsQueryKey,
} from "../queries/query-keys";
import { removeEnvironmentScopedQueries } from "./environment-cache-effects";
import {
  invalidateThreadDeleteQueries,
  invalidateThreadListMembershipQueries,
  removeThreadScopedQueries,
} from "./mutation-cache-effects";
import { applyToCachedThreadListsAndSidebarNavigation } from "./query-cache";
import {
  applyArchivedThreadIds,
  getCachedArchiveTree,
  getCachedLiveThreadIdsMatching,
} from "./thread-archive-cache";
import {
  cancelSidebarNavigationSafely,
  rollbackThreadListMutationTransaction,
  type ThreadListMutationTransaction,
} from "./thread-field-transaction";
import {
  buildFieldDeltas,
  captureRemovedListAnchors,
  captureRemovedSidebarAnchors,
  reinsertRemovedListAnchors,
  reinsertRemovedSidebarAnchors,
  restoreDetailFieldDelta,
  type DetailFieldDelta,
  type RemovedListRowAnchor,
  type RemovedSidebarRowAnchor,
} from "./thread-optimistic-rollback";

export interface ArchiveThreadsTransaction {
  archivedThreadIds: string[];
  detailDeltas: readonly DetailFieldDelta[];
  removedListAnchors: readonly RemovedListRowAnchor[];
  removedSidebarAnchors: readonly RemovedSidebarRowAnchor[];
}

export interface DeleteThreadTransaction {
  environmentId: string | null | undefined;
  previousThread: ThreadWithRuntime | undefined;
  removedListAnchors: readonly RemovedListRowAnchor[];
  removedSidebarAnchors: readonly RemovedSidebarRowAnchor[];
}

export function settleThreadListMembershipMutation({
  queryClient,
  threadId,
}: {
  queryClient: QueryClient;
  threadId: string;
}): void {
  invalidateThreadListMembershipQueries({ queryClient, threadId });
}

export async function beginUnarchiveThreadTransaction({
  queryClient,
  threadId,
}: {
  queryClient: QueryClient;
  threadId: string;
}): Promise<ThreadListMutationTransaction> {
  await queryClient.cancelQueries({ queryKey: threadQueryKey(threadId) });
  await queryClient.cancelQueries({ queryKey: threadsQueryKey() });
  await cancelSidebarNavigationSafely(queryClient);

  const detailKey = threadQueryKey(threadId);
  const existingDetail = queryClient.getQueryData<ThreadWithRuntime>(detailKey);
  let detailDelta: DetailFieldDelta | null = null;
  if (existingDetail) {
    const deltas = buildFieldDeltas(existingDetail, { archivedAt: null });
    queryClient.setQueryData<ThreadWithRuntime>(detailKey, {
      ...existingDetail,
      archivedAt: null,
    });
    detailDelta = {
      deltas,
      threadId,
    };
  }

  const targetIds = new Set([threadId]);
  const removedListAnchors = captureRemovedListAnchors(queryClient, targetIds);
  const removedSidebarAnchors = captureRemovedSidebarAnchors(
    queryClient,
    targetIds,
  );

  applyToCachedThreadListsAndSidebarNavigation(queryClient, (rows) => {
    const remaining = rows.filter((row) => row.id !== threadId);
    return remaining.length === rows.length ? rows : remaining;
  });

  return {
    detailDelta,
    listDeltas: [],
    removedListAnchors,
    removedSidebarAnchors,
    sidebarDelta: null,
  };
}

export function rollbackUnarchiveThreadTransaction({
  queryClient,
  threadId,
  transaction,
}: {
  queryClient: QueryClient;
  threadId: string;
  transaction: ThreadListMutationTransaction | undefined;
}): void {
  rollbackThreadListMutationTransaction({ queryClient, threadId, transaction });
}

export async function beginArchiveThreadAndChildrenTransaction({
  includeLive = true,
  queryClient,
  threadId,
}: {
  includeLive?: boolean;
  queryClient: QueryClient;
  threadId: string;
}): Promise<ArchiveThreadsTransaction> {
  await queryClient.cancelQueries({ queryKey: threadsQueryKey() });
  await cancelSidebarNavigationSafely(queryClient);

  const familyIds = new Set<string>([threadId]);
  if (includeLive) {
    for (const child of getCachedArchiveTree(queryClient, threadId)
      .descendants) {
      familyIds.add(child.id);
    }
  }
  const archivedThreadIds = getCachedLiveThreadIdsMatching({
    matchesThread: (row) => familyIds.has(row.id),
    queryClient,
  });

  await Promise.all(
    archivedThreadIds.map((id) =>
      queryClient.cancelQueries({ queryKey: threadQueryKey(id) }),
    ),
  );

  const targetIds = new Set(archivedThreadIds);
  const removedListAnchors = captureRemovedListAnchors(queryClient, targetIds, {
    liveOnly: true,
  });
  const removedSidebarAnchors = captureRemovedSidebarAnchors(
    queryClient,
    targetIds,
    { liveOnly: true },
  );

  const detailBefore = new Map<string, ThreadWithRuntime>();
  for (const id of archivedThreadIds) {
    const cached = queryClient.getQueryData<ThreadWithRuntime>(
      threadQueryKey(id),
    );
    if (cached) {
      detailBefore.set(id, cached);
    }
  }

  const archivedAt = applyArchivedThreadIds({
    queryClient,
    threadIds: archivedThreadIds,
  });

  const detailDeltas: DetailFieldDelta[] = [];
  for (const [id, before] of detailBefore) {
    detailDeltas.push({
      deltas: buildFieldDeltas(before, { archivedAt }),
      threadId: id,
    });
  }

  return {
    archivedThreadIds,
    detailDeltas,
    removedListAnchors,
    removedSidebarAnchors,
  };
}

export function rollbackArchiveThreadsTransaction({
  queryClient,
  transaction,
}: {
  queryClient: QueryClient;
  transaction: ArchiveThreadsTransaction | undefined;
}): void {
  if (!transaction) {
    return;
  }
  for (const delta of transaction.detailDeltas) {
    restoreDetailFieldDelta(queryClient, delta);
  }
  reinsertRemovedListAnchors(queryClient, transaction.removedListAnchors);
  reinsertRemovedSidebarAnchors(queryClient, transaction.removedSidebarAnchors);
}

export function settleArchiveThreadsTransaction({
  queryClient,
  response,
  transaction,
}: {
  queryClient: QueryClient;
  response: ThreadArchiveAllResponse | undefined;
  transaction: ArchiveThreadsTransaction | undefined;
}): void {
  void queryClient.invalidateQueries({ queryKey: threadsQueryKey() });
  void queryClient.invalidateQueries({ queryKey: sidebarNavigationQueryKey() });
  void queryClient.invalidateQueries({
    queryKey: threadSearchQueryKeyPrefix(),
  });
  for (const id of response?.archivedThreadIds ??
    transaction?.archivedThreadIds ??
    []) {
    void queryClient.invalidateQueries({ queryKey: threadQueryKey(id) });
  }
}

export async function beginDeleteThreadTransaction({
  queryClient,
  threadId,
}: {
  queryClient: QueryClient;
  threadId: string;
}): Promise<DeleteThreadTransaction> {
  await queryClient.cancelQueries({ queryKey: threadQueryKey(threadId) });
  await queryClient.cancelQueries({ queryKey: threadsQueryKey() });
  await cancelSidebarNavigationSafely(queryClient);

  const previousThread = queryClient.getQueryData<ThreadWithRuntime>(
    threadQueryKey(threadId),
  );
  const environmentId = previousThread?.environmentId;
  const targetIds = new Set([threadId]);
  const removedListAnchors = captureRemovedListAnchors(queryClient, targetIds);
  const removedSidebarAnchors = captureRemovedSidebarAnchors(
    queryClient,
    targetIds,
  );

  removeThreadScopedQueries({ queryClient, threadId });
  removeEnvironmentScopedQueries({ environmentId, queryClient });
  applyToCachedThreadListsAndSidebarNavigation(queryClient, (rows) => {
    const remaining = rows.filter((row) => row.id !== threadId);
    return remaining.length === rows.length ? rows : remaining;
  });

  return {
    environmentId,
    previousThread,
    removedListAnchors,
    removedSidebarAnchors,
  };
}

export function rollbackDeleteThreadTransaction({
  queryClient,
  threadId,
  transaction,
}: {
  queryClient: QueryClient;
  threadId: string;
  transaction: DeleteThreadTransaction | undefined;
}): void {
  if (!transaction) {
    return;
  }
  if (
    transaction.previousThread !== undefined &&
    queryClient.getQueryData(threadQueryKey(threadId)) === undefined
  ) {
    queryClient.setQueryData(
      threadQueryKey(threadId),
      transaction.previousThread,
    );
  }
  reinsertRemovedListAnchors(queryClient, transaction.removedListAnchors);
  reinsertRemovedSidebarAnchors(queryClient, transaction.removedSidebarAnchors);
}

export function settleDeleteThreadTransaction({
  queryClient,
  threadId,
  transaction,
}: {
  queryClient: QueryClient;
  threadId: string;
  transaction: DeleteThreadTransaction | undefined;
}): void {
  removeThreadScopedQueries({ queryClient, threadId });
  removeEnvironmentScopedQueries({
    environmentId: transaction?.environmentId,
    queryClient,
  });
  invalidateThreadDeleteQueries({ queryClient });
}
