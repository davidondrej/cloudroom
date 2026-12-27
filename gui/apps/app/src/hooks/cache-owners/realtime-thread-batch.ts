import { notifyManager, type QueryClient } from "@tanstack/react-query";
import type {
  ChangedMessage,
  ThreadChangeKind,
  ThreadChangeMetadata,
  ThreadEventType,
  ThreadStatusChangeMetadata,
} from "@cloudroom/domain";
import { threadSearchQueryKeyPrefix } from "../queries/query-keys";
import {
  applyBatchedThreadListStatusPatches,
  createFlushOncePredicate,
  executeRealtimeDirtyHandlers,
  REALTIME_THREAD_CHANGE_REGISTRY,
  REALTIME_THREAD_LIST_STATUS_PATCH_HANDLER,
} from "./realtime-cache-registry";
import type { RealtimeRefetchCoordinator } from "./realtime-refetch-coordinator";

export interface ThreadChangeBatch {
  globalKinds: Set<ThreadChangeKind>;
  kindsByThreadId: Map<string, Set<ThreadChangeKind>>;
  metadataByThreadId: Map<string, ThreadChangeMetadata>;
}

export function createThreadChangeBatch(): ThreadChangeBatch {
  return {
    globalKinds: new Set(),
    kindsByThreadId: new Map(),
    metadataByThreadId: new Map(),
  };
}

export function clearThreadChangeBatch(batch: ThreadChangeBatch): void {
  batch.globalKinds.clear();
  batch.kindsByThreadId.clear();
  batch.metadataByThreadId.clear();
}

export function isThreadChangeBatchEmpty(batch: ThreadChangeBatch): boolean {
  return batch.kindsByThreadId.size === 0 && batch.globalKinds.size === 0;
}

function mergeUniqueEventTypes(
  previous: readonly ThreadEventType[] | undefined,
  incoming: readonly ThreadEventType[] | undefined,
): readonly ThreadEventType[] | undefined {
  if (!previous) {
    return incoming;
  }
  if (!incoming) {
    return previous;
  }
  const union = new Set<ThreadEventType>(previous);
  for (const kind of incoming) {
    union.add(kind);
  }
  return Array.from(union);
}

export function mergeThreadMetadataSnapshot(
  previous: ThreadChangeMetadata | undefined,
  incoming: ThreadChangeMetadata,
  flags: { archivedChanged: boolean; statusChanged: boolean },
): ThreadChangeMetadata {
  const merged: ThreadChangeMetadata = {};

  const archived = flags.archivedChanged
    ? incoming.archived
    : (incoming.archived ?? previous?.archived);
  if (archived !== undefined) {
    merged.archived = archived;
  }

  const eventTypes = mergeUniqueEventTypes(
    previous?.eventTypes,
    incoming.eventTypes,
  );
  if (eventTypes) {
    merged.eventTypes = eventTypes;
  }

  const backgroundActivityChanged =
    incoming.backgroundActivityChanged ?? previous?.backgroundActivityChanged;
  if (backgroundActivityChanged !== undefined) {
    merged.backgroundActivityChanged = backgroundActivityChanged;
  }

  const hasPendingInteraction =
    incoming.hasPendingInteraction ?? previous?.hasPendingInteraction;
  if (hasPendingInteraction !== undefined) {
    merged.hasPendingInteraction = hasPendingInteraction;
  }

  const projectId = incoming.projectId ?? previous?.projectId;
  if (projectId !== undefined) {
    merged.projectId = projectId;
  }

  const statusChange = flags.statusChanged
    ? incoming.statusChange
    : (incoming.statusChange ?? previous?.statusChange);
  if (statusChange !== undefined) {
    merged.statusChange = statusChange;
  }

  return merged;
}

export function appendThreadKinds(
  batch: ThreadChangeBatch,
  threadId: string,
  changes: Iterable<ThreadChangeKind>,
): void {
  let bucket = batch.kindsByThreadId.get(threadId);
  if (!bucket) {
    bucket = new Set<ThreadChangeKind>();
    batch.kindsByThreadId.set(threadId, bucket);
  }
  for (const kind of changes) {
    bucket.add(kind);
  }
}

export function enqueueThreadMessage(
  batch: ThreadChangeBatch,
  message: Extract<ChangedMessage, { entity: "thread" }>,
): void {
  if (!message.id) {
    for (const kind of message.changes) {
      batch.globalKinds.add(kind);
    }
    return;
  }
  appendThreadKinds(batch, message.id, message.changes);
  const archivedChanged = message.changes.includes("archived-changed");
  const statusChanged = message.changes.includes("status-changed");
  if (message.metadata || archivedChanged || statusChanged) {
    batch.metadataByThreadId.set(
      message.id,
      mergeThreadMetadataSnapshot(
        batch.metadataByThreadId.get(message.id),
        message.metadata ?? {},
        { archivedChanged, statusChanged },
      ),
    );
  }
}

function makeThreadDirtyContext(
  queryClient: QueryClient,
  coordinator: RealtimeRefetchCoordinator,
  flushOnce: (key: string) => boolean,
  threadId?: string,
  metadata?: ThreadChangeMetadata,
) {
  return {
    archived: metadata?.archived,
    backgroundActivityChanged: metadata?.backgroundActivityChanged,
    coordinator,
    eventTypes: metadata?.eventTypes,
    flushOnce,
    hasPendingInteraction: metadata?.hasPendingInteraction,
    projectId: metadata?.projectId,
    queryClient,
    statusChange: metadata?.statusChange,
    threadId,
  };
}

export function flushThreadChangeBatch(
  queryClient: QueryClient,
  coordinator: RealtimeRefetchCoordinator,
  batch: ThreadChangeBatch,
): void {
  notifyManager.batch(() => {
    const flushOnce = createFlushOncePredicate();
    const statusMap = new Map<string, ThreadStatusChangeMetadata>();

    for (const [threadId, kinds] of batch.kindsByThreadId) {
      if (!kinds.has("status-changed")) {
        continue;
      }
      const statusChange = batch.metadataByThreadId.get(threadId)?.statusChange;
      if (statusChange) {
        statusMap.set(threadId, statusChange);
      }
    }

    if (statusMap.size > 0) {
      applyBatchedThreadListStatusPatches(queryClient, statusMap, coordinator);
      coordinator.invalidateList(threadSearchQueryKeyPrefix(), false);
    }

    for (const kind of batch.globalKinds) {
      executeRealtimeDirtyHandlers({
        context: makeThreadDirtyContext(queryClient, coordinator, flushOnce),
        handlers: REALTIME_THREAD_CHANGE_REGISTRY[kind].dirty,
      });
    }

    for (const [threadId, kinds] of batch.kindsByThreadId) {
      const metadata = batch.metadataByThreadId.get(threadId);
      const patchedInBatch = statusMap.has(threadId);
      const context = makeThreadDirtyContext(
        queryClient,
        coordinator,
        flushOnce,
        threadId,
        metadata,
      );
      for (const kind of kinds) {
        const allHandlers = REALTIME_THREAD_CHANGE_REGISTRY[kind].dirty;
        const handlers =
          kind === "status-changed" && patchedInBatch
            ? allHandlers.filter(
                (fn) => fn !== REALTIME_THREAD_LIST_STATUS_PATCH_HANDLER,
              )
            : allHandlers;
        executeRealtimeDirtyHandlers({ context, handlers });
      }
    }
  });

  clearThreadChangeBatch(batch);
}

export function dispatchImmediateThreadChanges(
  queryClient: QueryClient,
  coordinator: RealtimeRefetchCoordinator,
  changes: readonly ThreadChangeKind[],
  threadId: string | undefined,
  rawMetadata: ThreadChangeMetadata | undefined,
): void {
  const metadata = rawMetadata
    ? mergeThreadMetadataSnapshot(undefined, rawMetadata, {
        archivedChanged: changes.includes("archived-changed"),
        statusChanged: changes.includes("status-changed"),
      })
    : undefined;
  const flushOnce = createFlushOncePredicate();
  const context = makeThreadDirtyContext(
    queryClient,
    coordinator,
    flushOnce,
    threadId,
    metadata,
  );
  for (const kind of changes) {
    executeRealtimeDirtyHandlers({
      context,
      handlers: REALTIME_THREAD_CHANGE_REGISTRY[kind].dirty,
    });
  }
}
