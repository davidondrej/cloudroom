import { createHash } from "node:crypto";
// oxlint-disable-next-line no-restricted-imports -- persists prompt suggestion cache in server dataDir, not workspaces.
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderTemplate } from "@cloudroom/templates";
import {
  events,
  getThread,
  threads,
  type DbConnection,
} from "@cloudroom/db";
import { Type } from "@earendil-works/pi-ai";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { CommandResultSideEffectsDeps } from "../../internal/command-result-side-effects.js";
import type { AppDeps } from "../../types.js";
import {
  INFERENCE_POLICY,
  inferenceCompleteWithFallback,
} from "../ai/inference.js";
import { readUiPreferences } from "../system/ui-preferences.js";
import { getLastThreadOutput } from "./thread-data.js";
import { clip, purposeModels } from "./thread-purpose.js";

const MAX_MESSAGE_LENGTH = 600;
const MAX_REPLY_LENGTH = 3_000;
const RECENT_REQUESTS = 20;
const MACHINE_PREFIXES = [
  "[room-cli automation due:",
  "[Cloudroom]",
  "Automatic Cloudroom note",
];
const MAX_SAMPLE_LENGTH = 200;
const STYLE_THREADS = 15;
const STYLE_CANDIDATES = 45;
const STYLE_CACHE_TTL_MS = 10 * 60_000;
const MAX_SUGGESTION_LENGTH = 120;
const MAX_CACHED_THREADS = 200;
const CACHE_FILE = "cloudroom-prompt-suggestions.json";
const SAVE_DEBOUNCE_MS = 1_000;

const suggestionSchema = Type.Object({ suggestion: Type.String() });

type CacheEntry = { dataDir: string; promptHash: string; seq: number; value: Promise<string | null> };
type DiskEntry = { seq: number; suggestion: string | null };
type DiskCache = {
  dataDir: string;
  promptHash: string;
  entries: Record<string, DiskEntry>;
  loaded: Promise<void>;
  saveTimer: ReturnType<typeof setTimeout> | null;
};

const cache = new Map<string, CacheEntry>();
const reported = new Set<string>();
let activeRun: { threadId: string; seq: number; controller: AbortController; waiters: number } | null = null;
let styleCache: { dataDir: string; at: number; items: { threadId: string; text: string }[] } | null = null;
let diskCache: DiskCache | null = null;

const hashPrompt = (instructions: string) =>
  createHash("sha256").update(instructions).digest("hex").slice(0, 12);

async function ensureDiskCache(dataDir: string, promptHash: string): Promise<DiskCache> {
  if (!diskCache || diskCache.dataDir !== dataDir) {
    if (diskCache?.saveTimer) clearTimeout(diskCache.saveTimer);
    const state: DiskCache = { dataDir, promptHash, entries: {}, saveTimer: null, loaded: Promise.resolve() };
    state.loaded = readFile(join(dataDir, CACHE_FILE), "utf8")
      .then((raw) => {
        const parsed = JSON.parse(raw) as Partial<{ promptHash: string; entries: Record<string, DiskEntry> }>;
        if (parsed.promptHash === state.promptHash && parsed.entries && typeof parsed.entries === "object") {
          state.entries = parsed.entries;
        }
      })
      .catch(() => {});
    diskCache = state;
  }
  const current = diskCache;
  await current.loaded;
  if (current.promptHash !== promptHash) {
    current.promptHash = promptHash;
    current.entries = {};
  }
  return current;
}

function saveDiskEntry(state: DiskCache, promptHash: string, threadId: string, seq: number, suggestion: string | null): void {
  if (state.promptHash !== promptHash || diskCache !== state) return;
  delete state.entries[threadId];
  state.entries[threadId] = { seq, suggestion };
  const keys = Object.keys(state.entries);
  if (keys.length > MAX_CACHED_THREADS) delete state.entries[keys[0]!];
  if (state.saveTimer) return;
  state.saveTimer = setTimeout(() => {
    state.saveTimer = null;
    if (diskCache !== state) return;
    const target = join(state.dataDir, CACHE_FILE);
    const tmp = `${target}.${process.pid}.tmp`;
    void writeFile(tmp, JSON.stringify({ promptHash: state.promptHash, entries: state.entries }), { mode: 0o600 })
      .then(() => rename(tmp, target))
      .catch(() => {});
  }, SAVE_DEBOUNCE_MS);
  state.saveTimer.unref();
}

function setMemoryCache(threadId: string, entry: CacheEntry): void {
  cache.delete(threadId);
  cache.set(threadId, entry);
  if (cache.size > MAX_CACHED_THREADS) cache.delete(cache.keys().next().value!);
}

function attachCallerSignal(run: NonNullable<typeof activeRun>, signal: AbortSignal | undefined): () => void {
  run.waiters += 1;
  let detached = false;
  const detach = () => {
    if (detached) return;
    detached = true;
    signal?.removeEventListener("abort", onAbort);
    run.waiters -= 1;
  };
  const onAbort = () => {
    detach();
    if (run.waiters === 0) run.controller.abort();
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  return detach;
}

function getCachedPromise(
  threadId: string,
  dataDir: string,
  promptHash: string,
  seq: number,
  signal: AbortSignal | undefined,
): Promise<string | null> | null {
  const cached = cache.get(threadId);
  if (!cached || cached.dataDir !== dataDir || cached.promptHash !== promptHash || cached.seq !== seq) return null;
  if (activeRun?.threadId === threadId && activeRun.seq === seq) {
    const detach = attachCallerSignal(activeRun, signal);
    return cached.value.finally(detach);
  }
  return cached.value;
}

export async function promptSuggestion(
  deps: CommandResultSideEffectsDeps,
  threadId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) return null;
  const preferences = readUiPreferences(deps);
  if (!preferences["promptSuggestions.enabled"].value) return null;
  const thread = getThread(deps.db, threadId);
  if (!thread || thread.status !== "idle") return null;
  const turn = lastTurn(deps.db, threadId);
  if (!turn?.turnId || turn.status !== "completed") return null;

  const { seq, turnId } = turn;
  const dataDir = deps.config.dataDir;
  const instructions = preferences["promptSuggestions.prompt"].value;
  const promptHash = hashPrompt(instructions);

  const memoryHit = getCachedPromise(threadId, dataDir, promptHash, seq, signal);
  if (memoryHit) return memoryHit;

  const disk = await ensureDiskCache(dataDir, promptHash);
  if (signal?.aborted) return null;
  const persisted = disk.entries[threadId];
  if (persisted?.seq === seq) {
    setMemoryCache(threadId, { dataDir, promptHash, seq, value: Promise.resolve(persisted.suggestion) });
    return persisted.suggestion;
  }

  const afterLoadHit = getCachedPromise(threadId, dataDir, promptHash, seq, signal);
  if (afterLoadHit) return afterLoadHit;

  // Only one prompt suggestion runs at a time; switching threads kills the previous run.
  if (activeRun && (activeRun.threadId !== threadId || activeRun.seq !== seq)) {
    activeRun.controller.abort();
  }

  const controller = new AbortController();
  const run = { threadId, seq, controller, waiters: 0 };
  activeRun = run;
  const detach = attachCallerSignal(run, signal);

  let entry: CacheEntry;
  const value = suggest(deps, threadId, turnId, instructions, controller.signal)
    .then((suggestion) => {
      if (controller.signal.aborted) {
        if (cache.get(threadId) === entry) cache.delete(threadId);
        return null;
      }
      saveDiskEntry(disk, promptHash, threadId, seq, suggestion);
      return suggestion;
    })
    .catch((error: unknown) => {
      if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
        if (cache.get(threadId) === entry) cache.delete(threadId);
        return null;
      }
      deps.logger.debug({ error, threadId }, "Prompt suggestion failed");
      return null;
    })
    .finally(() => {
      if (activeRun === run) activeRun = null;
    });

  entry = { dataDir, promptHash, seq, value };
  setMemoryCache(threadId, entry);
  return value.finally(detach);
}

export function lastTurn(db: DbConnection, threadId: string) {
  const row = db
    .select({
      seq: events.sequence,
      turnId: events.turnId,
      status: sql<string | null>`json_extract(${events.data}, '$.status')`,
    })
    .from(events)
    .where(
      and(eq(events.threadId, threadId), eq(events.type, "turn/completed")),
    )
    .orderBy(desc(events.sequence))
    .limit(1)
    .get();
  return row ?? null;
}

export async function promptSuggestionEvent(
  deps: Pick<AppDeps, "db" | "telemetry">,
  threadId: string,
  action: "shown" | "accepted",
): Promise<void> {
  const cached = cache.get(threadId);
  const thread = getThread(deps.db, threadId);
  if (!cached || !thread || !(await cached.value)) return;
  const key = `${threadId}:${cached.seq}:${action}`;
  if (reported.has(key)) return;
  reported.add(key);
  if (reported.size > 1_000) reported.delete(reported.values().next().value!);
  deps.telemetry.capture({
    name: "prompt_suggestion",
    properties: { action, provider: thread.providerId },
  });
}

async function suggest(
  deps: CommandResultSideEffectsDeps,
  threadId: string,
  turnId: string,
  instructions: string,
  signal: AbortSignal,
): Promise<string | null> {
  if (signal.aborted) return null;
  const userMessage = lastUserMessage(deps.db, threadId);
  const reply = getLastThreadOutput(deps.db, threadId, turnId);
  if (!userMessage || !reply) return null;
  const models = await purposeModels(deps, null);
  if (!models || signal.aborted) return null;
  const result = await inferenceCompleteWithFallback(deps, {
    fallbackOnAnyError: true,
    label: "Prompt suggestion inference",
    logContext: { threadId },
    maxAttempts: INFERENCE_POLICY.promptSuggestion.maxAttempts,
    primaryModel: models.primary,
    fallbackModel: models.fallback,
    priority: "interactive",
    prompt: renderTemplate("generatePromptSuggestion", {
      instructions,
      userMessage,
      agentReply: tail(reply, MAX_REPLY_LENGTH),
      purpose: getThread(deps.db, threadId)?.purpose?.text ?? "",
      styleSamples: styleSamples(deps, threadId),
    }),
    reasoningEffort: "low",
    retryDelayMs: INFERENCE_POLICY.promptSuggestion.retryDelayMs,
    schema: suggestionSchema,
    signal,
    timeoutMs: INFERENCE_POLICY.promptSuggestion.timeoutMs,
  });
  const text = result ? cleanSuggestion(result.suggestion) : null;
  return text && !repeats(text, userMessage) ? text : null;
}

function repeats(suggestion: string, userMessage: string): boolean {
  const words = (text: string) =>
    text.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? "";
  const said = words(suggestion);
  return said.split(" ").length > 2 && said === words(userMessage);
}

function styleSamples(
  deps: CommandResultSideEffectsDeps,
  threadId: string,
): string {
  const now = Date.now();
  const dataDir = deps.config.dataDir;
  if (
    !styleCache ||
    styleCache.dataDir !== dataDir ||
    now - styleCache.at > STYLE_CACHE_TTL_MS
  ) {
    const recent = deps.db
      .select({ id: threads.id })
      .from(threads)
      .where(and(isNull(threads.deletedAt), isNull(threads.parentThreadId)))
      .orderBy(desc(threads.updatedAt))
      .limit(STYLE_CANDIDATES)
      .all();
    const items: { threadId: string; text: string }[] = [];
    for (const { id } of recent) {
      const text = lastUserMessage(deps.db, id, MAX_SAMPLE_LENGTH);
      if (text) items.push({ threadId: id, text });
      if (items.length === STYLE_THREADS + 1) break;
    }
    styleCache = { dataDir, at: now, items };
  }
  return styleCache.items
    .filter((item) => item.threadId !== threadId)
    .slice(0, STYLE_THREADS)
    .map((item) => `- ${item.text}`)
    .join("\n");
}

function lastUserMessage(
  db: DbConnection,
  threadId: string,
  max = MAX_MESSAGE_LENGTH,
): string | null {
  const rows = db
    .select({ data: events.data })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        eq(events.type, "client/turn/requested"),
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(RECENT_REQUESTS)
    .all();
  for (const row of rows) {
    const text = requestUserText(row.data, max);
    if (text) return text;
  }
  return null;
}

function requestUserText(data: string, max: number): string | null {
  try {
    const request = JSON.parse(data) as {
      initiator?: string;
      input?: unknown;
      retryOfRequestId?: string | null;
      senderThreadId?: string | null;
    };
    if (
      request.initiator !== "user" ||
      request.senderThreadId ||
      request.retryOfRequestId ||
      !Array.isArray(request.input)
    )
      return null;
    const text = request.input
      .map((part: { type?: string; text?: string; visibility?: string }) =>
        part.type === "text" && part.visibility !== "agent-only"
          ? (part.text ?? "")
          : "",
      )
      .join(" ");
    const clean = clip(text, max);
    return clean && !MACHINE_PREFIXES.some((prefix) => clean.startsWith(prefix))
      ? clean
      : null;
  } catch {
    return null;
  }
}

function tail(text: string, max: number): string {
  const clean = clip(text, Number.MAX_SAFE_INTEGER);
  return clean.length <= max ? clean : `...${clean.slice(-(max - 3))}`;
}

export function cleanSuggestion(raw: string): string | null {
  const text = raw
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^["'`“”‘’]+|["'`“”‘’]+$/gu, "");
  if (!text || text.length > MAX_SUGGESTION_LENGTH) return null;
  if (text.split(" ").length > 12) return null;
  if (text.endsWith("?")) return null;
  if (/[.!?]\s+\S/u.test(text)) return null;
  if (
    /^(let me|i'll|i will|i've|here's|here is|sure|great|thanks|thank you|looks good|perfect|awesome|nice)\b/iu.test(
      text,
    )
  )
    return null;
  return text;
}
