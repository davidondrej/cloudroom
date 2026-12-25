import type { QueryClient } from "@tanstack/react-query";
import { applyNeighborReorder } from "@cloudroom/client-core";
import type { ThreadListEntry, ThreadWithRuntime } from "@cloudroom/domain";
import type {
  PinThreadRequest,
  ReorderPinnedThreadRequest,
  SidebarBootstrapResponse,
} from "@cloudroom/server-contract";
import {
  sidebarNavigationQueryKey,
  threadQueryKey,
  threadsQueryKey,
} from "../queries/query-keys";
import {
  applyToCachedSidebarNavigationThreads,
  applyToCachedThreadListsAndSidebarNavigation,
  getCachedSidebarNavigationThreads,
  listSidebarMentionableThreads,
  mapSidebarNavigationThreads,
} from "./query-cache";
import {
  cancelSidebarNavigationSafely,
  runFencedThreadFieldTransaction,
  type ThreadListMutationTransaction,
} from "./thread-field-transaction";
import {
  applyToCachedThreadLists,
  getCachedThreadLists,
  mapThreadListPages,
} from "./thread-list-cache-data";
import {
  diffPinSortKeys,
  revertPinSortKeysInRows,
  type ListPinOrderDelta,
  type PinSortKeyDelta,
} from "./thread-optimistic-rollback";

export interface PinnedThreadOrderTransaction {
  listPinDeltas: readonly ListPinOrderDelta[];
  sidebarPinDeltas: readonly PinSortKeyDelta[];
}

function estimateOptimisticPinSortKey(
  queryClient: QueryClient,
  position: PinThreadRequest["position"],
): string | null {
  if (!position) {
    return null;
  }
  if (position.previousThreadId === null) {
    return "";
  }
  const predecessor = getCachedSidebarNavigationThreads(queryClient).find(
    (row) => row.id === position.previousThreadId,
  );
  return predecessor?.pinSortKey == null
    ? null
    : `${predecessor.pinSortKey}\u0001`;
}

function applyPinnedOrderToRows(
  rows: ThreadListEntry[],
  request: ReorderPinnedThreadRequest & { id: string },
): ThreadListEntry[] {
  const pinnedRows = rows.filter(
    (row) => row.pinnedAt !== null && row.pinSortKey !== null,
  );
  const reordered = applyNeighborReorder({
    items: pinnedRows,
    request: {
      itemId: request.id,
      nextItemId: request.nextThreadId,
      previousItemId: request.previousThreadId,
    },
  });
  const nextKeys = new Map<string, string | null>();
  for (let idx = 0; idx < reordered.length; idx += 1) {
    const entry = reordered[idx]!;
    nextKeys.set(entry.id, pinnedRows[idx]?.pinSortKey ?? entry.pinSortKey);
  }
  let changed = false;
  const next = rows.map((row) => {
    const key = nextKeys.get(row.id);
    if (key === undefined || Object.is(row.pinSortKey, key)) {
      return row;
    }
    changed = true;
    return { ...row, pinSortKey: key };
  });
  return changed ? next : rows;
}

export function beginPinThreadTransaction({
  detachFromParentId,
  pinnedAt,
  position,
  queryClient,
  threadId,
}: PinThreadRequest & {
  pinnedAt: number;
  queryClient: QueryClient;
  threadId: string;
}): Promise<ThreadListMutationTransaction> {
  const pinSortKey = estimateOptimisticPinSortKey(queryClient, position);
  const patch = detachFromParentId
    ? { pinnedAt, parentThreadId: null }
    : { pinnedAt };
  return runFencedThreadFieldTransaction({
    buildDetailPatch: () => patch,
    buildListPatch: () => ({ ...patch, pinSortKey }),
    queryClient,
    threadId,
  });
}

export function beginUnpinThreadTransaction({
  queryClient,
  threadId,
}: {
  queryClient: QueryClient;
  threadId: string;
}): Promise<ThreadListMutationTransaction> {
  return runFencedThreadFieldTransaction({
    buildDetailPatch: () => ({ pinnedAt: null }),
    buildListPatch: () => ({ pinSortKey: null, pinnedAt: null }),
    queryClient,
    threadId,
  });
}

export function beginUnpinAndMoveThreadTransaction({
  queryClient,
  sectionId,
  threadId,
}: {
  queryClient: QueryClient;
  sectionId: string | null;
  threadId: string;
}): Promise<ThreadListMutationTransaction> {
  return runFencedThreadFieldTransaction({
    buildDetailPatch: () => ({ pinnedAt: null, sectionId }),
    buildListPatch: () => ({ pinSortKey: null, pinnedAt: null, sectionId }),
    queryClient,
    threadId,
  });
}

export function applyThreadPinStateResult({
  pinSortKey,
  queryClient,
  thread,
}: {
  pinSortKey: string | null;
  queryClient: QueryClient;
  thread: ThreadWithRuntime;
}): void {
  queryClient.setQueryData<ThreadWithRuntime>(
    threadQueryKey(thread.id),
    thread,
  );
  applyToCachedThreadListsAndSidebarNavigation(queryClient, (rows) =>
    rows.map((row) =>
      row.id === thread.id ? { ...row, ...thread, pinSortKey } : row,
    ),
  );
}

export async function beginReorderPinnedThreadTransaction({
  queryClient,
  request,
}: {
  queryClient: QueryClient;
  request: ReorderPinnedThreadRequest & { id: string };
}): Promise<PinnedThreadOrderTransaction> {
  await queryClient.cancelQueries({ queryKey: threadsQueryKey() });
  await cancelSidebarNavigationSafely(queryClient);

  const listPinDeltas: ListPinOrderDelta[] = [];
  for (const { data, queryKey } of getCachedThreadLists(queryClient, {
    queryKey: threadsQueryKey(),
  })) {
    const changes: PinSortKeyDelta[] = [];
    const updated = mapThreadListPages(data, (rows) => {
      const next = applyPinnedOrderToRows(rows, request);
      if (next !== rows) {
        changes.push(...diffPinSortKeys(rows, next));
      }
      return next;
    });
    if (updated !== data) {
      queryClient.setQueryData(queryKey, updated);
      listPinDeltas.push({ changes, queryKey });
    }
  }

  const sidebarPinDeltas: PinSortKeyDelta[] = [];
  const sidebarKey = sidebarNavigationQueryKey();
  const existingNav =
    queryClient.getQueryData<SidebarBootstrapResponse>(sidebarKey);
  if (existingNav) {
    const before = listSidebarMentionableThreads(existingNav);
    const updatedNav = mapSidebarNavigationThreads(existingNav, (rows) =>
      applyPinnedOrderToRows(rows, request),
    );
    if (updatedNav !== existingNav) {
      const after = listSidebarMentionableThreads(updatedNav);
      sidebarPinDeltas.push(...diffPinSortKeys(before, after));
      queryClient.setQueryData<SidebarBootstrapResponse>(
        sidebarKey,
        updatedNav,
      );
    }
  }

  return { listPinDeltas, sidebarPinDeltas };
}

export function rollbackReorderPinnedThreadTransaction({
  queryClient,
  transaction,
}: {
  queryClient: QueryClient;
  transaction: PinnedThreadOrderTransaction | undefined;
}): void {
  if (!transaction) {
    return;
  }
  for (const listDelta of transaction.listPinDeltas) {
    applyToCachedThreadLists(queryClient, {
      exact: true,
      mapper: (rows) => revertPinSortKeysInRows(rows, listDelta.changes),
      queryKey: listDelta.queryKey,
    });
  }
  if (transaction.sidebarPinDeltas.length > 0) {
    applyToCachedSidebarNavigationThreads({
      mapper: (rows) =>
        revertPinSortKeysInRows(rows, transaction.sidebarPinDeltas),
      queryClient,
    });
  }
}

export function applyReorderPinnedThreadResult({
  orderedRoots,
  queryClient,
}: {
  orderedRoots: readonly ThreadListEntry[];
  queryClient: QueryClient;
}): void {
  const byId = new Map(orderedRoots.map((row) => [row.id, row]));
  applyToCachedThreadListsAndSidebarNavigation(queryClient, (rows) =>
    rows.map((row) => byId.get(row.id) ?? row),
  );
}
