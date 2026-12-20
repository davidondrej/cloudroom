import type { QueryClient } from "@tanstack/react-query";
import { atom } from "jotai";
import { isThreadRunning } from "@cloudroom/client-core";
import type {
  Thread,
  ThreadListEntry,
  ThreadWithRuntime,
} from "@cloudroom/domain";
import { threadQueryKey, threadsQueryKey } from "../queries/query-keys";
import {
  applyToCachedSidebarNavigationThreads,
  getCachedSidebarNavigationThreads,
} from "./query-cache";
import {
  applyToCachedThreadLists,
  getCachedThreadLists,
  iterateThreadListCacheEntries,
} from "./thread-list-cache-data";

// Track pending archive operations by family so settling a child never un-hides it while its parent is still pending.
export const pendingArchiveFamiliesAtom = atom<readonly ReadonlySet<string>[]>(
  [],
);

export const pendingArchiveIdsAtom = atom((get) => {
  const ids = new Set<string>();
  for (const family of get(pendingArchiveFamiliesAtom)) {
    for (const id of family) ids.add(id);
  }
  return ids;
});

export interface ArchiveConfirmation {
  familyIds: ReadonlySet<string>;
  runningCount: number;
  thread: Thread;
}

// Keep threads awaiting archive confirmation suppressed from auto-waking on rollback.
export const archiveConfirmationsAtom = atom<readonly ArchiveConfirmation[]>(
  [],
);

export const archiveConfirmationIdsAtom = atom((get) => {
  const ids = new Set<string>();
  for (const item of get(archiveConfirmationsAtom)) {
    for (const id of item.familyIds) ids.add(id);
  }
  return ids;
});

export interface CachedThreadSnapshot {
  id: string;
  thread: ThreadWithRuntime | undefined;
}

/** Prefers the fresher row; breaks timestamp ties toward running state so warnings are never dropped. */
export function newestThread<
  T extends Pick<ThreadListEntry, "status" | "updatedAt">,
>(current: T, candidate?: T): T {
  if (!candidate) return current;
  const candidateWins =
    candidate.updatedAt > current.updatedAt ||
    (candidate.updatedAt === current.updatedAt && isThreadRunning(candidate));
  return candidateWins ? candidate : current;
}

function collectAllCachedListEntries(
  queryClient: QueryClient,
): ThreadListEntry[] {
  const entries: ThreadListEntry[] = [];
  for (const { data } of getCachedThreadLists(queryClient, {
    queryKey: threadsQueryKey(),
  })) {
    for (const entry of iterateThreadListCacheEntries(data)) {
      entries.push(entry);
    }
  }
  for (const entry of getCachedSidebarNavigationThreads(queryClient)) {
    entries.push(entry);
  }
  return entries;
}

export function getCachedLiveThreadIdsMatching({
  matchesThread,
  queryClient,
}: {
  matchesThread: (thread: ThreadListEntry) => boolean;
  queryClient: QueryClient;
}): string[] {
  const matched = new Set<string>();
  for (const entry of collectAllCachedListEntries(queryClient)) {
    if (entry.archivedAt === null && matchesThread(entry)) {
      matched.add(entry.id);
    }
  }
  return Array.from(matched);
}

export function getCachedArchiveTree(
  queryClient: QueryClient,
  rootThreadId: string,
): { descendants: ThreadListEntry[]; root: ThreadListEntry | undefined } {
  const latestById = new Map<string, ThreadListEntry>();
  for (const entry of collectAllCachedListEntries(queryClient)) {
    latestById.set(entry.id, newestThread(entry, latestById.get(entry.id)));
  }

  const childrenByParent = new Map<string, ThreadListEntry[]>();
  for (const entry of latestById.values()) {
    if (entry.archivedAt !== null || entry.parentThreadId === null) continue;
    const bucket = childrenByParent.get(entry.parentThreadId);
    if (bucket) bucket.push(entry);
    else childrenByParent.set(entry.parentThreadId, [entry]);
  }

  const descendants: ThreadListEntry[] = [];
  const seen = new Set<string>([rootThreadId]);
  const stack = [rootThreadId];
  while (stack.length > 0) {
    const currentId = stack.pop()!;
    const kids = childrenByParent.get(currentId);
    if (!kids) continue;
    for (const child of kids) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      descendants.push(child);
      stack.push(child.id);
    }
  }

  return { descendants, root: latestById.get(rootThreadId) };
}

export function getCachedThreadSnapshots({
  queryClient,
  threadIds,
}: {
  queryClient: QueryClient;
  threadIds: readonly string[];
}): CachedThreadSnapshot[] {
  return threadIds.map((id) => ({
    id,
    thread: queryClient.getQueryData<ThreadWithRuntime>(threadQueryKey(id)),
  }));
}

export function removeLiveThreadsFromCachedLists({
  matchesThread,
  queryClient,
}: {
  matchesThread: (thread: ThreadListEntry) => boolean;
  queryClient: QueryClient;
}): void {
  const prune = (rows: ThreadListEntry[]) => {
    const next = rows.filter(
      (entry) => entry.archivedAt !== null || !matchesThread(entry),
    );
    return next.length === rows.length ? rows : next;
  };
  applyToCachedThreadLists(queryClient, {
    mapper: prune,
    queryKey: threadsQueryKey(),
  });
  applyToCachedSidebarNavigationThreads({ mapper: prune, queryClient });
}

export function applyArchivedThreadIds({
  archivedAt = Date.now(),
  queryClient,
  threadIds,
}: {
  archivedAt?: number;
  queryClient: QueryClient;
  threadIds: readonly string[];
}): number {
  for (const id of threadIds) {
    queryClient.setQueryData<ThreadWithRuntime>(threadQueryKey(id), (thread) =>
      thread ? { ...thread, archivedAt } : thread,
    );
  }
  const idSet = new Set(threadIds);
  removeLiveThreadsFromCachedLists({
    matchesThread: (entry) => idSet.has(entry.id),
    queryClient,
  });
  return archivedAt;
}
