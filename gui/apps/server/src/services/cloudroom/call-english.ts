import { cloudroomThreads, events, readSingleSetting, threads, upsertSettingValue, type DbConnection } from "@cloudroom/db";
import { and, asc, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../../types.js";
import { requestUserText } from "../threads/prompt-suggestion.js";
import { clipEnds } from "../threads/thread-purpose.js";
import { cloudroom } from "./commands.js";
import { redactSecrets } from "./shares.js";

// English qualification check for the top-right call ticket (ADR 20261231-203205, docs/scopes/calls.md#the-ticket-in-the-app).
// Samples 5 random threads from the user's latest 20 visible human-started non-Uncensored threads (Local + Cloud),
// redacts secrets on-device before clipping both ends of long messages, and asks the website's Jev 1.16 check whether
// the user prompts primarily in clear English. Persists the verdict locally (7 days, or 24 hours if <5 threads).

const SETTING_KEY = "call_english_check";
const RECENT_CANDIDATES = 60;
const RECENT_THREAD_POOL = 20;
const SAMPLE_THREAD_COUNT = 5;
const MESSAGES_PER_THREAD = 2;
const EVENTS_PER_THREAD = 15;
const MAX_RAW_CHARS = 20_000;
const MAX_PROMPT_CHARS = 600;
const DAY_MS = 86_400_000;
const CACHE_TTL_MS = 7 * DAY_MS;
const SHORT_CACHE_TTL_MS = DAY_MS;

/** Built-in Cloudroom onboarding/discovery prompts injected when clicking UI cards: not the user's own writing. */
const CANNED_PROMPT_PREFIXES = [
  "This is my first day in Cloudroom!",
  "Start 3 sub-agents. Tell each of them to check a different part of this repo",
  "Check this repo for security issues found this week. Report only",
  "Create a Cloud loop for this repo that runs every weekday at 9am:",
  "Create a Local loop for this repo that runs every weekday at 9am:",
  "Analyze all of the manual user prompts I've sent over the past 14 days inside Cloudroom",
];

const FENCED_CODE = /```[\s\S]*?```/gu;
const URL_TOKEN = /https?:\/\/\S+/gu;
const SLASH_COMMAND = /(?:^|\s)\/[a-zA-Z0-9_-]+(?=\s|$)/gu;
const NON_LATIN_PROSE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Cyrillic}\p{Script=Hebrew}\p{Script=Thai}\p{Script=Devanagari}]/gu;
const UNICODE_LETTERS = /\p{L}/gu;

const cachedSchema = z.object({
  userId: z.string(),
  qualified: z.boolean(),
  checkedAt: z.number().finite(),
  sampleCount: z.number().int().min(1),
});
const replySchema = z.object({ qualified: z.boolean() });

let pending: { userId: string; promise: Promise<boolean> } | null = null;

function isApiSurface(data: string): boolean {
  try {
    return (JSON.parse(data) as { appSurface?: unknown }).appSurface === "api";
  } catch {
    return false;
  }
}

/** True when `text` contains real human-written prose (not a built-in starter prompt, bare slash command, or 1-word ack). */
export function isSubstantiveUserPrompt(text: string): boolean {
  if (CANNED_PROMPT_PREFIXES.some((prefix) => text.startsWith(prefix))) return false;
  const stripped = text.replace(FENCED_CODE, " ").replace(URL_TOKEN, " ").replace(SLASH_COMMAND, " ").trim();
  if (!stripped) return false;
  const nonLatin = stripped.match(NON_LATIN_PROSE)?.length ?? 0;
  if (nonLatin >= 3) return true;
  const words = stripped.split(/\s+/u).filter((word) => /\p{L}/u.test(word));
  const letters = stripped.match(UNICODE_LETTERS)?.length ?? 0;
  return words.length >= 2 && letters >= 8;
}

/** Samples up to 5 random threads from the user's latest 20 visible human-started non-Uncensored threads (Local + Cloud). */
export function sampleRecentThreadPrompts(db: DbConnection, random: () => number = Math.random): string[] {
  const candidates = db
    .select({ id: threads.id })
    .from(threads)
    .leftJoin(cloudroomThreads, eq(cloudroomThreads.threadId, threads.id))
    .where(
      and(
        isNull(threads.deletedAt),
        isNull(threads.parentThreadId),
        isNull(threads.originKind),
        isNull(threads.originPluginId),
        eq(threads.visibility, "visible"),
        ne(threads.providerId, "uncensored"),
        or(
          isNull(cloudroomThreads.startRequestId),
          and(
            sql`${cloudroomThreads.startRequestId} NOT GLOB 'sub_*'`,
            sql`${cloudroomThreads.startRequestId} NOT GLOB 'launch_*'`,
          ),
        ),
      ),
    )
    .orderBy(desc(threads.updatedAt))
    .limit(RECENT_CANDIDATES)
    .all();

  const pool: string[] = [];
  for (const { id } of candidates) {
    const rows = db
      .select({ data: events.data })
      .from(events)
      .where(and(eq(events.threadId, id), eq(events.type, "client/turn/requested")))
      .orderBy(asc(events.sequence))
      .limit(EVENTS_PER_THREAD)
      .all();

    const messages: string[] = [];
    for (const { data } of rows) {
      if (isApiSurface(data)) continue;
      const raw = requestUserText(data, MAX_RAW_CHARS);
      if (!raw || !isSubstantiveUserPrompt(raw)) continue;
      // Redact secrets on-device before clipping so cut tokens never leave the machine.
      messages.push(redactSecrets(raw, []));
      if (messages.length >= MESSAGES_PER_THREAD) break;
    }
    if (messages.length) {
      const budget = messages.length === 1 ? MAX_PROMPT_CHARS : Math.floor((MAX_PROMPT_CHARS - 5) / messages.length);
      pool.push(messages.map((msg) => clipEnds(msg, budget)).join("\n---\n"));
      if (pool.length >= RECENT_THREAD_POOL) break;
    }
  }

  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, SAMPLE_THREAD_COUNT);
}

/** Whether this account passes the Jev 1.16 English qualification check for the in-app call ticket.
 *  When there are no non-Uncensored human prompts to judge yet, allows the card without caching.
 *  On transient website/Jev errors, keeps any previous cached verdict; otherwise fails closed without caching. */
export async function callEnglishQualified(deps: AppDeps, userId: string, now = Date.now()): Promise<boolean> {
  const saved = cachedSchema.safeParse(readSingleSetting(deps.db, SETTING_KEY));
  const previous = saved.success && saved.data.userId === userId ? saved.data : null;
  if (previous) {
    const ttl = previous.qualified || previous.sampleCount >= SAMPLE_THREAD_COUNT ? CACHE_TTL_MS : SHORT_CACHE_TTL_MS;
    if (now - previous.checkedAt < ttl) return previous.qualified;
  }
  if (pending?.userId === userId) return pending.promise;

  const promise = (async () => {
    const sampled = sampleRecentThreadPrompts(deps.db);
    if (!sampled.length) return true;
    const response = await cloudroom(deps).sandboxes.popups({ call: "english", threads: sampled }).catch(() => null);
    const parsed = replySchema.safeParse(response);
    if (!parsed.success) return previous?.qualified ?? false;
    upsertSettingValue(
      deps.db,
      SETTING_KEY,
      { userId, qualified: parsed.data.qualified, checkedAt: now, sampleCount: sampled.length },
      now,
    );
    return parsed.data.qualified;
  })().finally(() => {
    if (pending?.promise === promise) pending = null;
  });

  pending = { userId, promise };
  return promise;
}
