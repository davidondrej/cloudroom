import { useEffect } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { SidebarBootstrapResponse } from "@cloudroom/server-contract";
import {
  sidebarNavigationQueryKey,
  threadTimelineQueryKeyPrefix,
} from "../queries/query-keys";

export const RECENT_THREAD_CACHE_LIMIT = 16;
export const RECENT_THREAD_CACHE_MAX_BYTES = 16 * 1024 * 1024;
// Only the Director warm-up uses this: its hidden keep-alive pane must stay instant to open.
export const RECENT_THREAD_GC_TIME = Infinity;

const recentThreadIdsByClient = new WeakMap<QueryClient, string[]>();
// Query data is replaced, never mutated, so unchanged timelines are not re-walked on every switch.
const timelineBytesByData = new WeakMap<object, number>();

function estimateValueBytes(value: unknown, budget: { remaining: number }): number {
  if (budget.remaining <= 0 || value === null || value === undefined) return 0;
  budget.remaining -= 1;
  switch (typeof value) {
    case "string":
      return value.length * 2 + 16;
    case "number":
    case "boolean":
      return 8;
    case "object": {
      let bytes = 32;
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length && budget.remaining > 0; i += 1) {
          bytes += estimateValueBytes(value[i], budget);
        }
        return bytes;
      }
      for (const [k, v] of Object.entries(value)) {
        if (budget.remaining <= 0) break;
        bytes += k.length * 2 + 16 + estimateValueBytes(v, budget);
      }
      return bytes;
    }
    default:
      return 0;
  }
}

function estimateThreadTimelineBytes(
  queryClient: QueryClient,
  threadId: string,
): number {
  const queries = queryClient.getQueriesData({
    queryKey: threadTimelineQueryKeyPrefix(threadId),
  });
  let total = 0;
  for (const [, data] of queries) {
    if (typeof data !== "object" || data === null) continue;
    let bytes = timelineBytesByData.get(data);
    if (bytes === undefined) {
      bytes = estimateValueBytes(data, { remaining: 25_000 });
      timelineBytesByData.set(data, bytes);
    }
    total += bytes;
  }
  return total;
}

function isProtectedWarmThread(
  queryClient: QueryClient,
  threadId: string,
): boolean {
  return (
    queryClient
      .getQueryData<SidebarBootstrapResponse>(sidebarNavigationQueryKey())
      ?.mentionableHiddenThreads?.some((thread) => thread.id === threadId) ??
    false
  );
}

function evictInactiveThread(queryClient: QueryClient, threadId: string): void {
  if (isProtectedWarmThread(queryClient, threadId)) return;
  queryClient.removeQueries({
    queryKey: threadTimelineQueryKeyPrefix(threadId),
    type: "inactive",
  });
}

export function rememberRecentThread(
  queryClient: QueryClient,
  threadId: string,
): void {
  let threadIds = recentThreadIdsByClient.get(queryClient);
  if (!threadIds) {
    threadIds = [];
    recentThreadIdsByClient.set(queryClient, threadIds);
  }
  const index = threadIds.indexOf(threadId);
  if (index !== -1) {
    threadIds.splice(index, 1);
  }
  threadIds.unshift(threadId);
  for (const evictedThreadId of threadIds.splice(RECENT_THREAD_CACHE_LIMIT)) {
    evictInactiveThread(queryClient, evictedThreadId);
  }

  let totalBytes = 0;
  for (let i = 0; i < threadIds.length; i += 1) {
    const id = threadIds[i]!;
    totalBytes += estimateThreadTimelineBytes(queryClient, id);
    if (i > 0 && totalBytes > RECENT_THREAD_CACHE_MAX_BYTES) {
      for (const evictedThreadId of threadIds.splice(i)) {
        evictInactiveThread(queryClient, evictedThreadId);
      }
      break;
    }
  }
}

export function useRememberRecentThread(
  threadId: string,
  enabled: boolean,
): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!enabled) {
      return;
    }
    rememberRecentThread(queryClient, threadId);
    return () => rememberRecentThread(queryClient, threadId);
  }, [enabled, queryClient, threadId]);
}
