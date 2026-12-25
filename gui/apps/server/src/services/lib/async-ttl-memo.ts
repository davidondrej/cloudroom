import { createAsyncDeduper } from "./async-deduper.js";

export interface AsyncTtlMemo<TKey, TValue> {
  clear(): void;
  run(key: TKey, task: () => Promise<TValue>): Promise<TValue>;
}

interface AsyncTtlMemoOptions {
  ttlMs: number;
  now?: () => number;
}

interface CachedMemoValue<TValue> {
  expiresAt: number;
  value: TValue;
}

export function createAsyncTtlMemo<TKey, TValue>({
  ttlMs,
  now = Date.now,
}: AsyncTtlMemoOptions): AsyncTtlMemo<TKey, TValue> {
  const entries = new Map<TKey, CachedMemoValue<TValue>>();
  let inFlight = createAsyncDeduper<TKey, TValue>();
  let generation = 0;

  function evictExpired(timestamp: number): void {
    for (const [entryKey, entry] of entries) {
      if (entry.expiresAt <= timestamp) {
        entries.delete(entryKey);
      }
    }
  }

  return {
    clear() {
      generation += 1;
      entries.clear();
      inFlight = createAsyncDeduper<TKey, TValue>();
    },
    run(key, task) {
      const timestamp = now();
      const cached = entries.get(key);
      if (cached !== undefined) {
        if (cached.expiresAt > timestamp) {
          return Promise.resolve(cached.value);
        }
        entries.delete(key);
      }

      const runGeneration = generation;
      return inFlight.run(key, async () => {
        const value = await task();
        if (generation === runGeneration) {
          const settledAt = now();
          evictExpired(settledAt);
          entries.set(key, { expiresAt: settledAt + ttlMs, value });
        }
        return value;
      });
    },
  };
}
