import type { QueryClient } from "@tanstack/react-query";
import { assertNever } from "@cloudroom/core-ui";
import {
  createDebouncedCallbackScheduler,
  type ChangedMessage,
  type EnvironmentChangeKind,
  type HostChangeKind,
  type ProjectChangeKind,
  type SystemChangeKind,
  type ThreadChangeKind,
} from "@cloudroom/domain";
import {
  isDocumentVisible,
  subscribeToDocumentVisibility,
} from "@/lib/document-visibility";
import { createBufferedEnvironmentInvalidator } from "./buffered-environment-invalidator";
import {
  collectCachedThreadIdsForEnvironment,
  executeRealtimeDirtyHandlers,
  partitionThreadChangesByFlushPriority,
  REALTIME_ENVIRONMENT_CHANGE_REGISTRY,
  REALTIME_HOST_CHANGE_REGISTRY,
  REALTIME_PROJECT_CHANGE_REGISTRY,
  REALTIME_SYSTEM_CHANGE_REGISTRY,
} from "./cache-owners/realtime-cache-registry";
import { createDeferredEntityQueue } from "./cache-owners/realtime-deferred-buffer";
import { createRealtimeRefetchCoordinator } from "./cache-owners/realtime-refetch-coordinator";
import {
  appendThreadKinds,
  clearThreadChangeBatch,
  createThreadChangeBatch,
  dispatchImmediateThreadChanges,
  enqueueThreadMessage,
  flushThreadChangeBatch,
  isThreadChangeBatchEmpty,
  mergeThreadMetadataSnapshot,
} from "./cache-owners/realtime-thread-batch";
import {
  invalidateRealtimeQueriesAfterServerReconnect,
  invalidateRealtimeQueriesFetchedBeforeInitialConnect,
  refetchErroredRealtimeQueriesOnInitialConnect,
} from "./cache-owners/system-cache-effects";

export interface RealtimeCacheEffectsVisibility {
  isDocumentVisible: () => boolean;
  subscribe: (listener: () => void) => () => void;
}

type RealtimeConnectedEvent =
  | { reconnected: false }
  | { reconnected: true; disconnectedAt: number };

interface RealtimeCacheEffectsController {
  dispose: () => void;
  handleChanged: (message: ChangedMessage) => void;
  handleConnected: (event: RealtimeConnectedEvent) => void;
}

interface RealtimeCacheEffectsConfig {
  queryClient: QueryClient;
  visibility?: RealtimeCacheEffectsVisibility;
}

export function resolveThreadInvalidationDebounce(isCoarsePointer: boolean): {
  debounceMs: number;
  maxWaitMs: number;
} {
  return isCoarsePointer
    ? { debounceMs: 150, maxWaitMs: 400 }
    : { debounceMs: 50, maxWaitMs: 200 };
}

function hasCoarsePointer(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  );
}

const THREAD_DEBOUNCE = resolveThreadInvalidationDebounce(hasCoarsePointer());
const ENVIRONMENT_DEBOUNCE_MS = 250;
const ENVIRONMENT_MAX_WAIT_MS = 500;
const STATUS_BURST_WINDOW_MS = 32;

const DEFAULT_BROWSER_VISIBILITY: RealtimeCacheEffectsVisibility = {
  isDocumentVisible,
  subscribe: subscribeToDocumentVisibility,
};

function isSinglePatchedStatus(
  immediate: readonly ThreadChangeKind[],
  message: Extract<ChangedMessage, { entity: "thread" }>,
): boolean {
  return (
    immediate.length === 1 &&
    immediate[0] === "status-changed" &&
    Boolean(message.id) &&
    Boolean(message.metadata?.statusChange)
  );
}

export function createRealtimeCacheEffects({
  queryClient,
  visibility = DEFAULT_BROWSER_VISIBILITY,
}: RealtimeCacheEffectsConfig): RealtimeCacheEffectsController {
  const coordinator = createRealtimeRefetchCoordinator(queryClient);
  const debouncedThreads = createThreadChangeBatch();
  const statusBurst = createThreadChangeBatch();
  const deferredEntities = createDeferredEntityQueue();

  let burstEndsAt = 0;
  let burstTimer: ReturnType<typeof setTimeout> | null = null;
  let deferredThreadsWaiting = false;

  const stopBurstTimer = (): void => {
    if (burstTimer !== null) {
      clearTimeout(burstTimer);
      burstTimer = null;
    }
  };

  const flushStatusBurst = (): void => {
    stopBurstTimer();
    if (isThreadChangeBatchEmpty(statusBurst)) {
      return;
    }
    if (!visibility.isDocumentVisible()) {
      for (const [threadId, kinds] of statusBurst.kindsByThreadId) {
        appendThreadKinds(debouncedThreads, threadId, kinds);
        const burstMeta = statusBurst.metadataByThreadId.get(threadId);
        if (burstMeta) {
          debouncedThreads.metadataByThreadId.set(
            threadId,
            mergeThreadMetadataSnapshot(
              debouncedThreads.metadataByThreadId.get(threadId),
              burstMeta,
              { archivedChanged: false, statusChanged: true },
            ),
          );
        }
      }
      clearThreadChangeBatch(statusBurst);
      deferredThreadsWaiting = true;
      return;
    }
    flushThreadChangeBatch(queryClient, coordinator, statusBurst);
    burstEndsAt = Date.now() + STATUS_BURST_WINDOW_MS;
  };

  const threadScheduler = createDebouncedCallbackScheduler({
    debounceMs: THREAD_DEBOUNCE.debounceMs,
    maxWaitMs: THREAD_DEBOUNCE.maxWaitMs,
    onFlush: () => {
      if (!visibility.isDocumentVisible()) {
        deferredThreadsWaiting = true;
        return;
      }
      deferredThreadsWaiting = false;
      flushThreadChangeBatch(queryClient, coordinator, debouncedThreads);
    },
  });

  const runEnvironmentRules = (
    environmentId: string,
    changeKinds: readonly EnvironmentChangeKind[],
  ): void => {
    const context = {
      coordinator,
      environmentId,
      getCachedThreadIdsForEnvironment: () =>
        collectCachedThreadIdsForEnvironment({ environmentId, queryClient }),
      queryClient,
    };
    for (const kind of changeKinds) {
      executeRealtimeDirtyHandlers({
        context,
        handlers: REALTIME_ENVIRONMENT_CHANGE_REGISTRY[kind].dirty,
      });
    }
  };

  const environmentScheduler = createBufferedEnvironmentInvalidator({
    debounceMs: ENVIRONMENT_DEBOUNCE_MS,
    flushChangedEnvironmentIds: (entries) => {
      if (!visibility.isDocumentVisible()) {
        for (const { changeKinds, environmentId } of entries) {
          deferredEntities.deferEnvironment(environmentId, changeKinds);
        }
        return;
      }
      for (const { changeKinds, environmentId } of entries) {
        runEnvironmentRules(environmentId, changeKinds);
      }
    },
    maxWaitMs: ENVIRONMENT_MAX_WAIT_MS,
  });

  const runHostRules = (
    hostId: string | undefined,
    changeKinds: Iterable<HostChangeKind>,
  ): void => {
    const context = { coordinator, hostId, queryClient };
    for (const kind of changeKinds) {
      executeRealtimeDirtyHandlers({
        context,
        handlers: REALTIME_HOST_CHANGE_REGISTRY[kind].dirty,
      });
    }
  };

  const runProjectRules = (
    projectId: string | undefined,
    changeKinds: Iterable<ProjectChangeKind>,
  ): void => {
    const context = { coordinator, projectId, queryClient };
    for (const kind of changeKinds) {
      executeRealtimeDirtyHandlers({
        context,
        handlers: REALTIME_PROJECT_CHANGE_REGISTRY[kind].dirty,
      });
    }
  };

  const runSystemRules = (changeKinds: Iterable<SystemChangeKind>): void => {
    const context = { coordinator, queryClient };
    for (const kind of changeKinds) {
      const rule = REALTIME_SYSTEM_CHANGE_REGISTRY[kind];
      if (rule) {
        executeRealtimeDirtyHandlers({ context, handlers: rule.dirty });
      }
    }
  };

  const stopVisibilityWatch = visibility.subscribe(() => {
    if (!visibility.isDocumentVisible()) {
      return;
    }
    flushStatusBurst();
    deferredEntities.drainTo({
      onEnvironment: (envId, kinds) =>
        environmentScheduler.markChanged(envId, kinds),
      onHost: (kinds) => runHostRules(undefined, kinds),
      onProject: (projId, kinds) => runProjectRules(projId, kinds),
      onSystem: (kinds) => runSystemRules(kinds),
    });
    if (deferredThreadsWaiting) {
      threadScheduler.flush();
    }
  });

  const routeThreadMessage = (
    message: Extract<ChangedMessage, { entity: "thread" }>,
    visible: boolean,
  ): void => {
    if (!visible) {
      enqueueThreadMessage(debouncedThreads, message);
      deferredThreadsWaiting = true;
      return;
    }
    if (message.metadata?.eventTypes?.includes("turn/completed")) {
      flushStatusBurst();
      enqueueThreadMessage(debouncedThreads, message);
      threadScheduler.flush();
      return;
    }

    const { debounced, immediate } = partitionThreadChangesByFlushPriority(
      message.changes,
    );
    if (debounced) {
      enqueueThreadMessage(debouncedThreads, {
        ...message,
        changes: debounced,
      });
      threadScheduler.schedule();
    }
    if (!immediate) {
      return;
    }

    const patchedStatusOnly = isSinglePatchedStatus(immediate, message);
    const now = Date.now();
    if (patchedStatusOnly && now < burstEndsAt) {
      enqueueThreadMessage(statusBurst, { ...message, changes: immediate });
      if (burstTimer === null) {
        burstTimer = setTimeout(flushStatusBurst, STATUS_BURST_WINDOW_MS);
      }
      return;
    }

    flushStatusBurst();
    dispatchImmediateThreadChanges(
      queryClient,
      coordinator,
      immediate,
      message.id,
      message.id ? message.metadata : undefined,
    );
    if (patchedStatusOnly) {
      burstEndsAt = now + STATUS_BURST_WINDOW_MS;
    }
  };

  return {
    dispose() {
      stopVisibilityWatch();
      stopBurstTimer();
      clearThreadChangeBatch(statusBurst);
      threadScheduler.dispose();
      environmentScheduler.dispose();
      coordinator.dispose();
      clearThreadChangeBatch(debouncedThreads);
      deferredEntities.clear();
    },

    handleChanged(message) {
      const visible = visibility.isDocumentVisible();
      switch (message.entity) {
        case "thread":
          routeThreadMessage(message, visible);
          return;
        case "environment":
          if (!message.id) {
            return;
          }
          if (!visible) {
            deferredEntities.deferEnvironment(message.id, message.changes);
            return;
          }
          environmentScheduler.markChanged(message.id, message.changes);
          return;
        case "host":
          if (!visible) {
            deferredEntities.deferHost(message.changes);
            return;
          }
          runHostRules(message.id, message.changes);
          return;
        case "project":
          if (!visible) {
            deferredEntities.deferProject(message.id, message.changes);
            return;
          }
          runProjectRules(message.id, message.changes);
          return;
        case "system":
          if (!visible) {
            deferredEntities.deferSystem(message.changes);
            return;
          }
          runSystemRules(message.changes);
          return;
        default:
          assertNever(message);
      }
    },

    handleConnected(event) {
      runSystemRules(["plugins-changed"]);
      if (event.reconnected) {
        invalidateRealtimeQueriesAfterServerReconnect({
          disconnectedAt: event.disconnectedAt,
          queryClient,
        });
        return;
      }
      refetchErroredRealtimeQueriesOnInitialConnect({ queryClient });
      invalidateRealtimeQueriesFetchedBeforeInitialConnect({
        connectedAt: Date.now(),
        queryClient,
      });
    },
  };
}
