import { randomUUID } from "node:crypto";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import { extractInspectedThreadIds } from "./pick.js";
import { titleOf } from "./prompt.js";

export const logKindSchema = z.enum(["unblocked", "retried", "needs_you", "finished", "proposed", "approved", "corrected"]);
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

export interface SyncLogsResult {
  added: number;
  /** Thread ID -> event timestamp for threads actually acted on, judged, or exhausted on a no-action ping turn. */
  checked: Record<string, number>;
  /** True when the newest completed turn in this batch was an autonomous `[Director ping]` that took no action. */
  lastPingNoAction: boolean;
  lastPingAt: number;
}

export const EMPTY_SYNC_LOGS: SyncLogsResult = { added: 0, checked: {}, lastPingNoAction: false, lastPingAt: 0 };

export interface LogStore {
  db: ReturnType<RoomPluginApi["storage"]["database"]>;
  inflight: Map<string, Promise<SyncLogsResult>>;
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

const SHELL_WORD = /&&|\|\||[;|\n]|\d*>&\d+|\d*>>?|<|(?:[^\s'"|;&<>\\]|\\.|'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*")+/g;
const REDIR = /^(?:\d*>&\d+|\d*>>?|<)$/;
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

export interface CmdAction {
  threadId: string | null;
  kind: "unblocked" | "retried" | "approved" | "corrected";
  sent: string | null;
  rule: string | null;
  why: string | null;
}

/** Extract `room-cli thread tell|retry` and `director learn approve|correct` calls from a shell command. */
export function parseDirectorCommands(raw: string): CmdAction[] {
  if (!raw.includes("room-cli")) return [];
  let heredoc: string | null = null;
  const cleaned = raw.replace(/<<-?\s*['"]?([A-Za-z0-9_]+)['"]?[^\n]*\n([\s\S]*?)\n\s*\1(?=\s|$)/g, (_, _tag, body: string) => {
    heredoc ??= body.trim() || null;
    return " ";
  });

  const segments: string[][] = [[]];
  let skipRedirTarget = false;
  for (const [tok] of cleaned.matchAll(SHELL_WORD)) {
    if (tok === "&&" || tok === "||" || tok === ";" || tok === "|" || tok === "\n") {
      skipRedirTarget = false;
      if (segments.at(-1)!.length) segments.push([]);
    } else if (REDIR.test(tok)) {
      skipRedirTarget = !tok.includes("&");
    } else if (skipRedirTarget) {
      skipRedirTarget = false;
    } else {
      segments.at(-1)!.push(unquote(tok));
    }
  }

  const out: CmdAction[] = [];
  for (const seg of segments) {
    const idx = seg.findIndex((t) => t === "room-cli" || t.endsWith("/room-cli"));
    if (idx < 0) continue;
    const [area, sub, ...rest] = seg.slice(idx + 1);
    if (rest.includes("--help") || rest.includes("-h")) continue;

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
      const words = readFlag(args, "words");
      const meaning = readFlag(args, "meaning");
      if (rest[0] === "correct" && !words && !meaning && !threadId) continue;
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

const VERDICT_PREFIX = /^(?:[-*•]\s+|\d+[.)]\s+)?(proposed(?:\s+unblock)?|unblock\s*\(proposed\)|unblock\s+next|next(?:\s+one)?|unblocked|nudged|retried|needs\s+you|left\s+for\s+you|needs\s+user|leave\s+it|finished)(?=$|[\s:.,;—–\-·])/i;
const THREAD_FIRST_VERDICT = /^@thread:(thr_[a-zA-Z0-9_-]+)\s*[:—–\-·]\s*(unblock\s*\(proposed\)|proposed(?:\s+unblock)?|unblocked|nudged|retried|needs\s+you|left\s+for\s+you|needs\s+user|leave\s+it|finished)(?=$|[\s:.,;—–\-·])/i;
const STANDALONE_LEAVE = /^leave\s+it\b/i;
const STOP_SECTION = /^(?:approve,\s*correct,\s*or\s+skip\??|::director-(?:mode|scan)\b|what'?s\s+next\b)/i;
const NOISE_HEADING = /^(?:what\s+(?:i\s+saw|it\s+(?:did|is)|you\s+asked(?:\s+for)?)|where\s+it\s+stands|a\s+new\s+kind\s+of\s+situation|why\s+this\s+one|message\s+i(?:'d|\s+would)\s+send|would\s+send)\s*:?$/i;

function headerKind(word: string): LogKind {
  const w = word.toLowerCase();
  if (w.startsWith("propos") || w.includes("proposed") || w.startsWith("next") || w === "unblock next") return "proposed";
  if (w.startsWith("unblock") || w.startsWith("nudg")) return "unblocked";
  if (w.startsWith("retri")) return "retried";
  if (w.startsWith("needs") || w.startsWith("left") || w.startsWith("leave")) return "needs_you";
  return "finished";
}

function parseHeaderLine(raw: string): { threadId: string; kind: LogKind; inlineWhy: string } | null {
  const plain = stripMd(raw);
  const threadFirst = plain.match(THREAD_FIRST_VERDICT);
  if (threadFirst) {
    const threadId = threadFirst[1]!;
    const rest = plain.slice(threadFirst[0].length).replace(/^[\s.,:;—–\-·]+/, "").trim();
    return { threadId, kind: headerKind(threadFirst[2]!), inlineWhy: rest };
  }
  const verdictFirst = plain.match(VERDICT_PREFIX);
  if (verdictFirst) {
    const afterVerdict = plain.slice(verdictFirst[0].length);
    const idMatch = afterVerdict.match(/(?:@thread:)?(thr_[a-zA-Z0-9_-]+)/);
    if (idMatch && idMatch.index !== undefined && idMatch.index <= 24) {
      const threadId = idMatch[1]!;
      const rest = afterVerdict
        .slice(idMatch.index + idMatch[0].length)
        .replace(/^\s*(?:[—–:\-·]\s*)?["“][^"”]{1,90}["”]\s*(?:[—–:\-·]\s*)?/, "")
        .replace(/^[\s.,:;—–\-·]+/, "")
        .trim();
      return { threadId, kind: headerKind(verdictFirst[1]!), inlineWhy: rest };
    }
  }
  return null;
}

export interface ParsedReplyItem {
  threadId: string;
  kind: LogKind;
  why: string;
  draft: string | null;
}

function summarizeBody(inlineWhy: string, bodyLines: readonly string[], threadId: string): { why: string; draft: string | null } {
  let draft: string | null = null;
  let inFence = false;
  const fenceLines: string[] = [];
  const quoteLines: string[] = [];
  const prose: string[] = [];

  for (const raw of bodyLines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("```")) {
      if (inFence) {
        if (draft === null && fenceLines.length > 0) draft = clip(fenceLines.join("\n"), 1200, true);
        fenceLines.length = 0;
        inFence = false;
      } else {
        inFence = true;
      }
      continue;
    }
    if (inFence) {
      fenceLines.push(raw);
      continue;
    }
    if (!trimmed) continue;
    if (trimmed.startsWith(">")) {
      quoteLines.push(trimmed.replace(/^>\s?/, ""));
      continue;
    }
    const plain = stripMd(trimmed.replace(/^[-*•]\s+|^\d+[.)]\s+/, ""));
    if (!plain || NOISE_HEADING.test(plain) || STOP_SECTION.test(plain)) continue;
    if (/^(?:i would send|proposed message|exact message)\s*:?\s*$/i.test(plain)) continue;
    prose.push(plain);
  }
  if (draft === null && quoteLines.length > 0) draft = clip(quoteLines.join("\n"), 1200, true);

  const parts: string[] = [];
  const cleanInline = inlineWhy
    .replace(new RegExp(`(?:@thread:)?${threadId}\\b`, "g"), "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleanInline.length >= 10) parts.push(cleanInline);
  for (const p of prose) {
    const cleaned = p.replace(new RegExp(`(?:@thread:)?${threadId}\\s*`, "g"), "").replace(/\s+/g, " ").trim();
    if (cleaned) parts.push(cleaned);
  }
  return { why: clip(parts.join(" "), 600), draft };
}

/** Parse structured Director summary replies and dry-run proposals into per-thread entries. */
export function parseDirectorReply(text: string): ParsedReplyItem[] {
  if (!text.includes("thr_")) return [];
  const lines = text.split(/\r?\n/);
  const sections: { threadId: string; kind: LogKind; inlineWhy: string; body: string[] }[] = [];
  let current: { threadId: string; kind: LogKind; inlineWhy: string; body: string[] } | null = null;
  let inFence = false;
  let pendingLeave = false;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      if (current) current.body.push(raw);
      continue;
    }
    if (inFence) {
      if (current) current.body.push(raw);
      continue;
    }
    const plain = stripMd(trimmed);
    if (plain && STOP_SECTION.test(plain)) {
      current = null;
      pendingLeave = false;
      continue;
    }

    const header = trimmed ? parseHeaderLine(trimmed) : null;
    if (header) {
      current = { ...header, body: [] };
      sections.push(current);
      pendingLeave = false;
      continue;
    }
    if (trimmed && STANDALONE_LEAVE.test(plain) && !trimmed.includes("thr_")) {
      current = null;
      pendingLeave = true;
      continue;
    }
    if (pendingLeave && trimmed) {
      const m = plain.match(/^@thread:(thr_[a-zA-Z0-9_-]+)\b\s*(.*)$/);
      if (m) {
        current = { threadId: m[1]!, kind: "needs_you", inlineWhy: m[2]!.trim(), body: [] };
        sections.push(current);
        pendingLeave = false;
        continue;
      }
      pendingLeave = false;
    }
    if (current) current.body.push(raw);
  }

  const out: ParsedReplyItem[] = [];
  const seen = new Set<string>();
  for (const sec of sections) {
    if (seen.has(sec.threadId)) continue;
    const { why, draft } = summarizeBody(sec.inlineWhy, sec.body, sec.threadId);
    if (!why && !draft) continue;
    seen.add(sec.threadId);
    out.push({
      threadId: sec.threadId,
      kind: sec.kind,
      why: why || (sec.kind === "proposed" ? "Proposed dry-run follow-up." : "Checked thread."),
      draft,
    });
  }
  return out;
}

const DRY_RUN_REPLY = /\b(?:approve,?\s+correct,?\s+or\s+skip|\d+\s+of\s+(?:30|50)\s+turns|::director-mode|\(proposed\)|proposed\s+unblock)\b/i;
const GRADUATED_REPLY = /\b(?:just graduated|30\s+of\s+30\s+turns\s*\(acting on its own\)|status now reads\s*["“]30 of 30)\b/i;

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
type TurnRequestInfo = { seq: number; mode: LogMode | null; isPing: boolean };

function promptInfo(data: Record<string, unknown>): { mode: LogMode | null; isPing: boolean } {
  const input = Array.isArray(data.input) ? data.input : [];
  let text = "";
  for (const part of input) {
    if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
      text += `${(part as { text: string }).text}\n`;
    }
  }
  if (!text) return { mode: null, isPing: false };
  const isPing = text.includes("[Director ping]");
  if (/\b(?:Learning mode,\s*turn\s+\d+\s+of\s+\d+|Mode:\s*learning\b)/i.test(text)) return { mode: "dry_run", isPing };
  if (/\b(?:Autonomous mode is on:|Mode:\s*autonomous\b)/i.test(text)) return { mode: "autonomous", isPing };
  return { mode: null, isPing };
}

function commandTextFromItem(item: Record<string, unknown>): string | null {
  if (item.type === "commandExecution" && typeof item.command === "string" && item.command.trim()) {
    return item.command;
  }
  if (item.type === "toolCall" && item.arguments && typeof item.arguments === "object") {
    const cmd = (item.arguments as { command?: unknown }).command;
    if (typeof cmd === "string" && cmd.trim()) return cmd;
  }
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
): { drafts: Draft[]; safeSeq: number; lastMode: LogMode | null; checked: Record<string, number>; lastPingNoAction: boolean; lastPingAt: number } {
  const reqInfos: TurnRequestInfo[] = [];
  for (const req of requestEvents) {
    reqInfos.push({ seq: req.seq, ...promptInfo((req.data ?? {}) as Record<string, unknown>) });
  }
  reqInfos.sort((a, b) => a.seq - b.seq);

  let reqIdx = 0;
  let activeMode: LogMode =
    options.savedMode ?? (reqInfos.find((r) => r.mode)?.mode === "dry_run" ? "dry_run" : options.defaultMode ?? "autonomous");
  let activeTurnIsPing = false;

  const advanceModeTo = (seq: number) => {
    while (reqIdx < reqInfos.length && reqInfos[reqIdx]!.seq <= seq) {
      const info = reqInfos[reqIdx]!;
      if (info.mode) activeMode = info.mode;
      activeTurnIsPing = info.isPing;
      reqIdx += 1;
    }
  };

  const startedCmds = new Map<string, string>();
  const lastProposedWhy = new Map<string, string>();
  let lastProposedThreadId: string | null = null;
  let lastCmdThreadId: string | null = null;

  const pending = new Map<string, Pending>();
  const inspected = new Map<string, number>();
  const replies: { text: string; at: number; seq: number }[] = [];
  let turnStartSeq = 0;
  let lastTurnId: string | null = null;
  let afterSeq = options.savedSeq ?? 0;
  let safeSeq = afterSeq;
  const drafts: Draft[] = [];
  const checked: Record<string, number> = {};
  let lastPingNoAction = false;
  let lastPingAt = 0;
  const markChecked = (id: string, at: number) => {
    if (id && id !== directorThreadId && at > (checked[id] ?? 0)) checked[id] = at;
  };

  const flushTurn = (watermark: number) => {
    if (pending.size === 0 && replies.length === 0 && inspected.size === 0) {
      safeSeq = Math.max(safeSeq, watermark);
      return;
    }
    advanceModeTo(turnStartSeq || watermark);

    const parsedSections: (ParsedReplyItem & { at: number; seq: number })[] = [];
    let replyLooksDryRun = false;
    let replyGraduated = false;
    for (const r of replies) {
      if (DRY_RUN_REPLY.test(r.text)) replyLooksDryRun = true;
      if (GRADUATED_REPLY.test(r.text)) replyGraduated = true;
      for (const item of parseDirectorReply(r.text)) {
        parsedSections.push({ ...item, at: r.at, seq: r.seq });
      }
    }

    const hadApprove = [...pending.values()].some((c) => c.hadApprove);
    const hasProposal = parsedSections.some((s) => s.kind === "proposed");
    const turnMode: LogMode = hadApprove || hasProposal || replyLooksDryRun ? "dry_run" : activeMode;
    if (turnMode === "dry_run" && !replyGraduated) activeMode = "dry_run";
    if (replyGraduated) activeMode = "autonomous";

    const usedCmds = new Set<string>();
    const lastReply = replies.at(-1) ?? null;
    let actedCount = 0;

    for (const sec of parsedSections) {
      const cmd = pending.get(sec.threadId);
      if (cmd) usedCmds.add(sec.threadId);
      let kind: LogKind = sec.kind;
      if (cmd) {
        kind =
          cmd.kind === "approved" || cmd.kind === "corrected"
            ? cmd.kind
            : cmd.kind === "retried" && sec.kind === "unblocked"
              ? "retried"
              : cmd.kind;
      } else if (turnMode === "dry_run" && kind === "unblocked") {
        kind = "proposed";
      }
      const why = cmd?.why ?? sec.why;
      const sent = cmd?.sent ?? (kind === "proposed" ? sec.draft : null);
      if (!cmd && (kind === "proposed" || kind === "needs_you" || kind === "finished")) {
        lastProposedThreadId = sec.threadId;
        lastProposedWhy.set(sec.threadId, why);
      }
      if (turnMode === "autonomous") {
        if (cmd && (cmd.kind === "unblocked" || cmd.kind === "retried")) {
          actedCount += 1;
          markChecked(sec.threadId, cmd.at || sec.at);
        } else if (kind === "needs_you" || kind === "finished") {
          markChecked(sec.threadId, inspected.get(sec.threadId) ?? sec.at);
        }
      }
      drafts.push({
        dedupeKey: `${directorThreadId}:${sec.seq}:${sec.threadId}`,
        at: sec.at,
        kind,
        mode: turnMode,
        threadId: sec.threadId,
        why,
        sent,
        rule: cmd?.rule ?? null,
        directorThreadId,
        sourceSeq: sec.seq,
      });
    }

    for (const [threadId, cmd] of pending) {
      if (usedCmds.has(threadId)) continue;
      const seq = cmd.seq;
      const at = cmd.at || lastReply?.at || Date.now();
      const carriedWhy = cmd.kind === "approved" ? lastProposedWhy.get(threadId) : undefined;
      if (turnMode === "autonomous" && (cmd.kind === "unblocked" || cmd.kind === "retried")) {
        actedCount += 1;
        markChecked(threadId, at);
      }
      drafts.push({
        dedupeKey: `${directorThreadId}:${seq}:${threadId}`,
        at,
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

    // Only on an autonomous ping turn that took zero actions do inspected threads count as exhausted.
    if (turnMode === "autonomous" && activeTurnIsPing && lastReply !== null) {
      if (actedCount === 0) {
        for (const [id, at] of inspected) markChecked(id, at);
        lastPingNoAction = true;
        lastPingAt = lastReply.at;
      } else {
        lastPingNoAction = false;
        lastPingAt = lastReply.at;
      }
    }

    pending.clear();
    inspected.clear();
    replies.length = 0;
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

    if (row.type === "item/started") {
      const cmdText = commandTextFromItem(item);
      if (itemId && cmdText) startedCmds.set(itemId, cmdText);
      continue;
    }

    if (row.type !== "item/completed") continue;

    if (item.type === "commandExecution" || item.type === "toolCall") {
      const started = itemId ? startedCmds.get(itemId) : undefined;
      if (itemId) startedCmds.delete(itemId);
      if ((typeof item.exitCode === "number" && item.exitCode !== 0) || item.status === "failed") continue;
      const cmdText = commandTextFromItem(item) ?? started ?? null;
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
    } else if (item.type === "agentMessage") {
      const text = typeof item.text === "string" ? item.text : "";
      if (text.trim()) replies.push({ text, at: row.createdAt, seq: row.seq });
    }
  }

  if (!options.isActive) flushTurn(afterSeq);
  return { drafts, safeSeq, lastMode: activeMode, checked, lastPingNoAction, lastPingAt };
}

/** Incrementally ingest commands + replies from one Director thread into SQLite. */
export async function syncDirectorThreadLogs(
  room: RoomPluginApi,
  store: LogStore,
  directorThreadId: string,
  options: { active?: boolean; defaultMode?: LogMode } = {},
): Promise<SyncLogsResult> {
  const existing = store.inflight.get(directorThreadId);
  if (existing) return existing;

  const job = (async (): Promise<SyncLogsResult> => {
    const cursorRow = store.db
      .prepare("SELECT last_seq, last_mode FROM director_log_cursors WHERE director_thread_id = ?")
      .get(directorThreadId) as { last_seq: number; last_mode: string | null } | undefined;
    const savedSeq = cursorRow?.last_seq ?? 0;
    const savedMode = logModeSchema.safeParse(cursorRow?.last_mode).success ? (cursorRow!.last_mode as LogMode) : null;

    let isActive = options.active;
    if (isActive === undefined) {
      const t = await room.sdk.threads.get({ threadId: directorThreadId }).catch(() => null);
      if (!t) return EMPTY_SYNC_LOGS;
      isActive = t.status === "active" || t.status === "pending";
    }

    const itemEvents: RawEventRow[] = [];
    let afterSeq = savedSeq;
    for (let page = 0; page < 100; page += 1) {
      const events = await room.sdk.threads.events
        .list({
          threadId: directorThreadId,
          types: ["item/started", "item/completed"],
          experimental_itemKinds: ["agentMessage", "commandExecution", "toolCall"],
          experimental_compact: true,
          ...(afterSeq > 0 ? { afterSeq: String(afterSeq) } : {}),
          order: "asc",
          limit: "100",
        })
        .catch(() => []);
      if (events.length === 0) break;
      for (const row of events) {
        itemEvents.push(row as unknown as RawEventRow);
        afterSeq = Math.max(afterSeq, row.seq);
      }
      if (events.length < 100) break;
    }

    if (itemEvents.length === 0) return EMPTY_SYNC_LOGS;

    const requestEvents: RawEventRow[] = [];
    let reqAfter = savedSeq;
    for (let page = 0; page < 50; page += 1) {
      const reqs = await room.sdk.threads.events
        .list({
          threadId: directorThreadId,
          types: ["client/turn/requested"],
          experimental_compact: true,
          ...(reqAfter > 0 ? { afterSeq: String(reqAfter) } : {}),
          order: "asc",
          limit: "100",
        })
        .catch(() => []);
      if (reqs.length === 0) break;
      for (const row of reqs) {
        requestEvents.push(row as unknown as RawEventRow);
        reqAfter = Math.max(reqAfter, row.seq);
      }
      if (reqs.length < 100) break;
    }

    const { drafts, safeSeq, lastMode, checked, lastPingNoAction, lastPingAt } = extractDirectorLogDrafts(directorThreadId, itemEvents, requestEvents, {
      isActive,
      savedSeq,
      savedMode,
      defaultMode: options.defaultMode,
    });
    if (drafts.length === 0 && safeSeq === savedSeq) return EMPTY_SYNC_LOGS;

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
    return { added: drafts.length, checked, lastPingNoAction, lastPingAt };
  })().finally(() => {
    store.inflight.delete(directorThreadId);
  });

  store.inflight.set(directorThreadId, job);
  return job;
}

/** Backfill past and current Director threads (Local + Cloud, active + archived). */
export async function syncAllDirectorLogs(
  room: RoomPluginApi,
  store: LogStore,
  known: readonly (string | null | undefined)[],
  defaultMode?: LogMode,
): Promise<number> {
  const [open, archived] = await Promise.all([
    room.sdk.threads.list({ originPluginId: "director", includeHidden: true, archived: false, limit: 50 }).catch(() => []),
    room.sdk.threads.list({ originPluginId: "director", includeHidden: true, archived: true, limit: 50 }).catch(() => []),
  ]);
  const ids = new Map<string, boolean>();
  for (const t of [...open, ...archived]) ids.set(t.id, t.status === "active" || t.status === "pending");
  for (const id of known) if (id && !ids.has(id)) ids.set(id, false);
  let added = 0;
  for (const [id, active] of ids) added += (await syncDirectorThreadLogs(room, store, id, { active, defaultMode }).catch(() => EMPTY_SYNC_LOGS)).added;
  return added;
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
