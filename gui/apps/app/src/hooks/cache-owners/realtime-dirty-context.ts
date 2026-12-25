import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type {
  ThreadEventType,
  ThreadStatusChangeMetadata,
  ThreadWithRuntime,
} from "@cloudroom/domain";
import { updateCachedThreadListStatusStates } from "./query-cache";
import {
  isThrottledListQueryKey,
  type RealtimeRefetchCoordinator,
} from "./realtime-refetch-coordinator";
import {
  getCachedThreadLists,
  iterateThreadListCacheEntries,
} from "./thread-list-cache-data";
import {
  allThreadQueryKeyPrefix,
  threadsQueryKey,
} from "../queries/query-keys";

export type ThreadChangeFlushPriority = "debounced" | "immediate";

export interface RealtimeDirtyContext {
  coordinator: RealtimeRefetchCoordinator;
  queryClient: QueryClient;
}

export interface ThreadRealtimeDirtyContext extends RealtimeDirtyContext {
  archived: boolean | undefined;
  backgroundActivityChanged: boolean | undefined;
  eventTypes: readonly ThreadEventType[] | undefined;
  flushOnce: (key: string) => boolean;
  hasPendingInteraction: boolean | undefined;
  projectId: string | undefined;
  statusChange: ThreadStatusChangeMetadata | undefined;
  threadId: string | undefined;
}

export interface EnvironmentRealtimeDirtyContext extends RealtimeDirtyContext {
  environmentId: string;
  getCachedThreadIdsForEnvironment: () => string[];
}

export interface ProjectRealtimeDirtyContext extends RealtimeDirtyContext {
  projectId: string | undefined;
}

export interface HostRealtimeDirtyContext extends RealtimeDirtyContext {
  hostId: string | undefined;
}

export type RealtimeDirtyHandler<Context extends RealtimeDirtyContext> = (
  context: Context,
) => readonly QueryKey[] | void;

export interface ExecuteRealtimeDirtyHandlersArgs<
  Context extends RealtimeDirtyContext,
> {
  context: Context;
  handlers: readonly RealtimeDirtyHandler<Context>[];
}

export function createFlushOncePredicate(): (key: string) => boolean {
  const claimed = new Set<string>();
  return (key) => {
    if (claimed.has(key)) {
      return false;
    }
    claimed.add(key);
    return true;
  };
}

export function executeRealtimeDirtyHandlers<
  Context extends RealtimeDirtyContext,
>({ context, handlers }: ExecuteRealtimeDirtyHandlersArgs<Context>): void {
  const { coordinator, queryClient } = context;
  for (const runHandler of handlers) {
    const keys = runHandler(context);
    if (!keys) {
      continue;
    }
    for (const queryKey of keys) {
      if (isThrottledListQueryKey(queryKey)) {
        coordinator.invalidateList(queryKey, false);
      } else {
        queryClient.invalidateQueries({ queryKey });
      }
    }
  }
}

export function applyBatchedThreadListStatusPatches(
  queryClient: QueryClient,
  statusPatches: ReadonlyMap<string, ThreadStatusChangeMetadata>,
  coordinator?: RealtimeRefetchCoordinator,
): void {
  if (statusPatches.size === 0) {
    return;
  }
  updateCachedThreadListStatusStates(queryClient, statusPatches);
  if (!coordinator) {
    return;
  }
  for (const [threadId, statusChange] of statusPatches) {
    coordinator.preserveInFlightListPatch(threadId, statusChange);
  }
}

export function collectCachedThreadIdsForEnvironment({
  environmentId,
  queryClient,
}: {
  environmentId: string;
  queryClient: QueryClient;
}): string[] {
  const matched = new Set<string>();
  const detailEntries = queryClient.getQueriesData<ThreadWithRuntime>({
    queryKey: allThreadQueryKeyPrefix(),
  });
  for (const [, thread] of detailEntries) {
    if (thread?.environmentId === environmentId) {
      matched.add(thread.id);
    }
  }
  const listCaches = getCachedThreadLists(queryClient, {
    queryKey: threadsQueryKey(),
  });
  for (const { data } of listCaches) {
    for (const thread of iterateThreadListCacheEntries(data)) {
      if (thread.environmentId === environmentId) {
        matched.add(thread.id);
      }
    }
  }
  return Array.from(matched);
}
