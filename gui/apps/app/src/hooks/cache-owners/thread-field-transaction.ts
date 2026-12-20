import type { QueryClient } from "@tanstack/react-query";
import type { ThreadListEntry, ThreadWithRuntime } from "@cloudroom/domain";
import type { SidebarBootstrapResponse } from "@cloudroom/server-contract";
import {
  sidebarNavigationQueryKey,
  threadQueryKey,
  threadsQueryKey,
} from "../queries/query-keys";
import { mapSidebarNavigationThreads } from "./query-cache";
import {
  getCachedThreadLists,
  mapThreadListPages,
} from "./thread-list-cache-data";
import {
  buildFieldDeltas,
  reinsertRemovedListAnchors,
  reinsertRemovedSidebarAnchors,
  restoreDetailFieldDelta,
  restoreListFieldDeltas,
  restoreSidebarFieldDelta,
  type DetailFieldDelta,
  type RemovedListRowAnchor,
  type RemovedSidebarRowAnchor,
  type SidebarFieldDelta,
  type ThreadListFieldDelta,
} from "./thread-optimistic-rollback";

export interface ThreadListMutationTransaction {
  detailDelta: DetailFieldDelta | null;
  listDeltas: readonly ThreadListFieldDelta[];
  removedListAnchors: readonly RemovedListRowAnchor[];
  removedSidebarAnchors: readonly RemovedSidebarRowAnchor[];
  sidebarDelta: SidebarFieldDelta | null;
}

const trackedInitialSidebarFetches = new WeakSet<Promise<unknown>>();

/**
 * Avoids cancelling an initial empty sidebar bootstrap fetch (#1347);
 * schedules one invalidation once that first fetch settles instead.
 */
export function cancelSidebarNavigationSafely(
  queryClient: QueryClient,
): Promise<void> {
  const key = sidebarNavigationQueryKey();
  const cached = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey: key });
  const pendingInitial =
    cached !== undefined &&
    cached.state.data === undefined &&
    cached.state.fetchStatus !== "idle"
      ? cached.promise
      : undefined;

  if (!pendingInitial) {
    return queryClient.cancelQueries({ queryKey: key });
  }
  if (!trackedInitialSidebarFetches.has(pendingInitial)) {
    trackedInitialSidebarFetches.add(pendingInitial);
    void pendingInitial.then(
      () => queryClient.invalidateQueries({ queryKey: key }),
      () => undefined,
    );
  }
  return Promise.resolve();
}

export async function runFencedThreadFieldTransaction(args: {
  buildDetailPatch: (thread: ThreadWithRuntime) => Partial<ThreadWithRuntime>;
  buildListPatch: (row: ThreadListEntry) => Partial<ThreadListEntry>;
  queryClient: QueryClient;
  threadId: string;
}): Promise<ThreadListMutationTransaction> {
  const { buildDetailPatch, buildListPatch, queryClient, threadId } = args;
  await queryClient.cancelQueries({ queryKey: threadQueryKey(threadId) });
  await queryClient.cancelQueries({ queryKey: threadsQueryKey() });
  await cancelSidebarNavigationSafely(queryClient);

  const detailKey = threadQueryKey(threadId);
  const existingDetail = queryClient.getQueryData<ThreadWithRuntime>(detailKey);
  let detailDelta: DetailFieldDelta | null = null;
  if (existingDetail) {
    const patch = buildDetailPatch(existingDetail);
    const deltas = buildFieldDeltas(existingDetail, patch);
    if (deltas.length > 0) {
      queryClient.setQueryData<ThreadWithRuntime>(detailKey, {
        ...existingDetail,
        ...patch,
      });
      detailDelta = {
        deltas,
        threadId,
      };
    }
  }

  const listDeltas: ThreadListFieldDelta[] = [];
  for (const { data, queryKey } of getCachedThreadLists(queryClient, {
    queryKey: threadsQueryKey(),
  })) {
    let capturedForQuery = false;
    const updated = mapThreadListPages(data, (rows) => {
      let changed = false;
      const nextRows = rows.map((row) => {
        if (row.id !== threadId) {
          return row;
        }
        const patch = buildListPatch(row);
        const deltas = buildFieldDeltas(row, patch);
        if (deltas.length === 0) {
          return row;
        }
        if (!capturedForQuery) {
          capturedForQuery = true;
          listDeltas.push({ deltas, queryKey, threadId });
        }
        changed = true;
        return { ...row, ...patch };
      });
      return changed ? nextRows : rows;
    });
    if (updated !== data) {
      queryClient.setQueryData(queryKey, updated);
    }
  }

  let sidebarDelta: SidebarFieldDelta | null = null;
  const sidebarKey = sidebarNavigationQueryKey();
  const existingNav =
    queryClient.getQueryData<SidebarBootstrapResponse>(sidebarKey);
  if (existingNav) {
    const updatedNav = mapSidebarNavigationThreads(existingNav, (rows) => {
      let changed = false;
      const nextRows = rows.map((row) => {
        if (row.id !== threadId) {
          return row;
        }
        const patch = buildListPatch(row);
        const deltas = buildFieldDeltas(row, patch);
        if (deltas.length === 0) {
          return row;
        }
        sidebarDelta ??= { deltas, threadId };
        changed = true;
        return { ...row, ...patch };
      });
      return changed ? nextRows : rows;
    });
    if (updatedNav !== existingNav) {
      queryClient.setQueryData<SidebarBootstrapResponse>(
        sidebarKey,
        updatedNav,
      );
    }
  }

  return {
    detailDelta,
    listDeltas,
    removedListAnchors: [],
    removedSidebarAnchors: [],
    sidebarDelta,
  };
}

export function rollbackThreadListMutationTransaction({
  queryClient,
  transaction,
}: {
  queryClient: QueryClient;
  threadId: string;
  transaction: ThreadListMutationTransaction | undefined;
}): void {
  if (!transaction) {
    return;
  }
  restoreDetailFieldDelta(queryClient, transaction.detailDelta);
  restoreListFieldDeltas(queryClient, transaction.listDeltas);
  restoreSidebarFieldDelta(queryClient, transaction.sidebarDelta);
  if (transaction.removedListAnchors.length > 0) {
    reinsertRemovedListAnchors(queryClient, transaction.removedListAnchors);
  }
  if (transaction.removedSidebarAnchors.length > 0) {
    reinsertRemovedSidebarAnchors(
      queryClient,
      transaction.removedSidebarAnchors,
    );
  }
}
