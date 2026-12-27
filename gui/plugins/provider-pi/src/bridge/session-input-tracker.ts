export type PiQueueChannel = "followUp" | "steering";

export interface TrackedQueueItem {
  readonly channel: PiQueueChannel;
  readonly runEpoch: number;
  queuedText: string | null;
  readonly settle: (error?: Error) => void;
}

export interface InputConsumptionHandle {
  readonly item: TrackedQueueItem;
  readonly promise: Promise<void>;
}

function buildFrequencyMap(items: readonly string[]): Map<string, number> {
  const freq = new Map<string, number>();
  for (const text of items) {
    freq.set(text, (freq.get(text) ?? 0) + 1);
  }
  return freq;
}

function readStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const list: string[] = [];
  for (const item of raw) {
    if (typeof item === "string") list.push(item);
  }
  return list;
}

class ChannelQueueLedger {
  private readonly entries = new Set<TrackedQueueItem>();
  private previousCounts = new Map<string, number>();

  constructor(private readonly channel: PiQueueChannel) {}

  add(runEpoch: number): InputConsumptionHandle {
    let settled = false;
    let resolveFn!: () => void;
    let rejectFn!: (error: Error) => void;
    const promise = new Promise<void>((res, rej) => {
      resolveFn = res;
      rejectFn = rej;
    });
    void promise.catch(() => undefined);

    const item: TrackedQueueItem = {
      channel: this.channel,
      runEpoch,
      queuedText: null,
      settle: (error?: Error) => {
        if (settled) return;
        settled = true;
        this.entries.delete(item);
        if (error) rejectFn(error);
        else resolveFn();
      },
    };
    this.entries.add(item);
    return { item, promise };
  }

  hasPending(): boolean {
    return this.entries.size > 0;
  }

  snapshotPending(): TrackedQueueItem[] {
    return [...this.entries];
  }

  rejectWhere(
    predicate: (entry: TrackedQueueItem) => boolean,
    message: string,
  ): void {
    const targets = [...this.entries].filter(predicate);
    for (const target of targets) {
      target.settle(new Error(message));
    }
  }

  reconcileSnapshot(nextItems: readonly string[]): void {
    const nextCounts = buildFrequencyMap(nextItems);

    // 1. Newly queued entries: claim unclaimed registrations in FIFO insertion order.
    for (const [text, nextCount] of nextCounts) {
      const added = nextCount - (this.previousCounts.get(text) ?? 0);
      for (let i = 0; i < added; i += 1) {
        const unclaimed = this.findEntry((entry) => entry.queuedText === null);
        if (!unclaimed) break;
        unclaimed.queuedText = text;
      }
    }

    // 2. Removed entries: resolve matching queued registrations.
    for (const [text, prevCount] of this.previousCounts) {
      const removed = prevCount - (nextCounts.get(text) ?? 0);
      for (let i = 0; i < removed; i += 1) {
        const matched = this.findEntry((entry) => entry.queuedText === text);
        if (matched) matched.settle();
      }
    }

    this.previousCounts = nextCounts;
  }

  private findEntry(
    predicate: (entry: TrackedQueueItem) => boolean,
  ): TrackedQueueItem | undefined {
    for (const entry of this.entries) {
      if (predicate(entry)) return entry;
    }
    return undefined;
  }
}

/**
 * Tracks queued `followUp` and `steering` prompts per run epoch, diffs Pi's
 * `queue_update` snapshots via frequency maps, and scopes `agent_end` steering
 * drop probes strictly to the ended run's captured entries.
 */
export class PiSessionInputTracker {
  private readonly channels: Record<PiQueueChannel, ChannelQueueLedger> = {
    followUp: new ChannelQueueLedger("followUp"),
    steering: new ChannelQueueLedger("steering"),
  };
  private runEpoch = 0;
  private activeProbeSeq = 0;
  private retryActive = false;

  constructor(private readonly probeIsStreaming: () => Promise<boolean>) {}

  register(channel: PiQueueChannel): InputConsumptionHandle {
    return this.channels[channel].add(this.runEpoch);
  }

  resolveItem(item: TrackedQueueItem): void {
    item.settle();
  }

  rejectItem(item: TrackedQueueItem, error: Error): void {
    item.settle(error);
  }

  rejectAll(message: string, channel?: PiQueueChannel): void {
    this.activeProbeSeq += 1;
    if (channel !== undefined) {
      this.channels[channel].rejectWhere(() => true, message);
      return;
    }
    this.channels.followUp.rejectWhere(() => true, message);
    this.channels.steering.rejectWhere(() => true, message);
  }

  observeEvent(event: Record<string, unknown> & { type: string }): void {
    switch (event.type) {
      case "agent_start":
        this.runEpoch += 1;
        this.activeProbeSeq += 1;
        break;
      case "queue_update":
        this.channels.steering.reconcileSnapshot(
          readStringArray(event["steering"]),
        );
        this.channels.followUp.reconcileSnapshot(
          readStringArray(event["followUp"]),
        );
        break;
      case "agent_end":
        if (event["willRetry"] !== true) {
          this.scheduleEndOfRunSteerCheck();
        }
        break;
      case "auto_retry_start":
        this.retryActive = true;
        this.activeProbeSeq += 1;
        break;
      case "auto_retry_end":
        this.retryActive = false;
        if (event["success"] !== true) {
          this.rejectAll(
            "Pi auto retry ended before steer was consumed",
            "steering",
          );
        }
        break;
    }
  }

  private scheduleEndOfRunSteerCheck(): void {
    const candidates = this.channels.steering.snapshotPending();
    if (candidates.length === 0) return;

    const endedEpoch = this.runEpoch;
    const probeSeq = ++this.activeProbeSeq;
    const candidateSet = new Set(candidates);

    void this.probeIsStreaming()
      .catch(() => false)
      .then((stillStreaming) => {
        if (this.activeProbeSeq !== probeSeq) return;
        if (this.retryActive || stillStreaming) return;
        this.channels.steering.rejectWhere(
          (entry) => candidateSet.has(entry) && entry.runEpoch <= endedEpoch,
          "Pi turn ended before steer was consumed",
        );
      });
  }
}
