import { randomUUID } from "node:crypto";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import { LOG_KINDS, commandSucceeded, commandText, extractInspectedThreadIds, isAction, isDecision, parseDirectorCommands, parseDirectorReply, type CmdAction } from "./parse.js";
import { titleOf } from "./prompt.js";

export const logKindSchema = z.enum(LOG_KINDS);
export type LogKind = z.infer<typeof logKindSchema>;

export const logModeSchema = z.enum(["autonomous", "dry_run"]);
export type LogMode = z.infer<typeof logModeSchema>;

export const logEntrySchema = z.object({
  id: z.string(),
  at: z.number(),
  kind: logKindSchema,
  mode: logModeSchema,
  threadId: z.string(),
  threadTitle: z.string(),
  project: z.string(),
  why: z.string(),
  sent: z.string().nullable(),
  rule: z.string().nullable(),
  directorThreadId: z.string(),
});
export type LogEntry = z.infer<typeof logEntrySchema>;

export interface LogStore {
  db: ReturnType<RoomPluginApi["storage"]["database"]>;
  onChecked: (directorId: string, checked: Record<string, number>) => Promise<void>;
  /** Usage tracking: the kinds of the last day's newly logged actions. Older ones (a backfill) are not counted. */
  onAdded?: (kinds: LogKind[]) => void;
}

/** Append-only SQLite migrations in the plugin's own data.db. Never reorder or edit shipped statements. */
const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS director_logs (
    id TEXT PRIMARY KEY,
    dedupe_key TEXT NOT NULL UNIQUE,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    thread_title TEXT NOT NULL,
    project TEXT NOT NULL,
    why TEXT NOT NULL,
    sent TEXT,
    rule TEXT,
    director_thread_id TEXT NOT NULL,
    source_seq INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_director_logs_at ON director_logs(at DESC, source_seq DESC)`,
  `CREATE TABLE IF NOT EXISTS director_log_cursors (
    director_thread_id TEXT PRIMARY KEY,
    last_seq INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `ALTER TABLE director_logs ADD COLUMN mode TEXT NOT NULL DEFAULT 'autonomous'`,
  `ALTER TABLE director_log_cursors ADD COLUMN last_mode TEXT`,
  `DELETE FROM director_log_cursors`,
  `DELETE FROM director_logs`,
  `CREATE TABLE IF NOT EXISTS director_usage_events (
    thread_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    at INTEGER NOT NULL,
    provider_id TEXT NOT NULL,
    tokens REAL NOT NULL,
    weighted REAL NOT NULL,
    turns INTEGER NOT NULL,
    credits REAL,
    PRIMARY KEY (thread_id, seq)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_director_usage_events_at ON director_usage_events(at)`,
  `CREATE TABLE IF NOT EXISTS director_usage_cursors (
    thread_id TEXT PRIMARY KEY,
    last_seq INTEGER NOT NULL,
    provider_id TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    last_fresh REAL NOT NULL DEFAULT 0,
    last_cached REAL NOT NULL DEFAULT 0,
    last_cache_write REAL NOT NULL DEFAULT 0,
    last_output REAL NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`,
  `ALTER TABLE director_usage_events ADD COLUMN model TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE director_usage_events ADD COLUMN fresh REAL NOT NULL DEFAULT 0`,
  `ALTER TABLE director_usage_events ADD COLUMN cached REAL NOT NULL DEFAULT 0`,
  `ALTER TABLE director_usage_events ADD COLUMN cache_write REAL NOT NULL DEFAULT 0`,
  `ALTER TABLE director_usage_events ADD COLUMN output REAL NOT NULL DEFAULT 0`,
  `DELETE FROM director_usage_cursors WHERE thread_id IN (SELECT DISTINCT thread_id FROM director_usage_events WHERE provider_id = 'uncensored')`,
  `DELETE FROM director_usage_events WHERE provider_id = 'uncensored'`,
];

export function initLogStore(room: RoomPluginApi, onChecked: LogStore["onChecked"]): LogStore {
  const db = room.storage.database();
  room.storage.migrate(db, MIGRATIONS);
  return { db, onChecked };
}

function fallbackWhy(kind: CmdAction["kind"], sent: string | null): string {
  if (kind === "retried") return "Retried the failed turn.";
  if (kind === "approved") return sent ? "Approved dry-run proposal and sent message." : "Approved dry-run proposal (left alone).";
  if (kind === "corrected") return "Applied your correction and saved a lesson.";
  return "Sent follow-up message to unblock the thread.";
}

type Pending = {
  threadId: string;
  kind: CmdAction["kind"];
  sent: string | null;
  rule: string | null;
  why: string | null;
  at: number;
  seq: number;
  hadApprove: boolean;
};
type Draft = Omit<LogEntry, "id" | "threadTitle" | "project"> & { dedupeKey: string; sourceSeq: number };

function promptMode(data: Record<string, unknown>): LogMode | null {
  const input = Array.isArray(data.input) ? data.input : [];
  let text = "";
  for (const part of input) {
    if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
      text += `${(part as { text: string }).text}\n`;
    }
  }
  if (/\b(?:Learning mode,\s*turn\s+\d+\s+of\s+\d+|Mode:\s*learning\b)/i.test(text)) return "dry_run";
  if (/\b(?:Autonomous mode is on:|Mode:\s*autonomous\b)/i.test(text)) return "autonomous";
  return null;
}

function turnIdOf(row: unknown): string | null {
  const r = row as { scope?: { turnId?: unknown }; data?: { turnId?: unknown } };
  if (typeof r.scope?.turnId === "string" && r.scope.turnId) return r.scope.turnId;
  if (typeof r.data?.turnId === "string" && r.data.turnId) return r.data.turnId;
  return null;
}

export interface RawEventRow {
  seq: number;
  createdAt: number;
  type: string;
  scope?: { kind?: string; turnId?: string };
  data?: Record<string, unknown>;
}

/** Pure ingestion fold over one Director thread's events, usable by sync and verification. */
export function extractDirectorLogDrafts(
  directorThreadId: string,
  itemEvents: readonly RawEventRow[],
  requestEvents: readonly RawEventRow[],
  options: { isActive: boolean; savedSeq?: number; savedMode?: LogMode | null; defaultMode?: LogMode },
): { drafts: Draft[]; safeSeq: number; lastMode: LogMode | null; checked: Record<string, number> } {
  const reqInfos = requestEvents.map((req) => ({ seq: req.seq, mode: promptMode(req.data ?? {}) })).sort((a, b) => a.seq - b.seq);
  let reqIdx = 0;
  let activeMode: LogMode = options.savedMode ?? options.defaultMode ?? "autonomous";

  const advanceModeTo = (seq: number) => {
    while (reqIdx < reqInfos.length && reqInfos[reqIdx]!.seq <= seq) {
      const info = reqInfos[reqIdx]!;
      if (info.mode) activeMode = info.mode;
      reqIdx += 1;
    }
  };

  const startedCmds = new Map<string, string>();
  const lastProposedWhy = new Map<string, string>();
  let lastProposedThreadId: string | null = null;
  let lastCmdThreadId: string | null = null;

  const pending = new Map<string, Pending>();
  const inspected = new Map<string, number>();
  let reply: { text: string; at: number; seq: number } | null = null;
  let turnStartSeq = 0;
  let lastTurnId: string | null = null;
  let afterSeq = options.savedSeq ?? 0;
  let safeSeq = afterSeq;
  const drafts: Draft[] = [];
  const checked: Record<string, number> = {};
  const markChecked = (id: string, at: number) => {
    if (id && id !== directorThreadId && at > (checked[id] ?? 0)) checked[id] = at;
  };

  const flushTurn = (watermark: number) => {
    advanceModeTo(turnStartSeq || watermark);
    // The prompt owns the mode. An autonomous reply can mention a proposal or a next step.
    const turnMode: LogMode = [...pending.values()].some((c) => c.hadApprove) ? "dry_run" : activeMode;
    const usedCmds = new Set<string>();

    if (reply) {
      for (const sec of parseDirectorReply(reply.text)) {
        if (turnMode === "autonomous" && sec.kind === "proposed") continue;
        const cmd = pending.get(sec.threadId);
        if (cmd) usedCmds.add(sec.threadId);
        // A claim of success without a completed command is not evidence of delivery.
        if (!cmd && turnMode === "autonomous" && isAction(sec.kind)) continue;
        const kind = cmd?.kind ?? (turnMode === "dry_run" && sec.kind === "unblocked" ? "proposed" : sec.kind);
        const why = cmd?.why ?? sec.why;
        const sent = cmd?.sent ?? (kind === "proposed" ? sec.draft : null);
        if (!cmd && (kind === "proposed" || isDecision(kind))) {
          lastProposedThreadId = sec.threadId;
          lastProposedWhy.set(sec.threadId, why);
        }
        if (turnMode === "autonomous" && isDecision(kind)) {
          markChecked(sec.threadId, inspected.get(sec.threadId) ?? reply.at);
        }
        drafts.push({
          dedupeKey: `${directorThreadId}:${reply.seq}:${sec.threadId}`,
          at: reply.at,
          kind,
          mode: turnMode,
          threadId: sec.threadId,
          why,
          sent,
          rule: cmd?.rule ?? null,
          directorThreadId,
          sourceSeq: reply.seq,
        });
      }
    }

    for (const [threadId, cmd] of pending) {
      if (turnMode === "autonomous" && isAction(cmd.kind)) markChecked(threadId, cmd.at);
      if (usedCmds.has(threadId)) continue;
      const seq = cmd.seq;
      const carriedWhy = cmd.kind === "approved" ? lastProposedWhy.get(threadId) : undefined;
      drafts.push({
        dedupeKey: `${directorThreadId}:${seq}:${threadId}`,
        at: cmd.at,
        kind: cmd.kind,
        mode: turnMode,
        threadId,
        why: cmd.why ?? carriedWhy ?? fallbackWhy(cmd.kind, cmd.sent),
        sent: cmd.sent,
        rule: cmd.rule,
        directorThreadId,
        sourceSeq: seq,
      });
    }

    pending.clear();
    inspected.clear();
    reply = null;
    startedCmds.clear();
    lastCmdThreadId = null;
    turnStartSeq = 0;
    safeSeq = Math.max(safeSeq, watermark);
  };

  for (const row of itemEvents) {
    const data = (row.data ?? {}) as Record<string, unknown>;
    const item = (data.item ?? null) as Record<string, unknown> | null;
    afterSeq = Math.max(afterSeq, row.seq);
    if (!item) continue;

    const tid = turnIdOf(row);
    if (tid && lastTurnId && tid !== lastTurnId) flushTurn(row.seq - 1);
    if (tid) lastTurnId = tid;
    if (turnStartSeq === 0) turnStartSeq = row.seq;

    const itemId = typeof item.id === "string" ? item.id : null;

    if (item.type === "agentMessage") {
      const text = typeof item.text === "string" ? item.text : "";
      reply = row.type === "item/completed" && item.phase !== "commentary" && text.trim()
        ? { text, at: row.createdAt, seq: row.seq } : null;
      continue;
    }
    if (item.type !== "commandExecution" && item.type !== "toolCall") continue;
    reply = null; // Text preceding a tool call is progress, not the final decision.
    const command = commandText(item.arguments ?? item);
    if (row.type === "item/started") {
      if (itemId && command) startedCmds.set(itemId, command);
    } else if (row.type === "item/completed") {
      const started = itemId ? startedCmds.get(itemId) : undefined;
      if (itemId) startedCmds.delete(itemId);
      if (!commandSucceeded(item)) continue;
      const cmdText = command ?? started;
      if (!cmdText) continue;

      for (const id of extractInspectedThreadIds(cmdText, directorThreadId)) {
        if ((inspected.get(id) ?? 0) < row.createdAt) inspected.set(id, row.createdAt);
      }

      for (const act of parseDirectorCommands(cmdText)) {
        const resolvedId: string | null =
          act.threadId ?? lastCmdThreadId ?? (pending.size === 1 ? [...pending.keys()][0]! : lastProposedThreadId);
        if (!resolvedId) continue;
        lastCmdThreadId = resolvedId;
        const prev = pending.get(resolvedId);
        const hadApprove = Boolean(prev?.hadApprove || act.kind === "approved");
        // Keep `approved` when a turn approves a proposal AND saves a general lesson (`learn correct --scope general`).
        const nextKind: CmdAction["kind"] = hadApprove
          ? "approved"
          : act.kind === "corrected"
            ? "corrected"
            : prev?.kind ?? act.kind;
        pending.set(resolvedId, {
          threadId: resolvedId,
          kind: nextKind,
          sent: act.sent ?? prev?.sent ?? null,
          rule: act.threadId ? (act.rule ?? prev?.rule ?? null) : (prev?.rule ?? act.rule ?? null),
          why: act.threadId ? (act.why ?? prev?.why ?? null) : (prev?.why ?? act.why ?? null),
          at: prev?.at ?? row.createdAt,
          seq: prev?.seq ?? row.seq,
          hadApprove,
        });
      }
    }
  }

  if (!options.isActive) flushTurn(afterSeq);
  return { drafts, safeSeq, lastMode: activeMode, checked };
}

/** Incrementally ingest commands + replies from one Director thread into SQLite. */
export async function syncDirectorThreadLogs(
  room: RoomPluginApi,
  store: LogStore,
  directorThreadId: string,
  options: { active?: boolean; defaultMode?: LogMode } = {},
): Promise<number> {
  const cursorRow = store.db
    .prepare("SELECT last_seq, last_mode FROM director_log_cursors WHERE director_thread_id = ?")
    .get(directorThreadId) as { last_seq: number; last_mode: string | null } | undefined;
  const savedSeq = cursorRow?.last_seq ?? 0;
  const savedMode = logModeSchema.safeParse(cursorRow?.last_mode).success ? (cursorRow!.last_mode as LogMode) : null;

  let isActive = options.active;
  if (isActive === undefined) {
    const t = await room.sdk.threads.get({ threadId: directorThreadId }).catch(() => null);
    if (!t) return 0;
    isActive = t.status === "active" || t.status === "pending";
  }

  // An incomplete page must not advance the cursor past an unfinished turn.
  const itemEvents: RawEventRow[] = [];
  let afterSeq = savedSeq;
  for (let page = 0; page < 100; page += 1) {
    const events = await room.sdk.threads.events.list({
      threadId: directorThreadId,
      types: ["item/started", "item/completed"],
      experimental_itemKinds: ["agentMessage", "commandExecution", "toolCall"],
      experimental_compact: true,
      ...(afterSeq > 0 ? { afterSeq: String(afterSeq) } : {}),
      order: "asc",
      limit: "100",
    });
    if (events.length === 0) break;
    for (const row of events) {
      itemEvents.push(row as unknown as RawEventRow);
      afterSeq = Math.max(afterSeq, row.seq);
    }
    if (events.length < 100) break;
  }

  if (itemEvents.length === 0) return 0;

  const requestEvents: RawEventRow[] = [];
  let reqAfter = savedSeq;
  for (let page = 0; page < 50; page += 1) {
    const reqs = await room.sdk.threads.events.list({
      threadId: directorThreadId,
      types: ["client/turn/requested"],
      experimental_compact: true,
      ...(reqAfter > 0 ? { afterSeq: String(reqAfter) } : {}),
      order: "asc",
      limit: "100",
    });
    if (reqs.length === 0) break;
    for (const row of reqs) {
      requestEvents.push(row as unknown as RawEventRow);
      reqAfter = Math.max(reqAfter, row.seq);
    }
    if (reqs.length < 100) break;
  }

  const { drafts, safeSeq, lastMode, checked } = extractDirectorLogDrafts(directorThreadId, itemEvents, requestEvents, {
    isActive,
    savedSeq,
    savedMode,
    defaultMode: options.defaultMode,
  });
  if (drafts.length === 0 && safeSeq === savedSeq) return 0;

  const meta = new Map<string, { title: string; project: string }>();
  if (drafts.length > 0) {
    const [projects, open, archived] = await Promise.all([
      room.sdk.projects.list({ includePersonal: true }).catch(() => []),
      room.sdk.threads.list({ archived: false, limit: 300 }).catch(() => []),
      room.sdk.threads.list({ archived: true, limit: 200 }).catch(() => []),
    ]);
    const proj = new Map(projects.map(({ id, name }) => [id, name]));
    for (const t of [...open, ...archived]) meta.set(t.id, { title: titleOf(t), project: proj.get(t.projectId) ?? "Personal" });
    const missing = [...new Set(drafts.map((d) => d.threadId).filter((id) => !meta.has(id)))].slice(0, 20);
    await Promise.all(
      missing.map(async (id) => {
        const t = await room.sdk.threads.get({ threadId: id }).catch(() => null);
        if (t) meta.set(id, { title: titleOf(t), project: proj.get(t.projectId) ?? "Personal" });
      }),
    );
  }

  const upsert = store.db.prepare(`
    INSERT INTO director_logs (id, dedupe_key, at, kind, mode, thread_id, thread_title, project, why, sent, rule, director_thread_id, source_seq)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(dedupe_key) DO UPDATE SET
      kind = excluded.kind, mode = excluded.mode, thread_title = excluded.thread_title, project = excluded.project,
      why = excluded.why, sent = COALESCE(excluded.sent, director_logs.sent), rule = COALESCE(excluded.rule, director_logs.rule)
  `);
  const cursor = store.db.prepare(`
    INSERT INTO director_log_cursors (director_thread_id, last_seq, last_mode, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(director_thread_id) DO UPDATE SET
      last_seq = MAX(director_log_cursors.last_seq, excluded.last_seq),
      last_mode = COALESCE(excluded.last_mode, director_log_cursors.last_mode),
      updated_at = excluded.updated_at
  `);
  // If saving the decisions fails, leave the cursor in place for the next sync.
  if (Object.keys(checked).length) await store.onChecked(directorThreadId, checked);
  store.db.transaction(() => {
    for (const d of drafts) {
      const m = meta.get(d.threadId);
      upsert.run(
        `dlog_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
        d.dedupeKey,
        d.at,
        d.kind,
        d.mode,
        d.threadId,
        m?.title ?? d.threadId,
        m?.project ?? "Personal",
        d.why,
        d.sent,
        d.rule,
        d.directorThreadId,
        d.sourceSeq,
      );
    }
    if (safeSeq > savedSeq) cursor.run(directorThreadId, safeSeq, lastMode, Date.now());
  })();
  store.onAdded?.(drafts.filter((d) => d.at > Date.now() - 864e5).map((d) => d.kind));
  return drafts.length;
}

/** Backfill past and current Director threads (Local + Cloud, active + archived). */
export async function syncAllDirectorLogs(
  room: RoomPluginApi,
  known: readonly string[],
  sync: (id: string, active?: boolean) => Promise<number>,
): Promise<void> {
  const [open, archived] = await Promise.all([
    room.sdk.threads.list({ originPluginId: "director", includeHidden: true, archived: false, limit: 50 }).catch(() => []),
    room.sdk.threads.list({ originPluginId: "director", includeHidden: true, archived: true, limit: 50 }).catch(() => []),
  ]);
  const ids = new Map<string, boolean | undefined>(known.map((id) => [id, undefined]));
  for (const t of [...open, ...archived]) ids.set(t.id, t.status === "active" || t.status === "pending");
  for (const [id, active] of ids) await sync(id, active).catch(() => 0);
}

export const unreadActivityKindSchema = z.enum(["unblocked", "retried", "needs_you"]);
export const unreadActivityItemSchema = z.object({
  id: z.string(),
  kind: unreadActivityKindSchema,
  threadId: z.string(),
  threadTitle: z.string(),
  at: z.number(),
});
export const unreadActivitySchema = z.object({
  acted: z.number().int().nonnegative(),
  needsYou: z.number().int().nonnegative(),
  sinceAt: z.number().nullable(),
  items: z.array(unreadActivityItemSchema),
});
export type UnreadActivity = z.infer<typeof unreadActivitySchema>;
export const EMPTY_UNREAD_ACTIVITY: UnreadActivity = { acted: 0, needsYou: 0, sinceAt: null, items: [] };

export function listDirectorLogs(store: LogStore, limit = 300): LogEntry[] {
  const rows = store.db
    .prepare(
      `SELECT id, at, kind, mode, thread_id AS threadId, thread_title AS threadTitle, project, why, sent, rule, director_thread_id AS directorThreadId
       FROM director_logs ORDER BY at DESC, source_seq DESC LIMIT ?`,
    )
    .all(Math.min(Math.max(limit, 1), 500)) as LogEntry[];
  return rows.filter((r) => logKindSchema.safeParse(r.kind).success && logModeSchema.safeParse(r.mode).success);
}

/** Count and preview autonomous actions + left-for-you items logged since the user last read the Director thread. */
export function summarizeUnreadDirectorActivity(
  store: LogStore,
  directorThreadId: string,
  afterAt: number,
  maxItems = 5,
): UnreadActivity {
  const rows = store.db
    .prepare(
      `SELECT id, at, kind, thread_id AS threadId, thread_title AS threadTitle
       FROM director_logs
       WHERE director_thread_id = ? AND at > ? AND kind IN ('unblocked', 'retried', 'needs_you')
       ORDER BY at DESC, source_seq DESC
       LIMIT 200`,
    )
    .all(directorThreadId, afterAt) as Array<{
    id: string;
    at: number;
    kind: z.infer<typeof unreadActivityKindSchema>;
    threadId: string;
    threadTitle: string;
  }>;
  if (rows.length === 0) return EMPTY_UNREAD_ACTIVITY;
  const needsYouRows: typeof rows = [];
  const actedRows: typeof rows = [];
  let sinceAt = rows[0]!.at;
  for (const row of rows) {
    if (row.at < sinceAt) sinceAt = row.at;
    if (row.kind === "needs_you") needsYouRows.push(row);
    else actedRows.push(row);
  }
  return {
    acted: actedRows.length,
    needsYou: needsYouRows.length,
    sinceAt,
    items: [...needsYouRows, ...actedRows].slice(0, maxItems),
  };
}
