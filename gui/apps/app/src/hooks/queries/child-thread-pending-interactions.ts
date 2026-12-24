import { useMemo } from "react";
import { useQueries } from "@tanstack/react-query";
import type { PendingInteraction } from "@cloudroom/domain";
import { sdk } from "@/lib/net/sdk";
import { threadPendingInteractionsQueryKey } from "./query-keys";
import { REALTIME_OWNED_NO_FOCUS_QUERY_POLICY } from "./query-policies";
import { getLatestPendingInteraction } from "./thread-queries";

export interface ChildThreadPendingAttentionSource {
  hasPendingInteraction: boolean;
  href: string;
  id: string;
  title: string;
}

export interface ChildThreadPendingAttention {
  childThreadId: string;
  childTitle: string;
  href: string;
  interaction: PendingInteraction;
}

export const EMPTY_CHILD_THREAD_PENDING_ATTENTION: readonly ChildThreadPendingAttention[] =
  Object.freeze([]);

const NO_INTERACTION_RESULTS: readonly (
  | readonly PendingInteraction[]
  | undefined
)[] = Object.freeze([]);

export function collectChildThreadPendingAttention(
  children: readonly ChildThreadPendingAttentionSource[],
  interactionsByThreadId: ReadonlyMap<
    string,
    readonly PendingInteraction[] | undefined
  >,
): readonly ChildThreadPendingAttention[] {
  const entries = children.reduce<ChildThreadPendingAttention[]>(
    (acc, child) => {
      if (!child.hasPendingInteraction) {
        return acc;
      }
      const latest = getLatestPendingInteraction(
        interactionsByThreadId.get(child.id),
      );
      if (latest) {
        acc.push({
          childThreadId: child.id,
          childTitle: child.title,
          href: child.href,
          interaction: latest,
        });
      }
      return acc;
    },
    [],
  );
  return entries.length === 0 ? EMPTY_CHILD_THREAD_PENDING_ATTENTION : entries;
}

export function useChildThreadPendingAttention(
  children: readonly ChildThreadPendingAttentionSource[],
  options?: { enabled?: boolean },
): readonly ChildThreadPendingAttention[] {
  const active = options?.enabled ?? true;
  const flaggedChildren = useMemo(
    () => children.filter((child) => child.hasPendingInteraction),
    [children],
  );

  const interactionSlices = useQueries({
    combine: (results) =>
      results.length === 0
        ? NO_INTERACTION_RESULTS
        : results.map((result) => result.data),
    queries: flaggedChildren.map(({ id }) => ({
      ...REALTIME_OWNED_NO_FOCUS_QUERY_POLICY,
      enabled: active,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        sdk.threads.interactions.list({ signal, threadId: id }),
      queryKey: threadPendingInteractionsQueryKey(id),
      refetchOnMount: true as const,
    })),
  });

  return useMemo(() => {
    if (flaggedChildren.length === 0) {
      return EMPTY_CHILD_THREAD_PENDING_ATTENTION;
    }
    const index = new Map<string, readonly PendingInteraction[] | undefined>();
    flaggedChildren.forEach((child, position) => {
      index.set(child.id, interactionSlices[position]);
    });
    return collectChildThreadPendingAttention(children, index);
  }, [children, flaggedChildren, interactionSlices]);
}
