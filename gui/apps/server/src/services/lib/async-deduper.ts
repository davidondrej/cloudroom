export interface AsyncDeduper<TKey, TValue> {
  run(key: TKey, task: () => Promise<TValue>): Promise<TValue>;
}

export interface AsyncRerunner<TKey> {
  run(key: TKey, task: () => Promise<void>): Promise<void>;
}

interface LockStore<TKey> {
  get(key: TKey): Promise<unknown> | undefined;
  set(key: TKey, value: Promise<unknown>): unknown;
  delete(key: TKey): unknown;
}

export function createAsyncDeduper<TKey, TValue>(): AsyncDeduper<TKey, TValue> {
  const inFlight = new Map<TKey, Promise<TValue>>();

  return {
    run(key, task) {
      const existing = inFlight.get(key);
      if (existing !== undefined) return existing;

      let pending: Promise<TValue>;
      try {
        pending = task();
      } catch (error) {
        return Promise.reject(error);
      }

      const tracked = pending.finally(() => {
        if (inFlight.get(key) === tracked) inFlight.delete(key);
      });
      inFlight.set(key, tracked);
      return tracked;
    },
  };
}

export async function runSerialized<TKey, TValue>(
  locks: LockStore<TKey>,
  key: TKey,
  operation: () => Promise<TValue>,
): Promise<TValue> {
  const prior = locks.get(key);
  const turn =
    prior === undefined
      ? Promise.resolve().then(operation)
      : prior.then(operation, operation);
  const tail = turn.then(
    () => undefined,
    () => undefined,
  );
  locks.set(key, tail);

  try {
    return await turn;
  } finally {
    if (locks.get(key) === tail) locks.delete(key);
  }
}

export function createKeyedLock<TKey>(): <TValue>(
  key: TKey,
  operation: () => Promise<TValue>,
) => Promise<TValue> {
  const locks = new Map<TKey, Promise<unknown>>();
  return (key, operation) => runSerialized(locks, key, operation);
}

type RerunnerTask = () => Promise<void>;

interface RerunnerSlot {
  queued: RerunnerTask | null;
  settled: Promise<void>;
}

async function drainSlot<TKey>(
  slots: Map<TKey, RerunnerSlot>,
  key: TKey,
  slot: RerunnerSlot,
  initialTask: RerunnerTask,
): Promise<void> {
  let hasError = false;
  let firstError: unknown;
  let current: RerunnerTask | null = initialTask;

  while (current !== null) {
    slot.queued = null;
    try {
      await current();
    } catch (error) {
      if (!hasError) {
        hasError = true;
        firstError = error;
      }
    }
    current = slot.queued;
  }

  if (slots.get(key) === slot) slots.delete(key);
  if (hasError) throw firstError;
}

export function createAsyncRerunner<TKey>(): AsyncRerunner<TKey> {
  const slots = new Map<TKey, RerunnerSlot>();

  return {
    run(key, task) {
      const existing = slots.get(key);
      if (existing !== undefined) {
        existing.queued = task;
        return existing.settled;
      }

      let begin = (): void => {};
      const settled = new Promise<void>((resolve, reject) => {
        begin = () => {
          void drainSlot(slots, key, slot, task).then(resolve, reject);
        };
      });
      const slot: RerunnerSlot = { queued: null, settled };
      slots.set(key, slot);
      begin();
      return settled;
    },
  };
}
