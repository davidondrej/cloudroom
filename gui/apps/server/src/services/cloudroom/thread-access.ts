import type { Thread } from "@cloudroom/domain";
import { z } from "zod";

export const threadAccessSchema = z.enum(["off", "read", "full"]);
export type ThreadAccess = z.infer<typeof threadAccessSchema>;
export const threadAccessSettingSchema = z.object({ level: threadAccessSchema });

export const THREAD_REQUEST_MS = 20_000;
export const THREAD_MESSAGES = 2_000;
export const SEARCH_LIMIT = 50;
const id = z.string().min(1).max(80);
const thread = z.string().regex(/^thr_[A-Za-z0-9_-]{1,60}$/);
export const threadRequestSchema = z.discriminatedUnion("action", [
  z.object({ id, action: z.literal("read"), thread, all: z.boolean().default(false) }),
  z.object({ id, action: z.literal("tell"), thread, text: z.string().min(1).max(262_144), key: z.string().max(64).optional() }),
  z.object({ id, action: z.literal("search"), search: z.string().min(1).transform((words) => words.slice(0, 200)), archived: z.boolean().default(false) }),
]);
export type ThreadRequest = z.infer<typeof threadRequestSchema>;

const ANSWER_BYTES = 900_000;
const MESSAGE_BYTES = 64_000;
const REPLY_BYTES = 200_000;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const clip = (text: string, limit: number) => Buffer.byteLength(text) <= limit ? text : `${Buffer.from(text).subarray(0, limit).toString("utf8").replace(/�+$/, "")}…`;
export const threadTitle = (row: { title: string | null; titleFallback: string | null }) => row.title || row.titleFallback || "Untitled thread";

/** Why a Cloud agent may not reach a thread outside its own tree, or null (ADR 0286): the account's level, then the
 *  sandbox it runs in (`CloudRuntime.sandboxReach`). Only one confirmed to have every key, and the Mac in Default, may:
 *  one with a key list or with Mac access off (a Cloud loop's run, its children and forks, ADR 0342) may be steered by
 *  the data it reads, and these threads may hold every key and the Mac (#1239). A named Cloud environment never has the
 *  Mac, but reaches only its own environment's threads, which never have it either: only its keys count there. Like the
 *  Mac helper's (core/src/helper/jobs.rs `scope`) and the website's (web/lib/mobile.ts `limitedReach`). */
export function accessRefusal(level: ThreadAccess, action: ThreadRequest["action"], reach: { keys: string[] | null; environment: string | null; allowMac: boolean } | undefined): string | null {
  if (level === "off") return "The user turned off thread access in Settings > Cloud: agents can't read or message their other threads.";
  if (level === "read" && action === "tell") return "The user allows reading other threads, not messaging them (Settings > Cloud > Thread access).";
  if (!reach) return "Cloudroom couldn't confirm this sandbox's API keys and Mac access, so it didn't reach the other thread. Try again.";
  const keys = reach.keys !== null, mac = !reach.environment && !reach.allowMac;
  if (!keys && !mac) return null;
  const why = keys ? `This sandbox has only the API keys picked for its Cloud loop${mac ? " and no Mac access" : ""}` : "Mac access is turned off for this sandbox's Cloud loop";
  const fix = [keys && "give it all secrets in its Secrets row", mac && "turn on its Mac access in its loop settings"].filter(Boolean).join(" and ");
  return `${why}, so it can't read, search or message the user's other threads. Do not retry. Its own subagents and \`room-cli thread tell --parent\` still work. If the loop needs other threads, the user can ${fix}. That applies from its next run.`;
}

/** Why a Cloud agent may not reach a thread outside its own Cloud environment past its parent (ADR 20261201-163000).
 *  Like the website's (web/lib/mobile.ts). */
export const OTHER_ENVIRONMENT = "That thread is in another Cloud environment, or on the user's computer, so this thread can't read or message it: each Cloud environment keeps its own GitHub login and API keys. Do not retry. Its own subagents, its parent (`room-cli thread tell --parent`) and the other threads of its own Cloud environment still work.";
export const UNCONFIRMED_ENVIRONMENT = "Cloudroom couldn't confirm which Cloud environment that thread is in, so it didn't reach it. Try again.";

const SIGN_IN = "Its agent isn't signed in, or its login expired";
const LIMIT = "Its agent hit a usage, rate or billing limit";
const CLI = "Its agent's CLI is missing, outdated or couldn't start";
const LOST = "Its agent lost its connection";
const LATE = "Its agent didn't start in time";
/** Fixed text for a failure's codes: a provider's category, or the code Cloudroom or the host saved (#3195). */
const ISSUES = new Map(Object.entries({
  unauthorized: SIGN_IN, "auth-required": SIGN_IN,
  "rate-limit": LIMIT, "rate-limited": LIMIT, billing: LIMIT, "budget-exceeded": LIMIT,
  overloaded: "Its agent's provider was overloaded",
  "connection-failed": LOST, "stream-disconnected": LOST, "host-connection-lost": LOST,
  "context-window-exceeded": "Its chat outgrew the model's context window",
  "missing-executable": CLI, "cli-missing": CLI, "provider-cli-unsupported-version": CLI, "provider-cli-check-failed": CLI, "provider-bridge-unavailable": CLI,
  "provider-process-exited": "Its agent's process exited",
  "provider-turn-start-failed": "Its agent couldn't start its turn",
  "provider-turn-start-timeout": LATE, "rpc-timeout": LATE,
  "provider-turn-silent": "Its agent stopped responding",
}));

/** Why a thread failed, for another thread's agent: fixed text for the first code it knows, never the error's own words. */
export function failureIssue(codes: unknown[]): string {
  const known = codes.map((code) => (typeof code === "string" ? ISSUES.get(code.replaceAll("_", "-")) : undefined)).find(Boolean);
  return `${known ?? "It failed"}. See the thread on the user's computer for details.`;
}

/** A thread's chat for another thread's agent. `issue` says why it failed, only while its state is `error`; Core uses the
 *  same name for a child's failed start (#3195). */
export function chatAnswer(target: Thread, messages: { role: string; text: string }[], cut: boolean, all: boolean, issue: string | null = null) {
  const latest = [...messages].reverse().find((message) => message.role === "agent")?.text;
  const state = target.archivedAt ? "archived" : target.status;
  const head = { id: target.id, title: threadTitle(target), state, reply: latest === undefined ? null : clip(latest, all ? 4_000 : REPLY_BYTES), truncated: cut, ...(issue && state === "error" ? { issue } : {}) };
  if (!all) return head;
  const clipped = messages.map((message) => ({ role: message.role, text: clip(message.text, MESSAGE_BYTES) }));
  let room = ANSWER_BYTES - bytes(head), start = clipped.length;
  while (start > 0 && room - bytes(clipped[start - 1]) - 1 > 0) room -= bytes(clipped[--start]) + 1;
  return { ...head, truncated: cut || start > 0, messages: clipped.slice(start) };
}

export function searchAnswer(rows: { id: string; title: string | null; titleFallback: string | null; status: string; parent: string | null; archivedAt: number | null }[]) {
  return {
    threads: rows.slice(0, SEARCH_LIMIT).map((row) => ({ id: row.id, title: threadTitle(row), state: row.archivedAt ? "archived" : row.status, parent: row.parent, machine: "local" })),
    more: rows.length > SEARCH_LIMIT,
  };
}
