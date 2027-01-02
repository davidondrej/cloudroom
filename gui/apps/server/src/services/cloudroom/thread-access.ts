import { getPluginKvValue, type DbConnection, type DbQueryConnection } from "@cloudroom/db";
import { DIRECTOR_PLUGIN_ID, isExperiment, isMentionableHiddenThread, type Thread, type ThreadQueuedMessage } from "@cloudroom/domain";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import { sandboxThread, type SandboxReach } from "./sandboxes.js";
import { binding, type Binding } from "./store.js";

export const threadAccessSchema = z.enum(["off", "read", "full"]);
export type ThreadAccess = z.infer<typeof threadAccessSchema>;
export const threadAccessSettingSchema = z.object({ level: threadAccessSchema });

export const THREAD_REQUEST_MS = 20_000;
export const THREAD_STOP_REQUEST_MS = 25_000;
export const THREAD_MESSAGES = 2_000;
export const SEARCH_LIMIT = 50;
const id = z.string().min(1).max(80);
const thread = z.string().regex(/^thr_[A-Za-z0-9_-]{1,60}$/);
export const tellModeSchema = z.enum(["queue", "steer", "auto"]).default("queue");
export const threadRequestSchema = z.discriminatedUnion("action", [
  z.object({ id, action: z.literal("read"), thread, all: z.boolean().default(false) }),
  z.object({ id, action: z.literal("tell"), thread, mode: tellModeSchema, text: z.string().min(1).max(262_144), key: z.string().max(64).optional() }),
  z.object({ id, action: z.literal("stop"), thread }),
  z.object({ id, action: z.literal("search"), search: z.string().min(1).transform((words) => words.slice(0, 200)), archived: z.boolean().default(false) }),
  z.object({ id, action: z.literal("queue_list"), thread }),
  z.object({ id, action: z.literal("queue_delete"), thread, messageId: z.string().min(1).max(120) }),
  z.object({ id, action: z.literal("queue_clear"), thread }),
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
export function isThreadWriteAction(action: ThreadRequest["action"]): boolean {
  return action === "tell" || action === "stop" || action === "queue_delete" || action === "queue_clear";
}

export function accessRefusal(level: ThreadAccess, action: ThreadRequest["action"], reach: { keys: string[] | null; environment: string | null; allowMac: boolean } | undefined): string | null {
  if (level === "off") return "The user turned off thread access in Settings > Cloud: agents can't read or message their other threads.";
  if (level === "read" && action === "stop") return "The user allows reading other threads, not stopping them (Settings > Cloud > Thread access).";
  if (level === "read" && isThreadWriteAction(action)) return "The user allows reading other threads, not messaging or changing them (Settings > Cloud > Thread access).";
  if (!reach) return "Cloudroom couldn't confirm this sandbox's API keys and Mac access, so it didn't reach the other thread. Try again.";
  const keys = reach.keys !== null, mac = !reach.environment && !reach.allowMac;
  if (!keys && !mac) return null;
  const why = keys ? `This sandbox has only the API keys picked for it${mac ? " and no Mac access" : ""}` : "Mac access is turned off for this sandbox";
  const fix = [keys && "give it all secrets in its Secrets row", mac && "turn on its Mac access in its loop settings"].filter(Boolean).join(" and ");
  return `${why}, so it can't read, search or message the user's other threads. Do not retry. Its own subagents still work. Only child threads can use \`room-cli thread tell --parent\`. If a loop needs other threads, the user can ${fix}. That applies from its next run. A child thread keeps what it was started with.`;
}

/** A name in a key list that takes access away, like the website's `isMark` (web/lib/loop-secrets.ts): an outside
 *  app's, a scan's or an experiment's. A list without one gets more than the list with it. */
const isMark = (key: string) => key === "app:outside" || key.startsWith("scan:") || isExperiment(key);

/** Whether a sandbox with `holder`'s reach holds every key, Mac access and trust scope of `target`'s, like the website's
 *  `sandboxHolds` (web/lib/loop-secrets.ts, #5004): a narrower Cloud parent never steers, reads or hears from a wider
 *  thread under it. Each mark of the holder's list is in the target's too; an experiment's own mark only takes more away. What an older website doesn't say fails closed. */
export function reachHolds(holder: SandboxReach, target: SandboxReach): boolean {
  if (holder.keys !== null && (target.keys === null || !target.keys.every((key) => isExperiment(key) || holder.keys!.includes(key)) || !holder.keys.every((key) => !isMark(key) || target.keys!.includes(key)))) return false;
  if (!target.environment && (target.macJobs ?? true) && !holder.allowMac) return false;
  return Boolean(target.environment || target.unlockable === false || holder.unlockable);
}

/** One request's view of where threads run and what each sandbox holds: each thread's row is read once, and each
 *  sandbox looked up once, for this request only (#5045). `saved`: the caller's row, if the database lost it. A thread
 *  with no sandbox (Local, or a VM) holds everything. A lookup that fails rejects, as `SandboxDirectory.sandboxReach`.
 *  `row` takes the thread when it was just read: one that isn't Cloud has no row to read, as Teleport to Local drops it. */
export function reachLookup(rt: { host: { db: DbQueryConnection }; sandboxes: { sandboxReach: (thread: string) => Promise<SandboxReach | undefined> } }, saved?: Binding) {
  const rows = new Map<string, Binding | null>(), reaches = new Map<string, Promise<SandboxReach | undefined>>();
  const row = (threadId: string, thread?: Pick<Thread, "executionTarget">) => {
    if (!rows.has(threadId)) rows.set(threadId, thread && thread.executionTarget !== "cloud" ? null : binding(rt.host.db, threadId) ?? (saved?.threadId === threadId ? saved : null));
    return rows.get(threadId) ?? null;
  };
  const sandbox = (threadId: string) => sandboxThread(row(threadId)?.coreUrl ?? "") ?? "";
  const reach = (threadId: string) => {
    const box = sandbox(threadId);
    let found = reaches.get(box);
    if (!found) reaches.set(box, found = box ? rt.sandboxes.sandboxReach(box) : Promise.resolve({ keys: null, environment: null, allowMac: true, macJobs: true, unlockable: true }));
    return found;
  };
  return { row, sandbox, reach };
}
export type ReachLookup = ReturnType<typeof reachLookup>;

/** A tell from a subagent a teammate may steer to its parent on this computer. Like the website's (web/lib/mobile/tree.ts). */
export const GUEST_UP = "A teammate typed in this thread, so it can't message its parent: that thread runs on the user's computer, which takes no teammate's words. Do not retry. Its own subagents still work.";

/** Whether a teammate may steer the sandbox `childId` runs in (#5871); a child without one (a VM's) has no mark. The
 *  website signed in here answers only for its own account, with no row for any other: another account's child rejects,
 *  so its mark never reads as none. */
export async function guestMark(rt: { host: { db: DbQueryConnection }; sandboxes: { sandboxReach(thread: string, fresh?: boolean, mac?: boolean): Promise<SandboxReach | undefined> }; otherAccountThread(saved: Binding): Promise<boolean> }, childId: string): Promise<boolean> {
  const saved = binding(rt.host.db, childId), sandbox = sandboxThread(saved?.coreUrl ?? ""), mine = async () => { if (saved && await rt.otherAccountThread(saved)) throw new Error("This subagent is another Cloudroom account's."); };
  await mine();
  const reach = sandbox ? await rt.sandboxes.sandboxReach(sandbox, false, false) : undefined;
  await mine();
  return reach?.guest === true;
}

/** Whether each thread on `path` (a thread, then each parent up to the one that would steer, read or hear from it) runs
 *  in a sandbox its parent's holds (`reachHolds`), as the website checks each link (web/lib/mobile.ts `subagent`, #5045).
 *  Threads sharing a sandbox hold each other, and a Local one holds all. A reach the website confirms it can't say (no
 *  row, an older website) is false; one it couldn't answer rejects, so a caller may retry, never deliver. */
export async function pathHolds(look: ReachLookup, path: string[]): Promise<boolean> {
  for (let i = 1; i < path.length; i++) {
    const below = path[i - 1]!, above = path[i]!;
    if (look.sandbox(below) && look.sandbox(below) === look.sandbox(above)) continue;
    const [held, holder] = await Promise.all([look.reach(below), look.reach(above)]);
    if (!held || !holder || !reachHolds(holder, held)) return false;
  }
  return true;
}

/** Whether `top` is above `thread`, at most 64 links up, and each link on the way holds (`pathHolds`). */
export async function underHolds(look: ReachLookup, parentOf: (threadId: string) => string | null | undefined, thread: Pick<Thread, "id" | "parentThreadId">, top: string): Promise<boolean> {
  const path = [thread.id];
  for (let above: string | null | undefined = thread.id === top ? null : thread.parentThreadId; above && path.length < 64; above = parentOf(above)) {
    path.push(above);
    if (above === top) return pathHolds(look, path);
  }
  return false;
}

/** Whether each Cloud thread from `parent` up runs in a sandbox that holds `threadId`'s, which the website checks
 *  before it saves a move (`labelSandbox`, #5004) for each one with a row. Its walk ends at a thread with none, such as
 *  one sharing another's sandbox, so from there up only this app sees them (#5045). A Local or VM thread holds all and
 *  ends the walk, as there. One the website can't answer now rejects. */
export async function ancestorsHold(look: ReachLookup, parentOf: (threadId: string) => string | null | undefined, threadId: string, parent: string): Promise<boolean> {
  let blind = false, above: string | null | undefined = parent;
  for (let depth = 0; above && depth < 64; above = parentOf(above), depth++) {
    const box = look.sandbox(above);
    if (!box) return true;
    blind ||= box !== above;
    if (!blind) continue;
    const [held, holder] = await Promise.all([look.reach(threadId), look.reach(above)]);
    if (!held || !holder || !reachHolds(holder, held)) return false;
  }
  return !above;
}
/** As the website words a move it refuses (web/lib/thread-metadata.ts `labelSandbox`). */
export const NARROWER_PARENT = "This thread can't move under that one: it lacks some of this thread's API keys, Mac access or Cloud environment. Move it under a thread with full access, or to the top level.";

/** Why a Cloud agent may not reach a thread outside its own Cloud environment past its parent (ADR 20261201-163000).
 *  Like the website's (web/lib/mobile.ts). */
export const OTHER_ENVIRONMENT = "That thread is in another Cloud environment, or on the user's computer, so this thread can't read or message it: each Cloud environment keeps its own GitHub login and API keys. Do not retry. Its own subagents and the other threads of its own Cloud environment still work. Only child threads can use `room-cli thread tell --parent`.";
export const UNCONFIRMED_ENVIRONMENT = "Cloudroom couldn't confirm which Cloud environment that thread is in, so it didn't reach it. Try again.";
/** A tell to a Director chat the account replaced or archived (#5179). Like the website's (web/lib/mobile/tree.ts). */
export const PAST_DIRECTOR = "Not delivered: that thread is a past Director chat, which no longer takes messages, and sending it again won't help. Say what it needed in your reply here instead; the user sees it.";
/** A tell to the Director's chat for the place it doesn't run now (#5179). Like the website's. */
export const PARKED_DIRECTOR = "Not delivered: that Director chat is parked, since the user set their Director to run elsewhere (in Cloud or on their computer), so nobody reads it now. Sending it again won't help. Say what it needed in your reply here instead; the user sees it.";

/** Why a tell may not reach this Director chat, or null (#5179). The Director plugin's chats are its saved `threadId`
 *  and `fallbackThreadId` (gui/plugins/director/server.ts `directorId`; a move's old Local chat stays the fallback until
 *  the move ends). One for the place the user didn't pick (`allowsTarget`) is parked. Any other thread: null. */
export function directorRefusal(db: DbConnection, thread: Thread): string | null {
  if (!isMentionableHiddenThread(thread)) return null;
  const read = (key: string) => { try { return JSON.parse(getPluginKvValue(db, DIRECTOR_PLUGIN_ID, key) ?? "null") as Record<string, unknown> | null; } catch { return null; } };
  const state = read("state"), environment = read("config")?.environment ?? "auto";
  if (thread.archivedAt || (thread.id !== state?.threadId && thread.id !== state?.fallbackThreadId)) return PAST_DIRECTOR;
  return environment === "auto" || environment === (thread.executionTarget === "cloud" ? "cloud" : "local") ? null : PARKED_DIRECTOR;
}

const SIGN_IN = "Its agent isn't signed in, or its login expired. Needs the user to sign in; do not retry";
const LIMIT = "Its agent hit a usage, rate or billing limit. Wait or switch accounts before retrying";
const OVERLOADED = "Its agent's provider was overloaded";
const INTERNAL = "Its agent's provider returned a server error";
const BAD_REQUEST = "Its agent's provider rejected the request";
const MODEL = "Its agent rejected this thread's model. Needs another model; do not retry as is";
const CLI = "Its agent's CLI is missing, outdated or couldn't start. Needs the user; do not retry";
const LOST = "Its agent lost its connection";
const LATE = "Its agent didn't start in time";
const STALLED = "Its agent stopped responding";
const WORKSPACE = "This thread's workspace or worktree folder is missing or couldn't be prepared. Needs the user; do not retry";
const SESSION_LOST = "This thread's local agent session was lost or closed";
/** Fixed text for a failure's codes: a provider's category/code/HTTP status, or the code Cloudroom or the host saved (#3195). */
const ISSUES = new Map(Object.entries({
  unauthorized: SIGN_IN, "auth-required": SIGN_IN, "authentication-failed": SIGN_IN, "oauth-org-not-allowed": SIGN_IN, "http-401": SIGN_IN, "http-403": SIGN_IN,
  "rate-limit": LIMIT, "rate-limited": LIMIT, billing: LIMIT, "billing-error": LIMIT, "budget-exceeded": LIMIT, "cloud-plan-limit": LIMIT, "http-402": LIMIT, "http-429": LIMIT,
  overloaded: OVERLOADED, "http-503": OVERLOADED, "http-529": OVERLOADED,
  internal: INTERNAL, "http-500": INTERNAL, "http-502": INTERNAL, "http-504": INTERNAL,
  "bad-request": BAD_REQUEST, "http-400": BAD_REQUEST, "http-404": BAD_REQUEST, "http-422": BAD_REQUEST,
  "model-not-found": MODEL, "model-rejected": MODEL,
  policy: "Its agent's provider blocked the request under its data or safety policy. Do not retry as is",
  sandbox: "Its agent hit a local sandbox error",
  "max-output-tokens": "Its agent hit the model's max output token limit",
  "max-turns": "Its agent hit its maximum turn limit",
  "structured-output-retries": "Its agent failed structured output validation",
  "too-many-failed-attempts": "Its agent failed after too many attempts",
  "active-turn-not-steerable": "Its agent couldn't steer the active turn",
  "thread-rollback-failed": "Its agent couldn't roll back the thread",
  "connection-failed": LOST, "stream-disconnected": LOST, "host-connection-lost": LOST, "host-connection-interrupted": LOST, "agent-unreachable": LOST,
  "llamacpp-disconnected": "Its local model server isn't reachable",
  "host-daemon-restarted": "Cloudroom or its local host restarted during the turn",
  "host-unavailable": "The user's computer or local host wasn't ready",
  "context-window-exceeded": "Its chat outgrew the model's context window. Needs compaction or a new thread; do not retry as is",
  "missing-executable": CLI, "cli-missing": CLI, "cli-placeholder": CLI, "provider-cli-unsupported-version": CLI, "provider-cli-check-failed": CLI, "provider-bridge-unavailable": CLI,
  "path-not-found": WORKSPACE, "worktree-checkout-missing": WORKSPACE, "thread-provisioning-failed": WORKSPACE, "workspace-type-mismatch": WORKSPACE,
  "not-git-repo": WORKSPACE, "git-command-failed": WORKSPACE, "git-command-timeout": WORKSPACE, "git-host-command-failed": WORKSPACE,
  "permission-denied": "Its agent lacked permission to access the workspace or files. Needs the user; do not retry",
  "unknown-thread-runtime": SESSION_LOST, "session-closed": SESSION_LOST, "no-active-session": SESSION_LOST,
  "thread-busy-in-other-environment": "This thread is still running in another environment",
  "provider-process-exited": "Its agent's process exited",
  "provider-turn-start-failed": "Its agent couldn't start its turn",
  "provider-turn-start-timeout": LATE, "rpc-timeout": LATE, "command-timeout": LATE,
  "provider-turn-silent": STALLED, "provider-turn-idle": STALLED,
  "provider-error": "Its agent's provider returned an unclassified error",
  "command-failed": "Running the local agent command failed",
  "turn-failed": "Its agent ended the turn with an error",
}));

const normalizeCode = (code: string) =>
  code.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase().replaceAll("_", "-");

/** Why a thread failed, for another thread's agent: fixed text for the first code it knows, never the error's own words. */
export function failureIssue(codes: unknown[]): string {
  const known = codes.map((code) => (typeof code === "string" ? ISSUES.get(normalizeCode(code)) : undefined)).find(Boolean);
  return `${known ?? "It failed"}. See the thread on the user's computer for details.`;
}

/** A thread's chat for another thread's agent. `issue` says why it failed, only while its state is `error`; Core uses the
 *  same name for a child's failed start (#3195). */
export function chatAnswer(target: Thread, messages: { role: string; text: string }[], cut: boolean, all: boolean, issue: string | null = null, queuedMessageCount?: number) {
  const latest = [...messages].reverse().find((message) => message.role === "agent")?.text;
  const state = target.archivedAt ? "archived" : target.status;
  const head = { id: target.id, title: threadTitle(target), state, reply: latest === undefined ? null : clip(latest, all ? 4_000 : REPLY_BYTES), truncated: cut, ...(queuedMessageCount !== undefined ? { queuedMessageCount } : {}), ...(issue && state === "error" ? { issue } : {}) };
  if (!all) return head;
  const clipped = messages.map((message) => ({ role: message.role, text: clip(message.text, MESSAGE_BYTES) }));
  let room = ANSWER_BYTES - bytes(head), start = clipped.length;
  while (start > 0 && room - bytes(clipped[start - 1]) - 1 > 0) room -= bytes(clipped[--start]) + 1;
  return { ...head, truncated: cut || start > 0, messages: clipped.slice(start) };
}

function queuedMessagePreview(message: ThreadQueuedMessage): string {
  return message.content
    .map((part) => (part.type === "text" ? part.text : part.type === "image" ? `[image: ${part.url}]` : `[file: ${part.path}]`))
    .join("\n")
    .trim();
}

export function queueListAnswer(target: Thread, messages: ThreadQueuedMessage[], paused: boolean) {
  const state = target.archivedAt ? "archived" : target.status;
  const head = { id: target.id, title: threadTitle(target), state, paused };
  const items = messages.map((m) => {
    const preview = queuedMessagePreview(m), text = clip(preview, 4_000);
    return {
      id: m.id,
      text,
      // Clipped to bound the answer: said per message and in the list's `truncated` (#6106).
      ...(text !== preview ? { truncated: true } : {}),
      initiator: m.initiator,
      ...(m.senderThreadId ? { senderThreadId: m.senderThreadId } : {}),
      ...(m.pausedByStop ? { pausedByStop: true } : {}),
      ...(m.waitingOn ? { waitingOn: m.waitingOn } : {}),
      ...(m.failureReason ? { failureReason: clip(m.failureReason, 500) } : {}),
      ...(m.sendAt !== null ? { sendAt: m.sendAt } : {}),
      createdAt: m.createdAt,
    };
  });
  let room = ANSWER_BYTES - bytes(head) - 64;
  const kept: typeof items = [];
  for (const item of items) {
    const size = bytes(item) + 1;
    if (size > room) break;
    room -= size;
    kept.push(item);
  }
  return { ...head, queuedMessages: kept, truncated: kept.length < items.length || kept.some((m) => m.truncated) };
}

export interface CloudQueueAccess {
  queue: (threadId: string) => ThreadQueuedMessage[];
  paused: (threadId: string) => boolean;
  cancelQueued: (thread: Thread, queuedMessageId: string) => Promise<void>;
}

export async function handleThreadQueueRequest(
  host: {
    getThread: (id: string) => Thread | null;
    queuedMessages: (id: string) => { paused: boolean; messages: ThreadQueuedMessage[] };
    deleteQueuedLocal: (id: string, messageId: string) => void;
    clearQueuedLocal: (id: string) => { deleted: string[]; count: number };
  },
  cloudQueue: CloudQueueAccess,
  held: Thread,
  request: Extract<ThreadRequest, { action: "queue_list" | "queue_delete" | "queue_clear" }>,
) {
  const target = host.getThread(held.id) ?? held;
  if (request.action === "queue_list") {
    if (target.executionTarget === "cloud") return queueListAnswer(target, cloudQueue.queue(target.id), cloudQueue.paused(target.id));
    const { paused, messages } = host.queuedMessages(target.id);
    return queueListAnswer(target, messages, paused);
  }
  if (target.archivedAt) throw new ApiError(409, "thread_archived", "That thread is archived: agents can read it, not change its queue.");
  if (target.executionTarget === "cloud") {
    if (request.action === "queue_delete") {
      await cloudQueue.cancelQueued(target, request.messageId);
      return { id: target.id, deleted: request.messageId };
    }
    const deleted: string[] = [];
    const rows = cloudQueue.queue(target.id);
    if (rows.some(row => !row.id?.trim())) throw new ApiError(400, "invalid_request", "A queued message is missing its ID. Refresh the queue and try again.");
    // Cancelling a held Hard Queue head can immediately start its successor.
    for (const row of [...rows].reverse()) {
      try { await cloudQueue.cancelQueued(target, row.id); deleted.push(row.id); }
      catch (error) {
        if (error instanceof ApiError && (error.status === 404 || error.body.code === "queued_message_started")) continue;
        throw error;
      }
    }
    return { id: target.id, deleted: deleted.reverse(), count: deleted.length };
  }
  if (request.action === "queue_delete") {
    host.deleteQueuedLocal(target.id, request.messageId);
    return { id: target.id, deleted: request.messageId };
  }
  return { id: target.id, ...host.clearQueuedLocal(target.id) };
}

export function searchAnswer(rows: { id: string; title: string | null; titleFallback: string | null; status: string; parent: string | null; archivedAt: number | null }[]) {
  return {
    threads: rows.slice(0, SEARCH_LIMIT).map((row) => ({ id: row.id, title: threadTitle(row), state: row.archivedAt ? "archived" : row.status, parent: row.parent, machine: "local" })),
    more: rows.length > SEARCH_LIMIT,
  };
}
