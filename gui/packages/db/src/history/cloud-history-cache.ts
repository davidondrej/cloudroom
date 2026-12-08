import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

export const DEFAULT_CLOUD_HISTORY_CACHE_MAX_BYTES = 100 * 1024 * 1024;

export interface CloudHistoryCacheEntry<TRecord = unknown> {
  cursor: number;
  /** True only when records cover contiguously from sequence 0 (safe to hydrate from cursor=0). */
  fromStart: boolean;
  records: TRecord[];
  sessionId: string;
  updatedAt: number;
}

export interface CloudHistoryCacheOptions {
  maxBytes?: number;
  rootDir: string;
}

function safeFileName(threadId: string): string {
  return `${threadId.replace(/[^a-zA-Z0-9._-]/gu, "_")}.jsonl.gz`;
}

/**
 * Bounded ~100 MiB compressed LRU disk cache for Cloud thread history (ADR 20261208-123313).
 * Keeps Cloud history out of SQLite `events` while making reopened sleeping/archived Cloud threads
 * load fast without refetching the entire R2 history on every open.
 */
export class CloudHistoryCache {
  private readonly rootDir: string;
  private readonly maxBytes: number;

  constructor(options: CloudHistoryCacheOptions) {
    this.rootDir = options.rootDir;
    this.maxBytes = options.maxBytes ?? DEFAULT_CLOUD_HISTORY_CACHE_MAX_BYTES;
  }

  private filePath(threadId: string): string {
    return join(this.rootDir, safeFileName(threadId));
  }

  get<TRecord = unknown>(
    threadId: string,
    sessionId: string,
  ): CloudHistoryCacheEntry<TRecord> | null {
    const target = this.filePath(threadId);
    if (!existsSync(target)) return null;
    try {
      const raw = gunzipSync(readFileSync(target)).toString("utf8");
      const entry = JSON.parse(raw) as CloudHistoryCacheEntry<TRecord>;
      if (entry.sessionId !== sessionId || !Array.isArray(entry.records)) {
        return null;
      }
      const normalized: CloudHistoryCacheEntry<TRecord> = {
        ...entry,
        fromStart: entry.fromStart === true,
      };
      const now = new Date();
      try {
        utimesSync(target, now, now);
      } catch {
        // Ignore mtime touch failure on read-only filesystems.
      }
      return normalized;
    } catch {
      rmSync(target, { force: true });
      return null;
    }
  }

  put<TRecord extends { sequence: number }>(
    threadId: string,
    sessionId: string,
    incomingRecords: readonly TRecord[],
    options: { fetchedAfter?: number } = {},
  ): { bytes: number; cursor: number } {
    if (incomingRecords.length === 0) {
      return { bytes: 0, cursor: 0 };
    }
    mkdirSync(this.rootDir, { recursive: true });
    const existing = this.get<TRecord>(threadId, sessionId);
    const fetchedAfter = options.fetchedAfter;
    const minIncomingSeq = incomingRecords.reduce(
      (min, record) => Math.min(min, record.sequence),
      Infinity,
    );
    const isFromStart =
      fetchedAfter === 0 ||
      (fetchedAfter === undefined && minIncomingSeq <= 1) ||
      (existing?.fromStart === true &&
        ((fetchedAfter !== undefined && fetchedAfter <= existing.cursor) ||
          (fetchedAfter === undefined && minIncomingSeq <= existing.cursor + 1)));
    if (!isFromStart) {
      // Never persist a non-contiguous tail slice that could trick cursor=0 replay into skipping the start.
      return { bytes: 0, cursor: existing?.cursor ?? 0 };
    }
    const bySeq = new Map<number, TRecord>();
    if (existing?.fromStart) {
      for (const record of existing.records) {
        bySeq.set(record.sequence, record);
      }
    }
    for (const record of incomingRecords) {
      bySeq.set(record.sequence, record);
    }
    const merged = [...bySeq.values()].sort((a, b) => a.sequence - b.sequence);
    const cursor = merged[merged.length - 1]?.sequence ?? 0;
    const payload: CloudHistoryCacheEntry<TRecord> = {
      cursor,
      fromStart: true,
      records: merged,
      sessionId,
      updatedAt: Date.now(),
    };
    const gz = gzipSync(Buffer.from(JSON.stringify(payload), "utf8"), { level: 6 });
    const target = this.filePath(threadId);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, gz);
    renameSync(tmp, target);
    this.evictOverBudget();
    return { bytes: gz.byteLength, cursor };
  }

  delete(threadId: string): void {
    rmSync(this.filePath(threadId), { force: true });
  }

  private evictOverBudget(): void {
    if (!existsSync(this.rootDir)) return;
    const files: { mtimeMs: number; path: string; size: number }[] = [];
    let totalBytes = 0;
    for (const entry of readdirSync(this.rootDir)) {
      if (!entry.endsWith(".jsonl.gz")) continue;
      const fullPath = join(this.rootDir, entry);
      try {
        const info = statSync(fullPath);
        totalBytes += info.size;
        files.push({ mtimeMs: info.mtimeMs, path: fullPath, size: info.size });
      } catch {
        // Ignore racing deletes.
      }
    }
    if (totalBytes <= this.maxBytes) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const file of files) {
      if (totalBytes <= this.maxBytes) break;
      rmSync(file.path, { force: true });
      totalBytes -= file.size;
    }
  }
}
