interface QueuedWaiter<TResult, TMeta> {
  meta: TMeta;
  resolve: (value: TResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Shared keyed timeout-waiter registry for per-thread state observers
 * (active turns and goal-clear confirmations).
 */
export class KeyedWaiterRegistry<TResult, TMeta = undefined> {
  private readonly pending = new Map<
    string,
    Set<QueuedWaiter<TResult, TMeta>>
  >();

  enqueue(
    key: string,
    timeoutMs: number,
    fallback: TResult,
    meta: TMeta,
  ): Promise<TResult> {
    return new Promise<TResult>((resolve) => {
      const bucket = this.pending.get(key) ?? new Set();
      this.pending.set(key, bucket);
      const entry: QueuedWaiter<TResult, TMeta> = {
        meta,
        resolve,
        timer: setTimeout(() => {
          bucket.delete(entry);
          if (bucket.size === 0) {
            this.pending.delete(key);
          }
          resolve(fallback);
        }, timeoutMs),
      };
      bucket.add(entry);
    });
  }

  settleKey(key: string, computeValue: (meta: TMeta) => TResult): void {
    const bucket = this.pending.get(key);
    if (!bucket) return;
    this.pending.delete(key);
    for (const entry of bucket) {
      clearTimeout(entry.timer);
      entry.resolve(computeValue(entry.meta));
    }
  }

  settleAll(value: TResult): void {
    const allBuckets = [...this.pending.values()];
    this.pending.clear();
    for (const bucket of allBuckets) {
      for (const entry of bucket) {
        clearTimeout(entry.timer);
        entry.resolve(value);
      }
    }
  }
}
