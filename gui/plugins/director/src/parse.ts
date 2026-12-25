// Shared by the desktop plugin and the cloud scheduler.
export const LOG_KINDS = ["unblocked", "retried", "needs_you", "finished", "skipped", "proposed", "approved", "corrected"] as const;
export type LogKind = (typeof LOG_KINDS)[number];

export const isAction = (kind: LogKind) => kind === "unblocked" || kind === "retried";
export const isDecision = (kind: LogKind) => kind === "finished" || kind === "needs_you" || kind === "skipped";

export function commandText(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return;
  const { command, CommandLine, cmd } = input as Record<string, unknown>;
  return [command, CommandLine, cmd].find((s): s is string => typeof s === "string" && !!s.trim());
}

/** Call only on completion. Some providers report a failed exit even when the tool completed. */
export function commandSucceeded(item: Record<string, unknown>): boolean {
  if (item.status != null && item.status !== "completed") return false;
  const result = (item.result ?? item.rawOutput) as Record<string, unknown> | undefined;
  const code = item.exitCode ?? item.exit_code ?? result?.exitCode ?? result?.exit_code;
  return item.isError !== true && item.is_error !== true && (code == null || code === 0);
}

const clip = (s: string, max: number, multiline = false) => {
  const t = multiline ? s.trim() : s.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
};

const cleanId = (v: string | null | undefined) => {
  const id = v?.trim().replace(/^@thread:/, "") ?? "";
  return /^thr_[a-zA-Z0-9_-]+$/.test(id) ? id : null;
};

export const stripMd = (s: string) =>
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
  // Codex records the shell invocation. Only unwrap the command argument, never quoted message text.
  const shell = raw.trim().match(/^(?:\S*\/)?(?:sh|bash|zsh)\s+-(?:lc|cl|c)\s+(['"][\s\S]*)$/);
  if (shell) raw = unquote(shell[1]!);
  let heredoc: string | null = null;
  const cleaned = raw.replace(HEREDOC_RE, (_, _tag, body: string) => {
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
    // Skip what can come first: `FOO=1`, `timeout 50`, `then`.
    const idx = seg.findIndex((t) => !/^(?:[A-Za-z_]\w*=|(?:timeout|if|then|else|do|!|-\S+|[\d.]+[smhd]?)$)/.test(t));
    if (idx < 0 || !/(?:^|\/)room-cli$/.test(seg[idx]!)) continue;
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
      if (args.includes("--auto")) continue; // A lesson it saved by itself, not the user's correction.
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

const HEREDOC_RE = /<<-?\s*['"]?([A-Za-z0-9_]+)['"]?[^\n]*\n([\s\S]*?)\n\s*\1(?=\s|$)/g;
const TELL_SEGMENT_RE = /\broom-cli\s+thread\s+tell\b[^;&|\n]*/g;
const READ_CMD_RE = /\broom-cli\b[\s\S]*\bthread\s+(?:output|log|show)\b/;
const THREAD_TOKEN_RE = /\bthr_[a-zA-Z0-9_-]+\b/g;

/** Thread IDs inspected by `room-cli thread output|log|show` (including shell `for` loops), ignoring `tell` bodies. */
export function extractInspectedThreadIds(raw: string, directorThreadId?: string | null): string[] {
  if (!raw.includes("room-cli")) return [];
  const cleaned = raw.replace(HEREDOC_RE, " ").replace(TELL_SEGMENT_RE, " ");
  if (!READ_CMD_RE.test(cleaned)) return [];
  const out = new Set<string>();
  for (const [id] of cleaned.matchAll(THREAD_TOKEN_RE)) {
    if (id !== directorThreadId) out.add(id);
  }
  return [...out];
}

const VERDICT_PREFIX = /^(proposed(?:\s+unblock)?|unblock\s*\(proposed\)|unblock\s+next|next(?:\s+one)?|unblocked|nudged|retried|needs\s+you|left\s+for\s+you|needs\s+user|leave\s+it|finished|skipped)(?=$|[\s:.,;—–\-·])/i;
const STOP_SECTION = /^(?:approve,\s*correct,\s*or\s+skip\??|::director-(?:mode|scan)\b|what'?s\s+next\b)/i;
const NOISE_HEADING = /^(?:what\s+(?:i\s+saw|it\s+(?:did|is)|you\s+asked(?:\s+for)?)|where\s+it\s+stands|a\s+new\s+kind\s+of\s+situation|why\s+this\s+one|message\s+i(?:'d|\s+would)\s+send|would\s+send)\s*:?$/i;

function headerKind(word: string): LogKind {
  const w = word.toLowerCase();
  if (w.startsWith("propos") || w.includes("proposed") || w.startsWith("next") || w === "unblock next") return "proposed";
  if (w.startsWith("unblock") || w.startsWith("nudg")) return "unblocked";
  if (w.startsWith("retri")) return "retried";
  if (w.startsWith("needs") || w.startsWith("left") || w.startsWith("leave")) return "needs_you";
  return w === "skipped" ? "skipped" : "finished";
}

function parseHeaderLine(raw: string): { threadId: string; kind: LogKind; inlineWhy: string } | null {
  const plain = raw.replace(/^(?:#{1,6}|[-*•]|\d+[.)])\s+/, "");
  const first = plain.match(/^@thread:(thr_[a-zA-Z0-9_-]+)\s*[:—–\-·]\s*/);
  const label = plain.slice(first?.[0].length ?? 0).match(VERDICT_PREFIX);
  if (!label) return null;
  const rest = plain.slice((first?.[0].length ?? 0) + label[0].length).trim();
  // Require adjacent label and ID. "Finished reading @thread:..." is progress.
  if (first && rest && !/^[.,:;—–\-·]/.test(rest)) return null;
  const last = first ? null : rest.match(/^[\s.,:;—–\-·]*(?:@thread:)?(thr_[a-zA-Z0-9_-]+)/);
  const threadId = first?.[1] ?? last?.[1];
  if (!threadId) return null;
  const inlineWhy = rest.slice(last?.[0].length ?? 0)
    .replace(/^\s*(?:[—–:\-·]\s*)?["“][^"”]{1,90}["”]\s*(?:[—–:\-·]\s*)?/, "")
    .replace(/^[\s.,:;—–\-·]+/, "")
    .trim();
  return { threadId, kind: headerKind(label[1]!), inlineWhy };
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
  if (cleanInline) parts.push(cleanInline);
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
  let heading = "";

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("```")) {
      heading = "";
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
      heading = "";
      continue;
    }

    if (!plain) continue;
    const header = parseHeaderLine(heading && plain.startsWith("@thread:") ? `${heading} ${plain}` : plain);
    heading = "";
    if (header) {
      current = { ...header, body: [] };
      sections.push(current);
      continue;
    }
    if (/^(?:#{1,6}\s+)?(?:finished|needs you|skipped|leave it)[:.]?$/i.test(plain)) {
      current = null;
      heading = plain;
      continue;
    }
    if (current) current.body.push(raw);
  }

  const out: ParsedReplyItem[] = [];
  const seen = new Set<string>();
  for (const sec of sections) {
    if (seen.has(sec.threadId)) continue;
    const { why, draft } = summarizeBody(sec.inlineWhy, sec.body, sec.threadId);
    if (!why && (sec.kind === "skipped" || (!draft && !isDecision(sec.kind)))) continue;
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
