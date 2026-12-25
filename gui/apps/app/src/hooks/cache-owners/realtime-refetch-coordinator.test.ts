import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRealtimeRefetchCoordinator } from "./realtime-refetch-coordinator";
import { createRealtimeCacheEffects } from "../realtime-cache-effects";
import {
  environmentWorkStatusQueryKey,
  sidebarNavigationQueryKey,
  threadTimelineQueryKey,
} from "../queries/query-keys";

function createTestClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
}

describe("realtime-refetch-coordinator (Goal 2)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("adds at most one queryCache.subscribe call when scheduling N keys during in-flight fetches, and holds 0 entries and 0 subscriptions once settled", async () => {
    vi.useFakeTimers();
    const queryClient = createTestClient();
    const subscribeSpy = vi.spyOn(queryClient.getQueryCache(), "subscribe");
    const coordinator = createRealtimeRefetchCoordinator(queryClient);

    const keyCount = 8;
    const resolvers: Array<() => void> = [];
    const fetchCounts = new Array<number>(keyCount).fill(0);
    const unsubscribers: Array<() => void> = [];

    for (let index = 0; index < keyCount; index += 1) {
      const queryKey =
        index < 4
          ? threadTimelineQueryKey(`thr_${index}`)
          : environmentWorkStatusQueryKey(`env_${index}`, "main");
      const observer = new QueryObserver(queryClient, {
        queryFn: () => {
          fetchCounts[index] = (fetchCounts[index] ?? 0) + 1;
          return new Promise<string>((resolve) => {
            resolvers.push(() => resolve(`ok-${index}`));
          });
        },
        queryKey,
        staleTime: Infinity,
      });
      unsubscribers.push(observer.subscribe(() => {}));
    }

    // All observers are now in-flight. Reset spy so we only count coordinator subscriptions.
    await vi.advanceTimersByTimeAsync(0);
    subscribeSpy.mockClear();

    for (let index = 0; index < keyCount; index += 1) {
      if (index < 4) {
        coordinator.invalidateWithoutCanceling([
          threadTimelineQueryKey(`thr_${index}`),
        ]);
      } else {
        coordinator.invalidateThrottled({
          exact: false,
          minIntervalMs: 1_000,
          queryKey: environmentWorkStatusQueryKey(`env_${index}`, "main"),
        });
      }
    }

    // All 8 pending keys share a single cache subscription.
    expect(subscribeSpy).toHaveBeenCalledTimes(1);
    expect(coordinator.hasActiveSubscription()).toBe(true);
    expect(coordinator.getSlotCount()).toBe(keyCount);

    // Resolve all initial fetches.
    const initialResolvers = resolvers.splice(0, resolvers.length);
    for (const resolve of initialResolvers) {
      resolve();
    }
    await vi.advanceTimersByTimeAsync(0);

    // All waiting-for-fetch slots transitioned to cooling-down; cache subscription detached.
    expect(coordinator.hasActiveSubscription()).toBe(false);

    // Flush trailing and throttled cooldown timers.
    await vi.advanceTimersByTimeAsync(1_200);
    const trailingResolvers = resolvers.splice(0, resolvers.length);
    for (const resolve of trailingResolvers) {
      resolve();
    }
    await vi.advanceTimersByTimeAsync(0);

    // Every query refetched once after its initial fetch, and coordinator is completely empty.
    for (let index = 0; index < keyCount; index += 1) {
      expect(fetchCounts[index]).toBe(2);
    }
    expect(coordinator.getSlotCount()).toBe(0);
    expect(coordinator.getInFlightPatchCount()).toBe(0);
    expect(coordinator.hasActiveSubscription()).toBe(false);
    expect(subscribeSpy).toHaveBeenCalledTimes(1);

    for (const stop of unsubscribers) {
      stop();
    }
    coordinator.dispose();
  });

  it("clears all slots and subscriptions immediately on dispose", async () => {
    vi.useFakeTimers();
    const queryClient = createTestClient();
    const coordinator = createRealtimeRefetchCoordinator(queryClient);
    const key = threadTimelineQueryKey("thr_dispose");

    const resolvers: Array<() => void> = [];
    const observer = new QueryObserver(queryClient, {
      queryFn: () =>
        new Promise<string>((resolve) => {
          resolvers.push(() => resolve("done"));
        }),
      queryKey: key,
      staleTime: Infinity,
    });
    const stopObserver = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);

    coordinator.invalidateWithoutCanceling([key]);
    expect(coordinator.getSlotCount()).toBe(1);
    expect(coordinator.hasActiveSubscription()).toBe(true);

    coordinator.dispose();
    expect(coordinator.getSlotCount()).toBe(0);
    expect(coordinator.getInFlightPatchCount()).toBe(0);
    expect(coordinator.hasActiveSubscription()).toBe(false);

    resolvers.shift()?.();
    await vi.advanceTimersByTimeAsync(2_000);
    stopObserver();
  });

  it("scopes coordinator disposal to each createRealtimeCacheEffects instance rather than QueryClient", async () => {
    vi.useFakeTimers();
    const queryClient = createTestClient();
    const key = threadTimelineQueryKey("thr_shared_client");
    const resolvers: Array<() => void> = [];
    const queryFn = vi.fn(
      () =>
        new Promise<{ rows: unknown[]; timelinePage: { kind: "latest" } }>(
          (resolve) => {
            resolvers.push(() =>
              resolve({ rows: [], timelinePage: { kind: "latest" } }),
            );
          },
        ),
    );
    const observer = new QueryObserver(queryClient, {
      queryFn,
      queryKey: key,
      staleTime: Infinity,
    });
    const stopObserver = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(queryFn).toHaveBeenCalledTimes(1);

    const visibility = {
      isDocumentVisible: () => true,
      subscribe: () => () => {},
    };
    const instanceA = createRealtimeCacheEffects({ queryClient, visibility });
    const instanceB = createRealtimeCacheEffects({ queryClient, visibility });

    instanceB.handleChanged({
      changes: ["events-appended"],
      entity: "thread",
      id: "thr_shared_client",
      metadata: { eventTypes: ["item/completed"] },
      type: "changed",
    });
    await vi.advanceTimersByTimeAsync(50);

    // Disposing instanceA must not cancel instanceB's scheduled trailing refetch.
    instanceA.dispose();

    resolvers.shift()?.();
    await vi.advanceTimersByTimeAsync(250);
    expect(queryFn).toHaveBeenCalledTimes(2);

    resolvers.shift()?.();
    instanceB.dispose();
    stopObserver();
  });

  it("handles throttle rerun during cooldown and transitions back to waiting-for-fetch if still fetching at cooldown expiry", async () => {
    vi.useFakeTimers();
    const queryClient = createTestClient();
    const coordinator = createRealtimeRefetchCoordinator(queryClient);
    const key = environmentWorkStatusQueryKey("env_throttle", "main");
    const resolvers: Array<() => void> = [];
    const queryFn = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolvers.push(() => resolve("ok"));
        }),
    );
    const observer = new QueryObserver(queryClient, {
      queryFn,
      queryKey: key,
      staleTime: Infinity,
    });
    const stopObserver = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    resolvers.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(queryFn).toHaveBeenCalledTimes(1);

    // First invalidation refetches immediately and starts a 1,000ms cooldown.
    coordinator.invalidateThrottled({
      exact: false,
      minIntervalMs: 1_000,
      queryKey: key,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(coordinator.getSlotCount()).toBe(1);
    expect(coordinator.hasActiveSubscription()).toBe(false);

    // Second invalidation during cooldown marks rerunOnExpire while fetch #2 is still in flight.
    await vi.advanceTimersByTimeAsync(200);
    coordinator.invalidateThrottled({
      exact: false,
      minIntervalMs: 1_000,
      queryKey: key,
    });
    expect(queryFn).toHaveBeenCalledTimes(2);

    // Cooldown expires at +1,000ms while fetch #2 is STILL in flight -> transitions to waiting-for-fetch.
    await vi.advanceTimersByTimeAsync(800);
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(coordinator.hasActiveSubscription()).toBe(true);

    // Fetch #2 resolves -> immediately starts fetch #3 and enters a fresh cooldown.
    resolvers.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(queryFn).toHaveBeenCalledTimes(3);
    expect(coordinator.hasActiveSubscription()).toBe(false);

    // Resolve fetch #3 and let final cooldown expire -> 0 slots, 0 subscriptions.
    resolvers.shift()?.();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(queryFn).toHaveBeenCalledTimes(3);
    expect(coordinator.getSlotCount()).toBe(0);
    expect(coordinator.hasActiveSubscription()).toBe(false);

    coordinator.dispose();
    stopObserver();
  });

  it("cancels a cooling-down trailing slot on cancelAndInvalidate without firing a stale refetch", async () => {
    vi.useFakeTimers();
    const queryClient = createTestClient();
    const coordinator = createRealtimeRefetchCoordinator(queryClient);
    const key = threadTimelineQueryKey("thr_cancel_cooldown");
    const resolvers: Array<() => void> = [];
    const queryFn = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolvers.push(() => resolve("ok"));
        }),
    );
    const observer = new QueryObserver(queryClient, {
      queryFn,
      queryKey: key,
      staleTime: Infinity,
    });
    const stopObserver = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);

    coordinator.invalidateWithoutCanceling([key]);
    await vi.advanceTimersByTimeAsync(200);
    // Initial fetch finishes -> slot moves into 200ms cooling-down timer.
    resolvers.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getSlotCount()).toBe(1);
    expect(coordinator.hasActiveSubscription()).toBe(false);

    // Terminal turn/completed arrives during cooldown -> cancels pending timer and invalidates immediately.
    coordinator.cancelAndInvalidate([key]);
    expect(coordinator.getSlotCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(queryFn).toHaveBeenCalledTimes(2);

    resolvers.shift()?.();
    await vi.advanceTimersByTimeAsync(1_000);
    // Cancelled trailing timer must never trigger a 3rd fetch.
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(coordinator.getSlotCount()).toBe(0);

    coordinator.dispose();
    stopObserver();
  });

  it("shares a single queryCache.subscribe across waiting slots and in-flight list patches", async () => {
    vi.useFakeTimers();
    const queryClient = createTestClient();
    const subscribeSpy = vi.spyOn(queryClient.getQueryCache(), "subscribe");
    const coordinator = createRealtimeRefetchCoordinator(queryClient);

    const timelineKey = threadTimelineQueryKey("thr_mix");
    const sidebarKey = sidebarNavigationQueryKey();
    const resolvers: Array<() => void> = [];

    const timelineObserver = new QueryObserver(queryClient, {
      queryFn: () =>
        new Promise<string>((resolve) => {
          resolvers.push(() => resolve("timeline"));
        }),
      queryKey: timelineKey,
      staleTime: Infinity,
    });
    const sidebarObserver = new QueryObserver(queryClient, {
      queryFn: () =>
        new Promise<{
          personalProject: { threads: never[] };
          projects: never[];
        }>((resolve) => {
          resolvers.push(() =>
            resolve({ personalProject: { threads: [] }, projects: [] }),
          );
        }),
      queryKey: sidebarKey,
      staleTime: Infinity,
    });
    const stopTimeline = timelineObserver.subscribe(() => {});
    const stopSidebar = sidebarObserver.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    subscribeSpy.mockClear();

    coordinator.invalidateWithoutCanceling([timelineKey]);
    coordinator.preserveInFlightListPatch("thr_mix", "archived");

    expect(subscribeSpy).toHaveBeenCalledTimes(1);
    expect(coordinator.getSlotCount()).toBe(1);
    expect(coordinator.getInFlightPatchCount()).toBe(1);
    expect(coordinator.hasActiveSubscription()).toBe(true);

    for (const resolve of resolvers.splice(0, resolvers.length)) {
      resolve();
    }
    await vi.advanceTimersByTimeAsync(1_200);
    for (const resolve of resolvers.splice(0, resolvers.length)) {
      resolve();
    }
    await vi.advanceTimersByTimeAsync(0);

    expect(subscribeSpy).toHaveBeenCalledTimes(1);
    expect(coordinator.getSlotCount()).toBe(0);
    expect(coordinator.getInFlightPatchCount()).toBe(0);
    expect(coordinator.hasActiveSubscription()).toBe(false);

    coordinator.dispose();
    stopTimeline();
    stopSidebar();
  });
});
