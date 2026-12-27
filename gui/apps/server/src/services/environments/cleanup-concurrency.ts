const GLOBAL_SLOT_CAP = 4;

interface CleanupTask {
  hostKey: string | null;
  reject: (reason: unknown) => void;
  resolve: () => void;
  work: () => Promise<void>;
}

/**
 * Coordinates environment cleanup concurrency per database: at most 4 cleanups
 * run globally, and at most 1 cleanup runs per host at any time.
 */
class CleanupSlotScheduler {
  private readonly activeHosts = new Set<string | null>();
  private readonly queuesByHost = new Map<string | null, CleanupTask[]>();
  private readonly hostOrder: Array<string | null> = [];
  private activeGlobal = 0;

  schedule(hostKey: string | null, work: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let bucket = this.queuesByHost.get(hostKey);
      if (bucket === undefined) {
        bucket = [];
        this.queuesByHost.set(hostKey, bucket);
        this.hostOrder.push(hostKey);
      }
      bucket.push({ hostKey, reject, resolve, work });
      this.pump();
    });
  }

  private dequeueEligible(): CleanupTask | null {
    for (let idx = 0; idx < this.hostOrder.length; idx += 1) {
      const hostKey = this.hostOrder[idx]!;
      if (this.activeHosts.has(hostKey)) {
        continue;
      }
      const bucket = this.queuesByHost.get(hostKey);
      if (bucket === undefined || bucket.length === 0) {
        this.hostOrder.splice(idx, 1);
        this.queuesByHost.delete(hostKey);
        idx -= 1;
        continue;
      }
      const next = bucket.shift()!;
      if (bucket.length === 0) {
        this.hostOrder.splice(idx, 1);
        this.queuesByHost.delete(hostKey);
      } else {
        // Round-robin fairness across hosts waiting for global slots.
        this.hostOrder.splice(idx, 1);
        this.hostOrder.push(hostKey);
      }
      return next;
    }
    return null;
  }

  private pump(): void {
    while (this.activeGlobal < GLOBAL_SLOT_CAP) {
      const task = this.dequeueEligible();
      if (task === null) {
        return;
      }
      this.startTask(task);
    }
  }

  private startTask(task: CleanupTask): void {
    this.activeGlobal += 1;
    this.activeHosts.add(task.hostKey);

    let promise: Promise<void>;
    try {
      promise = task.work();
    } catch (syncErr) {
      this.releaseHost(task.hostKey);
      task.reject(syncErr);
      return;
    }

    promise.then(
      () => {
        this.releaseHost(task.hostKey);
        task.resolve();
      },
      (err: unknown) => {
        this.releaseHost(task.hostKey);
        task.reject(err);
      },
    );
  }

  private releaseHost(hostKey: string | null): void {
    this.activeGlobal -= 1;
    this.activeHosts.delete(hostKey);
    this.pump();
  }
}

const schedulers = new WeakMap<object, CleanupSlotScheduler>();

export function withEnvironmentCleanupSlot(
  db: object,
  hostId: string | null,
  run: () => Promise<void>,
): Promise<void> {
  let scheduler = schedulers.get(db);
  if (scheduler === undefined) {
    scheduler = new CleanupSlotScheduler();
    schedulers.set(db, scheduler);
  }
  return scheduler.schedule(hostId, run);
}
