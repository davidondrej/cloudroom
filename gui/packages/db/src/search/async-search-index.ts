import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Worker } from "node:worker_threads";
import { sql } from "drizzle-orm";
import type { ThreadSearchSourceKind } from "@cloudroom/domain";
import type { DbConnection } from "../connection.js";
import { threadSearchSegments, threads } from "../schema.js";

const SEARCH_QUERY_TIMEOUT_MS = 2_500;
const BACKFILL_CHUNK_SIZE = 500;
// The mark waits for every queued row before it.
const BACKFILL_MARK_TIMEOUT_MS = 120_000;

export interface SearchIndexSegment {
  sourceKey: string;
  sourceKind: ThreadSearchSourceKind;
  sourceSeq: number | null;
  text: string;
  threadId: string;
  updatedAt?: number;
}

export interface ExternalSearchMatchRow {
  isTitle: number;
  segmentRank: number;
  sourceKind: ThreadSearchSourceKind;
  sourceSeq: number | null;
  text: string;
  threadId: string;
}

interface WorkerResponse {
  error?: string;
  filled?: boolean;
  id?: number;
  rows?: ExternalSearchMatchRow[];
  type: "closed" | "error" | "filled" | "marked" | "search";
}

/**
 * Self-contained worker script evaluated inside `node:worker_threads`.
 * Uses `eval: true` with the parent-resolved `better-sqlite3` path so it runs identically
 * under tsx, Vitest, esbuild single-file bundles, and Electron `app.asar`.
 */
const SEARCH_WORKER_CODE = `
"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const Database = require(workerData.sqliteModulePath);

const db = new Database(workerData.dbPath);
db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");
db.pragma("busy_timeout = 5000");
db.pragma("cache_size = -16000");
db.pragma("temp_store = MEMORY");
db.pragma("wal_autocheckpoint = 2000");

db.exec(\`
  CREATE TABLE IF NOT EXISTS search_segments (
    id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    source_key TEXT NOT NULL,
    source_seq INTEGER,
    text TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS search_segments_thread_idx ON search_segments(thread_id);
  CREATE VIRTUAL TABLE IF NOT EXISTS search_segments_fts USING fts5(
    text,
    content = 'search_segments',
    content_rowid = 'rowid',
    tokenize = 'unicode61',
    prefix = '2 3'
  );
  CREATE TRIGGER IF NOT EXISTS search_segments_ai AFTER INSERT ON search_segments BEGIN
    INSERT INTO search_segments_fts(rowid, text) VALUES (new.rowid, new.text);
  END;
  CREATE TRIGGER IF NOT EXISTS search_segments_ad AFTER DELETE ON search_segments BEGIN
    INSERT INTO search_segments_fts(search_segments_fts, rowid, text) VALUES('delete', old.rowid, old.text);
  END;
  CREATE TRIGGER IF NOT EXISTS search_segments_au AFTER UPDATE OF text ON search_segments BEGIN
    INSERT INTO search_segments_fts(search_segments_fts, rowid, text) VALUES('delete', old.rowid, old.text);
    INSERT INTO search_segments_fts(rowid, text) VALUES (new.rowid, new.text);
  END;
\`);

const upsertStmt = db.prepare(\`
  INSERT INTO search_segments (id, thread_id, source_kind, source_key, source_seq, text, updated_at)
  VALUES (@id, @threadId, @sourceKind, @sourceKey, @sourceSeq, @text, @updatedAt)
  ON CONFLICT(id) DO UPDATE SET
    source_kind = excluded.source_kind,
    source_key = excluded.source_key,
    source_seq = excluded.source_seq,
    text = excluded.text,
    updated_at = excluded.updated_at
\`);
const deleteByIdStmt = db.prepare("DELETE FROM search_segments WHERE id = ?");
const deleteThreadStmt = db.prepare("DELETE FROM search_segments WHERE thread_id = ?");
const deleteThreadAfterSeqStmt = db.prepare(
  "DELETE FROM search_segments WHERE thread_id = ? AND source_seq IS NOT NULL AND source_seq > ?",
);
// user_version 1: a backfill from cloudroom.db finished.
const FILLED_VERSION = 1;

let pendingWrites = [];
let flushTimer = null;

const applyBatch = db.transaction((ops) => {
  for (const op of ops) {
    if (op.op === "deleteThread") {
      deleteThreadStmt.run(op.threadId);
      continue;
    }
    if (op.op === "deleteThreadAfterSeq") {
      deleteThreadAfterSeqStmt.run(op.threadId, op.keepThroughSequence);
      continue;
    }
    if (op.op === "deleteSegment") {
      deleteByIdStmt.run(op.threadId + ":" + op.sourceKey);
      continue;
    }
    const text = typeof op.text === "string" ? op.text.trim() : "";
    const id = op.threadId + ":" + op.sourceKey;
    if (!text) {
      deleteByIdStmt.run(id);
    } else {
      upsertStmt.run({
        id,
        threadId: op.threadId,
        sourceKind: op.sourceKind,
        sourceKey: op.sourceKey,
        sourceSeq: op.sourceSeq ?? null,
        text,
        updatedAt: op.updatedAt ?? Date.now(),
      });
    }
  }
});

function flushWrites() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pendingWrites.length === 0) return;
  const batch = pendingWrites;
  pendingWrites = [];
  applyBatch(batch);
}

function scheduleFlush() {
  if (pendingWrites.length >= 500) {
    flushWrites();
    return;
  }
  if (!flushTimer) {
    flushTimer = setTimeout(flushWrites, 50);
  }
}

function runSearch(ftsQueries, maxCandidateThreads, filterThreadIds) {
  if (!Array.isArray(ftsQueries) || ftsQueries.length === 0) return [];
  if (Array.isArray(filterThreadIds) && filterThreadIds.length === 0) return [];
  const selects = ftsQueries.map(
    (_, idx) =>
      \`SELECT rowid AS segmentRowid, rank AS segmentRank, \${idx} AS tokenIndex FROM search_segments_fts WHERE search_segments_fts MATCH ?\`,
  );
  const hasFilter = Array.isArray(filterThreadIds);
  const filterClause = hasFilter
    ? "WHERE s.thread_id IN (SELECT value FROM json_each(?))"
    : "";
  const querySql = \`
    WITH matched_segments AS MATERIALIZED (
      \${selects.join(" UNION ALL ")}
    ),
    token_matches AS (
      SELECT
        s.thread_id AS threadId,
        matched_segments.tokenIndex AS tokenIndex,
        MIN(matched_segments.segmentRank) AS tokenRank,
        MAX(s.source_kind IN ('title', 'title_fallback')) AS titleMatch,
        MAX(s.updated_at) AS maxUpdatedAt
      FROM matched_segments
      JOIN search_segments AS s ON s.rowid = matched_segments.segmentRowid
      \${filterClause}
      GROUP BY s.thread_id, matched_segments.tokenIndex
    ),
    matched_threads AS (
      SELECT
        threadId,
        MIN(tokenRank) AS bestRank,
        MIN(titleMatch) AS titleMatch,
        MAX(maxUpdatedAt) AS maxUpdatedAt
      FROM token_matches
      GROUP BY threadId
      HAVING COUNT(*) = ?
      ORDER BY titleMatch DESC, bestRank ASC, maxUpdatedAt DESC, threadId DESC
      LIMIT ?
    ),
    segment_ranks AS (
      SELECT segmentRowid, SUM(segmentRank) AS segmentRank
      FROM matched_segments
      GROUP BY segmentRowid
    ),
    ranked_segments AS (
      SELECT
        s.thread_id AS threadId,
        s.source_kind AS sourceKind,
        s.source_seq AS sourceSeq,
        s.text AS text,
        segment_ranks.segmentRank AS segmentRank,
        (s.source_kind IN ('title', 'title_fallback')) AS isTitle,
        ROW_NUMBER() OVER (
          PARTITION BY s.thread_id, (s.source_kind IN ('title', 'title_fallback'))
          ORDER BY segment_ranks.segmentRank ASC, COALESCE(s.source_seq, -1) ASC, s.id ASC
        ) AS segmentOrder
      FROM segment_ranks
      JOIN search_segments AS s ON s.rowid = segment_ranks.segmentRowid
      JOIN matched_threads ON matched_threads.threadId = s.thread_id
    )
    SELECT threadId, sourceKind, sourceSeq, text, segmentRank, isTitle
    FROM ranked_segments
    WHERE isTitle = 1 OR segmentOrder <= 3
    ORDER BY threadId ASC, isTitle DESC, segmentOrder ASC
  \`;
  const params = hasFilter
    ? [...ftsQueries, JSON.stringify(filterThreadIds), ftsQueries.length, maxCandidateThreads]
    : [...ftsQueries, ftsQueries.length, maxCandidateThreads];
  return db.prepare(querySql).all(...params);
}

parentPort.on("message", (msg) => {
  try {
    if (msg.type === "upsert") {
      for (const seg of msg.segments) pendingWrites.push({ op: "upsert", ...seg });
      scheduleFlush();
      return;
    }
    if (msg.type === "deleteThread") {
      pendingWrites.push({ op: "deleteThread", threadId: msg.threadId });
      scheduleFlush();
      return;
    }
    if (msg.type === "deleteThreadAfterSeq") {
      pendingWrites.push({
        op: "deleteThreadAfterSeq",
        threadId: msg.threadId,
        keepThroughSequence: msg.keepThroughSequence,
      });
      scheduleFlush();
      return;
    }
    if (msg.type === "deleteSegment") {
      pendingWrites.push({
        op: "deleteSegment",
        threadId: msg.threadId,
        sourceKey: msg.sourceKey,
      });
      scheduleFlush();
      return;
    }
    if (msg.type === "filled") {
      const filled = db.pragma("user_version", { simple: true }) >= FILLED_VERSION;
      parentPort.postMessage({ type: "filled", id: msg.id, filled });
      return;
    }
    if (msg.type === "markFilled") {
      flushWrites();
      db.pragma("user_version = " + FILLED_VERSION);
      parentPort.postMessage({ type: "marked", id: msg.id });
      return;
    }
    if (msg.type === "search") {
      flushWrites();
      const rows = runSearch(msg.ftsQueries, msg.maxCandidateThreads, msg.filterThreadIds);
      parentPort.postMessage({ type: "search", id: msg.id, rows });
      return;
    }
    if (msg.type === "close") {
      flushWrites();
      try { db.pragma("optimize"); } catch {}
      db.close();
      parentPort.postMessage({ type: "closed", id: msg.id });
    }
  } catch (err) {
    parentPort.postMessage({
      type: "error",
      id: msg.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
`;

function tokenizeSearchQuery(query: string): string[] {
  const tokens = query.match(/[\p{L}\p{N}]+/gu) ?? [];
  return [
    ...new Set(
      tokens
        .map((token) => `"${token.replaceAll('"', '""')}"*`),
    ),
  ];
}

export interface AsyncSearchIndexOptions {
  dbPath: string;
  onError?: (error: unknown) => void;
}

/**
 * Off-main-thread SQLite FTS5 search index (`<dataDir>/search/search.db`, ADR 20261208-123313).
 * Indexes only thread titles, purposes, user prompts, and assistant replies with external-content
 * FTS5 (no trigram table, no tool outputs) so search never blocks the main Node event loop.
 */
export class AsyncSearchIndex {
  private readonly dbPath: string;
  private readonly onError?: (error: unknown) => void;
  private worker: Worker | null = null;
  private closed = false;
  private closing = false;
  private nextRequestId = 1;
  private readonly inflight = new Map<
    number,
    {
      reject: (error: Error) => void;
      resolve: (value: WorkerResponse) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(options: AsyncSearchIndexOptions) {
    this.dbPath = options.dbPath;
    this.onError = options.onError;
    this.startWorker();
  }

  private startWorker(): void {
    if (this.closed || this.worker) return;
    try {
      mkdirSync(dirname(this.dbPath), { recursive: true });
      const requireFromHere = createRequire(import.meta.url);
      const sqliteModulePath = requireFromHere.resolve("better-sqlite3");
      const worker = new Worker(SEARCH_WORKER_CODE, {
        eval: true,
        workerData: {
          dbPath: this.dbPath,
          sqliteModulePath,
        },
      });
      worker.unref();
      worker.on("message", (msg: WorkerResponse) => {
        if (msg.id === undefined) return;
        const pending = this.inflight.get(msg.id);
        if (!pending) return;
        this.inflight.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.type === "error") {
          pending.reject(new Error(msg.error ?? "Search worker error"));
        } else {
          pending.resolve(msg);
        }
      });
      worker.on("error", (error) => {
        this.onError?.(error);
        this.failAllPending(error);
        if (this.worker === worker) this.worker = null;
      });
      worker.on("exit", () => {
        this.failAllPending(new Error("Search worker exited"));
        if (this.worker === worker) this.worker = null;
      });
      this.worker = worker;
    } catch (error) {
      this.onError?.(error);
      this.worker = null;
    }
  }

  private failAllPending(error: unknown): void {
    const err = error instanceof Error ? error : new Error(String(error));
    for (const [id, pending] of this.inflight) {
      this.inflight.delete(id);
      clearTimeout(pending.timer);
      pending.reject(err);
    }
  }

  private request(payload: Record<string, unknown>, timeoutMs = SEARCH_QUERY_TIMEOUT_MS): Promise<WorkerResponse> {
    if (this.closed) {
      return Promise.reject(new Error("Search index is closed"));
    }
    if (!this.worker) {
      this.startWorker();
    }
    if (!this.worker) {
      return Promise.reject(new Error("Search worker unavailable"));
    }
    const id = this.nextRequestId++;
    return new Promise<WorkerResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.inflight.delete(id);
        reject(new Error("Search worker request timed out"));
      }, timeoutMs);
      timer.unref?.();
      this.inflight.set(id, { reject, resolve, timer });
      this.worker!.postMessage({ ...payload, id });
    });
  }

  enqueueUpsert(segments: readonly SearchIndexSegment[]): void {
    if (this.closed || this.closing || segments.length === 0) return;
    if (!this.worker) this.startWorker();
    this.worker?.postMessage({ type: "upsert", segments });
  }

  enqueueDeleteThread(threadId: string): void {
    if (this.closed || this.closing) return;
    if (!this.worker) this.startWorker();
    this.worker?.postMessage({ type: "deleteThread", threadId });
  }

  enqueueDeleteThreadAfterSeq(threadId: string, keepThroughSequence: number): void {
    if (this.closed || this.closing) return;
    if (!this.worker) this.startWorker();
    this.worker?.postMessage({
      keepThroughSequence,
      threadId,
      type: "deleteThreadAfterSeq",
    });
  }

  enqueueDeleteSegment(threadId: string, sourceKey: string): void {
    if (this.closed || this.closing) return;
    if (!this.worker) this.startWorker();
    this.worker?.postMessage({ sourceKey, threadId, type: "deleteSegment" });
  }

  async search(
    query: string,
    options: { filterThreadIds?: readonly string[]; limitPerGroup: number },
  ): Promise<ExternalSearchMatchRow[] | null> {
    if (this.closed || this.closing) return null;
    const ftsQueries = tokenizeSearchQuery(query);
    if (ftsQueries.length === 0) return [];
    const maxCandidateThreads = Math.max(options.limitPerGroup * 20, 2_000);
    try {
      const res = await this.request({
        ...(options.filterThreadIds !== undefined
          ? { filterThreadIds: options.filterThreadIds }
          : {}),
        ftsQueries,
        maxCandidateThreads,
        type: "search",
      });
      return res.rows ?? [];
    } catch {
      return null;
    }
  }

  /**
   * Non-blocking backfill from `thread_search_segments` + `threads.purpose`, until one finishes.
   * search.db marks a finished one, so a backfill that stopped partway runs again, even when live
   * writes already put rows in the index. Yields between 500-row chunks so the event loop stays
   * responsive.
   */
  async backfillFromDb(db: DbConnection): Promise<{ indexed: number }> {
    if (this.closed) return { indexed: 0 };
    try {
      if ((await this.request({ type: "filled" })).filled) return { indexed: 0 };
    } catch {
      return { indexed: 0 };
    }

    let indexed = 0;
    let lastRowid = 0;
    while (!this.closed) {
      const rows = db.all<{
        rowid: number;
        sourceKey: string;
        sourceKind: ThreadSearchSourceKind;
        sourceSeq: number | null;
        text: string;
        threadId: string;
        updatedAt: number;
      }>(sql`
        SELECT
          s.rowid AS rowid,
          s.thread_id AS threadId,
          s.source_kind AS sourceKind,
          s.source_key AS sourceKey,
          s.source_seq AS sourceSeq,
          s.text AS text,
          s.updated_at AS updatedAt
        FROM ${threadSearchSegments} AS s
        INNER JOIN ${threads} AS t ON t.id = s.thread_id
        WHERE s.rowid > ${lastRowid}
          AND t.deleted_at IS NULL
          AND t.visibility = 'visible'
        ORDER BY s.rowid ASC
        LIMIT ${BACKFILL_CHUNK_SIZE}
      `);
      if (rows.length === 0) break;
      lastRowid = rows[rows.length - 1]!.rowid;
      this.enqueueUpsert(rows);
      indexed += rows.length;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    if (!this.closed) {
      const purposeRows = db.all<{
        purposeText: string | null;
        threadId: string;
        updatedAt: number;
      }>(sql`
        SELECT
          id AS threadId,
          json_extract(purpose, '$.text') AS purposeText,
          updated_at AS updatedAt
        FROM ${threads}
        WHERE deleted_at IS NULL
          AND visibility = 'visible'
          AND purpose IS NOT NULL
      `);
      const segments = purposeRows.flatMap((row) => {
        const text = typeof row.purposeText === "string" ? row.purposeText.trim() : "";
        if (!text) return [];
        return [{
          sourceKey: "purpose",
          sourceKind: "system_message" as const,
          sourceSeq: null,
          text,
          threadId: row.threadId,
          updatedAt: row.updatedAt,
        }];
      });
      if (segments.length > 0) {
        this.enqueueUpsert(segments);
        indexed += segments.length;
      }
      // The worker handles messages in order, so the mark lands after every row above.
      await this.request({ type: "markFilled" }, BACKFILL_MARK_TIMEOUT_MS);
    }

    return { indexed };
  }

  async close(): Promise<void> {
    if (this.closed || this.closing) return;
    this.closing = true;
    const worker = this.worker;
    if (!worker) {
      this.closed = true;
      return;
    }
    try {
      await this.request({ type: "close" }, 2_000);
    } catch {
      // Force terminate below if close timed out.
    } finally {
      this.closed = true;
      this.worker = null;
      await worker.terminate().catch(() => {});
    }
  }
}
