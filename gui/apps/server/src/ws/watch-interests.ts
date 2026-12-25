import {
  getEnvironment,
  getThread,
  type DbConnection,
  type EnvironmentRow,
} from "@cloudroom/db";
import {
  realtimeSubscriptionTargetKey,
  type EnvironmentChangeKind,
  type RealtimeSubscriptionTarget,
  type ThreadChangeKind,
  type ThreadEventType,
} from "@cloudroom/domain";
import type {
  HostDaemonWatchSet,
  HostDaemonWatchSetThreadStorageTarget,
  HostDaemonWatchSetWorkspaceTarget,
} from "@cloudroom/host-daemon-contract";
import { workspaceContextFromPath } from "../services/environments/workspace-command-target.js";
import type { NotificationHub, ServerChangedMessage } from "./hub.js";

type WatchableTarget = Extract<
  RealtimeSubscriptionTarget,
  { kind: "environment-detail" | "thread-detail" }
>;

interface WatchClientSocket {
  close(code?: number, reason?: string): void;
  send(data: string): void;
}

interface WatchCoordinatorDeps {
  db: DbConnection;
  hub: NotificationHub;
}

interface ActiveSubscriptionEntry {
  lastHostId: string | null;
  sockets: Set<WatchClientSocket>;
  target: WatchableTarget;
}

interface HostTargetAccumulator {
  threadStorage: Map<string, HostDaemonWatchSetThreadStorageTarget>;
  workspaces: Map<string, HostDaemonWatchSetWorkspaceTarget>;
}

interface CanonicalHostSnapshot {
  fingerprint: string;
  threadStorageTargets: HostDaemonWatchSetThreadStorageTarget[];
  workspaceTargets: HostDaemonWatchSetWorkspaceTarget[];
}

interface HostDeliverySlot {
  deliveredFingerprint: string;
  desiredFingerprint: string;
  generation: number;
}

interface ResolvedTarget {
  hostId: string;
  threadStorageTarget?: HostDaemonWatchSetThreadStorageTarget;
  workspaceTarget?: HostDaemonWatchSetWorkspaceTarget;
}

const RELEVANT_ENVIRONMENT_CHANGES: ReadonlySet<EnvironmentChangeKind> =
  new Set([
    "environment-created",
    "environment-deleted",
    "metadata-changed",
    "status-changed",
  ]);

const RELEVANT_THREAD_CHANGES: ReadonlySet<ThreadChangeKind> = new Set([
  "archived-changed",
  "environment-changed",
  "status-changed",
  "thread-created",
  "thread-deleted",
]);

const PROVISIONING_EVENT_TYPE: ThreadEventType = "system/thread-provisioning";

const EMPTY_SNAPSHOT: CanonicalHostSnapshot = {
  fingerprint: JSON.stringify({
    workspaceTargets: [],
    threadStorageTargets: [],
  }),
  threadStorageTargets: [],
  workspaceTargets: [],
};

function isWatchableTarget(
  target: RealtimeSubscriptionTarget,
): target is WatchableTarget {
  return (
    target.kind === "environment-detail" || target.kind === "thread-detail"
  );
}

function canonicalizeHostTargets(
  bucket: HostTargetAccumulator | undefined,
): CanonicalHostSnapshot {
  if (
    !bucket ||
    (bucket.workspaces.size === 0 && bucket.threadStorage.size === 0)
  ) {
    return EMPTY_SNAPSHOT;
  }

  const workspaceTargets = [...bucket.workspaces.values()].sort((a, b) =>
    a.environmentId.localeCompare(b.environmentId),
  );
  const threadStorageTargets = [...bucket.threadStorage.values()].sort((a, b) =>
    a.threadId.localeCompare(b.threadId),
  );
  return {
    fingerprint: JSON.stringify({ workspaceTargets, threadStorageTargets }),
    threadStorageTargets,
    workspaceTargets,
  };
}

function buildWatchSetFrame(
  generation: number,
  snapshot: CanonicalHostSnapshot,
): HostDaemonWatchSet {
  return {
    generation,
    workspaceTargets: snapshot.workspaceTargets,
    threadStorageTargets: snapshot.threadStorageTargets,
  };
}

function addResolvedToBucket(
  bucketsByHost: Map<string, HostTargetAccumulator>,
  resolved: ResolvedTarget,
): void {
  let bucket = bucketsByHost.get(resolved.hostId);
  if (!bucket) {
    bucket = { threadStorage: new Map(), workspaces: new Map() };
    bucketsByHost.set(resolved.hostId, bucket);
  }
  if (resolved.workspaceTarget) {
    bucket.workspaces.set(
      resolved.workspaceTarget.environmentId,
      resolved.workspaceTarget,
    );
  }
  if (resolved.threadStorageTarget) {
    bucket.threadStorage.set(
      resolved.threadStorageTarget.threadId,
      resolved.threadStorageTarget,
    );
  }
}

export class WatchInterestCoordinator {
  private readonly subscriptionsByKey = new Map<
    string,
    ActiveSubscriptionEntry
  >();
  private readonly keysBySocket = new Map<WatchClientSocket, Set<string>>();
  private readonly hostSlots = new Map<string, HostDeliverySlot>();

  constructor(private readonly deps: WatchCoordinatorDeps) {
    this.deps.hub.onChangedMessage((event) => {
      this.refreshWatchSetsForChangedMessage(event);
    });
  }

  subscribe(
    socket: WatchClientSocket,
    target: RealtimeSubscriptionTarget,
  ): void {
    if (!isWatchableTarget(target)) {
      return;
    }

    const key = realtimeSubscriptionTargetKey(target);
    let socketKeys = this.keysBySocket.get(socket);
    if (!socketKeys) {
      socketKeys = new Set();
      this.keysBySocket.set(socket, socketKeys);
    }
    if (socketKeys.has(key)) {
      return;
    }
    socketKeys.add(key);

    let entry = this.subscriptionsByKey.get(key);
    const isNewKey = entry === undefined;
    if (!entry) {
      entry = { lastHostId: null, sockets: new Set(), target };
      this.subscriptionsByKey.set(key, entry);
    }
    entry.sockets.add(socket);

    if (!isNewKey) {
      // Another socket already held this exact watch interest; target set is unchanged.
      return;
    }

    this.recomputeAndPublish({ triggerKeys: new Set([key]) });
  }

  unsubscribe(
    socket: WatchClientSocket,
    target: RealtimeSubscriptionTarget,
  ): void {
    if (!isWatchableTarget(target)) {
      return;
    }

    const key = realtimeSubscriptionTargetKey(target);
    const socketKeys = this.keysBySocket.get(socket);
    if (!socketKeys?.has(key)) {
      return;
    }
    socketKeys.delete(key);
    if (socketKeys.size === 0) {
      this.keysBySocket.delete(socket);
    }

    const removedHost = this.detachSocketFromKey(socket, key);
    if (removedHost === null) {
      return;
    }

    this.recomputeAndPublish({ removedHostIds: new Set([removedHost]) });
  }

  releaseSocket(socket: WatchClientSocket): void {
    const socketKeys = this.keysBySocket.get(socket);
    if (!socketKeys) {
      return;
    }
    this.keysBySocket.delete(socket);

    const removedHostIds = new Set<string>();
    for (const key of socketKeys) {
      const hostId = this.detachSocketFromKey(socket, key);
      if (hostId !== null) {
        removedHostIds.add(hostId);
      }
    }
    if (removedHostIds.size === 0) {
      return;
    }

    this.recomputeAndPublish({ removedHostIds });
  }

  /**
   * Produces the authoritative watch set returned during HTTP `/internal/session/open`
   * and marks that snapshot as delivered to the daemon without mutating host
   * ownership records belonging to other hosts.
   */
  reconcileWatchSetForHost(hostId: string): HostDaemonWatchSet {
    const snapshot = this.computeReadOnlyHostSnapshot(hostId);
    const slot = this.getOrCreateHostSlot(hostId);
    if (snapshot.fingerprint !== slot.desiredFingerprint) {
      slot.generation += 1;
      slot.desiredFingerprint = snapshot.fingerprint;
    }
    slot.deliveredFingerprint = snapshot.fingerprint;
    return buildWatchSetFrame(slot.generation, snapshot);
  }

  /**
   * Reconciles any watch changes that arrived while the daemon socket was disconnected
   * (including the gap between HTTP session opening and WebSocket registration).
   */
  syncWatchSetForConnectedHost(hostId: string): boolean {
    const existingSlot = this.hostSlots.get(hostId);
    if (
      this.subscriptionsByKey.size === 0 &&
      (!existingSlot ||
        existingSlot.deliveredFingerprint === EMPTY_SNAPSHOT.fingerprint)
    ) {
      return false;
    }

    const snapshot = this.computeReadOnlyHostSnapshot(hostId);
    const slot = this.getOrCreateHostSlot(hostId);
    if (snapshot.fingerprint !== slot.desiredFingerprint) {
      slot.generation += 1;
      slot.desiredFingerprint = snapshot.fingerprint;
    }
    if (slot.deliveredFingerprint === snapshot.fingerprint) {
      return false;
    }

    const delivered = this.deps.hub.sendDaemonMessage(hostId, {
      type: "watch-set.replace",
      ...buildWatchSetFrame(slot.generation, snapshot),
    });
    if (delivered) {
      slot.deliveredFingerprint = snapshot.fingerprint;
    }
    return delivered;
  }

  refreshWatchSetsForChangedMessage(message: ServerChangedMessage): void {
    const triggerKeys = this.collectTriggeredKeys(message);
    if (triggerKeys.size === 0) {
      return;
    }
    this.recomputeAndPublish({ triggerKeys });
  }

  private detachSocketFromKey(
    socket: WatchClientSocket,
    key: string,
  ): string | null {
    const entry = this.subscriptionsByKey.get(key);
    if (!entry) {
      return null;
    }
    entry.sockets.delete(socket);
    if (entry.sockets.size > 0) {
      return null;
    }
    this.subscriptionsByKey.delete(key);
    return entry.lastHostId;
  }

  private getOrCreateHostSlot(hostId: string): HostDeliverySlot {
    let slot = this.hostSlots.get(hostId);
    if (!slot) {
      slot = {
        deliveredFingerprint: EMPTY_SNAPSHOT.fingerprint,
        desiredFingerprint: EMPTY_SNAPSHOT.fingerprint,
        generation: 0,
      };
      this.hostSlots.set(hostId, slot);
    }
    return slot;
  }

  private collectTriggeredKeys(message: ServerChangedMessage): Set<string> {
    const matched = new Set<string>();
    if (message.entity === "environment") {
      const relevant = message.changes.some((kind) =>
        RELEVANT_ENVIRONMENT_CHANGES.has(kind),
      );
      if (!relevant) {
        return matched;
      }
      const envKey = realtimeSubscriptionTargetKey({
        kind: "environment-detail",
        environmentId: message.id,
      });
      if (this.subscriptionsByKey.has(envKey)) {
        matched.add(envKey);
      }
      for (const [key, entry] of this.subscriptionsByKey) {
        if (entry.target.kind === "thread-detail") {
          matched.add(key);
        }
      }
      return matched;
    }

    if (message.entity === "thread") {
      const relevant =
        message.changes.some((kind) => RELEVANT_THREAD_CHANGES.has(kind)) ||
        (message.changes.includes("events-appended") &&
          message.metadata?.eventTypes?.includes(PROVISIONING_EVENT_TYPE) ===
            true);
      if (!relevant) {
        return matched;
      }
      const threadKey = realtimeSubscriptionTargetKey({
        kind: "thread-detail",
        threadId: message.id,
      });
      if (this.subscriptionsByKey.has(threadKey)) {
        matched.add(threadKey);
      }
      return matched;
    }

    return matched;
  }

  private createEnvironmentLoader(): (
    environmentId: string,
  ) => EnvironmentRow | null {
    const cache = new Map<string, EnvironmentRow | null>();
    return (environmentId: string): EnvironmentRow | null => {
      if (cache.has(environmentId)) {
        return cache.get(environmentId) ?? null;
      }
      const row = getEnvironment(this.deps.db, environmentId) ?? null;
      cache.set(environmentId, row);
      return row;
    };
  }

  /**
   * Computes a read-only snapshot for a single host without mutating
   * `lastHostId` on unrelated subscriptions.
   */
  private computeReadOnlyHostSnapshot(hostId: string): CanonicalHostSnapshot {
    if (this.subscriptionsByKey.size === 0) {
      return EMPTY_SNAPSHOT;
    }
    const loadEnvironment = this.createEnvironmentLoader();
    const bucket: HostTargetAccumulator = {
      threadStorage: new Map(),
      workspaces: new Map(),
    };
    for (const entry of this.subscriptionsByKey.values()) {
      const resolved = this.resolveWatchableTarget(
        entry.target,
        loadEnvironment,
      );
      if (!resolved || resolved.hostId !== hostId) {
        continue;
      }
      if (resolved.workspaceTarget) {
        bucket.workspaces.set(
          resolved.workspaceTarget.environmentId,
          resolved.workspaceTarget,
        );
      }
      if (resolved.threadStorageTarget) {
        bucket.threadStorage.set(
          resolved.threadStorageTarget.threadId,
          resolved.threadStorageTarget,
        );
      }
    }
    return canonicalizeHostTargets(bucket);
  }

  /**
   * Resolves all active subscriptions in a single pass with per-pass environment
   * memoization, updating host ownership and reporting EVERY host whose
   * subscription membership changed so multi-host batch mutations never leave
   * stale watches on sibling hosts.
   */
  private resolveAllAndCollectChangedHosts(): {
    bucketsByHost: Map<string, HostTargetAccumulator>;
    changedHosts: Set<string>;
  } {
    const bucketsByHost = new Map<string, HostTargetAccumulator>();
    const changedHosts = new Set<string>();
    const loadEnvironment = this.createEnvironmentLoader();

    for (const entry of this.subscriptionsByKey.values()) {
      const previousHostId = entry.lastHostId;
      const resolved = this.resolveWatchableTarget(
        entry.target,
        loadEnvironment,
      );
      const nextHostId = resolved?.hostId ?? null;
      entry.lastHostId = nextHostId;

      if (previousHostId !== nextHostId) {
        if (previousHostId !== null) {
          changedHosts.add(previousHostId);
        }
        if (nextHostId !== null) {
          changedHosts.add(nextHostId);
        }
      }

      if (resolved) {
        addResolvedToBucket(bucketsByHost, resolved);
      }
    }

    return { bucketsByHost, changedHosts };
  }

  private recomputeAndPublish(args: {
    removedHostIds?: ReadonlySet<string>;
    triggerKeys?: ReadonlySet<string>;
  }): void {
    const { bucketsByHost, changedHosts } =
      this.resolveAllAndCollectChangedHosts();
    const affectedHosts = new Set<string>(changedHosts);
    if (args.removedHostIds) {
      for (const hostId of args.removedHostIds) {
        affectedHosts.add(hostId);
      }
    }
    if (args.triggerKeys) {
      for (const key of args.triggerKeys) {
        const currentHost =
          this.subscriptionsByKey.get(key)?.lastHostId ?? null;
        if (currentHost !== null) {
          affectedHosts.add(currentHost);
        }
      }
    }

    for (const hostId of affectedHosts) {
      const snapshot = canonicalizeHostTargets(bucketsByHost.get(hostId));
      const slot = this.getOrCreateHostSlot(hostId);
      const desiredChanged = snapshot.fingerprint !== slot.desiredFingerprint;
      if (desiredChanged) {
        slot.generation += 1;
        slot.desiredFingerprint = snapshot.fingerprint;
      }
      if (
        !desiredChanged &&
        slot.deliveredFingerprint === snapshot.fingerprint
      ) {
        continue;
      }

      const delivered = this.deps.hub.sendDaemonMessage(hostId, {
        type: "watch-set.replace",
        ...buildWatchSetFrame(slot.generation, snapshot),
      });
      if (delivered) {
        slot.deliveredFingerprint = snapshot.fingerprint;
      }
    }
  }

  private resolveWatchableTarget(
    target: WatchableTarget,
    loadEnvironment: (environmentId: string) => EnvironmentRow | null,
  ): ResolvedTarget | null {
    if (target.kind === "environment-detail") {
      const env = loadEnvironment(target.environmentId);
      if (!env || env.status !== "ready" || !env.path) {
        return null;
      }
      return {
        hostId: env.hostId,
        workspaceTarget: {
          environmentId: env.id,
          workspaceContext: workspaceContextFromPath({ path: env.path }),
        },
      };
    }

    const thread = getThread(this.deps.db, target.threadId);
    if (
      !thread ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      !thread.environmentId
    ) {
      return null;
    }
    const env = loadEnvironment(thread.environmentId);
    if (!env || env.status === "destroyed") {
      return null;
    }
    return {
      hostId: env.hostId,
      threadStorageTarget: {
        environmentId: env.id,
        threadId: thread.id,
      },
    };
  }
}
