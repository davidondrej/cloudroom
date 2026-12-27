import type { EnvironmentChangeKind } from "@cloudroom/domain";
import type { HostDaemonOnlineRpcResult } from "@cloudroom/host-daemon-contract";
import type { ServerChangedMessage } from "../../ws/hub.js";

const DEFAULT_TTLS = {
  pullRequest: 10_000,
  status: 3_000,
} as const;

const PASSIVE_ENVIRONMENT_CHANGES: ReadonlySet<EnvironmentChangeKind> = new Set(
  ["metadata-changed", "thread-storage-changed"],
);

type CacheEntry<T> =
  | {
      environmentId: string;
      hostId: string;
      promise: Promise<T>;
      state: "loading";
    }
  | {
      environmentId: string;
      expiresAt: number;
      hostId: string;
      state: "ready";
      value: T;
    };

function addIndexKey(
  index: Map<string, Set<string>>,
  owner: string,
  cacheKey: string,
): void {
  const bucket = index.get(owner);
  if (bucket !== undefined) {
    bucket.add(cacheKey);
    return;
  }
  index.set(owner, new Set([cacheKey]));
}

function removeIndexKey(
  index: Map<string, Set<string>>,
  owner: string,
  cacheKey: string,
): void {
  const bucket = index.get(owner);
  if (bucket === undefined) {
    return;
  }
  bucket.delete(cacheKey);
  if (bucket.size === 0) {
    index.delete(owner);
  }
}

/**
 * Single-flight TTL cache keyed by `(environmentId, key)` with O(k) secondary
 * indexes for host-level and environment-level invalidation.
 */
export class EnvironmentReadCache<TValue> {
  private readonly entries = new Map<string, CacheEntry<TValue>>();
  private readonly keysByEnv = new Map<string, Set<string>>();
  private readonly keysByHost = new Map<string, Set<string>>();
  private readonly nowFn: () => number;
  private readonly ttlMs: number;

  constructor(options: { now: () => number; ttlMs: number }) {
    this.nowFn = options.now;
    this.ttlMs = options.ttlMs;
  }

  read(args: {
    environmentId: string;
    hostId: string;
    key: string;
    load: () => Promise<TValue>;
  }): Promise<TValue> {
    const compositeKey = `${args.environmentId}\u0000${args.key}`;
    const existing = this.entries.get(compositeKey);

    if (existing !== undefined) {
      if (existing.state === "loading") {
        return existing.promise;
      }
      if (existing.expiresAt > this.nowFn()) {
        return Promise.resolve(existing.value);
      }
      this.dropKey(compositeKey);
    }

    const token: Extract<CacheEntry<TValue>, { state: "loading" }> = {
      environmentId: args.environmentId,
      hostId: args.hostId,
      promise: undefined as unknown as Promise<TValue>,
      state: "loading",
    };

    const settled = args.load().then(
      (result) => {
        if (this.entries.get(compositeKey) === token) {
          this.entries.set(compositeKey, {
            environmentId: args.environmentId,
            expiresAt: this.nowFn() + this.ttlMs,
            hostId: args.hostId,
            state: "ready",
            value: result,
          });
        }
        return result;
      },
      (failure: unknown) => {
        if (this.entries.get(compositeKey) === token) {
          this.dropKey(compositeKey);
        }
        throw failure;
      },
    );

    token.promise = settled;
    this.entries.set(compositeKey, token);
    addIndexKey(this.keysByEnv, args.environmentId, compositeKey);
    addIndexKey(this.keysByHost, args.hostId, compositeKey);
    return settled;
  }

  invalidateEnvironment(environmentId: string): void {
    this.evictIndexBucket(this.keysByEnv, environmentId);
  }

  invalidateHost(hostId: string): void {
    this.evictIndexBucket(this.keysByHost, hostId);
  }

  private evictIndexBucket(
    index: Map<string, Set<string>>,
    ownerId: string,
  ): void {
    const matching = index.get(ownerId);
    if (matching === undefined) {
      return;
    }
    for (const cacheKey of [...matching]) {
      this.dropKey(cacheKey);
    }
  }

  private dropKey(cacheKey: string): void {
    const entry = this.entries.get(cacheKey);
    if (entry === undefined) {
      return;
    }
    this.entries.delete(cacheKey);
    removeIndexKey(this.keysByEnv, entry.environmentId, cacheKey);
    removeIndexKey(this.keysByHost, entry.hostId, cacheKey);
  }
}

export class WorkspaceReadCaches {
  readonly pullRequest: EnvironmentReadCache<
    HostDaemonOnlineRpcResult<"workspace.pull_request">
  >;
  readonly status: EnvironmentReadCache<
    HostDaemonOnlineRpcResult<"workspace.status">
  >;

  constructor(deps: {
    hub: {
      onChangedMessage(
        listener: (message: ServerChangedMessage) => void,
      ): () => void;
    };
    now?: () => number;
  }) {
    const clock = deps.now ?? Date.now;
    this.status = new EnvironmentReadCache({
      now: clock,
      ttlMs: DEFAULT_TTLS.status,
    });
    this.pullRequest = new EnvironmentReadCache({
      now: clock,
      ttlMs: DEFAULT_TTLS.pullRequest,
    });
    deps.hub.onChangedMessage((event) => this.handleHubChange(event));
  }

  invalidateEnvironment(environmentId: string): void {
    this.status.invalidateEnvironment(environmentId);
    this.pullRequest.invalidateEnvironment(environmentId);
  }

  invalidateHost(hostId: string): void {
    this.status.invalidateHost(hostId);
    this.pullRequest.invalidateHost(hostId);
  }

  private handleHubChange(event: ServerChangedMessage): void {
    if (
      event.entity === "environment" &&
      event.changes.some((kind) => !PASSIVE_ENVIRONMENT_CHANGES.has(kind))
    ) {
      this.invalidateEnvironment(event.id);
      return;
    }
    if (
      event.entity === "host" &&
      event.changes.some(
        (kind) => kind === "host-connected" || kind === "host-disconnected",
      )
    ) {
      this.invalidateHost(event.id);
    }
  }
}
