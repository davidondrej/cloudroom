import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { ThreadEventType } from "@cloudroom/domain";
import type { StoredEventRow } from "../data/events.js";
import {
  COMPLETED_EVENT_OUTPUT_RETAINED_HEAD_CHARS,
  COMPLETED_EVENT_OUTPUT_RETAINED_TAIL_CHARS,
  COMPLETED_EVENT_OUTPUT_TRUNCATION_THRESHOLD_CHARS,
} from "../retained-event-output.js";
import { isLiveStreamEventType } from "./live-stream-buffer.js";

const SEGMENT_FILE_PATTERN = /^(\d{20})-(\d{20})\.jsonl\.gz$/u;
const TAIL_FILE_NAME = "tail.jsonl";
const META_FILE_NAME = "meta.json";
const DEFAULT_MAX_CACHED_THREADS = 32;
const DEFAULT_MAX_CACHED_BYTES = 32 * 1024 * 1024;
const AUTO_COMPACT_TAIL_ROWS = 512;
const AUTO_COMPACT_TAIL_BYTES = 1024 * 1024;

export interface ThreadHistoryMeta {
  count: number;
  lastCompactedSeq: number;
  maxSeq: number;
  migratedAt: number | null;
  segments?: string[];
  version: 1;
}

export interface ThreadHistoryStoreOptions {
  maxCachedBytes?: number;
  maxCachedThreads?: number;
  rootDir: string;
}

export interface ReadThreadHistoryRangeArgs {
  afterSequence?: number;
  beforeSequence?: number;
  limit?: number;
  order?: "asc" | "desc";
  types?: readonly ThreadEventType[];
}

interface CachedThreadHistory {
  approxBytes: number;
  rows: StoredEventRow[];
}

function padSequence(seq: number): string {
  return String(Math.max(0, Math.trunc(seq))).padStart(20, "0");
}

function segmentFileName(firstSeq: number, lastSeq: number): string {
  return `${padSequence(firstSeq)}-${padSequence(lastSeq)}.jsonl.gz`;
}

function safeThreadDirName(threadId: string): string {
  // Thread IDs are alphanumeric + underscore/dash; strip path separators defensively.
  return threadId.replace(/[^a-zA-Z0-9._-]/gu, "_");
}

function fsyncDirSync(dirPath: string): void {
  try {
    const fd = openSync(dirPath, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Directory fsync is unsupported on Windows and some virtual filesystems.
  }
}

function atomicWriteFileSync(filePath: string, data: string | Buffer, fsyncFile = false): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  if (fsyncFile) {
    const fd = openSync(tmpPath, "w");
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } else {
    writeFileSync(tmpPath, data);
  }
  renameSync(tmpPath, filePath);
  if (fsyncFile) {
    fsyncDirSync(dirname(filePath));
  }
}

function truncateOversizedField(value: unknown): { changed: boolean; value: unknown } {
  const raw = typeof value === "string" ? value : value !== null && typeof value === "object" ? JSON.stringify(value) : null;
  if (raw === null || raw.length <= COMPLETED_EVENT_OUTPUT_TRUNCATION_THRESHOLD_CHARS) {
    return { changed: false, value };
  }
  const omitted =
    raw.length -
    COMPLETED_EVENT_OUTPUT_RETAINED_HEAD_CHARS -
    COMPLETED_EVENT_OUTPUT_RETAINED_TAIL_CHARS;
  return {
    changed: true,
    value: `${raw.slice(0, COMPLETED_EVENT_OUTPUT_RETAINED_HEAD_CHARS)}\n\n... [${omitted.toLocaleString("en-US")} characters omitted] ...\n\n${raw.slice(-COMPLETED_EVENT_OUTPUT_RETAINED_TAIL_CHARS)}`,
  };
}

/** Ensures no oversized (>32 KB) string or JSON-object tool output bloats a per-thread journal. */
export function compactEventRowForJournal(row: StoredEventRow): StoredEventRow {
  if (
    row.type !== "item/completed" ||
    row.data.length <= COMPLETED_EVENT_OUTPUT_TRUNCATION_THRESHOLD_CHARS
  ) {
    return row;
  }
  try {
    const parsed = JSON.parse(row.data) as Record<string, unknown>;
    const item = parsed.item;
    if (item === null || typeof item !== "object") return row;
    const itemRecord = item as Record<string, unknown>;
    let changed = false;
    for (const key of ["aggregatedOutput", "result", "resultText"] as const) {
      if (key in itemRecord) {
        const result = truncateOversizedField(itemRecord[key]);
        if (result.changed) {
          itemRecord[key] = result.value;
          changed = true;
        }
      }
    }
    return changed ? { ...row, data: JSON.stringify(parsed) } : row;
  } catch {
    return row;
  }
}

/**
 * Drops superseded `item/started` rows and streaming deltas whose item already completed,
 * while preserving materialized deltas for interrupted/uncompleted replies.
 */
export function filterRowsForJournalSnapshot(rows: readonly StoredEventRow[]): StoredEventRow[] {
  const completedItems = new Set<string>();
  for (const row of rows) {
    if (
      (row.type === "item/completed" || row.type === "item/backgroundTask/completed") &&
      row.itemId !== null
    ) {
      completedItems.add(row.itemId);
    }
  }
  const result: StoredEventRow[] = [];
  for (const row of rows) {
    if (
      isLiveStreamEventType(row.type) &&
      row.itemId !== null &&
      completedItems.has(row.itemId)
    ) {
      continue;
    }
    if (row.type === "item/started" && row.itemId !== null && completedItems.has(row.itemId)) {
      continue;
    }
    result.push(compactEventRowForJournal(row));
  }
  return result;
}

function parseJsonl(text: string): StoredEventRow[] {
  const rows: StoredEventRow[] = [];
  for (const line of text.split("\n")) {
    if (line.length === 0) continue;
    try {
      rows.push(JSON.parse(line) as StoredEventRow);
    } catch {
      // Ignore a trailing half-written line after a hard crash.
    }
  }
  return rows;
}

function serializeJsonl(rows: readonly StoredEventRow[]): string {
  return rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length > 0 ? "\n" : "");
}

function estimateRowsBytes(rows: readonly StoredEventRow[]): number {
  let bytes = 0;
  for (const row of rows) {
    bytes += row.data.length + 128;
  }
  return bytes;
}

/**
 * Per-thread compressed `.jsonl.gz` history journal matching Rust Core's `core/src/session/outbox.rs`
 * layout (ADR 20261208-123313).
 *
 * Layout under `<rootDir>/<threadId>/`:
 * - `<first20>-<last20>.jsonl.gz` immutable compressed segments
 * - `tail.jsonl` active append log, compacted into `.jsonl.gz` automatically
 * - `meta.json` atomic thread metadata (`maxSeq`, `count`, `migratedAt`)
 */
export class ThreadHistoryStore {
  private readonly rootDir: string;
  private readonly maxCachedThreads: number;
  private readonly maxCachedBytes: number;
  private readonly cache = new Map<string, CachedThreadHistory>();
  private cachedBytes = 0;
  private readonly generations = new Map<string, number>();
  private readonly pendingOps = new Map<string, Promise<void>>();
  private readonly tailCounts = new Map<string, number>();

  constructor(options: ThreadHistoryStoreOptions) {
    this.rootDir = options.rootDir;
    this.maxCachedThreads = options.maxCachedThreads ?? DEFAULT_MAX_CACHED_THREADS;
    this.maxCachedBytes = options.maxCachedBytes ?? DEFAULT_MAX_CACHED_BYTES;
  }

  private threadDir(threadId: string): string {
    return join(this.rootDir, safeThreadDirName(threadId));
  }

  private bumpGeneration(threadId: string): number {
    const next = (this.generations.get(threadId) ?? 0) + 1;
    this.generations.set(threadId, next);
    return next;
  }

  private getGeneration(threadId: string): number {
    return this.generations.get(threadId) ?? 0;
  }

  private setCache(threadId: string, rows: StoredEventRow[]): void {
    const existing = this.cache.get(threadId);
    if (existing) {
      this.cachedBytes -= existing.approxBytes;
      this.cache.delete(threadId);
    }
    const approxBytes = estimateRowsBytes(rows);
    if (approxBytes > this.maxCachedBytes) return;
    this.cache.set(threadId, { approxBytes, rows });
    this.cachedBytes += approxBytes;
    while (
      this.cache.size > this.maxCachedThreads ||
      this.cachedBytes > this.maxCachedBytes
    ) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      if (oldest) this.cachedBytes -= oldest.approxBytes;
    }
  }

  private deleteCache(threadId: string): void {
    const existing = this.cache.get(threadId);
    if (existing) {
      this.cachedBytes -= existing.approxBytes;
      this.cache.delete(threadId);
    }
  }

  readMeta(threadId: string): ThreadHistoryMeta | null {
    const metaPath = join(this.threadDir(threadId), META_FILE_NAME);
    if (!existsSync(metaPath)) return null;
    try {
      return JSON.parse(readFileSync(metaPath, "utf8")) as ThreadHistoryMeta;
    } catch {
      return null;
    }
  }

  hasHistory(threadId: string): boolean {
    return existsSync(join(this.threadDir(threadId), META_FILE_NAME));
  }

  hasTail(threadId: string): boolean {
    return existsSync(join(this.threadDir(threadId), TAIL_FILE_NAME));
  }

  /**
   * Verifies directly on disk (bypassing RAM cache) that every `.jsonl.gz` segment and
   * `tail.jsonl` decompresses cleanly, parses valid rows owned by `threadId`, and matches
   * `meta.json`. Also returns `salvagedRows` from intact segments/lines when `ok` is false
   * so recovery never discards readable compressed history.
   */
  verifyIntegritySync(threadId: string): {
    ok: boolean;
    rows: StoredEventRow[];
    salvagedRows: StoredEventRow[];
    sequences: Set<number>;
  } {
    const meta = this.readMeta(threadId);
    const dir = this.threadDir(threadId);
    if (!meta || !existsSync(dir)) {
      return { ok: false, rows: [], salvagedRows: [], sequences: new Set() };
    }
    const isValidRow = (value: unknown): value is StoredEventRow => {
      if (!value || typeof value !== "object") return false;
      const r = value as Partial<StoredEventRow>;
      return (
        r.threadId === threadId &&
        typeof r.id === "string" &&
        r.id.length > 0 &&
        typeof r.sequence === "number" &&
        Number.isInteger(r.sequence) &&
        r.sequence > 0 &&
        typeof r.type === "string" &&
        typeof r.data === "string"
      );
    };

    const bySeq = new Map<number, StoredEventRow>();
    let damaged = false;
    try {
      const segments: { file: string; first: number }[] = [];
      let hasTail = false;
      for (const entry of readdirSync(dir)) {
        if (entry === TAIL_FILE_NAME) {
          hasTail = true;
          continue;
        }
        const match = SEGMENT_FILE_PATTERN.exec(entry);
        if (match) {
          segments.push({ file: entry, first: Number(match[1]) });
        }
      }
      segments.sort((a, b) => a.first - b.first);

      if (meta.segments && meta.segments.length > 0) {
        const present = new Set(segments.map((s) => s.file));
        for (const expectedSeg of meta.segments) {
          if (!present.has(expectedSeg)) {
            damaged = true;
          }
        }
      }

      for (const seg of segments) {
        try {
          const text = gunzipSync(readFileSync(join(dir, seg.file))).toString("utf8");
          for (const line of text.split("\n")) {
            if (line.length === 0) continue;
            try {
              const parsed: unknown = JSON.parse(line);
              if (!isValidRow(parsed)) {
                damaged = true;
                continue;
              }
              bySeq.set(parsed.sequence, parsed);
            } catch {
              damaged = true;
            }
          }
        } catch {
          damaged = true;
        }
      }
      if (hasTail) {
        try {
          const tailText = readFileSync(join(dir, TAIL_FILE_NAME), "utf8");
          for (const line of tailText.split("\n")) {
            if (line.length === 0) continue;
            try {
              const parsed: unknown = JSON.parse(line);
              if (!isValidRow(parsed)) {
                damaged = true;
                continue;
              }
              bySeq.set(parsed.sequence, parsed);
            } catch {
              damaged = true;
            }
          }
        } catch {
          damaged = true;
        }
      }
      const rows = [...bySeq.values()].sort((a, b) => a.sequence - b.sequence);
      const maxSeq = rows.length > 0 ? rows[rows.length - 1]!.sequence : 0;
      if (meta.count > 0 && (rows.length === 0 || maxSeq < meta.maxSeq)) {
        damaged = true;
      }
      if (damaged) {
        this.deleteCache(threadId);
        return { ok: false, rows: [], salvagedRows: rows, sequences: new Set() };
      }
      this.setCache(threadId, rows);
      return { ok: true, rows, salvagedRows: rows, sequences: new Set(bySeq.keys()) };
    } catch {
      this.deleteCache(threadId);
      const salvaged = [...bySeq.values()].sort((a, b) => a.sequence - b.sequence);
      return { ok: false, rows: [], salvagedRows: salvaged, sequences: new Set() };
    }
  }

  getMaxSequence(threadId: string): number {
    const cached = this.cache.get(threadId);
    if (cached && cached.rows.length > 0) {
      return cached.rows[cached.rows.length - 1]!.sequence;
    }
    return this.readMeta(threadId)?.maxSeq ?? 0;
  }

  readAll(threadId: string): StoredEventRow[] {
    const cached = this.cache.get(threadId);
    if (cached) {
      // Refresh LRU position.
      this.cache.delete(threadId);
      this.cache.set(threadId, cached);
      return cached.rows;
    }

    const dir = this.threadDir(threadId);
    if (!existsSync(dir)) return [];

    const segments: { file: string; first: number }[] = [];
    let hasTail = false;
    for (const entry of readdirSync(dir)) {
      if (entry === TAIL_FILE_NAME) {
        hasTail = true;
        continue;
      }
      const match = SEGMENT_FILE_PATTERN.exec(entry);
      if (match) {
        segments.push({ file: entry, first: Number(match[1]) });
      }
    }
    segments.sort((a, b) => a.first - b.first);

    const bySeq = new Map<number, StoredEventRow>();
    for (const seg of segments) {
      const compressed = readFileSync(join(dir, seg.file));
      const text = gunzipSync(compressed).toString("utf8");
      for (const row of parseJsonl(text)) {
        bySeq.set(row.sequence, row);
      }
    }
    if (hasTail) {
      const tailText = readFileSync(join(dir, TAIL_FILE_NAME), "utf8");
      for (const row of parseJsonl(tailText)) {
        bySeq.set(row.sequence, row);
      }
    }

    const rows = [...bySeq.values()].sort((a, b) => a.sequence - b.sequence);
    this.setCache(threadId, rows);
    return rows;
  }

  readRange(threadId: string, args: ReadThreadHistoryRangeArgs = {}): StoredEventRow[] {
    const typeSet = args.types && args.types.length > 0 ? new Set(args.types) : null;
    const filtered: StoredEventRow[] = [];
    for (const row of this.readAll(threadId)) {
      if (args.afterSequence !== undefined && row.sequence <= args.afterSequence) continue;
      if (args.beforeSequence !== undefined && row.sequence >= args.beforeSequence) continue;
      if (typeSet !== null && !typeSet.has(row.type)) continue;
      filtered.push(row);
    }
    if (args.order === "desc") {
      filtered.reverse();
    }
    if (args.limit !== undefined && args.limit >= 0 && filtered.length > args.limit) {
      return filtered.slice(0, args.limit);
    }
    return filtered;
  }

  /**
   * Atomically writes a verified compressed snapshot for a thread (used by background migration).
   * Fsyncs the `.jsonl.gz` file and `meta.json`, then reads back and verifies the row count.
   */
  writeSnapshotSync(
    threadId: string,
    rawRows: readonly StoredEventRow[],
    options: { migratedAt?: number | null } = {},
  ): { compressedBytes: number; count: number; maxSeq: number } {
    this.bumpGeneration(threadId);
    const dir = this.threadDir(threadId);
    mkdirSync(dir, { recursive: true });

    const rows = [...filterRowsForJournalSnapshot(rawRows)].sort(
      (a, b) => a.sequence - b.sequence,
    );
    const maxSeq = rows.length > 0 ? rows[rows.length - 1]!.sequence : 0;

    // Write new segment before cleaning up any prior segments so a crash never leaves an empty folder.
    let compressedBytes = 0;
    let newSegmentName: string | null = null;
    if (rows.length > 0) {
      newSegmentName = segmentFileName(rows[0]!.sequence, maxSeq);
      const gz = gzipSync(Buffer.from(serializeJsonl(rows), "utf8"), { level: 6 });
      compressedBytes = gz.byteLength;
      const segPath = join(dir, newSegmentName);
      atomicWriteFileSync(segPath, gz, true);

      // Verify readability and exact row count before marking migrated.
      const verified = parseJsonl(gunzipSync(readFileSync(segPath)).toString("utf8"));
      if (verified.length !== rows.length) {
        throw new Error(
          `Snapshot verification failed for ${threadId}: expected ${rows.length} rows, got ${verified.length}`,
        );
      }
    }

    for (const entry of readdirSync(dir)) {
      if (entry === newSegmentName || entry === META_FILE_NAME) continue;
      if (entry === TAIL_FILE_NAME || SEGMENT_FILE_PATTERN.test(entry) || entry.endsWith(".tmp")) {
        rmSync(join(dir, entry), { force: true });
      }
    }

    const meta: ThreadHistoryMeta = {
      count: rows.length,
      lastCompactedSeq: maxSeq,
      maxSeq,
      migratedAt: options.migratedAt ?? Date.now(),
      segments: newSegmentName ? [newSegmentName] : [],
      version: 1,
    };
    atomicWriteFileSync(join(dir, META_FILE_NAME), JSON.stringify(meta), true);
    this.tailCounts.set(threadId, 0);
    this.setCache(threadId, rows);
    return { compressedBytes, count: rows.length, maxSeq };
  }

  /** Appends settled rows to `tail.jsonl` and schedules background gzip compaction when large. */
  appendSync(threadId: string, rawRows: readonly StoredEventRow[]): void {
    const completedInBatch = new Set<string>();
    for (const row of rawRows) {
      if (
        (row.type === "item/completed" || row.type === "item/backgroundTask/completed") &&
        row.itemId !== null
      ) {
        completedInBatch.add(row.itemId);
      }
    }
    const rows = rawRows
      .filter(
        (row) =>
          !(
            isLiveStreamEventType(row.type) &&
            row.itemId !== null &&
            completedInBatch.has(row.itemId)
          ),
      )
      .map(compactEventRowForJournal);
    if (rows.length === 0) return;

    const dir = this.threadDir(threadId);
    mkdirSync(dir, { recursive: true });
    const tailPath = join(dir, TAIL_FILE_NAME);
    appendFileSync(tailPath, serializeJsonl(rows), "utf8");

    const prevMeta = this.readMeta(threadId);
    const maxIncoming = rows.reduce((max, row) => Math.max(max, row.sequence), 0);
    const meta: ThreadHistoryMeta = {
      count: (prevMeta?.count ?? 0) + rows.length,
      lastCompactedSeq: prevMeta?.lastCompactedSeq ?? 0,
      maxSeq: Math.max(prevMeta?.maxSeq ?? 0, maxIncoming),
      migratedAt: prevMeta?.migratedAt ?? null,
      ...(prevMeta?.segments ? { segments: prevMeta.segments } : {}),
      version: 1,
    };
    atomicWriteFileSync(join(dir, META_FILE_NAME), JSON.stringify(meta));

    const cached = this.cache.get(threadId);
    if (cached) {
      const merged = [...cached.rows, ...rows].sort((a, b) => a.sequence - b.sequence);
      this.setCache(threadId, merged);
    }

    const nextTailCount = (this.tailCounts.get(threadId) ?? 0) + rows.length;
    this.tailCounts.set(threadId, nextTailCount);
    const shouldCompact =
      nextTailCount >= AUTO_COMPACT_TAIL_ROWS ||
      (existsSync(tailPath) && statSync(tailPath).size >= AUTO_COMPACT_TAIL_BYTES);
    if (shouldCompact) {
      this.scheduleCompact(threadId);
    }
  }

  /** Rewrites a thread's journal after a rewind/edit truncates events beyond `cutoffSequence`. */
  truncateAfter(threadId: string, cutoffSequence: number): void {
    if (!this.hasHistory(threadId)) return;
    const kept = this.readAll(threadId).filter((row) => row.sequence <= cutoffSequence);
    const prevMeta = this.readMeta(threadId);
    this.writeSnapshotSync(threadId, kept, {
      migratedAt: prevMeta?.migratedAt ?? null,
    });
  }

  /** Compacts `tail.jsonl` into an immutable `.jsonl.gz` segment (fenced against delete/rewind). */
  scheduleCompact(threadId: string): void {
    const gen = this.getGeneration(threadId);
    const prev = this.pendingOps.get(threadId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (this.getGeneration(threadId) !== gen) return;
        this.compactSync(threadId, gen);
      })
      .finally(() => {
        if (this.pendingOps.get(threadId) === next) {
          this.pendingOps.delete(threadId);
        }
      });
    this.pendingOps.set(threadId, next);
  }

  compactSync(threadId: string, expectedGeneration?: number): void {
    if (expectedGeneration !== undefined && this.getGeneration(threadId) !== expectedGeneration) {
      return;
    }
    const dir = this.threadDir(threadId);
    const tailPath = join(dir, TAIL_FILE_NAME);
    if (!existsSync(tailPath)) return;
    const tailRows = filterRowsForJournalSnapshot(parseJsonl(readFileSync(tailPath, "utf8")));
    if (tailRows.length === 0) {
      rmSync(tailPath, { force: true });
      this.tailCounts.set(threadId, 0);
      return;
    }
    tailRows.sort((a, b) => a.sequence - b.sequence);
    const firstSeq = tailRows[0]!.sequence;
    const lastSeq = tailRows[tailRows.length - 1]!.sequence;
    const segPath = join(dir, segmentFileName(firstSeq, lastSeq));
    const gz = gzipSync(Buffer.from(serializeJsonl(tailRows), "utf8"), { level: 6 });
    atomicWriteFileSync(segPath, gz, true);
    try {
      unlinkSync(tailPath);
      fsyncDirSync(dir);
    } catch {
      // Ignore if already removed by delete/truncate.
    }
    const prevMeta = this.readMeta(threadId);
    if (prevMeta) {
      const segName = segmentFileName(firstSeq, lastSeq);
      const knownSegments = new Set(prevMeta.segments ?? []);
      for (const entry of readdirSync(dir)) {
        if (SEGMENT_FILE_PATTERN.test(entry)) knownSegments.add(entry);
      }
      knownSegments.add(segName);
      atomicWriteFileSync(
        join(dir, META_FILE_NAME),
        JSON.stringify({
          ...prevMeta,
          lastCompactedSeq: Math.max(prevMeta.lastCompactedSeq, lastSeq),
          segments: [...knownSegments].sort(),
        } satisfies ThreadHistoryMeta),
        true,
      );
    }
    this.tailCounts.set(threadId, 0);
  }

  /** O(1) thread history deletion (ADR 20261208-123313). */
  deleteThread(threadId: string): void {
    this.bumpGeneration(threadId);
    this.deleteCache(threadId);
    this.tailCounts.delete(threadId);
    rmSync(this.threadDir(threadId), { force: true, recursive: true });
  }

  async flush(): Promise<void> {
    await Promise.allSettled([...this.pendingOps.values()]);
  }
}
