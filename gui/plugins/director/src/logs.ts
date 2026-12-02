import { randomUUID } from "node:crypto";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import { titleOf } from "./prompt.js";

export const logKindSchema = z.enum(["unblocked", "retried", "needs_you", "finished", "corrected", "approved"]);
export type LogKind = z.infer<typeof logKindSchema>;

export const logEntrySchema = z.object({
  id: z.string(),
  at: z.number(),
  kind: logKindSchema,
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
  inflight: Map<string, Promise<number>>;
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
];

export function initLogStore(room: RoomPluginApi): LogStore {
  const db = room.storage.database();
  room.storage.migrate(db, MIGRATIONS);
  return { db, inflight: new Map() };
}

const clip = (s: string, max: number, multiline = false) => {
  const t = multiline ? s.trim() : s.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
};

const cleanId = (v: string | null | undefined) => {
  const id = v?.trim().replace(/^@thread:/, "") ?? "";
  return /^thr_[a-zA-Z0-9_-]+$/.test(id) ? id : null;
};

const stripMd = (s: string) =>
  s.replace(/\*\*([^*]+)\*\*|__([^_]+)__|`([^`]+)`/g, (_, a, b, c) => a ?? b ?? c).replace(/\s+/g, " ").trim();

const SHELL_WORD = /&&|\|\||[;|\n]|(?:[^\s'"|;&\\]|\\.|'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*")+/g;
const TELL_SKIP_VALUE = new Set(["--mode", "--model", "--reasoning-level", "--send-at", "--file", "--image", "--request-id", "--message-file", "--reason"]);

const unquote = (w: string) =>
  w.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g, (_, s, d, e) => s ?? e ?? d.replace(/\\(["\\$`])/g, "$1"));

const readFlag = (args: string[], name: string) => {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i]!.startsWith(`--${name}=`)) return args[i]!.slice(name.length + 3);
    if (args[i] === `--${name}` && i + 1 < args.length) return args[i + 1]!;
  }
  return null;
};

interface CmdAction {
  threadId: string;
  kind: "unblocked" | "retried" | "approved" | "corrected";
  sent: string | null;
  rule: string | null;
  why: string | null;
}

/** Extract `room-cli thread tell|retry` and `director learn approve|correct` calls from a shell command. */
export function parseDirectorCommands(raw: string): CmdAction[] {
  if (!raw.includes("room-cli")) return [];
  const hd = raw.match(/<<-?\s*['"]?([A-Za-z0-9_]+)['"]?[^\n]*\n([\s\S]*?)\n\s*\1(?:\s|$)/);
  const heredoc = hd?.[2]?.trim() || null;
  const head = hd && hd.index !== undefined ? raw.slice(0, hd.index) : raw;

  const segments: string[][] = [[]];
  for (const [tok] of head.matchAll(SHELL_WORD)) {
    if (tok === "&&" || tok === "||" || tok === ";" || tok === "|" || tok === "\n") {
      if (segments.at(-1)!.length) segments.push([]);
    } else {
      segments.at(-1)!.push(unquote(tok));
    }
  }

  const out: CmdAction[] = [];
  for (const seg of segments) {
    const idx = seg.findIndex((t) => t === "room-cli" || t.endsWith("/room-cli"));
    if (idx < 0) continue;
    const [area, sub, ...rest] = seg.slice(idx + 1);

    if (area === "thread" && sub === "tell") {
      const pos: string[] = [];
      let msg: string | null = null;
      for (let i = 0; i < rest.length; i += 1) {
        const t = rest[i]!;
        if (t === "--") { pos.push(...rest.slice(i + 1)); break; }
        if (t === "-m" || t === "--message") { msg = rest[++i] ?? null; continue; }
        if (t.startsWith("--message=")) { msg = t.slice(10); continue; }
        if (TELL_SKIP_VALUE.has(t)) { i += 1; continue; }
        if (!t.startsWith("-")) pos.push(t);
      }
      const threadId = cleanId(pos[0]);
      if (!threadId) continue;
      const inline = (msg ?? pos.slice(1).join(" ")).trim();
      const sent = inline && !inline.startsWith("$(cat") ? clip(inline, 1200, true) : heredoc ? clip(heredoc, 1200, true) : null;
      out.push({ threadId, kind: "unblocked", sent, rule: null, why: null });
    } else if (area === "thread" && sub === "retry") {
      const threadId = rest.map(cleanId).find(Boolean);
      if (threadId) out.push({ threadId, kind: "retried", sent: null, rule: null, why: null });
    } else if (area === "director" && sub === "learn" && (rest[0] === "approve" || rest[0] === "correct")) {
      const args = rest.slice(1);
      const threadId = cleanId(readFlag(args, "thread"));
      if (!threadId) continue;
      const words = readFlag(args, "words");
      const meaning = readFlag(args, "meaning");
      out.push({
        threadId,
        kind: rest[0] === "approve" ? "approved" : "corrected",
        sent: null,
        rule: words ? clip(words, 240) : null,
        why: meaning ? clip(meaning, 600) : null,
      });
    }
  }
  return out;
}

const LEAD_VERDICT = /^\s*(?:[-*•]\s+|\d+[.)]\s+)?(?:\*\*|__)?(unblocked|nudged|retried|needs\s+you|left\s+for\s+you|needs\s+user|finished|corrected|approved)(?:\*\*|__)?\s*[:—–-]?\s*/i;
const ANY_VERDICT = /\b(unblocked|nudged|retried|needs\s+you|left\s+for\s+you|needs\s+user|finished|corrected|approved)\b/i;

function toKind(word: string): LogKind {
  const w = word.toLowerCase();
  if (w.startsWith("unblock") || w.startsWith("nudg")) return "unblocked";
  if (w.startsWith("retri")) return "retried";
  if (w.startsWith("needs") || w.startsWith("left")) return "needs_you";
  if (w.startsWith("finish")) return "finished";
  if (w.startsWith("correct")) return "corrected";
  return "approved";
}

function extractWhy(raw: string, threadId: string): string {
  const cleaned = stripMd(
    raw
      .replace(LEAD_VERDICT, "")
      .replace(new RegExp(`(?:@thread:)?${threadId}\\b`, "g"), "")
      .replace(/^\s*(?:[—–:\-·]\s*)?["“][^"”]{1,90}["”]\s*(?:[—–:\-·]\s*)?/, "")
      .replace(/^\s*(?:\([^)]{1,60}\)\s*)?[—–:\-·]+\s*/, ""),
  ).replace(/^(?:unblocked|nudged|retried|needs\s+you|left\s+for\s+you|finished|corrected|approved)\s*[:—–-]\s*/i, "");
  return clip(cleaned, 600);
}

/** Parse structured Director summary replies (`**Unblocked** @thread:...`, `**Needs you**`, etc.). */
export function parseDirectorReply(text: string): { threadId: string; kind: LogKind; why: string }[] {
  if (!text.includes("thr_")) return [];
  const blocks: string[] = [];
  let cur = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { if (cur) { blocks.push(cur); cur = ""; } continue; }
    const starts = /^([-*•]\s+|\d+[.)]\s+|@thread:thr_)/.test(line) || LEAD_VERDICT.test(line);
    if (starts && cur) { blocks.push(cur); cur = line; } else { cur = cur ? `${cur} ${line}` : line; }
  }
  if (cur) blocks.push(cur);

  const out: { threadId: string; kind: LogKind; why: string }[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    const threadId = block.match(/(?:@thread:)?(thr_[a-zA-Z0-9_-]+)/)?.[1];
    if (!threadId || seen.has(threadId)) continue;
    const verdict = block.match(LEAD_VERDICT)?.[1] ?? block.slice(0, 90).match(ANY_VERDICT)?.[1];
    if (!verdict) continue;
    const why = extractWhy(block, threadId);
    if (!why) continue;
    seen.add(threadId);
    out.push({ threadId, kind: toKind(verdict), why });
  }
  return out;
}

function fallbackWhy(replyText: string, threadId: string, kind: CmdAction["kind"]): string {
  const line = replyText.split(/\r?\n/).find((l) => l.includes(threadId));
  if (line) { const c = extractWhy(line, threadId); if (c.length >= 6) return c; }
  const plain = stripMd(replyText);
  if (plain.length >= 6 && plain.length <= 280) return clip(plain, 600);
  if (kind === "retried") return "Retried the failed turn.";
  if (kind === "approved") return "Approved proposal in learning mode.";
  if (kind === "corrected") return "Applied your correction and saved a lesson.";
  return "Sent follow-up message to unblock the thread.";
}

type Pending = CmdAction & { at: number; seq: number };
type Draft = Omit<LogEntry, "id" | "threadTitle" | "project"> & { dedupeKey: string; sourceSeq: number };

function flushPending(
  directorThreadId: string,
  pending: Map<string, Pending>,
  reply: { text: string; at: number; seq: number } | null,
): Draft[] {
  const out: Draft[] = [];
  const used = new Set<string>();
  if (reply) {
    for (const item of parseDirectorReply(reply.text)) {
      const cmd = pending.get(item.threadId);
      if (cmd) used.add(item.threadId);
      const kind: LogKind =
        cmd?.kind === "corrected" || cmd?.kind === "approved"
          ? cmd.kind
          : cmd?.kind === "retried" && item.kind === "unblocked"
            ? "retried"
            : item.kind;
      out.push({
        dedupeKey: `${directorThreadId}:${reply.seq}:${item.threadId}`,
        at: reply.at, kind, threadId: item.threadId, why: item.why,
        sent: cmd?.sent ?? null, rule: cmd?.rule ?? null, directorThreadId, sourceSeq: reply.seq,
      });
    }
  }
  for (const [threadId, cmd] of pending) {
    if (used.has(threadId)) continue;
    const seq = reply?.seq ?? cmd.seq;
    out.push({
      dedupeKey: `${directorThreadId}:${seq}:${threadId}`,
      at: reply?.at ?? cmd.at, kind: cmd.kind, threadId,
      why: cmd.why ?? fallbackWhy(reply?.text ?? "", threadId, cmd.kind),
      sent: cmd.sent, rule: cmd.rule, directorThreadId, sourceSeq: seq,
    });
  }
  pending.clear();
  return out;
}

/** Incrementally ingest completed commands + replies from one Director thread into SQLite. */
export async function syncDirectorThreadLogs(
  room: RoomPluginApi,
  store: LogStore,
  directorThreadId: string,
  options: { active?: boolean } = {},
): Promise<number> {
  const existing = store.inflight.get(directorThreadId);
  if (existing) return existing;

  const job = (async () => {
    const savedSeq = (store.db.prepare("SELECT last_seq FROM director_log_cursors WHERE director_thread_id = ?").get(directorThreadId) as { last_seq: number } | undefined)?.last_seq ?? 0;
    let afterSeq = savedSeq;
    let isActive = options.active;
    if (isActive === undefined) {
      const t = await room.sdk.threads.get({ threadId: directorThreadId }).catch(() => null);
      if (!t) return 0;
      isActive = t.status === "active" || t.status === "pending";
    }

    const pending = new Map<string, Pending>();
    const drafts: Draft[] = [];
    let safeSeq = afterSeq;
    let lastTurnId: string | null = null;
    let lastReply: { text: string; at: number; seq: number } | null = null;

    const flush = (watermark: number) => {
      if (pending.size > 0) drafts.push(...flushPending(directorThreadId, pending, lastReply));
      lastReply = null;
      safeSeq = Math.max(safeSeq, watermark);
    };

    for (let page = 0; page < 25; page += 1) {
      const events = await room.sdk.threads.events
        .list({
          threadId: directorThreadId,
          types: ["item/completed"],
          experimental_itemKinds: ["agentMessage", "commandExecution"],
          experimental_compact: true,
          ...(afterSeq > 0 ? { afterSeq: String(afterSeq) } : {}),
          order: "asc",
          limit: "200",
        })
        .catch(() => []);
      if (events.length === 0) break;

      for (const row of events) {
        const data = (row.data ?? {}) as Record<string, unknown>;
        const turnId = typeof data.turnId === "string" ? data.turnId : null;
        const item = (data.item ?? null) as Record<string, unknown> | null;
        afterSeq = Math.max(afterSeq, row.seq);
        if (!item) continue;
        if (turnId && lastTurnId && turnId !== lastTurnId) flush(row.seq - 1);
        if (turnId) lastTurnId = turnId;

        if (item.type === "commandExecution") {
          if ((typeof item.exitCode === "number" && item.exitCode !== 0) || item.status === "failed") continue;
          for (const act of parseDirectorCommands(typeof item.command === "string" ? item.command : "")) {
            const prev = pending.get(act.threadId);
            pending.set(act.threadId, {
              threadId: act.threadId,
              kind: act.kind === "corrected" || act.kind === "approved" ? act.kind : prev?.kind ?? act.kind,
              sent: act.sent ?? prev?.sent ?? null,
              rule: act.rule ?? prev?.rule ?? null,
              why: act.why ?? prev?.why ?? null,
              at: row.createdAt,
              seq: row.seq,
            });
          }
          if (pending.size === 0) safeSeq = Math.max(safeSeq, row.seq);
        } else if (item.type === "agentMessage") {
          const text = typeof item.text === "string" ? item.text : "";
          if (parseDirectorReply(text).length > 0) {
            drafts.push(...flushPending(directorThreadId, pending, { text, at: row.createdAt, seq: row.seq }));
            lastReply = null;
            safeSeq = Math.max(safeSeq, row.seq);
          } else {
            lastReply = { text, at: row.createdAt, seq: row.seq };
            if (pending.size === 0) safeSeq = Math.max(safeSeq, row.seq);
          }
        }
      }
      if (events.length < 200) break;
    }

    if (!isActive) flush(afterSeq);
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
      INSERT INTO director_logs (id, dedupe_key, at, kind, thread_id, thread_title, project, why, sent, rule, director_thread_id, source_seq)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(dedupe_key) DO UPDATE SET
        kind = excluded.kind, thread_title = excluded.thread_title, project = excluded.project,
        why = excluded.why, sent = COALESCE(excluded.sent, director_logs.sent), rule = COALESCE(excluded.rule, director_logs.rule)
    `);
    const cursor = store.db.prepare(`
      INSERT INTO director_log_cursors (director_thread_id, last_seq, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(director_thread_id) DO UPDATE SET last_seq = MAX(director_log_cursors.last_seq, excluded.last_seq), updated_at = excluded.updated_at
    `);
    store.db.transaction(() => {
      for (const d of drafts) {
        const m = meta.get(d.threadId);
        upsert.run(`dlog_${randomUUID().replace(/-/g, "").slice(0, 12)}`, d.dedupeKey, d.at, d.kind, d.threadId, m?.title ?? d.threadId, m?.project ?? "Personal", d.why, d.sent, d.rule, d.directorThreadId, d.sourceSeq);
      }
      if (safeSeq > savedSeq) cursor.run(directorThreadId, safeSeq, Date.now());
    })();
    return drafts.length;
  })().finally(() => {
    store.inflight.delete(directorThreadId);
  });

  store.inflight.set(directorThreadId, job);
  return job;
}

/** Backfill past and current Director threads (Local + Cloud, active + archived). */
export async function syncAllDirectorLogs(room: RoomPluginApi, store: LogStore, known: readonly (string | null | undefined)[]): Promise<number> {
  const [open, archived] = await Promise.all([
    room.sdk.threads.list({ originPluginId: "director", includeHidden: true, archived: false, limit: 50 }).catch(() => []),
    room.sdk.threads.list({ originPluginId: "director", includeHidden: true, archived: true, limit: 50 }).catch(() => []),
  ]);
  const ids = new Map<string, boolean>();
  for (const t of [...open, ...archived]) ids.set(t.id, t.status === "active" || t.status === "pending");
  for (const id of known) if (id && !ids.has(id)) ids.set(id, false);
  let added = 0;
  for (const [id, active] of ids) added += await syncDirectorThreadLogs(room, store, id, { active }).catch(() => 0);
  return added;
}

export function listDirectorLogs(store: LogStore, limit = 300): LogEntry[] {
  const rows = store.db
    .prepare(
      `SELECT id, at, kind, thread_id AS threadId, thread_title AS threadTitle, project, why, sent, rule, director_thread_id AS directorThreadId
       FROM director_logs ORDER BY at DESC, source_seq DESC LIMIT ?`,
    )
    .all(Math.min(Math.max(limit, 1), 500)) as LogEntry[];
  return rows.filter((r) => logKindSchema.safeParse(r.kind).success);
}
