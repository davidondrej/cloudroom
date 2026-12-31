import { createHash } from "node:crypto";
// oxlint-disable-next-line no-restricted-imports -- persists prompt suggestion cache in server dataDir, not workspaces.
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderTemplate } from "@cloudroom/templates";
import {
  events,
  getAppSettings,
  getThread,
  listStoredEventRows,
  threads,
  type DbConnection,
} from "@cloudroom/db";
import {
  PROMPT_SUGGESTION_ANTIGRAVITY_MODEL,
  PROMPT_SUGGESTION_CLAUDE_ULTRA_MODEL,
  THREAD_PURPOSE_CLAUDE_MODEL,
  THREAD_PURPOSE_CODEX_MODEL,
} from "@cloudroom/domain";
import { Type } from "@earendil-works/pi-ai";
import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { CommandResultSideEffectsDeps } from "../../internal/command-result-side-effects.js";
import type { AppDeps } from "../../types.js";
import { AiServiceCallError } from "../ai/ai-service-call.js";
import {
  INFERENCE_POLICY,
  inferenceCompleteWithFallback,
} from "../ai/inference.js";
import { claudeAuthStatus } from "../cloudroom/claude-token.js";
import { providerLoginEnv } from "../hosts/host-environment.js";
import { readPrimaryHostIdFromDataDir } from "../hosts/primary-host.js";
import type { PluginService } from "../plugins/plugin-service.js";
import type { TelemetryEvent } from "../system/telemetry.js";
import { readUiPreferences } from "../system/ui-preferences.js";
import { getLastThreadOutput, threadOutputText } from "./thread-data.js";
import { clip, signedInHarnesses } from "./thread-purpose.js";

const MAX_MESSAGE_LENGTH = 600;
const MAX_REPLY_LENGTH = 3_000;
const RECENT_REQUESTS = 20;
const RECENT_MESSAGES = 5;
const MACHINE_PREFIXES = [
  "[room-cli automation due:",
  '[Cloudroom automation "',
  "[Cloudroom]",
  "[Director ",
  "Automatic Cloudroom note",
];
/** Agent text the user quoted in a reply, not their own words. */
const QUOTE = /<context(?: message="[^"]*")?>\n[\s\S]*?\n<\/context>\s*-*/gu;
const MAX_SAMPLE_LENGTH = 200;
const MAX_SAMPLE_AGENT_LENGTH = 300;
const SNIPPET_USES = 3;
const STYLE_THREADS = 15;
const STYLE_CANDIDATES = 45;
const STYLE_CACHE_TTL_MS = 10 * 60_000;
const MAX_SUGGESTION_LENGTH = 120;
const MAX_CACHED_THREADS = 200;
const CACHE_FILE = "cloudroom-prompt-suggestions.json";
const SAVE_DEBOUNCE_MS = 1_000;
const ACCOUNT_CHECK_TTL_MS = 5 * 60_000;
const ULTRA_TIER_PATTERN = /(?:^|_)max_20x$/u;

const suggestionSchema = Type.Object({ suggestion: Type.String() });
const providerAccountsSchema = z.array(
  z.object({
    id: z.string(),
    plan: z.string().nullable(),
    inUse: z.boolean(),
    signedOut: z.boolean().optional(),
    localSignedOut: z.boolean().optional(),
  }),
);

type ModelPair = { primary: string; fallback: string };
/** `reason`: why nothing shows (docs/scopes/prompt-suggestions.md#telemetry). Unset when the user moved on first. */
type Answer = { suggestion: string | null; reason?: string };
type CacheEntry = { dataDir: string; promptHash: string; seq: number; model: string; value: Promise<Answer> };
type DiskEntry = Answer & { seq: number };
type DiskCache = {
  dataDir: string;
  promptHash: string;
  entries: Record<string, DiskEntry>;
  loaded: Promise<void>;
  saveTimer: ReturnType<typeof setTimeout> | null;
};

const cache = new Map<string, CacheEntry>();
const reported = new Set<string>();
let activeRun: { threadId: string; seq: number; promptHash: string; controller: AbortController; waiters: number } | null = null;
let styleCache: { dataDir: string; at: number; items: { threadId: string; text: string }[] } | null = null;
let diskCache: DiskCache | null = null;
let claudeUltraCache: { key: string; at: number; value: Promise<boolean> } | null = null;

async function listProviderAccounts(
  plugins: PluginService | undefined,
  provider: "claude-code" | "acp-antigravity",
) {
  const plugin = plugins?.list().find((entry) => entry.source === "builtin:accounts");
  const handler = plugin ? plugins?.getRpcHandler(plugin.id, "accounts.list") : null;
  if (!plugin || handler?.outcome !== "found") return null;
  const result = await plugins!.invokeRpcHandler(
    plugin.id,
    "accounts.list",
    handler.value,
    { provider },
    { kind: "client" },
  ).catch(() => null);
  const parsed = result?.ok ? providerAccountsSchema.safeParse(result.result) : null;
  return parsed?.success ? parsed.data : null;
}

async function savedClaudeAccountPlan(plugins?: PluginService): Promise<string | null> {
  const accounts = await listProviderAccounts(plugins, "claude-code");
  return accounts?.find((entry) => entry.inUse && entry.id !== "local")?.plan ?? null;
}

async function antigravitySignedIn(plugins?: PluginService): Promise<boolean> {
  const accounts = await listProviderAccounts(plugins, "acp-antigravity");
  return Boolean(
    accounts?.some((entry) => entry.inUse && !entry.signedOut && !entry.localSignedOut),
  );
}

async function claudeIsUltra(
  deps: CommandResultSideEffectsDeps,
  plugins?: PluginService,
): Promise<boolean> {
  const savedPlan = await savedClaudeAccountPlan(plugins);
  if (savedPlan !== null) return savedPlan === "Ultra";
  const hostId = readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir });
  const env = hostId
    ? await providerLoginEnv(deps, { hostId, providerId: "claude-code" }).catch(() => ({} as Record<string, string>))
    : {};
  const key = `${env.CLAUDE_CONFIG_DIR ?? ""}\0${env.CLAUDE_CODE_OAUTH_TOKEN ?? ""}`;
  if (!claudeUltraCache || claudeUltraCache.key !== key || Date.now() - claudeUltraCache.at > ACCOUNT_CHECK_TTL_MS) {
    claudeUltraCache = {
      key,
      at: Date.now(),
      value: claudeAuthStatus(env)
        .then((status) => typeof status?.planTier === "string" && ULTRA_TIER_PATTERN.test(status.planTier))
        .catch(() => false),
    };
  }
  return claudeUltraCache.value;
}

export async function promptSuggestionModels(
  deps: CommandResultSideEffectsDeps,
  chosen: string | null,
  plugins?: PluginService,
): Promise<ModelPair | null> {
  if (chosen) return { primary: chosen, fallback: chosen };
  const hidden = new Set(getAppSettings(deps.db).hiddenProviderIds);
  const harnesses = await signedInHarnesses(deps);
  if (harnesses.claude && !hidden.has("claude-code")) {
    return (await claudeIsUltra(deps, plugins))
      ? {
          primary: PROMPT_SUGGESTION_CLAUDE_ULTRA_MODEL,
          fallback: THREAD_PURPOSE_CLAUDE_MODEL,
        }
      : {
          primary: THREAD_PURPOSE_CLAUDE_MODEL,
          fallback: THREAD_PURPOSE_CLAUDE_MODEL,
        };
  }
  if (harnesses.codex && !hidden.has("codex")) {
    return {
      primary: THREAD_PURPOSE_CODEX_MODEL,
      fallback: THREAD_PURPOSE_CODEX_MODEL,
    };
  }
  return !hidden.has("acp-antigravity") && (await antigravitySignedIn(plugins))
    ? {
        primary: PROMPT_SUGGESTION_ANTIGRAVITY_MODEL,
        fallback: PROMPT_SUGGESTION_ANTIGRAVITY_MODEL,
      }
    : null;
}

export async function promptSuggestionDefaultModel(
  deps: CommandResultSideEffectsDeps,
  plugins?: PluginService,
): Promise<string | null> {
  return (await promptSuggestionModels(deps, null, plugins))?.primary ?? null;
}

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

function saveDiskEntry(state: DiskCache, promptHash: string, threadId: string, entry: DiskEntry): void {
  if (state.promptHash !== promptHash || diskCache !== state) return;
  delete state.entries[threadId];
  state.entries[threadId] = entry;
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
): Promise<Answer> | null {
  const cached = cache.get(threadId);
  if (!cached || cached.dataDir !== dataDir || cached.promptHash !== promptHash || cached.seq !== seq) return null;
  if (activeRun?.threadId === threadId && activeRun.seq === seq && activeRun.promptHash === promptHash) {
    const detach = attachCallerSignal(activeRun, signal);
    return cached.value.finally(detach);
  }
  return cached.value;
}

export async function promptSuggestion(
  deps: AppDeps,
  threadId: string,
  signal?: AbortSignal,
  plugins?: PluginService,
): Promise<string | null> {
  if (signal?.aborted) return null;
  const preferences = readUiPreferences(deps);
  if (!preferences["promptSuggestions.enabled"].value) return null;
  const thread = getThread(deps.db, threadId);
  if (!thread || thread.status !== "idle") return null;
  const turn = lastTurn(deps.db, threadId);
  if (!turn?.turnId || turn.status !== "completed") return null;

  const models = await promptSuggestionModels(
    deps,
    preferences["promptSuggestions.model"].value,
    plugins,
  );
  if (signal?.aborted) return null;
  const provider = thread.providerId;
  if (!models) {
    report(deps, "no_login", { action: "none", provider, reason: "no_login" });
    return null;
  }

  const { seq, turnId } = turn;
  const instructions = preferences["promptSuggestions.prompt"].value;
  const { suggestion, reason } = await answerTurn(deps, { threadId, seq, turnId, instructions, models }, signal);
  if (reason && !signal?.aborted) {
    report(deps, `${threadId}:${seq}:none`, { action: "none", provider, model: modelId(models), reason });
  }
  return suggestion;
}

async function answerTurn(
  deps: CommandResultSideEffectsDeps,
  { threadId, seq, turnId, instructions, models }: { threadId: string; seq: number; turnId: string; instructions: string; models: ModelPair },
  signal: AbortSignal | undefined,
): Promise<Answer> {
  const dataDir = deps.config.dataDir;
  const model = modelId(models);
  const promptHash = hashPrompt(`${instructions}\0${models.primary}`);

  const memoryHit = getCachedPromise(threadId, dataDir, promptHash, seq, signal);
  if (memoryHit) return memoryHit;

  const disk = await ensureDiskCache(dataDir, promptHash);
  if (signal?.aborted) return { suggestion: null };
  const persisted = disk.entries[threadId];
  if (persisted?.seq === seq) {
    setMemoryCache(threadId, { dataDir, promptHash, seq, model, value: Promise.resolve(persisted) });
    return persisted;
  }

  const afterLoadHit = getCachedPromise(threadId, dataDir, promptHash, seq, signal);
  if (afterLoadHit) return afterLoadHit;

  // Only one prompt suggestion runs at a time; switching threads or model kills the previous run.
  if (activeRun && (activeRun.threadId !== threadId || activeRun.seq !== seq || activeRun.promptHash !== promptHash)) {
    activeRun.controller.abort();
  }

  const controller = new AbortController();
  const run = { threadId, seq, promptHash, controller, waiters: 0 };
  activeRun = run;
  const detach = attachCallerSignal(run, signal);

  let entry: CacheEntry;
  const value = suggest(deps, threadId, turnId, instructions, models, controller.signal)
    .then((answer): Answer => {
      if (controller.signal.aborted) {
        if (cache.get(threadId) === entry) cache.delete(threadId);
        return { suggestion: null };
      }
      saveDiskEntry(disk, promptHash, threadId, { seq, ...answer });
      return answer;
    })
    .catch((error: unknown): Answer => {
      const cancelled = controller.signal.aborted;
      if (cancelled || (error instanceof Error && error.name === "AbortError")) {
        if (cache.get(threadId) === entry) cache.delete(threadId);
        // Nobody cancelled it, so the time budget ran out.
        return cancelled ? { suggestion: null } : { suggestion: null, reason: "timeout" };
      }
      deps.logger.debug({ error, threadId }, "Prompt suggestion failed");
      return { suggestion: null, reason: error instanceof AiServiceCallError ? error.code : "failed" };
    })
    .finally(() => {
      if (activeRun === run) activeRun = null;
    });

  entry = { dataDir, promptHash, seq, model, value };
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
  if (!cached || !thread || !(await cached.value).suggestion) return;
  report(deps, `${threadId}:${cached.seq}:${action}`, { action, provider: thread.providerId, model: cached.model });
}

/** Sends each key once per app run. */
function report(
  deps: Pick<AppDeps, "telemetry">,
  key: string,
  properties: Extract<TelemetryEvent, { name: "prompt_suggestion" }>["properties"],
): void {
  if (reported.has(key)) return;
  reported.add(key);
  if (reported.size > 1_000) reported.delete(reported.values().next().value!);
  deps.telemetry.capture({ name: "prompt_suggestion", properties });
}

/** The model asked first, without its service, like `claude-sonnet-5-6`. */
const modelId = ({ primary }: ModelPair) => primary.slice(primary.indexOf("/") + 1);

async function suggest(
  deps: CommandResultSideEffectsDeps,
  threadId: string,
  turnId: string,
  instructions: string,
  models: ModelPair,
  signal: AbortSignal,
): Promise<Answer> {
  if (signal.aborted) return { suggestion: null };
  const messages = userMessages(deps.db, threadId).slice(0, RECENT_MESSAGES);
  const reply = getLastThreadOutput(deps.db, threadId, turnId);
  if (!messages[0] || !reply) return { suggestion: null, reason: "no_text" };
  const budgetSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(INFERENCE_POLICY.promptSuggestion.timeoutMs),
  ]);
  const result = await inferenceCompleteWithFallback(deps, {
    fallbackOnAnyError: true,
    label: "Prompt suggestion inference",
    logContext: { threadId },
    maxAttempts:
      models.fallback !== models.primary
        ? INFERENCE_POLICY.promptSuggestion.maxAttempts
        : 1,
    primaryModel: models.primary,
    fallbackModel: models.fallback,
    priority: "interactive",
    prompt: renderTemplate("generatePromptSuggestion", {
      instructions,
      userMessages: messages.map(({ text }) => `- ${text}`).reverse().join("\n"),
      agentReply: tail(reply, MAX_REPLY_LENGTH),
      purpose: getThread(deps.db, threadId)?.purpose?.text ?? "",
      styleSamples: styleSamples(deps, threadId),
    }),
    reasoningEffort: "low",
    retryDelayMs: INFERENCE_POLICY.promptSuggestion.retryDelayMs,
    schema: suggestionSchema,
    signal: budgetSignal,
    timeoutMs: INFERENCE_POLICY.promptSuggestion.timeoutMs,
  });
  if (!result) return { suggestion: null, reason: "failed" };
  if (!result.suggestion.trim()) return { suggestion: null, reason: "silent" };
  const text = cleanSuggestion(result.suggestion);
  return text && !repeats(text, messages[0].text) ? { suggestion: text } : { suggestion: null, reason: "filtered" };
}

const words = (text: string) =>
  text.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? "";

function repeats(suggestion: string, userMessage: string): boolean {
  const said = words(suggestion);
  return said.split(" ").length > 2 && said === words(userMessage);
}

/** How the user answered agents in other threads: one short, whole reply each, with the agent message before it. */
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
      .where(
        and(
          isNull(threads.deletedAt),
          isNull(threads.parentThreadId),
          // Uncensored chats never reach Claude, Codex, or Gemini as samples.
          ne(threads.providerId, "uncensored"),
        ),
      )
      .orderBy(desc(threads.updatedAt))
      .limit(STYLE_CANDIDATES)
      .all()
      .map(({ id }) => ({ id, messages: userMessages(deps.db, id) }));
    const uses = new Map<string, number>();
    for (const { text } of recent.flatMap(({ messages }) => messages))
      uses.set(words(text), (uses.get(words(text)) ?? 0) + 1);
    const items = recent.flatMap(({ id, messages }) => {
      // The user has snippets for what they send again and again, so those are no use here.
      const reply = messages.find(
        ({ text }) =>
          text.length <= MAX_SAMPLE_LENGTH &&
          uses.get(words(text))! < SNIPPET_USES,
      );
      if (!reply) return [];
      const [row] = listStoredEventRows(deps.db, {
        threadId: id,
        types: ["item/completed"],
        itemKinds: ["agentMessage"],
        beforeSequence: reply.seq,
        order: "desc",
        limit: 1,
      });
      const agent = threadOutputText(row ?? null);
      return agent
        ? [{ threadId: id, text: `- Agent: ${tail(agent, MAX_SAMPLE_AGENT_LENGTH)}\n  User: ${reply.text}` }]
        : [];
    });
    styleCache = { dataDir, at: now, items };
  }
  return styleCache.items
    .filter((item) => item.threadId !== threadId)
    .slice(0, STYLE_THREADS)
    .map((item) => item.text)
    .join("\n");
}

/** What the user typed in this thread lately, newest first. */
function userMessages(
  db: DbConnection,
  threadId: string,
): { seq: number; text: string }[] {
  return db
    .select({ seq: events.sequence, data: events.data })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        eq(events.type, "client/turn/requested"),
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(RECENT_REQUESTS)
    .all()
    .flatMap(({ seq, data }) => {
      const text = requestUserText(data, MAX_MESSAGE_LENGTH);
      return text ? [{ seq, text }] : [];
    });
}

/** What a person typed in this `client/turn/requested` event, or null when an agent, a loop or a retry sent it. */
export function requestUserText(data: string, max: number): string | null {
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
    const clean = clip(text.replace(QUOTE, ""), max);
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
  if (text.split(" ").length > 14) return null;
  if (/[.!?]\s+\S/u.test(text)) return null;
  if (
    /^(let me|i'll|i will|i've|here's|here is|sure|great|thanks|thank you|looks good|perfect|awesome|nice|want me to|would you like|should i|shall i|do you want me to)\b/iu.test(
      text,
    )
  )
    return null;
  return text;
}
