import { events, getThread, type DbQueryConnection } from "@cloudroom/db";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { CloudroomError } from "./client.js";
import { cloudroom } from "./commands.js";

// A thread's Cloud Credits, split by what used them, for the purpose card of every thread, Local or Cloud (David,
// 2026-11-16 and 2026-11-18, docs/scopes/thread-purpose.md). The website gives the billed credits, the GPU sessions'
// credits, and the sandbox's CPU per minute. GPU rows come first; the rest goes to the commands that ran in each
// minute, by how long each ran. A minute with no command is "No command running".

export const threadCreditMinutesSchema = z.object({
  since: z.string(), credits: z.number().nullable(), minutes: z.array(z.tuple([z.number(), z.number()])),
  // Websites before 2026-11-18 send no GPU rows.
  gpu: z.array(z.tuple([z.string(), z.number(), z.number().nullable()])).default([]),
});
/** One GPU type's sessions in this thread: [name, credits, ms it ran]. */
export type GpuUse = [string, number, number | null];
export type ThreadCreditRow = { name: string; credits: number; ms: number | null; rest?: true };
/** `pending`: credits were billed, but no CPU minutes have arrived yet (Core uploads them every 5 minutes). */
export type ThreadCredits = { credits: number | null; pending: boolean; awakeMinutes: number; partial: boolean; rows: ThreadCreditRow[] };
export type Span = { start: number; end: number; name: string };
export type StartedCommand = { item: string; turn: string | null; at: number; command: string };
type Commands = { started: StartedCommand[]; ended: Map<string, number>; turnEnds: Map<string, number>; currentTurn: string | null };

const MINUTE = 60_000, TOP = 4, CACHE_MS = 60_000, MAX_SPAN_MS = 6 * 3_600_000;
// A minute can't use more than its CPUs. Rare bogus rows (a kernel thread's lifetime total) would swamp the split.
const MAX_CPU_MS = 16 * MINUTE;
const IDLE = "No command running";
// Programs that run something else: their first argument says what (`pnpm install`, `tsx repro.ts`).
const RUNNERS = new Set(["pnpm", "npm", "npx", "yarn", "bun", "bunx", "tsx", "node", "deno", "python", "python3", "uv", "pip", "pip3", "cargo", "go", "git", "gh", "room-cli", "make", "docker"]);
// Cheap setup steps at the start of a chain: the label names the command after them (`git fetch && pytest` is
// `pytest`), or the last of them when nothing else follows (#5791).
const SETUP = new Set(["cd", "source", ".", "export", "mkdir", "set", "for"]), GIT_SETUP = new Set(["fetch", "checkout", "switch", "pull"]);
// Wrappers the label looks through, with their options that take a value (`sudo -u postgres psql` is `psql`).
const WRAPPERS = new Map([
  ["sudo", /^-[CDghpRrTtUu]$|^--(?:user|group|host|prompt|chdir|chroot|role|type|other-user|close-from|command-timeout)$/],
  ["timeout", /^-[ks]$|^--(?:kill-after|signal)$/], ["time", /^-[fo]$/], ["exec", /^-a$/],
]);
// `python -m X` and `uv run X` are labeled as X. Only these options are stepped over; any other keeps `python` or `uv run`.
const PYTHON_FLAG = /^-[BbdEIiOPqRSsuvx]+$/, UV_FLAG = /^(?:--(?:frozen|locked|no-sync|isolated|quiet)?|-q|--[\w-]+=.*)$/s, UV_VALUE = /^--(?:with|python)$/;
const OPERATOR = /\d*(?:&>>?|[<>]&|>>|<<<|<>|>\||[<>])|&&|\|\||;;|[;\n&]|\|&?/y, UNSURE = /\d*<<(?!<)|[<>]?[()]/y;
const OPENERS = new Map([["$'", "$'"], ["$(", ")"], ["${", "}"]]), PLAIN = /[^ \t\n;&|<>()'"`\\$]+/y;
const cache = new Map<string, { at: number; value: ThreadCredits }>();
type Token = { op: "" | "list" | "pipe" | "redirect"; raw: string; value: string };

/** What a word may show as in a label: a plain program, script, module or subcommand name (including a plain quoted
 * path like `"scripts/train.py"`). "" for options (`-…`) or anything that could hold a value: `=`, `$`, backslashes,
 * spaces, operators, URLs or `user:pass@host`. */
function shown(word: Token | undefined): string {
  if (!word) return "";
  const raw = /^'[^']*'$|^"[^"]*"$/.test(word.raw) ? word.raw.slice(1, -1) : word.raw;
  const name = !raw.startsWith("-") && /^[\w./~@:+-]+$/.test(raw) && !/:\/\/|:.*@|@.*:/.test(raw) ? raw.split("/").pop()! : "";
  return /^(?:\.|\w[\w.@:+-]*)$/.test(name) ? name : "";
}

/** Index just past the quote or substitution that opens at `i`, or 0 when it never closes. */
function closing(text: string, i: number): number {
  for (const stack: string[] = []; i < text.length; i++) {
    const top = stack.at(-1), c = text[i]!, two = text.slice(i, i + 2);
    if (top && (c === top || (top === "$'" && c === "'"))) { stack.pop(); if (!stack.length) return i + 1; }
    else if (top === "'") continue;
    else if (c === "\\") i++;
    else if (top === "$'") continue;
    else if (OPENERS.has(two) && !(top === '"' && two === "$'")) { stack.push(OPENERS.get(two)!); i++; }
    else if (c === "`" || (top !== '"' && (c === "'" || c === '"')) || (c === "(" && top === ")")) stack.push(c === "(" ? ")" : c);
  }
  return 0;
}

/** The words and operators of a shell command, left to right. Quotes, escapes, line continuations and `$(…)`, `${…}`
 * or backtick substitutions stay inside their word. Stops before a heredoc, a subshell or an unclosed quote, so text
 * it can't be sure of never becomes a word. */
function tokens(command: string): Token[] {
  const out: Token[] = [], text = command.replace(/\r\n/g, "\n"); // CRLF ends a line; only spaces and tabs split words, as in bash
  for (let i = 0; i < text.length;) {
    const c = text[i]!;
    if (c === " " || c === "\t" || text.startsWith("\\\n", i)) { i += c === "\\" ? 2 : 1; continue; }
    if (c === "#") { i = text.indexOf("\n", i); if (i < 0) break; continue; }
    UNSURE.lastIndex = OPERATOR.lastIndex = i;
    if (UNSURE.test(text)) break;
    const op = OPERATOR.exec(text)?.[0];
    if (op) { out.push({ op: /[<>]/.test(op) ? "redirect" : /^\|&?$/.test(op) ? "pipe" : "list", raw: op, value: op }); i += op.length; continue; }
    let raw = "", value = "";
    while (i < text.length && !/[ \t\n;&|<>()]/.test(text[i]!)) {
      const start = i, first = text[i]!;
      PLAIN.lastIndex = i;
      i = PLAIN.test(text) ? PLAIN.lastIndex : OPENERS.has(text.slice(i, i + 2)) || /['"`]/.test(first) ? closing(text, i)
        : Math.min(i + (first === "\\" ? 2 : 1), text.length);
      if (!i) return out;
      const part = text.slice(start, i);
      raw += part;
      value += first === "'" ? part.slice(1, -1) : first === '"' ? part.slice(1, -1).replace(/\\([$`"\\\n])/g, (_, ch: string) => (ch === "\n" ? "" : ch))
        : first === "\\" ? part.slice(1).replace("\n", "") : part;
    }
    if (!raw) break;
    out.push({ op: "", raw, value });
  }
  return out;
}

/** A step's words from its program on: past assignments, wrappers, `do`, `corepack`, `python -m` and `uv run`. */
function command(words: Token[]): Token[] {
  let i = 0;
  for (let before = -1; before !== i;) {
    before = i;
    const word = words[i]?.raw ?? "", options = WRAPPERS.get(word);
    if (/^[A-Za-z_]\w*=/.test(word) || word === "do" || word === "corepack") i++;
    else if (options) {
      for (i++; /^-./.test(words[i]?.raw ?? ""); i++) if (options.test(words[i]!.raw)) i++;
      if (word === "timeout") i++; // its duration
    } else if (/^python[\d.]*$/.test(shown(words[i]))) {
      let j = i + 1;
      while (PYTHON_FLAG.test(words[j]?.raw ?? "")) j++;
      if (words[j]?.raw === "-m" && shown(words[j + 1])) i = j + 1;
    } else if (word === "uv" && words[i + 1]?.raw === "run") {
      let j = i + 2;
      while (UV_FLAG.test(words[j]?.raw ?? "") || UV_VALUE.test(words[j]?.raw ?? "")) j += UV_VALUE.test(words[j]!.raw) ? 2 : 1;
      if (shown(words[j])) i = j;
    }
  }
  return words.slice(i);
}

/** A step's label: the program, plus what it runs. Every word goes through `shown`, on every path. */
function name([program, ...rest]: Token[]): string {
  const p = shown(program);
  if (/^(?:bash|sh|zsh)$/.test(p) && /^-\w*c$/.test(rest[0]?.raw ?? "") && rest[1]) return commandLabel(rest[1].value);
  if (["pnpm", "npx", "yarn", "npm", "bunx"].includes(p) && ["exec", "dlx", "x"].includes(rest[0]?.raw ?? "") && rest[1]) return (shown(rest[1]) || p).slice(0, 40);
  const what = RUNNERS.has(p) ? shown(rest[0]) : "";
  return (what ? `${p} ${what}` : p || "shell").slice(0, 40);
}

/** A short, safe name for a shell command: the program, plus what it runs. Never other arguments, values or paths. */
export function commandLabel(raw: string): string {
  const all = tokens(raw);
  let last = "";
  for (let i = 0, fallback = false; i < all.length; i++) {
    const words: Token[] = []; // one step: its first command's words, without redirects
    for (let piped = false; i < all.length && all[i]!.op !== "list"; i++) {
      if (all[i]!.op === "redirect") i += all[i + 1]?.op === "" ? 1 : 0;
      else if (all[i]!.op === "pipe") piped = true;
      else if (!piped) words.push(all[i]!);
    }
    const cmd = command(words), setup = !cmd.length || SETUP.has(cmd[0]!.raw) || (shown(cmd[0]) === "git" && GIT_SETUP.has(cmd[1]?.raw ?? ""));
    if (fallback) fallback = all[i]?.raw === "||"; // `|| true` belongs to the setup step before it
    else if (!setup) return name(cmd);
    else {
      if (cmd.length) last = name(cmd);
      fallback = all[i]?.raw === "||";
    }
  }
  return last || "shell";
}

// Shell command argument keys across harnesses: Claude/Pi/ACP (`command`), Antigravity (`CommandLine`),
// and sibling camel/snake/short forms (`commandLine`, `command_line`, `cmd`).
const COMMAND_ARG_KEYS = ["command", "CommandLine", "commandLine", "command_line", "cmd"] as const;

export function commandOf(data: string): string | null {
  try {
    const item = (JSON.parse(data) as { item?: { type?: string; command?: unknown; arguments?: Record<string, unknown> } }).item;
    if (item?.type === "commandExecution") return typeof item.command === "string" && item.command.trim() ? item.command : null;
    const args = item?.arguments;
    if (!args || typeof args !== "object" || Array.isArray(args)) return null;
    for (const key of COMMAND_ARG_KEYS) {
      const value = args[key];
      if (typeof value === "string" && value.trim()) return value;
    }
    return null;
  } catch { return null; }
}

const COMPLETED_COMMAND_PATHS = [
  "$.item.command",
  ...COMMAND_ARG_KEYS.map((key) => `$.item.arguments.${key}`),
] as const;

const completedCommandExpr = sql<string | null>`CASE WHEN json_valid(${events.data}) THEN coalesce(${sql.join(
  COMPLETED_COMMAND_PATHS.map((path) => sql`CASE WHEN json_type(${events.data}, ${path}) = 'text' AND trim(json_extract(${events.data}, ${path}), char(9, 10, 13, 32)) != '' THEN json_extract(${events.data}, ${path}) END`),
  sql`, `,
)}) END`;

/** The thread's shell commands since `since`, with their ends and their turns' ends, from its saved events. */
export function readCommands(db: DbQueryConnection, threadId: string, since: number): Commands {
  const kinds = ["commandExecution", "toolCall"] as const, items = (type: "item/started" | "item/completed") =>
    and(eq(events.threadId, threadId), eq(events.type, type), inArray(events.itemKind, [...kinds]), gte(events.createdAt, since));
  const started = new Map<string, StartedCommand>();
  // ACP harnesses that stream tool arguments after `item/started` (e.g. Kimi) carry them on `item/completed`.
  const pending = new Map<string, Omit<StartedCommand, "command">>();
  for (const row of db.select({ item: events.itemId, turn: events.turnId, data: events.data, at: events.createdAt }).from(events).where(items("item/started")).all()) {
    if (!row.item || started.has(row.item)) continue;
    const command = commandOf(row.data);
    if (command) {
      started.set(row.item, { item: row.item, turn: row.turn, at: row.at, command });
      pending.delete(row.item);
    } else if (!pending.has(row.item)) {
      pending.set(row.item, { item: row.item, turn: row.turn, at: row.at });
    }
  }
  if (!started.size && !pending.size) return { started: [], ended: new Map(), turnEnds: new Map(), currentTurn: null };
  const ended = new Map<string, number>();
  if (pending.size) {
    for (const row of db.select({ item: events.itemId, at: events.createdAt, command: completedCommandExpr }).from(events).where(items("item/completed")).all()) {
      if (!row.item) continue;
      ended.set(row.item, row.at);
      const start = !started.has(row.item) ? pending.get(row.item) : undefined;
      if (start && typeof row.command === "string" && row.command.trim()) started.set(row.item, { ...start, command: row.command });
    }
  } else {
    for (const row of db.select({ item: events.itemId, at: events.createdAt }).from(events).where(items("item/completed")).all()) {
      if (row.item) ended.set(row.item, row.at);
    }
  }
  if (!started.size) return { started: [], ended: new Map(), turnEnds: new Map(), currentTurn: null };
  const turnEnds = new Map(db.select({ turn: events.turnId, at: events.createdAt }).from(events)
    .where(and(eq(events.threadId, threadId), eq(events.type, "turn/completed"), gte(events.createdAt, since))).all().flatMap((row) => row.turn ? [[row.turn, row.at] as const] : []));
  const currentTurn = db.select({ turn: events.turnId }).from(events).where(and(eq(events.threadId, threadId), eq(events.type, "turn/started")))
    .orderBy(desc(events.sequence)).limit(1).get()?.turn ?? null;
  return { started: [...started.values()], ended, turnEnds, currentTurn };
}

/** When each command ran. One with no end of its own ends with its turn; in the turn still working, it runs until now.
 *  An interrupted command whose turn has no end is dropped, so it never takes later turns' credits. */
export function commandSpans({ started, ended, turnEnds, currentTurn }: Commands, working: boolean, now: number): Span[] {
  return started.flatMap((row) => {
    const turnEnd = row.turn ? turnEnds.get(row.turn) : undefined;
    const open = working && row.turn !== null && row.turn === currentTurn ? now : row.at;
    const end = Math.min(ended.get(row.item) ?? turnEnd ?? open, row.at + MAX_SPAN_MS);
    return end > row.at ? [{ start: row.at, end, name: commandLabel(row.command) }] : [];
  });
}

/** Whole numbers that add up to `total`: floor each, then give the leftovers to the largest remainders. */
function roundToTotal(values: number[], total: number): number[] {
  const floors = values.map(Math.floor);
  const order = values.map((value, i) => [value - floors[i]!, i] as const).sort((a, b) => b[0] - a[0]);
  for (let left = total - floors.reduce((sum, value) => sum + value, 0), k = 0; left > 0 && k < order.length; left--, k++) floors[order[k]![1]]!++;
  return floors;
}

/** Splits the billed credits: GPU sessions first, then the rest across commands by the CPU each used. Rows: the top 4,
 *  then the rest in one row. They always add up to the total. */
export function splitCredits(credits: number | null, minutes: [number, number][], spans: Span[], gpu: GpuUse[] = []): Pick<ThreadCredits, "credits" | "pending" | "rows"> {
  if (credits === null) return { credits: null, pending: false, rows: [] };
  const sorted = [...minutes].sort((a, b) => a[0] - b[0]), cpu = new Map<string, number>(), wall = new Map<string, number>();
  const add = (map: Map<string, number>, name: string, value: number) => map.set(name, (map.get(name) ?? 0) + value);
  const overlaps: [string, number][][] = sorted.map(() => []);
  for (const span of spans) {
    add(wall, span.name, span.end - span.start);
    let low = 0, high = sorted.length;
    while (low < high) { const mid = (low + high) >> 1; if (sorted[mid]![0] <= span.start) low = mid + 1; else high = mid; }
    for (let i = low; i < sorted.length && sorted[i]![0] - MINUTE < span.end; i++) {
      const at = sorted[i]![0], overlap = Math.min(span.end, at) - Math.max(span.start, at - MINUTE);
      if (overlap > 0) overlaps[i]!.push([span.name, overlap]);
    }
  }
  let all = 0;
  sorted.forEach(([, ms], i) => {
    const used = Math.min(ms, MAX_CPU_MS), parts = overlaps[i]!, total = parts.reduce((sum, [, overlap]) => sum + overlap, 0);
    all += used;
    if (!total) add(cpu, IDLE, used);
    else for (const [name, overlap] of parts) add(cpu, name, used * overlap / total);
  });
  const total = Math.round(credits), gpuSum = gpu.reduce((sum, [, used]) => sum + used, 0);
  if (total < 1 || (all <= 0 && gpuSum <= 0)) return { credits: total, pending: total >= 1, rows: [] };
  // GPU credits come from the sessions table: never more than the billed total.
  const toTotal = total / Math.max(credits, gpuSum);
  const gpuRows = gpu.map(([name, used, ms]) => ({ name, exact: used * toTotal, ms, other: true }));
  const sandbox = Math.max(0, total - gpuRows.reduce((sum, row) => sum + row.exact, 0));
  const cpuRows = all > 0 ? [...cpu].map(([name, used]) => ({ name, exact: used / all * sandbox, ms: name === IDLE ? null : wall.get(name) ?? null, other: name === IDLE }))
    : [{ name: "Not split yet", exact: sandbox, ms: null, other: true }];
  const ranked = [...gpuRows, ...cpuRows].sort((a, b) => b.exact - a.exact);
  const top = ranked.filter((row) => row.exact >= 0.5).slice(0, TOP), rest = ranked.slice(top.length);
  const shown = [...top.map((row) => ({ ...row, rest: false })),
    ...(rest.length ? [{ name: rest.some((row) => row.other) ? "Everything else" : `${rest.length} more command${rest.length === 1 ? "" : "s"}`,
      exact: total - top.reduce((sum, row) => sum + row.exact, 0), ms: null, other: true, rest: true }] : [])];
  const rounded = roundToTotal(shown.map((row) => Math.max(0, row.exact)), total);
  const rows = shown.flatMap((row, i): ThreadCreditRow[] => rounded[i]! < 1 ? [] : [row.rest
    ? { name: row.name, credits: rounded[i]!, ms: null, rest: true }
    : { name: row.name, credits: rounded[i]!, ms: row.ms }]);
  return { credits: total, pending: false, rows };
}

/** Asked when the purpose card opens; one website read per thread a minute at most. */
export async function threadCredits(deps: AppDeps, threadId: string): Promise<ThreadCredits> {
  const thread = getThread(deps.db, threadId);
  if (!thread) throw new ApiError(404, "not_found", "No thread with this ID.");
  const cached = cache.get(threadId), now = Date.now();
  if (cached && now - cached.at < CACHE_MS) return cached.value;
  const sandboxes = cloudroom(deps).sandboxes;
  // Signed out, this app can't have used Cloud Credits: no error on every Local thread's card. A Cloud thread's are
  // unknown, not 0 (#2223).
  if (!await sandboxes.account()) return { credits: thread.executionTarget === "cloud" ? null : 0, pending: false, awakeMinutes: 0, partial: false, rows: [] };
  const site = await sandboxes.threadCredits(threadId).catch((error: unknown) => {
    throw new ApiError(error instanceof CloudroomError && error.status ? 400 : 503, "cloud_thread_credits", error instanceof Error ? error.message : String(error));
  });
  const since = Date.parse(site.since);
  const spans = commandSpans(readCommands(deps.db, threadId, since - MAX_SPAN_MS), thread.status === "active", now);
  const value = { ...splitCredits(site.credits, site.minutes, spans, site.gpu), awakeMinutes: site.minutes.length, partial: thread.createdAt < since };
  cache.set(threadId, { at: now, value });
  return value;
}
