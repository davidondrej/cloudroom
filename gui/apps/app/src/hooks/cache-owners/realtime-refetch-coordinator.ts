import type {
  QueryCacheNotifyEvent,
  QueryClient,
  QueryKey,
} from "@tanstack/react-query";
import type { ThreadStatusChangeMetadata } from "@cloudroom/domain";
import {
  getFetchingThreadListQueries,
  updateCachedThreadListStatusStates,
} from "./query-cache";
import { removeLiveThreadsFromCachedLists } from "./thread-archive-cache";
import {
  projectsQueryKey,
  sidebarNavigationQueryKey,
  threadSearchQueryKeyPrefix,
  threadsQueryKey,
} from "../queries/query-keys";

export const WORK_STATUS_REFETCH_MIN_INTERVAL_MS = 1_000;
export const LIST_REFETCH_MIN_INTERVAL_MS = 1_000;

const TRAILING_MIN_DELAY_MS = 50;
const TRAILING_MAX_DELAY_MS = 1_000;

export const ARCHIVED_THREAD_LIST_PATCH = "archived" as const;

export type InFlightThreadListPatch =
  | ThreadStatusChangeMetadata
  | typeof ARCHIVED_THREAD_LIST_PATCH;

export function resolveTrailingRefetchDelayMs(
  observedFetchDurationMs: number,
): number {
  if (observedFetchDurationMs <= TRAILING_MIN_DELAY_MS) {
    return TRAILING_MIN_DELAY_MS;
  }
  if (observedFetchDurationMs >= TRAILING_MAX_DELAY_MS) {
    return TRAILING_MAX_DELAY_MS;
  }
  return observedFetchDurationMs;
}

export function isThrottledListQueryKey(queryKey: QueryKey): boolean {
  const root = queryKey[0];
  return (
    root === sidebarNavigationQueryKey()[0] ||
    root === projectsQueryKey()[0] ||
    root === threadsQueryKey()[0] ||
    root === threadSearchQueryKeyPrefix()[0]
  );
}

type RefetchSlot =
  | {
      readonly exact: boolean;
      readonly mode: "trailing";
      readonly phase: "waiting-for-fetch";
      readonly queryKey: QueryKey;
      readonly waitingSince: number;
    }
  | {
      readonly exact: boolean;
      readonly mode: "trailing";
      readonly phase: "cooling-down";
      readonly queryKey: QueryKey;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  | {
      readonly exact: boolean;
      readonly minIntervalMs: number;
      readonly mode: "throttled";
      readonly phase: "waiting-for-fetch";
      readonly queryKey: QueryKey;
    }
  | {
      readonly exact: boolean;
      readonly minIntervalMs: number;
      readonly mode: "throttled";
      readonly phase: "cooling-down";
      readonly queryKey: QueryKey;
      rerunOnExpire: boolean;
      readonly timer: ReturnType<typeof setTimeout>;
    };

export interface ThrottledRefetchRequest {
  exact: boolean;
  minIntervalMs: number;
  queryKey: QueryKey;
}

export interface RealtimeRefetchCoordinator {
  cancelAndInvalidate: (queryKeys: readonly QueryKey[]) => void;
  dispose: () => void;
  dropInFlightArchivePatch: (threadId: string) => void;
  getInFlightPatchCount: () => number;
  getSlotCount: () => number;
  hasActiveSubscription: () => boolean;
  invalidateList: (queryKey: QueryKey, exact: boolean) => void;
  invalidateThrottled: (request: ThrottledRefetchRequest) => void;
  invalidateWithoutCanceling: (queryKeys: readonly QueryKey[]) => void;
  preserveInFlightListPatch: (
    threadId: string,
    patch: InFlightThreadListPatch,
  ) => void;
}

function serializeSlotKey(
  mode: "throttled" | "trailing",
  exact: boolean,
  queryKey: QueryKey,
): string {
  return `${mode}:${exact ? "exact" : "prefix"}:${JSON.stringify(queryKey)}`;
}

function hasActiveMatchingFetch(
  queryClient: QueryClient,
  queryKey: QueryKey,
  exact: boolean,
): boolean {
  const activeMatches = queryClient
    .getQueryCache()
    .findAll({ exact, queryKey, type: "active" });
  for (const query of activeMatches) {
    if (query.state.fetchStatus !== "idle") {
      return true;
    }
  }
  return false;
}

function fireActiveRefetch(
  queryClient: QueryClient,
  queryKey: QueryKey,
  exact: boolean,
): void {
  void queryClient
    .refetchQueries(
      { exact, queryKey, type: "active" },
      { cancelRefetch: false },
    )
    .catch(() => {});
}

function didQueryFetchFinish(event: QueryCacheNotifyEvent): {
  ended: boolean;
  succeeded: boolean;
} {
  if (event.type !== "updated") {
    return { ended: false, succeeded: false };
  }
  const { action, query } = event;
  if (action.type === "success") {
    return { ended: !action.manual, succeeded: !action.manual };
  }
  if (action.type === "error") {
    return { ended: true, succeeded: false };
  }
  if (action.type === "setState" && query.state.fetchStatus === "idle") {
    return { ended: true, succeeded: false };
  }
  return { ended: false, succeeded: false };
}

export function createRealtimeRefetchCoordinator(
  queryClient: QueryClient,
): RealtimeRefetchCoordinator {
  const slots = new Map<string, RefetchSlot>();
  const patchesByQueryHash = new Map<
    string,
    Map<string, InFlightThreadListPatch>
  >();
  let unsubscribeCache: (() => void) | null = null;
  let disposed = false;

  const needsCacheSubscription = (): boolean => {
    if (patchesByQueryHash.size > 0) {
      return true;
    }
    for (const slot of slots.values()) {
      if (slot.phase === "waiting-for-fetch") {
        return true;
      }
    }
    return false;
  };

  const syncCacheSubscription = (): void => {
    if (disposed || !needsCacheSubscription()) {
      if (unsubscribeCache !== null) {
        const stop = unsubscribeCache;
        unsubscribeCache = null;
        stop();
      }
      return;
    }
    if (unsubscribeCache === null) {
      unsubscribeCache = queryClient
        .getQueryCache()
        .subscribe((event) => handleCacheEvent(event));
    }
  };

  const startThrottledCooldown = (
    slotKey: string,
    queryKey: QueryKey,
    exact: boolean,
    minIntervalMs: number,
  ): void => {
    const timer = setTimeout(() => {
      const current = slots.get(slotKey);
      if (
        disposed ||
        !current ||
        current.mode !== "throttled" ||
        current.phase !== "cooling-down" ||
        current.timer !== timer
      ) {
        return;
      }
      if (!current.rerunOnExpire) {
        slots.delete(slotKey);
        return;
      }
      if (hasActiveMatchingFetch(queryClient, queryKey, exact)) {
        slots.set(slotKey, {
          exact,
          minIntervalMs,
          mode: "throttled",
          phase: "waiting-for-fetch",
          queryKey,
        });
        syncCacheSubscription();
        return;
      }
      startThrottledCooldown(slotKey, queryKey, exact, minIntervalMs);
      fireActiveRefetch(queryClient, queryKey, exact);
    }, minIntervalMs);

    slots.set(slotKey, {
      exact,
      minIntervalMs,
      mode: "throttled",
      phase: "cooling-down",
      queryKey,
      rerunOnExpire: false,
      timer,
    });
  };

  const applySettledListPatches = (
    patches: ReadonlyMap<string, InFlightThreadListPatch>,
  ): void => {
    const statusUpdates = new Map<string, ThreadStatusChangeMetadata>();
    for (const [threadId, patch] of patches) {
      if (patch === ARCHIVED_THREAD_LIST_PATCH) {
        removeLiveThreadsFromCachedLists({
          matchesThread: (entry) => entry.id === threadId,
          queryClient,
        });
      } else {
        statusUpdates.set(threadId, patch);
      }
    }
    if (statusUpdates.size > 0) {
      updateCachedThreadListStatusStates(queryClient, statusUpdates, {
        keepNewer: true,
      });
    }
  };

  const processListPatchEvent = (event: QueryCacheNotifyEvent): void => {
    if (patchesByQueryHash.size === 0) {
      return;
    }
    if (event.type === "removed") {
      patchesByQueryHash.delete(event.query.queryHash);
      return;
    }
    const { ended, succeeded } = didQueryFetchFinish(event);
    if (!ended) {
      return;
    }
    const pending = patchesByQueryHash.get(event.query.queryHash);
    if (!pending) {
      return;
    }
    patchesByQueryHash.delete(event.query.queryHash);
    if (succeeded) {
      applySettledListPatches(pending);
    }
  };

  const processWaitingSlots = (): void => {
    const ready: Array<
      [string, Extract<RefetchSlot, { phase: "waiting-for-fetch" }>]
    > = [];
    for (const [slotKey, slot] of slots) {
      if (slot.phase !== "waiting-for-fetch") {
        continue;
      }
      if (!hasActiveMatchingFetch(queryClient, slot.queryKey, slot.exact)) {
        ready.push([slotKey, slot]);
      }
    }
    if (ready.length === 0) {
      return;
    }

    const throttledToRefetch: Array<{ exact: boolean; queryKey: QueryKey }> =
      [];
    for (const [slotKey, slot] of ready) {
      if (slot.mode === "trailing") {
        const delayMs = resolveTrailingRefetchDelayMs(
          Date.now() - slot.waitingSince,
        );
        const timer = setTimeout(() => {
          const current = slots.get(slotKey);
          if (
            disposed ||
            !current ||
            current.mode !== "trailing" ||
            current.phase !== "cooling-down" ||
            current.timer !== timer
          ) {
            return;
          }
          slots.delete(slotKey);
          fireActiveRefetch(queryClient, slot.queryKey, slot.exact);
        }, delayMs);
        slots.set(slotKey, {
          exact: slot.exact,
          mode: "trailing",
          phase: "cooling-down",
          queryKey: slot.queryKey,
          timer,
        });
      } else {
        startThrottledCooldown(
          slotKey,
          slot.queryKey,
          slot.exact,
          slot.minIntervalMs,
        );
        throttledToRefetch.push({
          exact: slot.exact,
          queryKey: slot.queryKey,
        });
      }
    }

    syncCacheSubscription();

    for (const target of throttledToRefetch) {
      fireActiveRefetch(queryClient, target.queryKey, target.exact);
    }
  };

  const handleCacheEvent = (event: QueryCacheNotifyEvent): void => {
    if (disposed) {
      return;
    }
    processListPatchEvent(event);
    processWaitingSlots();
    syncCacheSubscription();
  };

  const invalidateThrottled = ({
    exact,
    minIntervalMs,
    queryKey,
  }: ThrottledRefetchRequest): void => {
    if (disposed) {
      return;
    }
    queryClient.invalidateQueries({ exact, queryKey, refetchType: "none" });
    const slotKey = serializeSlotKey("throttled", exact, queryKey);
    const existing = slots.get(slotKey);
    if (existing?.mode === "throttled") {
      if (existing.phase === "cooling-down") {
        existing.rerunOnExpire = true;
      }
      return;
    }
    if (hasActiveMatchingFetch(queryClient, queryKey, exact)) {
      slots.set(slotKey, {
        exact,
        minIntervalMs,
        mode: "throttled",
        phase: "waiting-for-fetch",
        queryKey,
      });
      syncCacheSubscription();
      return;
    }
    startThrottledCooldown(slotKey, queryKey, exact, minIntervalMs);
    fireActiveRefetch(queryClient, queryKey, exact);
  };

  return {
    cancelAndInvalidate(queryKeys) {
      if (disposed) {
        return;
      }
      for (const queryKey of queryKeys) {
        const slotKey = serializeSlotKey("trailing", false, queryKey);
        const existing = slots.get(slotKey);
        if (existing) {
          if (existing.phase === "cooling-down") {
            clearTimeout(existing.timer);
          }
          slots.delete(slotKey);
        }
        void queryClient.cancelQueries({ queryKey });
        queryClient.invalidateQueries({ queryKey });
      }
      syncCacheSubscription();
    },

    dispose() {
      disposed = true;
      for (const slot of slots.values()) {
        if (slot.phase === "cooling-down") {
          clearTimeout(slot.timer);
        }
      }
      slots.clear();
      patchesByQueryHash.clear();
      if (unsubscribeCache !== null) {
        const stop = unsubscribeCache;
        unsubscribeCache = null;
        stop();
      }
    },

    dropInFlightArchivePatch(threadId) {
      if (disposed) {
        return;
      }
      for (const [queryHash, patches] of patchesByQueryHash) {
        if (patches.get(threadId) === ARCHIVED_THREAD_LIST_PATCH) {
          patches.delete(threadId);
          if (patches.size === 0) {
            patchesByQueryHash.delete(queryHash);
          }
        }
      }
      syncCacheSubscription();
    },

    getInFlightPatchCount() {
      return patchesByQueryHash.size;
    },

    getSlotCount() {
      return slots.size;
    },

    hasActiveSubscription() {
      return unsubscribeCache !== null;
    },

    invalidateList(queryKey, exact) {
      invalidateThrottled({
        exact,
        minIntervalMs: LIST_REFETCH_MIN_INTERVAL_MS,
        queryKey,
      });
    },

    invalidateThrottled,

    invalidateWithoutCanceling(queryKeys) {
      if (disposed) {
        return;
      }
      for (const queryKey of queryKeys) {
        const fetchingNow = hasActiveMatchingFetch(
          queryClient,
          queryKey,
          false,
        );
        queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
        if (!fetchingNow) {
          continue;
        }
        const slotKey = serializeSlotKey("trailing", false, queryKey);
        if (slots.has(slotKey)) {
          continue;
        }
        slots.set(slotKey, {
          exact: false,
          mode: "trailing",
          phase: "waiting-for-fetch",
          queryKey,
          waitingSince: Date.now(),
        });
      }
      syncCacheSubscription();
    },

    preserveInFlightListPatch(threadId, patch) {
      if (disposed) {
        return;
      }
      const activeListQueries = getFetchingThreadListQueries(queryClient);
      if (activeListQueries.length === 0) {
        return;
      }
      for (const query of activeListQueries) {
        let pendingForQuery = patchesByQueryHash.get(query.queryHash);
        if (!pendingForQuery) {
          pendingForQuery = new Map();
          patchesByQueryHash.set(query.queryHash, pendingForQuery);
        }
        if (pendingForQuery.get(threadId) !== ARCHIVED_THREAD_LIST_PATCH) {
          pendingForQuery.set(threadId, patch);
        }
      }
      syncCacheSubscription();
    },
  };
}
