import { isAbsolute } from "node:path";
import type { HostPathWatchChange, HostWatcher } from "@cloudroom/host-watcher";
import { summarizeError } from "./error-utils.js";
import type { HostDaemonLogger } from "./logger.js";

export const MAX_WATCHES_PER_WORKER = 256;
export const MAX_WATCH_CHANGED_PATHS = 4_096;
export const MAX_WATCH_BATCH_BYTES = 1024 * 1024;
export const MAX_WATCH_IGNORE_ENTRIES = 4_096;
export const MAX_WATCH_PATH_BYTES = 16 * 1024;
export const MIN_WATCH_DEBOUNCE_MS = 10;
export const MAX_WATCH_DEBOUNCE_MS = 5_000;
export const MAX_WATCH_WAIT_MS = 30_000;

export type HostWatchBatchEvent =
  | {
      readonly kind: "changed";
      readonly changes: readonly HostPathWatchChange[];
    }
  | { readonly kind: "rescan-required" }
  | { readonly kind: "watch-error"; readonly message: string };

export interface ValidatedWatchStartRequest {
  readonly watchId: string;
  readonly rootPath: string;
  readonly ignoredPaths: readonly string[];
  readonly debounceMs: number;
  readonly maxWaitMs: number;
}

export function parseWatchStartRequest(
  raw: Record<string, unknown>,
):
  | { readonly ok: true; readonly request: ValidatedWatchStartRequest }
  | { readonly ok: false; readonly watchId: string } {
  const rawWatchId = raw.watchId;
  const fallbackWatchId = typeof rawWatchId === "string" ? rawWatchId : "";
  const rootPath = raw.rootPath;
  const ignoredPaths = raw.ignoredPaths;
  const debounceMs = raw.debounceMs;
  const maxWaitMs = raw.maxWaitMs;

  if (
    typeof rawWatchId !== "string" ||
    rawWatchId.length === 0 ||
    typeof rootPath !== "string" ||
    !isAbsolute(rootPath) ||
    Buffer.byteLength(rootPath) > MAX_WATCH_PATH_BYTES ||
    !Array.isArray(ignoredPaths) ||
    ignoredPaths.length > MAX_WATCH_IGNORE_ENTRIES ||
    typeof debounceMs !== "number" ||
    !Number.isInteger(debounceMs) ||
    debounceMs < MIN_WATCH_DEBOUNCE_MS ||
    debounceMs > MAX_WATCH_DEBOUNCE_MS ||
    typeof maxWaitMs !== "number" ||
    !Number.isInteger(maxWaitMs) ||
    maxWaitMs < debounceMs ||
    maxWaitMs > MAX_WATCH_WAIT_MS
  ) {
    return { ok: false, watchId: fallbackWatchId };
  }

  const sanitizedIgnored: string[] = [];
  for (const item of ignoredPaths) {
    if (
      typeof item !== "string" ||
      Buffer.byteLength(item) > MAX_WATCH_PATH_BYTES
    ) {
      return { ok: false, watchId: fallbackWatchId };
    }
    sanitizedIgnored.push(item);
  }

  return {
    ok: true,
    request: {
      watchId: rawWatchId,
      rootPath,
      ignoredPaths: sanitizedIgnored,
      debounceMs,
      maxWaitMs,
    },
  };
}

export interface WatchEventBatcherOptions {
  readonly debounceMs: number;
  readonly maxWaitMs: number;
  readonly deliver: (sequence: number, event: HostWatchBatchEvent) => boolean;
}

export class WatchEventBatcher {
  private readonly pendingChanges = new Map<
    string,
    HostPathWatchChange["type"]
  >();
  private pendingRescan = false;
  private pendingError: string | null = null;
  private inFlightSequence: number | null = null;
  private nextSequence = 1;
  private debounceTimer: NodeJS.Timeout | null = null;
  private maxWaitTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private readonly options: WatchEventBatcherOptions) {}

  get isStopped(): boolean {
    return this.stopped;
  }

  enqueueChanges(changes: readonly HostPathWatchChange[]): void {
    if (this.stopped) return;

    for (const change of changes) {
      if (Buffer.byteLength(change.path) > MAX_WATCH_PATH_BYTES) {
        this.promoteToRescan();
        break;
      }
      this.pendingChanges.set(change.path, change.type);
      if (this.pendingChanges.size > MAX_WATCH_CHANGED_PATHS) {
        this.promoteToRescan();
        break;
      }
    }

    if (this.inFlightSequence !== null) return;
    this.armTimers();
  }

  signalRescanRequired(): void {
    if (this.stopped) return;
    this.promoteToRescan();
    this.flush();
  }

  signalWatchError(message: string): void {
    if (this.stopped) return;
    this.pendingError = message;
    this.flush();
  }

  acknowledge(sequence: number): void {
    if (this.stopped || this.inFlightSequence !== sequence) return;
    this.inFlightSequence = null;
    this.flush();
  }

  flush(): void {
    if (this.stopped || this.inFlightSequence !== null) return;
    this.clearTimers();

    const event = this.takeNextEvent();
    if (event === null) return;

    const sequence = this.nextSequence++;
    this.inFlightSequence = sequence;
    if (!this.options.deliver(sequence, event)) {
      this.inFlightSequence = null;
    }
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimers();
    this.pendingChanges.clear();
    this.pendingRescan = false;
    this.pendingError = null;
    this.inFlightSequence = null;
  }

  private promoteToRescan(): void {
    this.pendingChanges.clear();
    this.pendingRescan = true;
  }

  private armTimers(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.flush();
    }, this.options.debounceMs);
    this.debounceTimer.unref?.();

    if (this.maxWaitTimer === null) {
      this.maxWaitTimer = setTimeout(() => {
        this.flush();
      }, this.options.maxWaitMs);
      this.maxWaitTimer.unref?.();
    }
  }

  private clearTimers(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.maxWaitTimer !== null) {
      clearTimeout(this.maxWaitTimer);
      this.maxWaitTimer = null;
    }
  }

  private takeNextEvent(): HostWatchBatchEvent | null {
    if (this.pendingError !== null) {
      const message = this.pendingError;
      this.pendingError = null;
      return { kind: "watch-error", message };
    }
    if (this.pendingRescan) {
      this.pendingRescan = false;
      this.pendingChanges.clear();
      return { kind: "rescan-required" };
    }
    if (this.pendingChanges.size === 0) {
      return null;
    }

    const changes: HostPathWatchChange[] = [];
    let accumulatedBytes = 0;
    for (const [path, type] of this.pendingChanges) {
      const entryBytes = Buffer.byteLength(path) + 32;
      if (
        changes.length > 0 &&
        accumulatedBytes + entryBytes > MAX_WATCH_BATCH_BYTES
      ) {
        break;
      }
      accumulatedBytes += entryBytes;
      changes.push({ path, type });
      this.pendingChanges.delete(path);
    }
    return { kind: "changed", changes };
  }
}

interface RegisteredWatch {
  readonly batcher: WatchEventBatcher;
  stopUnderlying: () => void | Promise<void>;
}

export interface WorkerWatchRegistryOptions {
  readonly pluginId: string;
  readonly hostWatcher?: Pick<HostWatcher, "watchPathRoot">;
  readonly logger: Pick<HostDaemonLogger, "warn">;
  readonly isWorkerLive: () => boolean;
  readonly sendMessage: (message: object) => boolean;
  readonly onWatchStarted: () => void;
  readonly onWatchStopped: () => void;
}

export class WorkerWatchRegistry {
  private readonly entries = new Map<string, RegisteredWatch>();

  constructor(private readonly options: WorkerWatchRegistryOptions) {}

  get size(): number {
    return this.entries.size;
  }

  startFromMessage(raw: Record<string, unknown>): void {
    const parsed = parseWatchStartRequest(raw);
    if (!parsed.ok) {
      this.sendStartError(parsed.watchId, "invalid host watch options");
      return;
    }

    const { watchId, rootPath, ignoredPaths, debounceMs, maxWaitMs } =
      parsed.request;

    if (!this.options.isWorkerLive()) {
      this.sendStartError(watchId, "host worker is disposing");
      return;
    }
    if (this.entries.has(watchId)) {
      this.sendStartError(watchId, "duplicate host watch id");
      return;
    }
    if (this.entries.size >= MAX_WATCHES_PER_WORKER) {
      this.sendStartError(
        watchId,
        `host plugin has too many watches (maximum ${MAX_WATCHES_PER_WORKER})`,
      );
      return;
    }

    const watchPathRoot = this.options.hostWatcher?.watchPathRoot;
    if (watchPathRoot === undefined) {
      this.sendStartError(
        watchId,
        "host filesystem watch service is unavailable",
      );
      return;
    }

    const batcher = new WatchEventBatcher({
      debounceMs,
      maxWaitMs,
      deliver: (sequence, event) =>
        this.options.sendMessage({
          type: "watch-event",
          watchId,
          sequence,
          event,
        }),
    });
    const entry: RegisteredWatch = {
      batcher,
      stopUnderlying: () => undefined,
    };
    this.entries.set(watchId, entry);
    this.options.onWatchStarted();

    try {
      entry.stopUnderlying = watchPathRoot({
        rootPath,
        ignoredPaths: [...ignoredPaths],
        onChange: (changes) => batcher.enqueueChanges(changes),
        onReady: () => {
          if (!batcher.isStopped) {
            this.options.sendMessage({ type: "watch-ready", watchId });
          }
        },
        onRescanRequired: () => batcher.signalRescanRequired(),
        onWatchError: ({ message }) => batcher.signalWatchError(message),
      });
    } catch (error) {
      this.entries.delete(watchId);
      batcher.stop();
      this.sendStartError(watchId, summarizeError(error).errorMessage);
      this.options.onWatchStopped();
    }
  }

  acknowledge(watchId: string, sequence: number): void {
    this.entries.get(watchId)?.batcher.acknowledge(sequence);
  }

  async stop(watchId: string): Promise<void> {
    const entry = this.entries.get(watchId);
    if (entry === undefined) return;
    this.entries.delete(watchId);
    entry.batcher.stop();
    try {
      await entry.stopUnderlying();
    } catch (error) {
      this.options.logger.warn(
        { pluginId: this.options.pluginId, watchId, err: error },
        "Failed to stop host plugin filesystem watch",
      );
    } finally {
      this.options.onWatchStopped();
    }
  }

  async stopAll(): Promise<void> {
    const watchIds = [...this.entries.keys()];
    await Promise.all(watchIds.map((id) => this.stop(id)));
  }

  private sendStartError(watchId: string, error: string): void {
    this.options.sendMessage({ type: "watch-start-error", watchId, error });
  }
}
