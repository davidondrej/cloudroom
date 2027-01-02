import { createHash, randomUUID } from "node:crypto";
import { HARNESS_SWITCH_CONTINUE_TEXT, PERSONAL_PROJECT_ID, SOFT_REFUSAL_CONTINUE_TEXT, reasoningLevelSchema, serviceTierSchema } from "@cloudroom/domain";
import { defineRpcContract, type PluginRpcHandlers, type PluginThreadEventPayloads, type RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import { canRunDirectorInCloud, configForCloud, creditRetrySchema, mergeScans, outOfCredits, remoteDirectorSchema, syncedStateSchema, type CloudStatusLike, type RemoteDirector } from "./src/cloud.js";
import {
  MAX_FALLBACKS,
  SWITCH_FAILURE_COOLDOWN_MS,
  agentChain,
  agentKey,
  agentSpecSchema,
  failureCooldownUntil,
  isRateLimitErrorInfo,
  isRateLimitFailure,
  parseFallbackSpecs,
  pickAvailableAgent,
  pruneLimitedAgents,
  sameAgentCore,
  sameAgentSpec,
  type AgentSpec,
} from "./src/failover.js";
import { DEFAULT_GOAL, delegateText, directorState, formatLearnings, goalReachedHint, isAutonomous, learnedSchema, milestoneHint, nextMilestone, patchForState, qualifiesForPostScanAutonomous, type Learned, type Lesson } from "./src/learn.js";
import { EMPTY_UNREAD_ACTIVITY, initLogStore, listDirectorLogs, logEntrySchema, openSends, recentSends, settleSends, summarizeUnreadDirectorActivity, syncAllDirectorLogs, syncDirectorThreadLogs, unreadActivitySchema, type LogMode } from "./src/logs.js";
import { AUTO_PICK, HOMES, checkModel, modelCheckSchema, pickDefaultAgent, type Listed } from "./src/models.js";
import { LIVE_THREAD_STATUSES, SCAN_WINDOW_MS, focusThreads, listedOf, mergeSeen, pruneSeen, scanExpired, scanOpen, skippedStops } from "./src/pick.js";
import { DEFAULT_MINUTES, DEFAULT_PING, DEFAULT_ROLE, INTRO, LEARNING_COMMANDS, LIGHT_PINGS_PER_SWEEP, NEW_SESSION, NO_PROJECT, WELCOME_ONLY, WELCOME_THEN, buildPing, candidateLine, oneLine, parseLearnForget, parseLearnUpdate, roleChange, sweepIds, titleOf, welcome } from "./src/prompt.js";
import { MAX_SCAN_LESSONS, MAX_STORED_SCANS, STARTER_PACK, buildScanDigest, consumeUpskillBatch, extractHumanMessages, formatCompactLessons, formatScanData, miniScanPrompt, miniScanThreshold, ownCount, parseScanProposal, recordMiniScanOutcome, recordUpskillMessages, scanItemSchema, scanTrigger, scansMapSchema, upskillStateSchema, userText, type ScanRecord, type UpskillState } from "./src/scan.js";
import { estimatedCredits, nextCreditRetry, uncensoredFailure } from "./src/uncensored.js";
import { UI_KEYS, createTracker } from "./src/telemetry.js";
import { createTokenUsageCache, directorTokenUsageSchema } from "./src/token-usage.js";
import {
  GUARDED_PROVIDERS,
  buildUsageGuardSnapshot,
  evaluateProviderGuard,
  formatGuardPause,
  readBlockedProviders,
  readProviderAccounts,
  usageGuardModeSchema,
  type GuardAccount,
  type UsageGuardMap,
} from "./src/usage-guard.js";

/** The app refetches when this fires. */
export const CHANGED = "changed";
/** How often the timer looks at the clock. */
const TICK_MS = 5_000;
/** The website is asked for the lessons at most this often; a change made on this computer comes back with its own answer. */
const SYNC_MS = 10 * 60_000;
/** The first ping comes soon after the timer is turned on, so the user sees it work. */
const FIRST_PING_MS = 60_000;
/** Fires with `{ threadId }` when another thread starts or stops a turn, so the app asks again about the one it shows. */
export const MOVED = "moved";
/** Discovery (docs/scopes/director-discovery.md): how many lessons one check carries, how long a "not on a paid plan"
 *  answer stops further checks, and the quiet window after an ignored offer. */
const MATCH_LESSONS = 40;
const MATCH_PAUSE_MS = 10 * 60_000;
const OFFER_COOLDOWN_MS = 60 * 60_000;
/** A harness's model list is read again at most this often. */
const MODELS_MS = 10 * 60_000;
/** How long learning mode waits for the user's answer before moving on. */
const ANSWER_WAIT_MS = 24 * 60 * 60_000;
/** Below this, a new model just gets the full chat: a summary would hardly be shorter than its own instructions. */
const SUMMARY_MIN_TOKENS = 50_000;
/** A summary not back by then lost its end (say, to a restart), so the settings stop showing it. */
const SUMMARY_MAX_MS = 10 * 60_000;
/** Cloud harnesses that change model inside their session (Core's `set_model`). The others start a new one (ADR 0211). */
const CLOUD_SAME_SESSION = new Set(["claude-code", "acp-hermes-agent"]);
const CLOUD_UNAVAILABLE = "Cloud is unavailable. Try again later or choose Auto or Local.";

/** Full Director settings. Keep fields free of `.default(...)`: `directorRpc.save` uses `.partial()`, and Zod 4 still applies inner defaults to omitted keys. */
export const configSchema = z.object({
  ping: z.boolean(),
  environment: z.enum(["auto", "local", "cloud"]),
  minutes: z.number().int().min(1).max(24 * 60),
  /** The Director's role, added to its system prompt. */
  role: z.string().min(1).max(4096),
  /** What each ping asks. */
  prompt: z.string().min(1).max(2000),
  agent: agentSpecSchema,
  /** Ordered backup agents tried when the primary (or previous fallback) hits a limit (ADR 20261206-111342). */
  fallbacks: z.array(agentSpecSchema).max(MAX_FALLBACKS),
  /** When true, only pinned threads are in focus. */
  pinnedOnly: z.boolean(),
  /** null watches every project. */
  projectIds: z.array(z.string().min(1)).max(500).nullable(),
  /** Learn from the user's corrections, and ask before acting until the Director is taught. Lessons are saved with the Cloudroom account. */
  learning: z.boolean(),
  /** Offer to handle the thread the user has open when a lesson clearly covers it. On with the plugin; it uses Cloud
   *  Credits (docs/scopes/director-discovery.md). */
  discovery: z.boolean(),
  /** Graduated out of dry-run mode early while keeping saved lessons and learning from corrections (ADR 20261202-131532). */
  autonomous: z.boolean(),
  /** Explicit Learning/Autonomous override (unlocked past 30; ADR 20261205-123329). Undefined falls back to legacy `autonomous || reviewed >= goal`. */
  mode: z.enum(["learning", "autonomous"]).optional(),
  /** Automatically compact the Director's thread once context usage reaches `autoCompactPercent`. */
  autoCompact: z.boolean(),
  /** Context usage percentage (30–95) that triggers automatic compaction of the Director's thread. */
  autoCompactPercent: z.number().int().min(30).max(95),
  /** Pause autonomous work near subscription limits when no 2nd authenticated account has headroom ("auto" = 80% on $20/unknown plans, 90% on $100+ plans). */
  usageGuard: usageGuardModeSchema,
  /** An app icon name, or an emoji. */
  icon: z.string().min(1).max(16),
  /** A CSS color; empty uses the app's accent. */
  color: z.string().max(64),
});
export type Config = z.infer<typeof configSchema>;

export const DEFAULTS: Config = {
  // Off until the user turns the timer on (David, 2026-11-22).
  ping: false,
  environment: "auto",
  minutes: DEFAULT_MINUTES,
  role: DEFAULT_ROLE,
  prompt: DEFAULT_PING,
  agent: { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
  fallbacks: [],
  pinnedOnly: false,
  projectIds: null,
  learning: true,
  discovery: true,
  autonomous: false,
  // Auto-compact on by default at 50%, configurable 30–95% (David, 2026-11-28).
  autoCompact: true,
  autoCompactPercent: 50,
  usageGuard: "auto",
  // The Director's own star-and-chevrons icon, in violet (David, 2026-11-27).
  icon: "Rank",
  color: "#a78bfa",
};

/** Merge valid fields from a stored or synced object onto `base` so one invalid or future field never wipes the rest. */
function mergeConfig(base: Config, raw: unknown): Config {
  const out: Record<string, unknown> = { ...base };
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    for (const [key, field] of Object.entries(configSchema.shape)) {
      if (!(key in rec)) continue;
      const parsed = field.safeParse(rec[key]);
      if (parsed.success) out[key] = parsed.data;
    }
  }
  return configSchema.catch(base).parse(out);
}

const compactStateSchema = z.object({
  threadId: z.string(),
  attentionAt: z.number(),
  pending: z.boolean(),
  /** When the one in flight began, so a late idle event from the turn before is never taken for its end. */
  startedAt: z.number().optional(),
  /** The thread's last event then. */
  seq: z.number().optional(),
  wasRead: z.boolean().default(false),
  failures: z.number().int().nonnegative().default(0),
  failedAttentionAt: z.number().nullable().default(null),
});

/** The user picked another model for the Director (ADR 20261216-234100). `summarize`: the old one is summing the chat up.
 *  Then what the new one starts from: that summary, the latest messages (a new session) or the full chat. */
const handoverSchema = z.object({
  step: z.enum(["summarize", "summary", "recent", "full"]),
  at: z.number(),
  /** Context used, in percent: before the summary, and after it once known. */
  percent: z.number(),
  left: z.number().nullable(),
});
type Handover = z.infer<typeof handoverSchema>;

/** What `turnOf` reads from a `client/turn/requested` event. */
const turnRequestSchema = z.object({
  requestId: z.string(),
  retryOfRequestId: z.string().optional(),
  initiator: z.string(),
  source: z.string(),
  target: z.object({ kind: z.string() }),
  input: z.array(z.object({ type: z.string(), text: z.string().optional(), visibility: z.string().optional() })).catch([]),
});
const FAILOVER_CONTINUE = "Continue from where the previous model stopped.";
/** A switch's hidden Continue (the app's, after a harness switch or a refusal) or a failover's carries on the turn before it. */
const continues = (block: z.infer<typeof turnRequestSchema>["input"][number]) => block.type === "text" &&
  (block.visibility === "agent-only" ? block.text === HARNESS_SWITCH_CONTINUE_TEXT || block.text === SOFT_REFUSAL_CONTINUE_TEXT : block.text === FAILOVER_CONTINUE);
/** A short mark of a text this plugin sent, so it knows the text again when it arrives queued, retried or by Send now. */
const markOf = (text: string) => createHash("sha256").update(text).digest("base64url").slice(0, 16);
const MAX_SPENT = 30;

const stateSchema = z.object({
  threadId: z.string().nullable(),
  /** The role the Director's thread last got, so an edited one is sent again. */
  role: z.string().nullable().default(null),
  /** The role baked into the thread's system prompt at spawn, so edited roles can be restated after compaction. */
  spawnRole: z.string().nullable().default(null),
  /** Each watched thread's `latestAttentionAt` when the Director last looked at it. */
  seen: z.record(z.string(), z.number()),
  nextAt: z.number(),
  last: z.object({ at: z.number(), text: z.string() }).nullable(),
  /** The thread the Director was last handed. `open`: it proposed and waits for the user's answer. `listed`: a ping
   *  that listed several threads, each with the stop it was listed at (#3633). */
  subject: z.object({ threadId: z.string(), title: z.string(), project: z.string(), at: z.number(), open: z.boolean(), listed: z.record(z.string(), z.number()).optional() }).nullable().default(null),
  /** Local Director turns no answer counts in (`turnOf`): those started before `since`, when this version first ran,
   *  and those whose request or text is in `ids`. That is a turn that already counted one, and each text this plugin
   *  sent (`markOf`). The website keeps Cloud's. */
  spent: z.object({ since: z.number(), ids: z.array(z.string()) }).default(() => ({ since: Date.now(), ids: [] })),
  /** Local chat used alongside the Cloud chat, for Local mode or automatic fallback. */
  fallbackThreadId: z.string().nullable().default(null),
  /** Old Local Director kept alive during Cloud migration until the new Cloud Director finishes its first turn. */
  migratingFromThreadId: z.string().nullable().default(null),
  /** No new Cloud migration before this time: the last one failed. Saved, since pings outlive the in-memory cooldown. */
  migrateRetryAt: z.number().default(0),
  /** Open scan window: holds the ephemeral digest for `scan-data` and allows one draft card via `scan-propose`. */
  scanPending: z.object({
    scannedThreads: z.number().int().nonnegative(),
    at: z.number(),
    projects: z.array(z.string()).optional(),
    digest: z.string().optional(),
    firstOpen: z.boolean().optional(),
    goal: z.number().int().positive().nullable().optional(),
    /** The starter pack, when the card this scan proposes offers it. */
    pack: z.array(scanItemSchema).max(STARTER_PACK.length).optional(),
  }).nullable().default(null),
  /** Tracks auto-compaction checks, in-flight compactions, and failures so compaction never loops or wedges. */
  compact: compactStateSchema.nullable().default(null),
  /** True while the agent in settings is not on the thread yet: a new session waits for a busy Director turn, or the switch failed. */
  pendingAgentSync: z.boolean().default(false),
  /** The model change in progress or just done; null once the new model runs. */
  handover: handoverSchema.nullable().catch(null).default(null),
  /** Milestones (10, 20) where the early-graduation card was already offered in chat. */
  offeredMilestones: z.array(z.number().int().positive()).max(10).default([]),
  /** Keys of early-graduation inline cards dismissed by clicking "Keep asking". */
  modeDismissed: z.array(z.string().max(32)).max(20).default([]),
  /** Snapshot of what was last sent into the Director thread, so unchanged pings send 1 sentence (ADR 20261205-092719). */
  synced: syncedStateSchema.nullable().catch(null).default(null),
  /** Active fallback agent while primary is limited; null when running on primary `config.agent`. */
  activeAgent: agentSpecSchema.nullable().catch(null).default(null),
  creditRetry: creditRetrySchema,
  /** Per-model cooldowns keyed by agentKey. */
  limitedAgents: z.record(z.string(), z.number()).catch({}).default({}),
});
type State = z.infer<typeof stateSchema>;
/** The website's answer, kept so a ping needs no network. It belongs to one account. */
const savedSchema = learnedSchema.extend({ account: z.string(), at: z.number() });

const viewSchema = z.object({
  config: configSchema,
  environmentPending: z.boolean(),
  threadId: z.string().nullable(),
  nextAt: z.number(),
  last: stateSchema.shape.last,
  /** The Director wrote something the user has not opened yet. */
  unread: z.boolean(),
  /** When its thread last asked for attention, so a new message is told from the one before. */
  attentionAt: z.number().nullable(),
  /** Autonomous actions and left-for-you items logged since the user last read the Director thread. */
  unreadActivity: unreadActivitySchema,
  /** The Director is currently working on a turn. */
  running: z.boolean(),
  projects: z.array(z.object({ id: z.string(), name: z.string() })),
  defaults: z.object({ role: z.string(), prompt: z.string() }),
  /** What the Director learned, or null while the user is signed out of Cloudroom. */
  learned: learnedSchema.nullable(),
  /** It proposed something and waits for the user's answer. */
  waiting: z.boolean(),
  /** Whether its model is strong enough, or null until its harness's model list is read. */
  modelCheck: modelCheckSchema.nullable(),
  /** True while probing authenticated harnesses for an initial default agent. */
  resolvingAgent: z.boolean().default(false),
  creditOffer: z.object({ name: z.string(), agent: agentSpecSchema }).optional(),
  /** True while a picked agent is not on the thread yet. */
  switchingAgent: z.boolean().default(false),
  handover: handoverSchema.nullable().default(null),
  /** Recent scan proposals shown as inline cards in the Director's thread. */
  scans: scansMapSchema,
  /** Early-graduation cards dismissed by clicking "Keep asking". */
  modeDismissed: z.array(z.string()).default([]),
  /** False once the Director's harness is known not to support manual context compaction. */
  supportsAutoCompact: z.boolean(),
  /** Show the first-use tour on the sidebar row. */
  tour: z.boolean().default(false),
  /** Active fallback agent currently running on the Director thread, or null when running on primary. */
  activeAgent: agentSpecSchema.nullable().default(null),
});

export const directorRpc = defineRpcContract({
  get: { input: z.null(), output: viewSchema },
  /** Where a message from the talk bar goes, and how it looks. Finding the thread can ask Cloud, so only with `thread`. */
  target: {
    input: z.object({ thread: z.boolean() }),
    output: z.object({
      threadId: z.string().nullable(),
      config: configSchema.pick({ ping: true, icon: true, color: true }),
    }),
  },
  save: { input: configSchema.partial(), output: viewSchema },
  /** The Director's thread, started first if there is none. */
  open: { input: z.null(), output: z.object({ threadId: z.string() }) },
  pingNow: { input: z.null(), output: viewSchema },
  /** The user finished or skipped the first-use tour. */
  endTour: { input: z.null(), output: viewSchema },
  /** Run a fast one-turn scan of recent threads and propose learnings in the Director's thread. */
  scanNow: { input: z.null(), output: z.object({ threadId: z.string() }) },
  /** Archive the current Director thread and immediately start a fresh one, keeping lessons, logs, and settings. */
  resetChat: { input: z.null(), output: z.object({ threadId: z.string() }) },
  /** Save the user's kept learnings from an inline scan card. */
  saveScan: {
    input: z.object({ id: z.string().min(1).max(32), keptIds: z.array(z.string().min(1).max(16)).min(1).max(MAX_SCAN_LESSONS + STARTER_PACK.length) }),
    output: viewSchema,
  },
  /** Graduate out of dry-run mode early while keeping lessons and future corrections active. */
  graduate: { input: z.null(), output: viewSchema },
  /** Dismiss one inline early-graduation card without changing mode. */
  dismissModeCard: { input: z.object({ key: z.string().min(1).max(32) }), output: viewSchema },
  /** Delete one lesson. */
  forget: { input: z.object({ id: z.string().min(1).max(16) }), output: viewSchema },
  /** Edit or pause/resume one lesson. */
  updateLesson: {
    input: z.object({
      id: z.string().min(1).max(16),
      scope: z.enum(["general", "project", "thread"]).optional(),
      target: z.string().max(200).nullable().optional(),
      words: z.string().min(1).max(1000).optional(),
      meaning: z.string().max(400).optional(),
      disabled: z.boolean().optional(),
    }),
    output: viewSchema,
  },
  /** Manually add one lesson (does not advance the 30-turn meter). */
  addLesson: {
    input: z.object({
      scope: z.enum(["general", "project"]),
      target: z.string().max(200).nullable(),
      words: z.string().min(1).max(1000),
    }),
    output: viewSchema,
  },
  /** Stop waiting for an answer to the open proposal; nothing is counted. */
  skip: { input: z.null(), output: viewSchema },
  /** Whether a lesson clearly covers what this thread's agent last asked. `key` names that message. */
  discover: {
    input: z.object({ threadId: z.string().min(1).max(64) }),
    output: z.object({ offer: z.object({ key: z.string(), rule: z.string() }).nullable() }),
  },
  /** Hand a discovered thread to the Director: one short message, acted on right away. */
  delegate: { input: z.object({ threadId: z.string().min(1).max(64), key: z.string().min(1).max(120) }), output: z.object({ ok: z.literal(true) }) },
  /** Usage tracking: one click or one tour step, by name. Nothing else is sent. */
  track: { input: z.object({ key: z.enum(UI_KEYS) }), output: z.null() },
  /** Persistent history of everything the Director checked, unblocked, retried, or left for the user. */
  logs: {
    input: z.object({ limit: z.number().int().min(1).max(500).optional() }).optional(),
    output: z.array(logEntrySchema),
  },
  /** Director token usage over the last 7/30 days, plus estimated share of each provider's weekly limit when cached. */
  tokenUsage: {
    input: z.null(),
    output: directorTokenUsageSchema,
  },
});

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** `--name value` or `--name=value`; undefined when the flag is missing or has no value. */
function flag(args: string[], name: string): string | undefined {
  const joined = args.find((arg) => arg.startsWith(`--${name}=`));
  if (joined !== undefined) return joined.slice(name.length + 3);
  const value = args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined;
  return value?.startsWith("--") ? undefined : value;
}

/** Same rounded 0–100 percentage the thread context meter shows, or null when usage is unknown. */
const contextPercent = (usage: { usedTokens: number; modelContextWindow: number } | null): number | null =>
  usage !== null && usage.modelContextWindow > 0
    ? Math.round(Math.min(Math.max(usage.usedTokens / usage.modelContextWindow, 0), 1) * 100)
    : null;

export default async function directorPlugin(room: RoomPluginApi): Promise<void> {
  const kv = room.storage.kv;
  const logStore = initLogStore(room, applyChecked);
  const tokenUsageCache = createTokenUsageCache(room, logStore.db);
  const track = createTracker(room.experimental_telemetry);
  logStore.onAdded = (kinds) => kinds.forEach((kind) => kind !== "skipped" && track.count(`did_${kind}`));
  logStore.onTouched = (ids) => settle(ids, true);
  logStore.onReaction = (props) => track.event("reaction", props);
  /** Usage tracking: a setting that makes it quieter, louder or different, and what the Director did before the change. */
  const trackChange = (was: Config, now: Config) => {
    for (const setting of ["minutes", "pinnedOnly"] as const) {
      if (was[setting] !== now[setting]) track.event("set", { setting, from: was[setting], to: now[setting], ...recentSends(logStore) });
    }
    if (was.agent.model !== now.agent.model) track.event("set", { setting: "model", from_model: was.agent.model, model: now.agent.model, ...recentSends(logStore) });
  };
  const lastLogSyncAttention = new Map<string, number>();
  let logsBackfilled = false;
  let logsBackfillPromise: Promise<void> | null = null;
  const stored: Partial<Config> & { pendingEnvironment?: unknown } = (await kv.get<object>("config")) ?? {};
  // Keep the retry with the choice in one local write. Never replay it on a different account.
  let pendingEnvironment = z.object({ owner: z.string(), previous: configSchema.shape.environment })
    .nullable().catch(null).parse(stored.pendingEnvironment);
  let environmentGeneration = 0, retryEnvironmentAt = 0;
  // A Director enabled for the first time on this computer shows its tour once (ADR 20261206-222158).
  const look = await kv.get<number>("look");
  let tour: boolean | "replay" = look == null || (await kv.get<boolean>("tour")) === true;
  if (look == null) await kv.set("tour", true);
  // Once: a Director still on an old default moves to the new one.
  if (look !== 3) {
    if (look !== 2 && stored.icon === "Target" && stored.color === "") {
      delete stored.icon;
      delete stored.color;
    }
    // The old 1 hour was saved along with the auto-picked agent, so only a Director that ran can have chosen it.
    const ran = stored.ping || (await kv.get<{ threadId?: string | null }>("state"))?.threadId;
    if (stored.minutes === 60 && !ran) delete stored.minutes;
    await kv.set("config", stored);
    await kv.set("look", 3);
  }
  let config = mergeConfig(DEFAULTS, stored);
  const savedState = await kv.get<unknown>("state");
  let state: State = stateSchema
    .catch({ threadId: null, role: null, spawnRole: null, seen: {}, nextAt: Date.now() + FIRST_PING_MS, last: null, subject: null, spent: { since: Date.now(), ids: [] }, fallbackThreadId: null, migratingFromThreadId: null, migrateRetryAt: 0, scanPending: null, compact: null, pendingAgentSync: false, handover: null, offeredMilestones: [], modeDismissed: [], synced: null, activeAgent: null, limitedAgents: {} })
    .parse(savedState);
  // Saved once, so `since` stays put: an older version marked its own turns another way (#3761).
  if (savedState !== null && typeof savedState === "object" && !("spent" in savedState)) await kv.set("state", state);
  let scans: Record<string, ScanRecord> = scansMapSchema.catch({}).parse((await kv.get<unknown>("scans")) ?? {});
  const parsedUpskill = upskillStateSchema.safeParse(await kv.get<unknown>("upskill"));
  // Messages read before a teammate's were marked (Multiplayer threads) may include theirs: they start over once, with
  // their cursors, so only messages from now on count.
  const keptUpskill = parsedUpskill.success && (await kv.get<unknown>("guestsMarked")) === true ? parsedUpskill.data : null;
  let upskill: UpskillState = keptUpskill ?? { account: parsedUpskill.data?.account ?? null, generation: (parsedUpskill.data?.generation ?? -1) + 1, startedAt: Date.now(), entries: [], seenSeq: {}, emptyStreak: 0 };
  if (!keptUpskill) {
    await kv.set("upskill", upskill);
    await kv.set("guestsMarked", true);
  }
  /** When the user last wrote to an agent. */
  let typedAt = upskill.entries.at(-1)?.at ?? 0;
  let upskillChain: Promise<unknown> = Promise.resolve();
  function inUpskill<T>(job: () => Promise<T>): Promise<T> {
    const run = upskillChain.then(job, job);
    upskillChain = run.catch(() => {});
    return run;
  }
  /** Confirm what the Director sent and save the user's reaction, behind the message tracking that sets `typedAt`. */
  const settle = (threadIds: Iterable<string>, full = false) =>
    void inUpskill(async () => {
      let found = false;
      // Without message tracking, how long the user was away is unknown.
      const known = config.learning && signedIn !== null ? typedAt : 0;
      for (const id of threadIds) found = (await settleSends(room, logStore, id, { full, typedAt: known }).catch(() => false)) || found;
      if (found) room.realtime.publish(CHANGED, { at: Date.now() });
    }).catch(() => {});
  const resetUpskillWindow = () =>
    void inUpskill(async () => {
      upskill = { ...upskill, account: signedIn ?? upskill.account, generation: upskill.generation + 1, startedAt: Date.now(), emptyStreak: 0 };
      await kv.set("upskill", upskill);
    });
  const resetEmptyStreak = () =>
    void inUpskill(async () => {
      if (upskill.emptyStreak === 0) return;
      upskill = { ...upskill, emptyStreak: 0 };
      await kv.set("upskill", upskill);
    });
  let cloudMigratedAccount = z.string().nullable().catch(null).parse((await kv.get<unknown>("cloudMigratedAccount")) ?? null);
  let configUpdatedAt = z.number().catch(0).parse((await kv.get<unknown>("configUpdatedAt")) ?? 0);
  // One-time marker: auto-pick an authenticated harness until resolved (auto or manual) or a Director thread exists.
  const agentSet = (await kv.get<boolean>("agentSet")) === true;
  const isLegacyDefault =
    stored.agent !== undefined &&
    stored.agent.providerId === DEFAULTS.agent.providerId &&
    (stored.agent.model === DEFAULTS.agent.model || stored.agent.model === `${DEFAULTS.agent.model}[1m]`) &&
    stored.agent.reasoningLevel === DEFAULTS.agent.reasoningLevel;
  let needsAgent = !agentSet && state.threadId === null && (stored.agent === undefined || isLegacyDefault);
  if (!needsAgent && !agentSet) await kv.set("agentSet", true);
  // The default prompts (and an unresolved default agent) stay out of KV so better defaults still apply.
  const saveConfig = async (updatedAt = Date.now()) => {
    const { role, prompt, agent, ...rest } = config;
    configUpdatedAt = updatedAt;
    await kv.set("configUpdatedAt", configUpdatedAt);
    await kv.set("config", { ...rest, ...(pendingEnvironment ? { pendingEnvironment } : {}), ...(needsAgent ? {} : { agent }), ...(role === DEFAULT_ROLE ? {} : { role }), ...(prompt === DEFAULT_PING ? {} : { prompt }) });
  };

  async function setState(change: Partial<State>): Promise<void> {
    state = { ...state, ...change };
    await kv.set("state", state);
    room.realtime.publish(CHANGED, { at: Date.now() });
  }
  async function saveScans(next: Record<string, ScanRecord>): Promise<void> {
    const trimmed = Object.fromEntries(
      Object.entries(next)
        .sort(([, a], [, b]) => b.at - a.at)
        .slice(0, MAX_STORED_SCANS),
    );
    scans = trimmed;
    await kv.set("scans", trimmed);
    room.realtime.publish(CHANGED, { at: Date.now() });
  }

  const cloudConfig = () => {
    const out = configForCloud(config, DEFAULTS);
    // Only an explicit environment edit uses configPatch. Other saves may have a stale copy.
    delete out.environment;
    // Never upload the unresolved Claude Code default to Postgres, or its echo locks `agentSet`.
    if (needsAgent) delete out.agent;
    return out;
  };
  // What the Director learned, plus synced Cloud Director state, lives with the Cloudroom account (docs/scopes/director.md).
  let saved = savedSchema.nullable().catch(null).parse((await kv.get<unknown>("learned")) ?? null);
  let remoteSnapshot: RemoteDirector | null = null;
  /** True once the website has answered with the migrated `threadId` field (guards pre-migration deploys). */
  let cloudSchemaReady = false;
  let reconcilingThreadId = false;
  let scanGeneration = 0;
  let pushingScan = false;
  /** The signed-in account as last seen, so the Director's instructions (built synchronously) can follow it. */
  let signedIn: string | null = null;
  /** Off, Learning or Autonomous, from what is already in memory: signed out, the last saved meter. The logs and usage tracking share it. */
  const modeOf = (c: Config = config) =>
    directorState(c, !c.learning ? null : signedIn === null || saved?.account === signedIn ? saved : { reviewed: 0, goal: DEFAULT_GOAL });
  const CLOUD_AUTH_CACHE_MS = 60_000;
  const CLOUD_AUTH_WAITING_MS = 5_000;
  let cloudClaudeAuth: { account: string; at: number; ok: boolean; ttl: number } | null = null;
  let cloudClaudeAuthInFlight: { account: string; promise: Promise<void> } | null = null;
  async function refreshCloudAuth(status: CloudStatusLike | null): Promise<void> {
    const owner = status?.account?.id ?? null;
    if (!owner || status?.ready !== true) {
      cloudClaudeAuth = null;
      return;
    }
    if (cloudClaudeAuth !== null && cloudClaudeAuth.account !== owner) cloudClaudeAuth = null;
    if ((state.activeAgent ?? config.agent).providerId !== "claude-code") return;
    if (cloudClaudeAuth !== null && Date.now() - cloudClaudeAuth.at < cloudClaudeAuth.ttl) return;
    if (cloudClaudeAuthInFlight?.account === owner) return cloudClaudeAuthInFlight.promise;
    const req = (async () => {
      const res = await room.sdk.cloudroom.claudeAuth?.().catch(() => null);
      if (signedIn !== owner) return;
      if (!res || res.state === "unavailable") {
        if (cloudClaudeAuth?.account === owner) cloudClaudeAuth = null;
        return;
      }
      const ok = res.state === "connected";
      const ttl = res.state === "waiting" ? CLOUD_AUTH_WAITING_MS : CLOUD_AUTH_CACHE_MS;
      cloudClaudeAuth = { account: owner, at: Date.now(), ok, ttl };
    })().finally(() => {
      if (cloudClaudeAuthInFlight?.promise === req) cloudClaudeAuthInFlight = null;
    });
    cloudClaudeAuthInFlight = { account: owner, promise: req };
    return req;
  }
  const cloudStatus = async (): Promise<CloudStatusLike | null> => {
    const status = await room.sdk.cloudroom.status().catch(() => null);
    signedIn = status?.account?.id ?? null;
    if (signedIn !== null && upskill.account !== signedIn) {
      const owner = signedIn;
      void inUpskill(async () => {
        if (upskill.account === owner) return;
        upskill =
          upskill.account === null
            ? { ...upskill, account: owner }
            : { account: owner, generation: upskill.generation + 1, startedAt: Date.now(), entries: [], seenSeq: {}, emptyStreak: 0 };
        await kv.set("upskill", upskill);
      });
    }
    await refreshCloudAuth(status);
    return status;
  };
  const account = async () => (await cloudStatus())?.account?.id ?? null;

  // A resumed chat has its own model and history. Apply the chosen agent before reading its composer.
  const switchedChat: Partial<State> = {
    role: null, synced: null, handover: null, subject: null, pendingAgentSync: true,
  };

  async function applyRemoteSnapshot(remote: RemoteDirector, generation: number, scanGen: number): Promise<void> {
    remoteSnapshot = remote;
    if (remote.threadId !== undefined) cloudSchemaReady = true;
    // Merge scan cards proposed in Cloud (via `room-cli director scan-propose`) or saved on another computer.
    if (remote.state?.scans) {
      const mergedScans = mergeScans(scans, remote.state.scans, MAX_STORED_SCANS);
      if (JSON.stringify(mergedScans) !== JSON.stringify(scans)) await saveScans(mergedScans);
    }
    // The account's environment can be newer even when this computer just saved another field.
    const previous = config.environment;
    const choice = configSchema.shape.environment.safeParse(remote.config?.environment);
    const confirmed = generation === environmentGeneration && pendingEnvironment &&
      (remote.environmentConflict || choice.data === previous || pendingEnvironment.owner !== signedIn);
    if (confirmed) pendingEnvironment = null;
    if (generation === environmentGeneration && !pendingEnvironment && remote.config) {
      config.environment = choice.data ?? "auto";
    }
    const switched = config.environment !== previous;
    if (switched || confirmed) environmentGeneration++;
    if (remote.config && typeof remote.configUpdatedAt === "number" && remote.configUpdatedAt > configUpdatedAt) {
      const base: Config = { ...config };
      if (!("mode" in remote.config)) delete base.mode;
      config = mergeConfig(base, { ...remote.config, environment: base.environment });
      if (agentKey(base.agent) !== agentKey(config.agent)) {
        switchingFrom = base.agent;
        cloudClaudeAuth = null;
      }
      const remoteHasAgent = "agent" in remote.config && remote.config.agent != null;
      if (remoteHasAgent) needsAgent = false;
      await saveConfig(remote.configUpdatedAt);
      if (remoteHasAgent) await kv.set("agentSet", true);
    } else if (switched || confirmed) await saveConfig(configUpdatedAt);
    // Merge newer runtime state (e.g. pings fired by website cron while this computer was off).
    const statePatch: Partial<State> = {};
    const remoteLastNewer = Boolean(remote.state?.last && (!state.last || remote.state.last.at > state.last.at));
    if (remoteLastNewer && remote.state?.last) {
      statePatch.last = remote.state.last;
      if (remote.state.creditRetry !== undefined) statePatch.creditRetry = remote.state.creditRetry;
      if (remote.state.synced !== undefined) statePatch.synced = remote.state.synced;
      if (remote.state.activeAgent !== undefined) statePatch.activeAgent = remote.state.activeAgent;
    }
    if (remote.state?.limitedAgents) {
      const now = Date.now();
      const mergedLimited = pruneLimitedAgents(state.limitedAgents, now);
      let limitedChanged = false;
      for (const [k, until] of Object.entries(remote.state.limitedAgents)) {
        if (until > now && until > (mergedLimited[k] ?? 0)) {
          mergedLimited[k] = until;
          limitedChanged = true;
        }
      }
      if (limitedChanged) statePatch.limitedAgents = mergedLimited;
    }
    if (remote.state?.subject && (!state.subject || remote.state.subject.at > state.subject.at || (remote.state.subject.at === state.subject.at && remote.state.subject.threadId === state.subject.threadId && remote.state.subject.open !== state.subject.open))) {
      statePatch.subject = remote.state.subject;
    }
    // A Cloud Director clears `scanPending` on the website (`scan-propose`); clear the local copy once synced.
    if (!pushingScan && scanGen === scanGeneration && state.scanPending !== null && remote.threadId != null && remote.threadId === state.threadId && remote.state?.scanPending === null) {
      statePatch.scanPending = null;
    }
    if (remote.state?.seen) {
      const seen = mergeSeen(state.seen, remote.state.seen, Date.now());
      if (seen !== state.seen) statePatch.seen = seen;
    }
    if (remote.state?.offeredMilestones && remote.state.offeredMilestones.length > 0) {
      const mergedMilestones = [...new Set([...state.offeredMilestones, ...remote.state.offeredMilestones])].sort((a, b) => a - b).slice(0, 10);
      if (mergedMilestones.length !== state.offeredMilestones.length) statePatch.offeredMilestones = mergedMilestones;
    }
    if (typeof remote.nextPingAt === "number" && remote.nextPingAt > state.nextAt) {
      statePatch.nextAt = remote.nextPingAt;
    }
    let archiveOldLocalId: string | null = null;
    if (remote.threadId && remote.threadId !== state.threadId) {
      const adopted = await room.sdk.threads.get({ threadId: remote.threadId }).catch(() => null);
      if (adopted !== null && adopted.archivedAt === null && adopted.deletedAt === null) {
        if (state.threadId && state.threadId !== adopted.id) {
          const prev = await room.sdk.threads.get({ threadId: state.threadId }).catch(() => null);
          if (prev && prev.executionTarget !== "cloud" && prev.archivedAt === null && prev.deletedAt === null) {
            archiveOldLocalId = prev.id;
          }
        }
        if (state.migratingFromThreadId && state.migratingFromThreadId !== adopted.id) {
          archiveOldLocalId = state.migratingFromThreadId;
        }
        statePatch.threadId = adopted.id;
        // A pinned environment keeps the other chat available for switching back.
        statePatch.fallbackThreadId = config.environment === "auto" ? null : archiveOldLocalId ?? state.fallbackThreadId;
        if (config.environment !== "auto") archiveOldLocalId = null;
        statePatch.migratingFromThreadId = null;
        const remoteSynced = remote.state?.synced;
        statePatch.synced = remoteSynced?.threadId === adopted.id ? remoteSynced : null;
      }
    }
    if (switched) Object.assign(statePatch, switchedChat);
    if (Object.keys(statePatch).length > 0) await setState(statePatch);
    if (archiveOldLocalId) {
      await room.sdk.threads.archive({ threadId: archiveOldLocalId }).catch(() => {});
    }
    // Self-heal: if this Mac owns a live Cloud Director but Postgres has no `thread_id` (e.g. a dropped push), repair it.
    if (remote.threadId === null && state.threadId !== null && !reconcilingThreadId) {
      const current = await room.sdk.threads.get({ threadId: state.threadId }).catch(() => null);
      if (current && current.executionTarget === "cloud" && current.archivedAt === null && current.deletedAt === null) {
        reconcilingThreadId = true;
        try {
          const repaired = await pushToCloud({
            threadId: current.id,
            expectedThreadId: null,
            config: cloudConfig(),
            configUpdatedAt: configUpdatedAt || Date.now(),
            pingEnabled: config.ping,
            nextPingAt: state.nextAt,
          });
          if (repaired?.threadIdConflict && repaired.threadId && repaired.threadId !== current.id) {
            await room.sdk.threads.archive({ threadId: current.id }).catch(() => {});
            const winner = await room.sdk.threads.get({ threadId: repaired.threadId }).catch(() => null);
            await setState({ threadId: winner && winner.archivedAt === null && winner.deletedAt === null ? winner.id : null });
          }
        } finally {
          reconcilingThreadId = false;
        }
      }
    }
  }

  async function requestDirector(owner: string, input: Parameters<typeof room.sdk.cloudroom.director>[0]): Promise<RemoteDirector> {
    const generation = environmentGeneration;
    const scanGen = scanGeneration;
    const answer = await room.sdk.cloudroom.director(input);
    if (owner !== signedIn) throw new Error("The Director account changed. Try again.");
    const wasPing = config.ping;
    const parsedRemote = remoteDirectorSchema.safeParse(answer);
    const core = parsedRemote.success ? parsedRemote.data : learnedSchema.parse(answer);
    saved = { reviewed: core.reviewed, approved: core.approved, goal: core.goal, lessons: core.lessons, account: owner, at: Date.now() };
    await kv.set("learned", saved);
    if (parsedRemote.success && owner === signedIn) await applyRemoteSnapshot(parsedRemote.data, generation, scanGen);
    if (!wasPing && config.ping) resetUpskillWindow();
    room.realtime.publish(CHANGED, { at: Date.now() });
    return core;
  }

  /** After an account change only read the new account's settings. */
  async function syncAccount(payload?: Record<string, unknown>, expectedOwner?: string): Promise<RemoteDirector | null> {
    const owner = await account();
    if (owner === null) return null;
    const write = payload && (!expectedOwner || owner === expectedOwner);
    return requestDirector(owner, write ? { action: "sync", ...payload } : { action: "read" }).catch(() => null);
  }
  const pushToCloud = (payload: Record<string, unknown>) => syncAccount(payload);

  // Called in the turn queue. A delayed retry yields to a newer choice on another device.
  async function syncEnvironment(retry = false) {
    if (!pendingEnvironment) return;
    retryEnvironmentAt = Infinity;
    try {
      await syncAccount({
        configPatch: { environment: config.environment },
        ...(retry ? { expectedEnvironment: pendingEnvironment.previous } : {}),
      }, pendingEnvironment.owner);
    } finally {
      retryEnvironmentAt = Date.now() + FIRST_PING_MS;
    }
  }

  /** The one read in flight, shared by every caller; a failed one is not tried again for a minute. */
  let reading: Promise<Learned> | null = null, failedAt = 0;
  /** The lessons and the meter, or null: learning is off, or nobody is signed in. An old copy answers at once while a
   *  fresh one is fetched; its answer redraws the app. Only the very first read is waited for, or every read when
   *  `fresh`: a ping must see a question the Cloud cron asked while this computer slept (#4446). */
  async function learned(fresh = false): Promise<Learned | null> {
    const owner = config.learning ? await account() : null;
    if (owner === null) return null;
    const mine = saved?.account === owner ? saved : null, now = Date.now();
    // `fresh` joins a read in flight even when the copy looks new: `requestDirector` dates it before the Cloud state merges.
    if (mine !== null && now - mine.at < SYNC_MS && !(fresh && reading)) return mine;
    if (reading === null && now - failedAt >= 60_000) {
      reading = requestDirector(owner, { action: "read" });
      reading.catch(() => (failedAt = Date.now())).finally(() => (reading = null));
    }
    // Unreachable and never read: nothing taught, so it asks before it acts.
    const nothing = { reviewed: 0, approved: 0, goal: DEFAULT_GOAL, lessons: [] };
    if (fresh && reading) return reading.catch(() => mine ?? nothing);
    return mine ?? (reading ? reading.catch(() => nothing) : nothing);
  }
  /** Count an answered turn, save a lesson, update one, or forget one. The website answers with the whole record. */
  async function teach(event: "approved" | "corrected" | "lesson" | "forget" | "update", lesson?: Record<string, unknown>): Promise<Learned> {
    const owner = config.learning ? await account() : null;
    if (owner === null) throw new Error(config.learning ? "Sign in to Cloudroom to teach the Director." : "Learning is off. Turn it on in the Director's settings.");
    const result = await requestDirector(owner, { action: "teach", event, ...(lesson ? { lesson } : {}) });
    const manualChange = lesson?.auto !== true && lesson?.autoOnly !== true && (event === "corrected" || event === "lesson" || (event === "update" && typeof lesson?.words === "string"));
    if (manualChange) resetEmptyStreak();
    return result;
  }
  /** Batch-save confirmed scan learnings (server credits each new lesson up to the meter goal). */
  async function teachSeed(lessons: readonly { scope: "general" | "project"; target: string | null; words: string; meaning: string }[]): Promise<Learned> {
    const owner = config.learning ? await account() : null;
    if (owner === null) throw new Error(config.learning ? "Sign in to Cloudroom to save learnings." : "Learning is off. Turn it on in the Director's settings.");
    const result = await requestDirector(owner, { action: "teach", event: "seed", lessons });
    resetEmptyStreak();
    return result;
  }

  // Only the Director's own thread gets the role. Kept static so mode/focus changes never bust prompt caching (ADR 20261205-092719).
  // Append static learning command syntax to custom roles so edited roles keep learning-mode rules intact.
  const roleInstructions = () => {
    if (config.role === DEFAULT_ROLE || config.role.includes("room-cli director learn")) return config.role;
    const roomForRole = Math.max(0, 4096 - LEARNING_COMMANDS.length - 2);
    return `${config.role.slice(0, roomForRole)}\n\n${LEARNING_COMMANDS}`;
  };
  room.agents.contributeInstructions(({ pluginMetadata }) =>
    pluginMetadata?.role === "director" ? roleInstructions() : null,
  );
  room.agents.configure(({ pluginMetadata }) => ({
    tools: [],
    skills: pluginMetadata.role === "director" ? ["director-scan"] : [],
  }));
  // Know the account and its meter before the first Director turn.
  void learned();

  // Local threads can omit executionTarget.
  const allowsTarget = (target?: "local" | "cloud" | null) => config.environment === "auto" || config.environment === (target ?? "local");
  function requireTarget(target?: "local" | "cloud" | null) {
    if (!allowsTarget(target)) throw new Error("The Director environment changed. Try again.");
  }
  const directorId = () => config.environment === "local" ? state.fallbackThreadId ?? state.threadId : state.threadId;

  /** The selected environment's thread, or null when none exists or it was archived or deleted. Any other failed lookup throws, so
   *  a passing error never replaces the live conversation: the next send retries (#3182). */
  async function director() {
    const threadId = directorId();
    if (threadId === null) return null;
    const thread = await room.sdk.threads.get({ threadId }).catch((error: unknown) => {
      const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown };
      if (status === 404 && code === "thread_not_found") return null;
      throw error;
    });
    if (!thread || thread.archivedAt !== null || thread.deletedAt !== null) return null;
    return allowsTarget(thread.executionTarget) ? thread : null;
  }
  /** A Director chat's current turn, known by the message that started it, from one read of its newest requests. A
   *  retry goes back to the message it retries, however many there were. A Continue, and a message that joined the
   *  running turn without the user typing it, go back to the one before. `spent`: no answer counts in it, since one
   *  already did or the user's own message did not start it (ADR 20261127-221722). Null: unknown, so none counts. */
  async function turnOf(threadId: string): Promise<{ id: string; spent: boolean } | null> {
    const rows = await room.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: "50" });
    const requests = rows.map(({ createdAt, data }) => {
      const parsed = turnRequestSchema.safeParse(data);
      return parsed.success ? { ...parsed.data, createdAt } : null;
    });
    const { since, ids } = state.spent;
    const mine = (request: z.infer<typeof turnRequestSchema>) =>
      request.input.some((block) => block.type === "text" && block.text !== undefined && ids.includes(markOf(block.text)));
    for (let at = 0; at < requests.length; at += 1) {
      const request = requests[at];
      if (!request) return null;
      if (request.retryOfRequestId !== undefined) {
        at = requests.findIndex((row, index) => index > at && row?.requestId === request.retryOfRequestId) - 1;
        if (at < 0) return null;
        continue;
      }
      // The user's own message sent while the chat works interrupts its turn, so it starts one.
      const joined = request.target.kind === "auto" || request.target.kind === "steer";
      // Hidden-only requests (switch Continues and unanswered first-turn resends) carry on the turn before them.
      const hidden = request.input.length > 0 && request.input.every((block) => block.visibility === "agent-only");
      if (hidden || request.input.some(continues) || (joined && (request.initiator !== "user" || mine(request)))) continue;
      // An edit restarts the chat with `thread-start` too, but only a spawn is this plugin's; `/compact` never answers.
      const compact = request.input.length === 1 && request.input[0]?.type === "text" && request.input[0].text?.trim() === "/compact";
      const spent = request.initiator !== "user" || request.source === "spawn" || compact || request.createdAt < since || ids.includes(request.requestId) || mine(request);
      return { id: request.requestId, spent };
    }
    return null;
  }
  /** Adds a turn or a sent text to `state.spent`, keeping the newest. */
  const spentWith = (id: string) => ({ ...state.spent, ids: [...state.spent.ids.filter((known) => known !== id), id].slice(-MAX_SPENT) });
  /** Marks a text before it goes to a Local chat, so no turn it starts is ever unmarked (ADR 20261127-221722). */
  async function markSent(text: string) {
    const mark = markOf(text);
    if (state.spent.ids.at(-1) !== mark) await setState({ spent: spentWith(mark) });
  }

  /** Starting, pinging and replacing the Director's thread run one at a time, so there is never a second, lost thread. */
  let turn: Promise<unknown> = Promise.resolve();
  function inTurn<T>(job: () => Promise<T>): Promise<T> {
    const run = turn.then(job, job);
    turn = run.catch(() => {});
    return run;
  }
  const runInTurn = (job: () => Promise<unknown>) =>
    void inTurn(job).catch((error) => room.log.warn(`Director task failed: ${message(error)}`));

  /** The agent currently targeted by the Director thread: temporary fallback if active, else primary `config.agent`. */
  const effectiveAgent = (): AgentSpec => state.activeAgent ?? config.agent;
  async function uncensoredModels(chain: readonly AgentSpec[], status?: CloudStatusLike | null, refresh = false) {
    if (!chain.some((a) => a.providerId === "uncensored")) return;
    if (status === undefined) status = await cloudStatus();
    if (!status?.account || status.signedOut) return new Set<string>();
    if (outOfCredits(status)) {
      // A manual ping can arrive before the sidebar has seen a top-up.
      const usage = refresh ? await room.sdk.cloudroom.usage().catch(() => null) : null;
      if (!usage?.extra_credits && !(usage?.credits != null && usage.credits < (usage.credits_limit ?? 0))) return new Set<string>();
    }
    const grant = await room.sdk.cloudroom.uncensored(refresh ? { action: "refresh" } : {}).catch(() => null);
    return new Set(grant?.eligible && grant.accepted ? grant.models?.map((m) => `uncensored/${m.id}`) : []);
  }

  /** Scheduled pings and mid-turn switches use the same live catalog, account limits and cooldowns. */
  async function agentAvailability(now: number, mode: Config["usageGuard"] | "100", status?: CloudStatusLike | null, force = false) {
    const chain = agentChain(config.agent, config.fallbacks);
    const limited = pruneLimitedAgents(state.limitedAgents, now);
    const [accounts, uncensored] = await Promise.all([
      readProviderAccounts(room, GUARDED_PROVIDERS).catch(() => new Map<string, GuardAccount[]>()),
      uncensoredModels(chain, status, force),
    ]);
    const guard = (a: AgentSpec) => evaluateProviderGuard(a.providerId, accounts.get(a.providerId) ?? [], mode, now, a.model);
    const creditHold = !force && (state.creditRetry?.until ?? 0) > now;
    const blocked = (a: AgentSpec) => (limited[agentKey(a)] ?? 0) > now ||
      (a.providerId === "uncensored" && (creditHold || !uncensored?.has(a.model))) || guard(a) !== null;
    return { chain, limited, accounts, uncensored, guard, blocked };
  }

  /** Non-zero while `apply()` is pushing a settings agent change, so composer sync never overwrites it. */
  let syncingAgent = 0;
  /** Another computer picked a new model: what the thread still runs until that computer's switch lands. */
  let switchingFrom: AgentSpec | null = null;

  type DirectorThread = NonNullable<Awaited<ReturnType<typeof director>>>;
  /** True when `target` keeps the thread's session, and so its context. */
  const sameSession = (live: DirectorThread, target: AgentSpec) =>
    live.providerId === target.providerId && (live.executionTarget !== "cloud" || CLOUD_SAME_SESSION.has(live.providerId));

  /** The compaction this app started on the thread and has not seen end. */
  const compactingOn = (live: DirectorThread) => (state.compact?.threadId === live.id && state.compact.pending ? state.compact : null);

  /** The model change in progress, or done with no turn since: one that ended while this app was away used it up. */
  function handoverOf(live: DirectorThread): Handover | null {
    const { handover } = state;
    if (handover === null) return null;
    const current = handover.step === "summarize"
      ? live.status !== "error" && Date.now() - handover.at < SUMMARY_MAX_MS
      : live.latestAttentionAt <= handover.at;
    return current ? handover : null;
  }

  /** The summary the old `model` writes before `target` takes over, for `flushPendingAgentSync` to start. Null when it is
   *  not worth it, that model can't, or it is written already: nothing ran since. Call inside `inTurn`. */
  async function owedSummary(live: DirectorThread, model: string | undefined, target: AgentSpec): Promise<Handover | null> {
    if (handoverOf(live) || !model || live.status !== "idle" || !sameSession(live, target)) return null;
    const failures = state.compact?.threadId === live.id ? state.compact.failures : 0;
    if (!config.autoCompact || unsupportedCompact.has(live.providerId) || failures >= MAX_COMPACT_FAILURES) return null;
    // A mistyped model must fail now, not after the summary.
    const models = modelList(target.providerId) ??
      (await room.sdk.system.executionOptions({ providerId: target.providerId, signal: AbortSignal.timeout(10_000) }).catch(() => null))?.models;
    if (!models?.some((each) => each.model === target.model || each.id === target.model)) return null;
    const [{ usage }, status] = await Promise.all([
      room.sdk.threads.context({ threadId: live.id }).catch(() => ({ usage: null })),
      cloudStatus(),
    ]);
    if (usage === null || usage.usedTokens < SUMMARY_MIN_TOKENS) return null;
    if (live.executionTarget === "cloud" && !cloudAvailable(status)) return null;
    // At its limit it can't write one.
    const now = Date.now(), { blocked } = await agentAvailability(now, "100", status);
    if (blocked({ ...target, model })) return null;
    return { step: "summarize", at: now, percent: contextPercent(usage) ?? 0, left: null };
  }

  /** Apply `target` to the live Director thread in place (ADR 0211). Returns the state patch to commit.
   *  Call inside `inTurn`. A new session waits for the Director's turn to end; the same one runs the new model from its
   *  next turn. `picked`: the user chose it, so an idle old model sums the chat up first (ADR 20261216-234100). A failover
   *  never does: the old model is at its limit. */
  async function syncThreadAgent(
    live: Awaited<ReturnType<typeof director>>,
    target: Config["agent"],
    targetRole: string,
    { resume = false, picked = false }: { resume?: boolean; picked?: boolean } = {},
  ): Promise<{ deferred: boolean; statePatch: Partial<State>; resent?: boolean }> {
    const wait = { deferred: true, statePatch: { pendingAgentSync: true } };
    const noChange = { deferred: false, statePatch: state.pendingAgentSync ? { pendingAgentSync: false } : {} };
    if (live === null) return noChange;
    const providerChanged = live.providerId !== target.providerId;
    const current = await room.sdk.threads.defaultExecutionOptions({ threadId: live.id }).catch(() => null);
    const modelChanged = providerChanged || current?.model !== target.model;
    const effortChanged = providerChanged || current?.reasoningLevel !== target.reasoningLevel;
    if (!modelChanged && !effortChanged) return noChange;
    const newSession = modelChanged && !sameSession(live, target);
    if (newSession && live.status !== "idle" && live.status !== "error") return wait;
    if (modelChanged && picked) {
      const handover = await owedSummary(live, current?.model, target);
      if (handover) return { deferred: true, statePatch: { pendingAgentSync: true, handover } };
    }
    // Refresh the account meter before a harness switch so the new session's instructions match.
    if (providerChanged) await learned();
    const update = providerChanged || (resume && live.executionTarget === "cloud")
      ? { threadId: live.id, providerId: target.providerId, model: target.model, reasoningLevel: target.reasoningLevel, ...(resume ? { resend: true } : {}) }
      : {
          threadId: live.id,
          ...(modelChanged ? { model: target.model } : {}),
          ...(effortChanged ? { reasoningLevel: target.reasoningLevel } : {}),
        };
    let resent = false;
    try {
      resent = Boolean((await room.sdk.threads.update(update))?.resend);
    } catch (error) {
      if (modelChanged && /wait until|thread_busy/i.test(message(error))) return wait;
      throw error;
    }
    // Another pick before the new model's first turn starts from the same summary or messages.
    const kept = newSession ? null : handoverOf(live);
    const handover: State["handover"] = picked
      ? (kept ?? { step: newSession ? "recent" : "full", at: Date.now(), percent: 0, left: null })
      : null;
    // A new session's first turn reads `room.agents.contributeInstructions` with the current role and knows no lessons,
    // so reset role tracking, what was sent, and auto-compact's checked turn marker.
    const statePatch: Partial<State> = {
      pendingAgentSync: false,
      ...(modelChanged ? { handover } : {}),
      ...(newSession
        ? {
            role: targetRole,
            spawnRole: targetRole,
            synced: null,
            compact: {
              threadId: live.id,
              attentionAt: live.latestAttentionAt,
              pending: false,
              wasRead: false,
              failures: 0,
              failedAttentionAt: null,
            },
          }
        : {}),
    };
    return { deferred: false, statePatch, resent };
  }

  /** Pull model, effort, or harness changes made in the Director chat composer back into plugin config. Call inside `inTurn`. */
  async function adoptThreadAgent(live: Awaited<ReturnType<typeof director>>): Promise<void> {
    if (live === null || syncingAgent > 0 || state.pendingAgentSync) return;
    if (live.executionTarget === "cloud" && state.fallbackThreadId && Date.now() < cloudFailedUntil) return;
    const opts = await room.sdk.threads.defaultExecutionOptions({ threadId: live.id }).catch(() => null);
    if (!opts?.model) return;
    if (switchingFrom && agentKey(switchingFrom) === agentKey({ providerId: live.providerId, model: opts.model })) return;
    switchingFrom = null;
    const active = effectiveAgent();
    const parsedLevel = reasoningLevelSchema.safeParse(opts.reasoningLevel);
    const reasoningLevel = parsedLevel.success ? parsedLevel.data : active.reasoningLevel;
    // If the live thread matches our active failover target, never overwrite the user's primary `config.agent`.
    if (live.providerId === active.providerId && opts.model === active.model && reasoningLevel === active.reasoningLevel) return;
    const providerChanged = live.providerId !== config.agent.providerId;
    if (!providerChanged && opts.model === config.agent.model && reasoningLevel === config.agent.reasoningLevel) {
      if (state.activeAgent !== null) await setState({ activeAgent: null });
      return;
    }
    if (syncingAgent > 0 || state.pendingAgentSync || directorId() !== live.id) return;
    const nextAgent: Config["agent"] = {
      providerId: live.providerId,
      model: opts.model,
      reasoningLevel,
      ...(providerChanged || config.agent.serviceTier === undefined ? {} : { serviceTier: config.agent.serviceTier }),
    };
    const newSession = providerChanged || (opts.model !== config.agent.model && !sameSession(live, nextAgent));
    needsAgent = false;
    trackChange(config, { ...config, agent: nextAgent });
    config = { ...config, agent: nextAgent };
    await saveConfig();
    await kv.set("agentSet", true);
    const clearActive = { ...(state.activeAgent !== null ? { activeAgent: null } : {}), ...(state.handover !== null ? { handover: null } : {}) };
    if (newSession) {
      await setState({
        ...clearActive,
        role: config.role,
        spawnRole: config.role,
        synced: null,
        compact: {
          threadId: live.id,
          attentionAt: live.latestAttentionAt,
          pending: false,
          wasRead: false,
          failures: 0,
          failedAttentionAt: null,
        },
      });
    } else {
      await setState(clearActive);
    }
    void pushToCloud({
      config: cloudConfig(),
      configUpdatedAt,
      pingEnabled: config.ping,
      nextPingAt: state.nextAt,
      ...(newSession || state.activeAgent !== null
        ? { state: { ...(newSession ? { synced: null } : {}), activeAgent: null } }
        : {}),
    });
  }

  /** Flush a queued agent switch onto `live`, returning the refreshed thread. Call inside `inTurn`. */
  async function flushPendingAgentSync<T extends Awaited<ReturnType<typeof director>>>(live: T): Promise<{ live: T; deferred: boolean }> {
    const target = effectiveAgent();
    if (live === null || (!state.pendingAgentSync && live.providerId === target.providerId)) return { live, deferred: false };
    if (state.handover?.step === "summarize" && !compactingOn(live)) {
      // The old model starts on its summary, and the new one is set right behind it, so whatever the user sends
      // meanwhile waits for the new one. When it can't start, the new model gets the full chat.
      const { handover } = state;
      const started = live.status === "idle" && sameSession(live, target) && (await startCompact(live));
      if (!started) await setState({ handover: { ...handover, step: "full", at: Date.now() } });
    }
    const { deferred, statePatch } = await syncThreadAgent(live, target, config.role, { picked: true }).catch(async (error) => {
      // Already saved in the settings, so it stays queued for the next turn or ping, and the settings say why.
      await setState({ handover: null, last: { at: Date.now(), text: `Couldn't switch to ${target.model}: ${message(error)}` } });
      throw error;
    });
    if (Object.keys(statePatch).length > 0) await setState(statePatch);
    if (statePatch.synced === null) void pushToCloud({ state: { synced: null } });
    if (statePatch.handover?.step === "summarize" && deferred) return flushPendingAgentSync(live);
    return { live: (deferred ? live : ((await director().catch(() => null)) ?? live)) as T, deferred };
  }

  /** After a Cloud spawn/send failure, stay on Local fallback for 10 minutes so we don't thrash on every message. */
  const CLOUD_FALLBACK_COOLDOWN_MS = 10 * 60_000;
  let cloudFailedUntil = 0;
  /** A failed migration waits a day: pings are 30 minutes apart by default, so the 10-minute cooldown alone retried on every one. */
  const MIGRATE_RETRY_MS = 24 * 60 * 60_000;
  class ScanSyncError extends Error {}
  type MessagePayload = string | ((targetThreadId: string, hadError: boolean, target: "local" | "cloud") => string);
  const resolvePayload = (payload: MessagePayload, targetThreadId: string, hadError: boolean, target: "local" | "cloud" = "local") =>
    typeof payload === "function" ? payload(targetThreadId, hadError, target) : payload;
  /** The last text (or builder) sent to the Cloud Director. If that turn fails before the agent starts, Local gets it. */
  let cloudSent: { threadId: string; text: MessagePayload; at: number } | null = null;
  const cloudAvailable = (status: CloudStatusLike | null) => {
    if (config.environment === "local" || (config.environment === "auto" && Date.now() < cloudFailedUntil)) return false;
    const providerId = effectiveAgent().providerId;
    const owner = status?.account?.id ?? null;
    const cached = owner !== null && cloudClaudeAuth?.account === owner ? cloudClaudeAuth : null;
    const authOk = providerId !== "claude-code" || (cached?.ok ?? true);
    return canRunDirectorInCloud(status, providerId, authOk);
  };

  /** Sync settings and adopt an existing Cloud Director from another Mac (David, 2026-12-01).
   *  Never archives a working Local Director early: `say()` spawns the new Cloud Director and keeps the Local
   *  thread alive as fallback until the Cloud Director completes its first turn. Call inside `inTurn`. */
  async function migrateLocalToCloud(): Promise<void> {
    const status = await cloudStatus();
    // Read remote account settings even when Cloud Claude is disconnected, so a remote `ping: false` or agent change still applies.
    if (!canRunDirectorInCloud(status, effectiveAgent().providerId)) return;
    const owner = status!.account!.id;
    const live = await director();
    const needsSync = !cloudSchemaReady || cloudMigratedAccount !== owner || (config.environment === "auto" && live !== null && live.executionTarget !== "cloud");
    if (!needsSync) return;

    const remote = await syncAccount();
    // Offline or pre-migration website (no `threadId` field yet): stay Local silently and try again later.
    if (remote === null || remote.threadId === undefined) return;

    // If another computer already created a Cloud Director thread, `applyRemoteSnapshot` adopted it if synced.
    // Never spawn a second Cloud Director while the website already names one.
    if (remote.threadId) {
      if (state.threadId === remote.threadId) {
        cloudMigratedAccount = owner;
        await kv.set("cloudMigratedAccount", owner);
      }
      return;
    }

    if (config.environment === "local") {
      cloudMigratedAccount = owner;
      return;
    }
    // Wait until a real agent is resolved and Cloud execution is allowed before uploading local config to Postgres.
    if (needsAgent || !cloudAvailable(status)) return;

    // Upload saved local settings without overwriting newer settings from another computer.
    const synced = await pushToCloud({
      onlyIfEmpty: true,
      config: cloudConfig(),
      configUpdatedAt: configUpdatedAt || Date.now(),
      pingEnabled: config.ping,
      nextPingAt: state.nextAt,
    });
    if (synced === null) return;
    if (live === null || live.executionTarget === "cloud") {
      cloudMigratedAccount = owner;
      await kv.set("cloudMigratedAccount", owner);
    }
  }

  /** Spawn a fresh Director thread on `target` (`"cloud"` or `"local"`). Call inside `inTurn`. */
  async function spawnDirector(
    target: "cloud" | "local",
    payload: MessagePayload,
    options: { fallback?: boolean; migratingFrom?: string | null } = {},
  ) {
    requireTarget(target);
    const { role } = config;
    const fallback = options.fallback === true;
    const migratingFrom = options.migratingFrom ?? null;
    const keepLocal = target === "cloud" && !migratingFrom
      ? state.fallbackThreadId ?? (config.environment === "cloud" ? state.threadId : null) : null;
    const text = resolvePayload(payload, "", false, target);
    const sentAt = Date.now();
    const spawned = await room.sdk.threads.spawn({
      projectId: PERSONAL_PROJECT_ID,
      executionTarget: target,
      environment: { type: "project-default" },
      ...effectiveAgent(),
      // It reads and messages threads with room-cli; a permission prompt would stop every ping.
      permissionMode: "full",
      // Hidden from the thread lists: the sidebar row is its only door.
      visibility: "hidden",
      title: "Director",
      pluginMetadata: { role: "director" },
      prompt: text,
    });
    track.event("thread", { target, fallback });
    if (target === "cloud") cloudSent = { threadId: spawned.id, text: payload, at: sentAt };
    await setState({
      ...(fallback
        ? { fallbackThreadId: spawned.id }
        : {
            threadId: spawned.id,
            fallbackThreadId: keepLocal ?? migratingFrom,
            migratingFromThreadId: migratingFrom,
          }),
      role,
      spawnRole: role,
      subject: null,
      synced: null,
      pendingAgentSync: false,
      handover: null,
      compact: { threadId: spawned.id, attentionAt: spawned.latestAttentionAt, pending: false, wasRead: false, failures: 0, failedAttentionAt: null },
    });
    if (target === "cloud") {
      if (signedIn) {
        cloudMigratedAccount = signedIn;
        await kv.set("cloudMigratedAccount", signedIn);
      }
      const pushed = await pushToCloud({
        threadId: spawned.id,
        expectedThreadId: null,
        config: cloudConfig(),
        configUpdatedAt: configUpdatedAt || Date.now(),
        pingEnabled: config.ping,
        nextPingAt: state.nextAt,
        state: { role, spawnRole: role, subject: null, synced: null },
      });
      // Another Mac won the CAS race and already created the account's Cloud Director: drop our duplicate and adopt the winner.
      if (pushed?.threadIdConflict && pushed.threadId && pushed.threadId !== spawned.id) {
        await room.sdk.threads.archive({ threadId: spawned.id }).catch(() => {});
        const winner = await room.sdk.threads.get({ threadId: pushed.threadId }).catch(() => null);
        if (winner !== null && winner.archivedAt === null && winner.deletedAt === null) {
          await setState({ threadId: winner.id, fallbackThreadId: keepLocal, migratingFromThreadId: null });
          if (migratingFrom) await room.sdk.threads.archive({ threadId: migratingFrom }).catch(() => {});
          return winner;
        }
        await setState({ threadId: keepLocal ?? migratingFrom, fallbackThreadId: null, migratingFromThreadId: null });
      }
    }
    return spawned;
  }

  /** Silently send via a Local fallback thread when Cloud is temporarily unavailable (David, 2026-12-01). */
  async function sendLocalFallback(payload: MessagePayload, skip?: (thread: DirectorThread) => boolean): Promise<string | null> {
    const { role } = config;
    const { providerId, model, reasoningLevel, serviceTier } = effectiveAgent();
    const fallbackId = state.fallbackThreadId;
    const existing = fallbackId
      ? await room.sdk.threads.get({ threadId: fallbackId }).catch(() => null)
      : null;
    if (existing !== null && existing.archivedAt === null && existing.deletedAt === null && existing.executionTarget !== "cloud") {
      requireTarget("local");
      if (skip?.(existing)) return null;
      if (existing.providerId !== providerId) {
        await room.sdk.threads.update({ threadId: existing.id, providerId, model, reasoningLevel });
      }
      const text = resolvePayload(payload, existing.id, existing.status === "error");
      requireTarget("local");
      const input = state.role === role ? text : roleChange(role) + text;
      await markSent(input);
      await room.sdk.threads.send({ threadId: existing.id, mode: "auto", model, reasoningLevel, serviceTier, input: [{ type: "text", text: input, mentions: [] }] });
      if (state.role !== role) await setState({ role });
      else room.realtime.publish(CHANGED, { at: Date.now() });
      return existing.id;
    }
    const spawned = await spawnDirector("local", payload, { fallback: true });
    return spawned.id;
  }

  /** Pick the agent if there is none yet, or say why that failed. */
  async function requireAgent(): Promise<void> {
    await ensureAgent(true);
    if (needsAgent) throw new Error(agentsUnanswered ? "Couldn't check your agents. Try again, or pick a model in Director settings." : creditOffer ? "Choose Uncensored in Director settings to use Cloud Credits." : "Sign in to an agent harness first (Settings → Agents).");
  }

  /** Send to the Director's thread, starting it first if there is none. Defaults to Cloud with silent Local
   *  fallback whenever Cloud is unavailable (ADRs 20261130-213144, 20261201-155723). Call inside `inTurn`. */
  async function say(payload: MessagePayload): Promise<string>;
  async function say(payload: MessagePayload, skip: (thread: DirectorThread) => boolean): Promise<string | null>;
  async function say(payload: MessagePayload, skip?: (thread: DirectorThread) => boolean): Promise<string | null> {
    await requireAgent();
    await migrateLocalToCloud();
    const status = await cloudStatus();
    let live = await director();
    // A missing desktop copy can mean sync lag or a deleted chat. Only replace a confirmed deletion.
    const missing = remoteSnapshot?.threadId;
    if (missing && live?.executionTarget !== "cloud" && cloudAvailable(status)) {
      const remote = await pushToCloud({ recoverThreadId: missing });
      if (remote?.threadId === null && state.threadId === missing) await setState({ threadId: null });
      live = await director();
    }
    const { role } = config;
    const cloudOk = cloudAvailable(status) && cloudSchemaReady;
    if (config.environment === "cloud" && !cloudOk) throw new Error(CLOUD_UNAVAILABLE);
    if (live !== null) {
      // Safe auto-migration: spawn a Cloud Director and keep the working Local Director alive until Cloud succeeds.
      if (live.executionTarget !== "cloud" && cloudOk && remoteSnapshot?.threadId === null && Date.now() >= state.migrateRetryAt) {
        await learned();
        try {
          return (await spawnDirector("cloud", payload, { fallback: false, migratingFrom: live.id })).id;
        } catch (error) {
          if (error instanceof ScanSyncError) throw error;
          cloudFailedUntil = Date.now() + CLOUD_FALLBACK_COOLDOWN_MS;
          room.log.info(`Cloud Director migration spawn failed, staying Local: ${message(error)}`);
        }
      }
      if (live.executionTarget === "cloud" && !cloudOk) {
        return sendLocalFallback(payload, skip);
      }
      if (skip?.(live)) return null;
      const active = effectiveAgent();
      if (state.pendingAgentSync || live.providerId !== active.providerId) {
        const synced = await flushPendingAgentSync(live);
        if (synced.deferred) throw new Error("The Director is still working. Wait for its current turn to finish.");
        live = synced.live;
      }
      const { model, reasoningLevel, serviceTier } = active;
      requireTarget(live.executionTarget);
      const text = resolvePayload(payload, live.id, live.status === "error", live.executionTarget ?? "local");
      const input = (state.handover?.step === "recent" ? NEW_SESSION : "") + (state.role === role ? text : roleChange(role) + text);
      try {
        const at = Date.now();
        // The website counts Cloud answers by its own marker, so only a Local chat's text is marked here, before it goes.
        if (live.executionTarget !== "cloud") await markSent(input);
        await room.sdk.threads.send({ threadId: live.id, mode: "auto", model, reasoningLevel, serviceTier, input: [{ type: "text", text: input, mentions: [] }] });
        if (live.executionTarget === "cloud") cloudSent = { threadId: live.id, text: payload, at };
        if (state.role !== role) await setState({ role });
        else room.realtime.publish(CHANGED, { at: Date.now() });
        return live.id;
      } catch (error) {
        if (live.executionTarget === "cloud" && config.environment === "auto") {
          cloudFailedUntil = Date.now() + CLOUD_FALLBACK_COOLDOWN_MS;
          room.log.info(`Cloud Director send failed, falling back to Local: ${message(error)}`);
          return sendLocalFallback(payload, skip);
        }
        throw error;
      }
    }
    if (config.environment === "auto" && state.threadId !== null) {
      await room.sdk.threads.archive({ threadId: state.threadId }).catch(() => {});
      await setState({ threadId: null });
    }
    // Its instructions are fixed at start, so they need this account's meter.
    await learned();
    if (config.environment === "local") {
      return (await spawnDirector("local", payload, { fallback: state.threadId !== null })).id;
    }
    // Another Mac already owns the Cloud Director, just waiting for cloud-sync to adopt it here: never spawn a second.
    if (remoteSnapshot?.threadId) {
      if (config.environment === "cloud") throw new Error("The Cloud Director is still syncing. Try again shortly.");
      return sendLocalFallback(payload, skip);
    }
    if (cloudOk) {
      try {
        return (await spawnDirector("cloud", payload)).id;
      } catch (error) {
        if (config.environment === "cloud" || error instanceof ScanSyncError) throw error;
        cloudFailedUntil = Date.now() + CLOUD_FALLBACK_COOLDOWN_MS;
        room.log.info(`Cloud Director spawn failed, falling back to Local: ${message(error)}`);
      }
    }
    return (await spawnDirector("local", payload, { fallback: false })).id;
  }

  /** Harnesses known not to support manual compaction (from executionOptions or a 409). */
  const unsupportedCompact = new Set<string>();
  const MAX_COMPACT_FAILURES = 2;

  /** Compact the idle thread. Its end comes back as an idle or failed event. False when it couldn't start. */
  async function startCompact(live: DirectorThread, { failures = 0, failedAttentionAt = null }: { failures?: number; failedAttentionAt?: number | null } = {}): Promise<boolean> {
    const compact = { threadId: live.id, attentionAt: live.latestAttentionAt, failures, failedAttentionAt };
    const wasRead = (live.lastReadAt ?? 0) >= live.latestAttentionAt;
    const [last] = await room.sdk.threads.events.list({ threadId: live.id, order: "desc", limit: "1" }).catch(() => []);
    await setState({ compact: { ...compact, pending: true, wasRead, startedAt: Date.now(), seq: last?.seq } });
    try {
      await room.sdk.threads.compact({ threadId: live.id });
      track.count("compact");
      return true;
    } catch (error) {
      const reason = message(error);
      if (/does not support manual context compaction/i.test(reason)) unsupportedCompact.add(live.providerId);
      room.log.warn(`Director compact skipped: ${reason}`);
      await setState({ compact: { ...compact, pending: false, wasRead: false } });
      return false;
    }
  }
  /** The event that shows the chat was summed up after `seq`. A refused compaction can end like a finished one, without it. */
  async function compactedSince(threadId: string, seq = 0) {
    const after = { threadId, afterSeq: String(seq), limit: "1" };
    const found = await Promise.all([
      room.sdk.threads.events.list({ ...after, types: ["thread/compacted"] }),
      // Codex may report only the finished item.
      room.sdk.threads.events.list({ ...after, types: ["item/completed"], experimental_itemKinds: ["contextCompaction"] }),
    ]).catch(() => []);
    return found.flat()[0];
  }
  /** Our own compaction just finished (or did not advance the turn): record its turn and never loop. */
  async function settleCompact(live: DirectorThread, prev: NonNullable<State["compact"]>): Promise<void> {
    const summary = await compactedSince(live.id, prev.seq);
    // A message sent meanwhile starts right behind it. Without a summary, a busy thread is still compacting.
    if (live.status !== "idle" && !summary) return;
    const compacted = summary !== undefined || live.latestAttentionAt > prev.attentionAt;
    const editedRole = state.spawnRole !== null && config.role !== state.spawnRole;
    const ran = summary !== undefined &&
      (await room.sdk.threads.events.list({ threadId: live.id, types: ["client/turn/requested"], afterSeq: String(summary.seq), limit: "1" }).catch(() => [])).length > 0;
    if (compacted && prev.wasRead && !ran) {
      await room.sdk.threads.markRead({ threadId: live.id }).catch(() => {});
    }
    let handover = handoverOf(live);
    if (ran) handover = null;
    else if (handover?.step === "summarize") {
      const { usage } = summary ? await room.sdk.threads.context({ threadId: live.id }).catch(() => ({ usage: null })) : { usage: null };
      handover = { ...handover, step: summary ? "summary" : "full", at: Date.now(), left: contextPercent(usage) };
    }
    await setState({
      handover,
      ...(compacted && editedRole ? { role: null } : {}),
      ...(compacted ? { synced: null } : {}),
      compact: {
        threadId: live.id,
        attentionAt: live.latestAttentionAt,
        pending: false,
        wasRead: false,
        failures: compacted ? 0 : prev.failures,
        failedAttentionAt: compacted ? null : prev.failedAttentionAt,
      },
    });
    if (compacted) void pushToCloud({ state: { synced: null } });
  }

  /** Automatically compact the Director's thread when idle and at or above `config.autoCompactPercent`.
   *  Call inside `inTurn`. Returns the usage percent that triggered compaction, or null when skipped. */
  async function maybeAutoCompact(
    live: Awaited<ReturnType<typeof director>>,
    options: { force?: boolean } = {},
  ): Promise<number | null> {
    if (live === null || live.status !== "idle") return null;
    const prev = state.compact?.threadId === live.id ? state.compact : null;
    if (prev?.pending) {
      await settleCompact(live, prev);
      return null;
    }
    if (!config.autoCompact || unsupportedCompact.has(live.providerId)) return null;
    if (!options.force && (prev?.failures ?? 0) >= MAX_COMPACT_FAILURES) return null;
    // Skip when `latestAttentionAt` has not moved (covers Stop -> idle and already-checked turns).
    if (!options.force && prev !== null && prev.attentionAt === live.latestAttentionAt) return null;
    const { usage } = await room.sdk.threads.context({ threadId: live.id }).catch(() => ({ usage: null }));
    const percent = contextPercent(usage);
    const failures = options.force ? 0 : (prev?.failures ?? 0);
    const failedAttentionAt = options.force ? null : (prev?.failedAttentionAt ?? null);
    if (percent === null || percent < config.autoCompactPercent) {
      if (prev === null || prev.attentionAt !== live.latestAttentionAt) {
        await setState({
          compact: { threadId: live.id, attentionAt: live.latestAttentionAt, pending: false, wasRead: false, failures, failedAttentionAt },
        });
      }
      return null;
    }
    if (!(await startCompact(live, { failures, failedAttentionAt }))) return null;
    room.log.info(`Director auto-compacted at ${percent}% (threshold ${config.autoCompactPercent}%)`);
    return percent;
  }

  /** It proposed something and waits for the user's answer, for a day at most. A new Director thread never saw the
   *  proposal, and a failed turn may never have shown it, so neither waits — unless the error came from our own compaction. */
  const waiting = (known: Learned | null, live: { id: string; status: string; latestAttentionAt: number } | null) => {
    if (isAutonomous(config, known) || live === null || state.subject?.open !== true || Date.now() - state.subject.at > ANSWER_WAIT_MS) return false;
    if (live.status !== "error") return true;
    return state.compact?.threadId === live.id && state.compact.failedAttentionAt === live.latestAttentionAt;
  };

  /** Every project, the Personal one included. */
  const projects = () => room.sdk.projects.list({ includePersonal: true });

  /** Pick an authenticated harness with a strong model once, unless already set or a Director thread exists. */
  const PROBE_COOLDOWN_MS = 10_000;
  /** For one agent's login and model list. Longer than the 30 s the app itself gives a login check. */
  const PROBE_MAX_MS = 45_000;
  let lastProbeAt = 0;
  /** An agent gave no answer in the last check, so "sign in" would be a guess. */
  let agentsUnanswered = false;
  let pickingAgent: Promise<void> | null = null;
  let creditOffer: { name: string; agent: AgentSpec } | undefined;
  function ensureAgent(force = false): Promise<void> {
    if (!needsAgent || state.threadId !== null) return Promise.resolve();
    if (pickingAgent !== null) return pickingAgent;
    if (!force && Date.now() - lastProbeAt < PROBE_COOLDOWN_MS) return Promise.resolve();
    pickingAgent = (async () => {
      const sys = await room.sdk.system.config({ signal: AbortSignal.timeout(10_000) }).catch(() => null);
      const hidden = new Set(sys?.generalSettings.hiddenProviderIds ?? []);
      const signal = AbortSignal.timeout(PROBE_MAX_MS);
      const catalogs = new Map<string, readonly Listed[]>();
      let unanswered = false;
      // Each agent is asked on its own. Asked together, one slow agent on a slow PC hid all the others.
      const check = async (providerId: string) => {
        const states = await room.sdk.system.providerStates({ providerId, signal }).catch(() => null);
        const status = states === null ? "unknown" : states.providers.find((p) => p.providerId === providerId)?.status;
        if (status === "unknown") unanswered = true;
        if (status !== "ready") return;
        const res = await room.sdk.system.executionOptions({ providerId, signal }).catch(() => null);
        if (res?.modelLoadError?.code === "auth_required" || res?.modelLoadError?.code === "missing_executable") return;
        if (res?.models.length) catalogs.set(providerId, res.models);
        else unanswered = true;
      };
      // Three at a time, like the app's own checks (#3830). Claude Code, Codex and Antigravity come first in the list.
      const queue = AUTO_PICK.filter((id) => !hidden.has(id));
      const lane = async () => {
        for (let id = queue.shift(); id !== undefined && needsAgent && !signal.aborted; id = queue.shift()) await check(id);
      };
      const checks = Promise.all([lane(), lane(), lane()]);
      // After 10 s, a ready Claude Code, Codex or Antigravity beats waiting for a stuck agent.
      await Promise.race([checks, new Promise((done) => setTimeout(done, 10_000))]);
      if (!pickDefaultAgent(HOMES, catalogs)) await checks;
      agentsUnanswered = unanswered;
      creditOffer = undefined;
      let picked = pickDefaultAgent(AUTO_PICK, catalogs);
      if (picked?.providerId === "uncensored") {
        // Pi can report ready before sign-in. Never enroll a Director in paid inference on that signal.
        const selected = picked;
        const available = await uncensoredModels([selected]);
        if (available?.has(selected.model)) {
          const item = catalogs.get("uncensored")?.find((m) => m.model === selected.model);
          creditOffer = { name: item?.displayName ?? selected.model, agent: selected };
        }
        picked = pickDefaultAgent(AUTO_PICK.filter((id) => id !== "uncensored"), catalogs);
      }
      if (!picked || !needsAgent || state.threadId !== null) return;
      needsAgent = false;
      cloudClaudeAuth = null;
      config = { ...config, agent: picked };
      await saveConfig();
      await kv.set("agentSet", true);
    })()
      .catch(() => {})
      .finally(() => {
        lastProbeAt = Date.now();
        pickingAgent = null;
        room.realtime.publish(CHANGED, { at: Date.now() });
      });
    return pickingAgent;
  }
  if (needsAgent) void ensureAgent(true);

  /** Each harness's model list, read in the background; the app is told when one arrives. */
  const lists = new Map<string, { at: number; models: readonly Listed[] }>();
  const listing = new Set<string>();
  function modelList(providerId: string): readonly Listed[] | undefined {
    const known = lists.get(providerId);
    if ((known === undefined || Date.now() - known.at > MODELS_MS) && !listing.has(providerId)) {
      listing.add(providerId);
      room.sdk.system
        .executionOptions({ providerId, signal: AbortSignal.timeout(30_000) })
        .then(
          ({ models, providers }) => {
            const info = providers.find((provider) => provider.id === providerId);
            if (info?.capabilities.supportsManualCompaction === false) unsupportedCompact.add(providerId);
            else if (info?.capabilities.supportsManualCompaction === true) unsupportedCompact.delete(providerId);
            return models;
          },
          () => known?.models ?? [],
        )
        .then((models) => {
          lists.set(providerId, { at: Date.now(), models });
          room.realtime.publish(CHANGED, { at: Date.now() });
        })
        .finally(() => listing.delete(providerId));
    }
    return known?.models;
  }
  /** Waits for the Director's own harness, so a model is never called weak before its name is known. */
  function modelCheck() {
    const ids = [...new Set([...HOMES, config.agent.providerId])];
    const read = new Map(ids.flatMap((id) => {
      const models = modelList(id);
      return models === undefined ? [] : [[id, models] as const];
    }));
    return read.has(config.agent.providerId) ? checkModel(config.agent, read) : null;
  }

  /** Human-readable label for the Director's focus (used in pings and the first-use welcome). */
  function describeFocus(projectList: readonly { id: string; name: string }[]): string {
    const ids = config.projectIds;
    const names = ids === null ? null : projectList.filter(({ id }) => ids.includes(id)).map(({ name }) => oneLine(name)).join(", ") || "no projects";
    if (config.pinnedOnly) return names === null ? "pinned threads" : `pinned threads in ${names}`;
    return names ?? "all projects";
  }

  /** The Director explains how it works the first time on this computer, or while it is at 0 / 30 (David, 2026-11-27).
   *  Once per Director thread: `welcomed` is the thread that last explained itself. */
  let welcomed = z.string().nullable().catch(null).parse((await kv.get<unknown>("welcomed")) ?? null);
  async function welcomeText(threadId: string | null): Promise<string | null> {
    if (threadId !== null && threadId === welcomed) return null;
    const known = await learned();
    if (welcomed !== null && known?.reviewed !== 0) {
      if (threadId !== null && known !== null) await markWelcomed(threadId);
      return null;
    }
    const watching = describeFocus(config.projectIds === null ? [] : await projects());
    return welcome({ ping: config.ping, minutes: config.minutes, watching, goal: known?.goal ?? null });
  }
  async function markWelcomed(threadId: string): Promise<void> {
    welcomed = threadId;
    await kv.set("welcomed", threadId);
  }

  /** All active log reads, including startup, share the same queue as pings. */
  async function applyChecked(directorId: string, checked: Record<string, number>): Promise<void> {
    if (directorId !== state.threadId && directorId !== state.fallbackThreadId) return;
    if (currentLogMode() !== "autonomous") return;
    const previous = state.seen;
    const seen = mergeSeen(previous, checked, Date.now());
    if (seen === previous) return;
    try {
      await setState({ seen });
    } catch (error) {
      // setState publishes to memory first. A failed write must be retried on replay.
      if (state.seen === seen) state = { ...state, seen: previous };
      throw error;
    }
    void pushToCloud({ state: { seen } });
  }

  const syncLogs = (id: string, active?: boolean) =>
    syncDirectorThreadLogs(room, logStore, id, { active, defaultMode: currentLogMode() });
  const queuedSync = (id: string, active?: boolean) => inTurn(() => syncLogs(id, active));

  /** Fetch open top-level threads + live child threads and run the shared focus selector. */
  async function loadFocus(options: {
    now: number;
    seen: Readonly<Record<string, number>>;
    directorThreadId: string | null;
    blockedProviders?: ReadonlySet<string> | undefined;
    excludeIds?: ReadonlySet<string> | undefined;
    deprioritizeIds?: ReadonlySet<string> | undefined;
  }) {
    const [rows, children] = await Promise.all([
      room.sdk.threads.list({
        archived: false,
        hasParent: false,
        ...(config.pinnedOnly ? { pinned: true } : {}),
        sort: "updated",
        limit: 1000,
      }),
      room.sdk.threads.list({
        archived: false,
        hasParent: true,
        sort: "updated",
        limit: 200,
      }).catch(() => []),
    ]);
    const busyParentIds = new Set<string>();
    for (const child of children) {
      if (child.parentThreadId && LIVE_THREAD_STATUSES.has(child.status)) busyParentIds.add(child.parentThreadId);
    }
    const picked = focusThreads(rows, {
      ...options,
      minutes: config.minutes,
      pinnedOnly: config.pinnedOnly,
      projectIds: config.projectIds,
      busyParentIds,
    });
    return { rows, busyParentIds, ...picked };
  }

  let pinging = false;
  /** One ping: cheap gate checks if anything in focus stopped or changed, then wakes the Director with its
   *  focus list so the Director itself picks the one thread that matters most.
   *  Claims the ping window on the website when in Cloud mode so cron never double-pings. */
  async function ping(force = false): Promise<void> {
    if (pinging) return;
    pinging = true;
    const now = Date.now();
    const nextAt = now + config.minutes * 60_000;
    const done = async (outcome: "busy" | "waiting" | "paused" | "nothing" | "sent" | "failed", text: string, change: Partial<State> = {}, syncCloud = false, markSpentTurn = false, usageGuard?: UsageGuardMap) => {
      track.count(`ping_${outcome}`);
      room.log.info(`Director ping: ${outcome} (${modeOf()}, ${syncCloud ? "cloud" : "local"}, ${Date.now() - now} ms)`);
      const nextPingAt = outcome === "paused" ? Math.max(nextAt, change.creditRetry?.until ?? 0) : nextAt;
      await setState({ ...change, nextAt: nextPingAt, last: { at: now, text } });
      if (syncCloud) {
        await pushToCloud({
          nextPingAt,
          clearLease: true,
          ...(markSpentTurn ? { markSpentTurn: true } : {}),
          state: {
            ...(change.seen !== undefined ? { seen: change.seen } : {}),
            ...(change.subject !== undefined ? { subject: change.subject } : {}),
            ...(change.scanPending !== undefined ? { scanPending: change.scanPending } : {}),
            ...(change.synced !== undefined ? { synced: change.synced } : {}),
            ...(change.activeAgent !== undefined ? { activeAgent: change.activeAgent } : {}),
            ...(change.creditRetry !== undefined ? { creditRetry: change.creditRetry } : {}),
            ...(change.limitedAgents !== undefined ? { limitedAgents: change.limitedAgents } : {}),
            ...(usageGuard !== undefined ? { usageGuard } : {}),
            role: config.role,
            last: { at: now, text },
          },
        });
      }
    };
    try {
      await inTurn(async () => {
        if (force && pendingEnvironment) await syncEnvironment(true);
        else if (force) await syncAccount();
        if (pendingEnvironment) return;
        await migrateLocalToCloud();
        let live = await director();
        const status = await cloudStatus();
        const cloudMode = cloudSchemaReady && (remoteSnapshot?.threadId != null || live?.executionTarget === "cloud" || (live === null && cloudAvailable(status)));
        let remoteScanOpen: boolean | undefined;
        if (cloudMode) {
          const claim = await room.sdk.cloudroom
            .director({ action: "claim_ping", environment: config.environment, minutes: config.minutes, force })
            .then((res) => {
              if (!res || typeof res !== "object") return { claimed: true, nextPingAt: null as number | null, scanOpen: undefined as boolean | undefined };
              const obj = res as { claimed?: unknown; nextPingAt?: unknown; scanOpen?: unknown };
              return {
                claimed: "claimed" in obj ? Boolean(obj.claimed) : true,
                nextPingAt: typeof obj.nextPingAt === "number" ? obj.nextPingAt : null,
                scanOpen: typeof obj.scanOpen === "boolean" ? obj.scanOpen : undefined,
              };
            })
            .catch(() => ({ claimed: true, nextPingAt: null as number | null, scanOpen: undefined as boolean | undefined }));
          remoteScanOpen = claim.scanOpen;
          if (!claim.claimed && (!force || claim.nextPingAt === null)) {
            await syncAccount();
            // Back off at least 60 s so the 5 s ticker never spams claim_ping while another Mac or cron holds the lease.
            await setState({ nextAt: Math.max(state.nextAt, claim.nextPingAt ?? 0, Date.now() + FIRST_PING_MS) });
            return;
          }
        }
        if (config.environment === "cloud" && !cloudAvailable(status)) return done("paused", CLOUD_UNAVAILABLE, {}, cloudMode);
        const usingLocalFallback = live !== null && live.executionTarget === "cloud" && !cloudAvailable(status);
        /** The chat is being compacted: ping again soon, on fresh context. */
        const soon = async (text: string) => {
          const retryAt = now + FIRST_PING_MS;
          await setState({ nextAt: retryAt, last: { at: now, text } });
          if (cloudMode) await pushToCloud({ nextPingAt: retryAt, clearLease: true });
        };
        if (live !== null && !usingLocalFallback && live.status !== "idle" && live.status !== "error") {
          if (state.compact?.threadId === live.id && state.compact.pending) {
            return soon(state.handover?.step === "summarize" ? "Summarizing the chat for the new model" : "Waiting for auto-compact to finish");
          }
          return done("busy", "Skipped: the Director was still working", {}, cloudMode);
        }
        // A Cloud scan finishes on the website (`scan-propose`), leaving local `scanPending` behind until synced.
        if (live?.executionTarget === "cloud" && remoteScanOpen === false && scanOpen(state.scanPending, now)) {
          await setState({ scanPending: null });
        }
        // A scan just started: its turn may not show as working yet, and a ping now would end it before `scan-data`.
        if (!force && (remoteScanOpen === true || scanOpen(state.scanPending, now))) {
          return done("busy", "Skipped: the Director is scanning your threads", {}, cloudMode);
        }
        if (live !== null) {
          if (state.pendingAgentSync) {
            const synced = await flushPendingAgentSync(live);
            if (synced.deferred || state.compact?.pending) return soon("Switching the model first");
            live = synced.live;
          } else {
            await adoptThreadAgent(live);
          }
        }
        // Catch-up: the Director is idle above the auto-compact threshold (e.g. after a restart).
        const compactedAt = await maybeAutoCompact(live);
        if (compactedAt !== null) return soon(`Auto-compacting context (${compactedAt}%)`);
        // Until the user answers a proposal, it asks about nothing else.
        const before = directorId(), environment = config.environment, known = await learned(true), teaching = !isAutonomous(config, known ?? saved);
        // That read may have adopted another Director chat: ping again soon, so every check runs on that chat.
        if (directorId() !== before) return soon("Switched to another Director chat");
        if (config.environment !== environment) return soon("The Director environment changed");
        // Lessons are saved with the account, so Learning waits for a sign-in instead of acting alone.
        if (known === null && teaching) return done("waiting", "Sign in to Cloudroom to keep learning", {}, cloudMode);
        if (waiting(known, live)) {
          const waitText = state.subject?.threadId ? `Waiting for your answer on "${state.subject.title}"` : "Waiting for your answer";
          return done("waiting", waitText, {}, cloudMode);
        }
        // Check plan usage caps (80% on $20/unknown plans, 90% on $100+ plans; off when a 2nd account has headroom)
        // and automatically fail over down `[config.agent, ...config.fallbacks]` when limited (ADR 20261206-111342).
        const guardMode = force ? (config.fallbacks.length > 0 ? "100" : "off") : config.usageGuard;
        const { chain, limited, accounts, uncensored, guard, blocked } = await agentAvailability(now, guardMode, status, force);
        const guardSnapshot = buildUsageGuardSnapshot(accounts, config.usageGuard, now);
        // Watched threads filter by provider-wide caps only (keys without `:model`), so a Fable-only bar never hides Opus threads.
        const providerWideBlocked: UsageGuardMap = Object.fromEntries(
          Object.entries(guardSnapshot).filter(([key]) => !key.includes(":")),
        );
        let chosen: { agent: AgentSpec; index: number } | null = null;
        let switchedLabel: string | null = null;
        while (true) {
          const picked = pickAvailableAgent(chain, blocked);
          if (picked === null) break;
          const prevActive = effectiveAgent();
          const needsSwitch = !sameAgentSpec(prevActive, picked.agent);
          if (needsSwitch && live !== null && !usingLocalFallback) {
            try {
              const { deferred, statePatch } = await syncThreadAgent(live, picked.agent, config.role);
              if (deferred) return done("busy", "Skipped: the Director was still working", {}, cloudMode);
              if (Object.keys(statePatch).length > 0) await setState(statePatch);
              live = (await director().catch(() => null)) ?? live;
            } catch (error) {
              room.log.warn(`Director failover to ${picked.agent.providerId}/${picked.agent.model} failed: ${message(error)}`);
              limited[agentKey(picked.agent)] = now + SWITCH_FAILURE_COOLDOWN_MS;
              continue;
            }
          }
          chosen = picked;
          if (needsSwitch) {
            switchedLabel = picked.index === 0 ? `Back on ${picked.agent.model}` : `Failover → ${picked.agent.model}`;
            track.event("failover", { when: "ping", position: picked.index, provider: picked.agent.providerId, model: picked.agent.model });
            await setState({
              activeAgent: picked.index === 0 ? null : picked.agent,
              limitedAgents: limited,
            });
          } else if (Object.keys(limited).length !== Object.keys(state.limitedAgents).length) {
            await setState({ limitedAgents: limited });
          }
          break;
        }
        if (chosen === null) {
          const primaryGuard = guard(config.agent);
          let pauseText = primaryGuard && chain.length === 1 ? formatGuardPause(config.agent.providerId, primaryGuard) : "Paused · No Director agent is available";
          if (uncensored && !uncensored.size) pauseText = outOfCredits(status) ? "Paused · Out of Cloud Credits" : "Paused · Check Uncensored access in the model picker";
          let creditRetry = state.creditRetry;
          if (uncensored && outOfCredits(status) && (creditRetry?.until ?? 0) <= now) creditRetry = nextCreditRetry(creditRetry, now, config.minutes);
          if (uncensored && creditRetry && creditRetry.until > now) pauseText = "Paused · Out of Cloud Credits";
          return done("paused", pauseText, { limitedAgents: limited, ...(uncensored && creditRetry ? { creditRetry } : {}) }, cloudMode, false, guardSnapshot);
        }

        if (live !== null) {
          await syncLogs(live.id, false);
        }
        const seen = pruneSeen(state.seen, now);
        const blockedProviders =
          !force && Object.keys(providerWideBlocked).length > 0 ? new Set(Object.keys(providerWideBlocked)) : undefined;
        const willFreshSweep =
          state.synced === null ||
          live === null ||
          state.synced.threadId !== live.id ||
          state.synced.pingsSinceSweep >= LIGHT_PINGS_PER_SWEEP;
        const deprioritizeIds =
          willFreshSweep && state.synced ? sweepIds(state.synced.sweepThreads) : undefined;
        const { rows, busyParentIds, all, unseen } = await loadFocus({
          now,
          seen,
          directorThreadId: live?.id ?? null,
          blockedProviders,
          deprioritizeIds,
        });
        // A manual ping can recover previously listed threads without clearing anyone's decisions.
        const rescan = force && (!teaching || unseen.length === 0);
        const candidates = rescan ? all : unseen;
        if (candidates.length === 0) {
          let emptyText = "Nothing new";
          if (blockedProviders) {
            const skipped = focusThreads(rows, {
              now,
              minutes: config.minutes,
              seen,
              pinnedOnly: config.pinnedOnly,
              projectIds: config.projectIds,
              directorThreadId: live?.id ?? null,
              busyParentIds,
            }).unseen.find((row) => row.providerId && providerWideBlocked[row.providerId]);
            const entry = skipped?.providerId ? providerWideBlocked[skipped.providerId] : undefined;
            if (skipped?.providerId && entry) {
              emptyText = formatGuardPause(skipped.providerId, entry, "Skipped");
            }
          }
          return done("nothing", emptyText, { seen, activeAgent: state.activeAgent, limitedAgents: limited }, cloudMode, false, guardSnapshot);
        }
        // Check the Local queue alongside the focus data. A failed row or a scheduled message can stay there indefinitely.
        const localId = live && live.executionTarget !== "cloud"
          ? (live.queuedMessageCount > 0 ? live.id : null)
          : (config.environment === "auto" ? state.fallbackThreadId : null);
        const [projectList, queued] = await Promise.all([
          projects(),
          !force && localId ? room.sdk.threads.queuedMessages.list({ threadId: localId }).catch(() => null) : null,
        ]);
        const projectById = new Map(projectList.map(({ id, name }) => [id, name]));
        const focusLabel = describeFocus(projectList);
        const targets = candidates.map((row) => ({
          row,
          project: projectById.get(row.projectId) ?? NO_PROJECT,
        }));
        const mode: "learning" | "auto" | "off" = known === null ? "off" : teaching ? "learning" : "auto";
        const pingCandidates = targets.map(({ row, project }) => ({
          id: row.id,
          title: titleOf(row),
          project,
          target: (row.executionTarget === "cloud" ? "Cloud" : "Local") as "Cloud" | "Local",
          pinned: row.pinnedAt != null,
          failed: row.status === "error",
          stoppedAt: row.latestAttentionAt,
        }));
        let target = live;
        let welcomeThreadId = target?.id ?? null;
        const willFallback = () =>
          config.environment === "auto" &&
          (target !== null ? target.executionTarget === "cloud" && !(cloudAvailable(status) && cloudSchemaReady) : Boolean(remoteSnapshot?.threadId));
        if (state.fallbackThreadId !== null && state.fallbackThreadId === welcomed && willFallback()) {
          if (target === null && remoteSnapshot?.threadId && cloudAvailable(status)) {
            const missing = remoteSnapshot.threadId;
            const remote = await pushToCloud({ recoverThreadId: missing });
            if (remote?.threadId === null && state.threadId === missing) await setState({ threadId: null });
            target = await director();
            welcomeThreadId = target?.id ?? null;
          }
          const fallbackId = state.fallbackThreadId;
          if (fallbackId !== null && fallbackId === welcomed && willFallback()) {
            const fallback = await room.sdk.threads.get({ threadId: fallbackId }).catch(() => null);
            if (fallback !== null && fallback.archivedAt === null && fallback.deletedAt === null && fallback.executionTarget !== "cloud") {
              welcomeThreadId = fallback.id;
            }
          }
        }
        const intro = await welcomeText(welcomeThreadId);
        // Turned on outside the tour (settings, CLI): its first message is still the scan, not a ping.
        const scanned = intro === null ? null : (await firstScan())?.threadId ?? null;
        if (scanned !== null) {
          await markWelcomed(scanned);
          return done("sent", "Scanning your recent threads", {}, cloudMode, false, guardSnapshot);
        }
        let built: ReturnType<typeof buildPing> | null = null;
        const welcomedBeforePing = welcomed;
        // The actual destination can be a Local fallback even when the ping started in Cloud.
        const skipQueued = (thread: DirectorThread) => {
          if (force || thread.executionTarget === "cloud") return false;
          if ((thread.dispatchingMessageCount ?? 0) > 0) return true;
          if (!thread.queuedMessageCount) return false;
          if (thread.id !== localId || queued?.length !== thread.queuedMessageCount) return true;
          return queued.some(row => {
            if (row.failureReason || row.pausedByStop) return false;
            const wait = row.waitingOn?.kind;
            // After repeated failures these waits need another turn to drain (#225).
            if (thread.status === "error" && (wait === undefined || wait === "thread-busy" || wait === "stopping")) return false;
            return row.payload.kind === "retry" || wait !== "time";
          });
        };
        const sent = await say((destId, hadError) => {
          built = buildPing({
            threadId: destId,
            now,
            mode,
            turn: (known?.reviewed ?? 0) + 1,
            goal: known?.goal ?? DEFAULT_GOAL,
            focusLabel,
            focusScope: {
              source: "desktop",
              pinnedOnly: config.pinnedOnly,
              projectIds: config.projectIds,
            },
            prompt: config.prompt,
            lessons: known?.lessons ?? [],
            candidates: pingCandidates,
            prev: hadError ? null : state.synced,
            forceDeep: rescan,
          });
          return (intro === null || destId === welcomedBeforePing ? "" : intro + WELCOME_THEN) + built.text;
        }, skipQueued);
        if (sent === null) return done("busy", "Skipped: the Director has queued work", {}, cloudMode);
        if (intro !== null && sent !== welcomedBeforePing) await markWelcomed(sent);
        const res: ReturnType<typeof buildPing> = built!;
        const singleTarget = res.listedIds.length === 1 ? targets.find((t) => t.row.id === res.listedIds[0]) ?? null : null;
        const subject = !teaching
          ? null
          : singleTarget !== null
            ? { threadId: singleTarget.row.id, title: titleOf(singleTarget.row), project: singleTarget.project, at: now, open: true }
            : { threadId: "", title: focusLabel, project: "", at: now, open: true, listed: listedOf(pingCandidates, res.listedIds) };
        const baseSummary =
          singleTarget !== null
            ? `${teaching ? "Asked you about" : "Checked"} "${titleOf(singleTarget.row)}"`
            : teaching
              ? `Woke Director to pick from ${targets.length} threads`
              : res.isDeep
                ? `Fresh sweep (${targets.length} focus threads)`
                : "Light ping (reusing recent check)";
        const summary = switchedLabel ? `${switchedLabel} · ${baseSummary}` : baseSummary;
        // Already sent: a failed read only skips the Cloud check, never fails the ping.
        const afterSend = await director().catch(() => null);
        const sentToCloud = afterSend !== null && afterSend.id === sent && afterSend.executionTarget === "cloud";
        const nextSynced = { ...res.nextSynced, threadId: sent };
        return done(
          "sent",
          summary,
          { subject, seen, ...(scanExpired(state.scanPending, now) ? { scanPending: null } : {}), synced: nextSynced, activeAgent: state.activeAgent, limitedAgents: limited },
          cloudMode || sentToCloud,
          sentToCloud,
          guardSnapshot,
        );
      });
    } catch (error) {
      room.log.warn(`Director ping failed: ${message(error)}`);
      await done("failed", `Ping failed: ${message(error)}`, {}, cloudSchemaReady);
    } finally {
      pinging = false;
    }
  }

  /** Its thread, or the Local one that stands in while Cloud is unavailable. */
  async function liveThread(checking: ReturnType<typeof cloudStatus>) {
    const [primary, status] = await Promise.all([director().catch(() => null), checking]);
    if (config.environment === "auto" && primary?.executionTarget === "cloud" && !cloudAvailable(status) && state.fallbackThreadId) {
      const fb = await room.sdk.threads.get({ threadId: state.fallbackThreadId }).catch(() => null);
      if (fb !== null && fb.archivedAt === null && fb.deletedAt === null) return fb;
    }
    return primary;
  }

  async function view(): Promise<z.infer<typeof viewSchema>> {
    if (needsAgent) void ensureAgent();
    // Display only: a failed read hides the unread dot once and replaces nothing.
    const checking = cloudStatus();
    const [live, status, all, known] = await Promise.all([liveThread(checking), checking, projects().catch(() => []), learned()]);
    const unread = live !== null && (live.status === "idle" || live.status === "error") && (live.lastReadAt ?? 0) < live.latestAttentionAt;
    if (unread && live !== null && live.latestAttentionAt > (lastLogSyncAttention.get(live.id) ?? 0)) {
      const targetId = live.id;
      const targetAttention = live.latestAttentionAt;
      lastLogSyncAttention.set(targetId, targetAttention);
      void queuedSync(targetId, false)
        .then((added) => {
          if (added > 0) room.realtime.publish(CHANGED, { at: Date.now() });
        })
        .catch(() => {
          if (lastLogSyncAttention.get(targetId) === targetAttention) lastLogSyncAttention.delete(targetId);
        });
    }
    return {
      config: known === null ? { ...config, mode: isAutonomous(config, saved) ? "autonomous" : "learning" } : config,
      environmentPending: pendingEnvironment !== null,
      threadId: live?.id ?? null,
      nextAt: state.nextAt,
      last: state.last,
      unread,
      attentionAt: live?.latestAttentionAt ?? null,
      unreadActivity: unread && live !== null ? summarizeUnreadDirectorActivity(logStore, live.id, live.lastReadAt ?? 0) : EMPTY_UNREAD_ACTIVITY,
      running: live !== null && (live.status === "starting" || live.status === "active" || live.status === "stopping"),
      projects: all.map(({ id, name }) => ({ id, name })),
      defaults: { role: DEFAULT_ROLE, prompt: DEFAULT_PING },
      learned: known,
      waiting: waiting(known, live),
      modelCheck: pickingAgent !== null ? null : modelCheck(),
      // Only the first check hides the model picker, so the user can always pick by hand after a failed one.
      resolvingAgent: pickingAgent !== null && lastProbeAt === 0,
      ...(needsAgent && creditOffer ? { creditOffer } : {}),
      switchingAgent: state.pendingAgentSync && live !== null,
      handover: live !== null ? handoverOf(live) : null,
      scans,
      modeDismissed: state.modeDismissed,
      supportsAutoCompact: !unsupportedCompact.has(effectiveAgent().providerId),
      // Only a Director that was never used: no thread, off, nothing taught. `room-cli director tour` replays it for anyone.
      tour: tour === "replay" || (tour && live === null && welcomed === null && !config.ping && !remoteSnapshot?.threadId && (known?.reviewed ?? 0) === 0),
      activeAgent: state.activeAgent,
    };
  }
  async function setTour(next: boolean | "replay"): Promise<void> {
    tour = next;
    if (next !== "replay") await kv.set("tour", next);
    room.realtime.publish(CHANGED, { at: Date.now() });
  }

  async function apply(patch: Partial<Config>, fromCli = false): Promise<void> {
    const hasAgent = patch.agent !== undefined;
    if (hasAgent) syncingAgent++;
    try {
      await inTurn(async () => {
        const syncedMode: Partial<Config> =
          patch.mode !== undefined
            ? { autonomous: patch.mode === "autonomous" }
            : patch.autonomous !== undefined
              ? { mode: patch.autonomous ? "autonomous" : "learning" }
              : {};
        const explicit = patch.environment !== undefined;
        const lastAccount = signedIn ?? saved?.account;
        const status = explicit ? await cloudStatus() : null;
        const next = configSchema.parse({ ...config, ...patch, ...syncedMode });
        const edits = [next.agent, ...next.fallbacks].filter((agent, index) =>
          agent.providerId === "uncensored" && (index === 0 ? hasAgent : !config.fallbacks.some(fb => sameAgentSpec(fb, agent))));
        if (edits.length) {
          const [{ models }, available] = await Promise.all([
            room.sdk.system.executionOptions({ providerId: "uncensored", signal: AbortSignal.timeout(15_000) }),
            uncensoredModels(edits),
          ]);
          if (!available?.size) throw new Error("Check Uncensored access and Cloud Credits in the model picker.");
          for (const agent of edits) {
            const item = models.find(m => m.model === agent.model || m.model === `uncensored/${agent.model}`);
            if (!item || !available.has(item.model)) throw new Error(`Uncensored model unavailable: ${agent.model}`);
            agent.model = item.model;
            delete agent.serviceTier;
            if (!item.supportedReasoningEfforts.some(e => e.reasoningEffort === agent.reasoningLevel)) {
              agent.reasoningLevel = item.defaultReasoningEffort;
            }
          }
        }
        const environmentChanged = config.environment !== next.environment;
        const agentCoreChanged = hasAgent && !sameAgentCore(config.agent, next.agent);
        const nextChain = agentChain(next.agent, next.fallbacks);
        const activeDropped =
          state.activeAgent !== null && !nextChain.some((entry) => sameAgentSpec(entry, state.activeAgent));
        const resetActive = agentCoreChanged || activeDropped;
        let agentStatePatch: Partial<State> = {};
        if (agentCoreChanged || activeDropped || (hasAgent && fromCli)) {
          // A CLI set that keeps harness, model and effort only re-checks the thread, so a failed lookup still saves it.
          const live = agentCoreChanged || activeDropped ? await director() : await director().catch(() => undefined);
          if (live !== undefined) agentStatePatch = (await syncThreadAgent(live, next.agent, next.role, { picked: agentCoreChanged })).statePatch;
        }
        if (resetActive) {
          agentStatePatch = { ...agentStatePatch, activeAgent: null };
        }
        if (agentCoreChanged && state.limitedAgents[agentKey(next.agent)] !== undefined) {
          const nextLimited = { ...state.limitedAgents };
          delete nextLimited[agentKey(next.agent)];
          agentStatePatch = { ...agentStatePatch, limitedAgents: nextLimited };
        }
        if (hasAgent) {
          needsAgent = false;
          cloudClaudeAuth = null;
        }
        const sooner = Date.now() + next.minutes * 60_000;
        const turnedOn = next.ping && !config.ping;
        const compactChanged = next.autoCompact !== config.autoCompact || next.autoCompactPercent !== config.autoCompactPercent;
        const tighterCompact = next.autoCompact && (!config.autoCompact || next.autoCompactPercent < config.autoCompactPercent);
        const was = modeOf();
        // Turning it on or off and switching mode are the `mode` event below, not settings.
        for (const key of Object.keys(patch) as (keyof Config)[]) {
          if (!["ping", "mode", "autonomous"].includes(key) && JSON.stringify(next[key]) !== JSON.stringify(config[key])) track.count(`set_${key}`);
        }
        if (explicit) {
          const owner = status ? status.account?.id : lastAccount;
          environmentGeneration++;
          const previous = pendingEnvironment && pendingEnvironment.owner === owner ? pendingEnvironment.previous : config.environment;
          pendingEnvironment = owner ? { owner, previous } : null;
        } else next.environment = config.environment;
        trackChange(config, next);
        config = next;
        await saveConfig();
        if (modeOf() !== was) track.event("mode", { from: was, to: modeOf(), how: fromCli ? "cli" : "app", ...recentSends(logStore) });
        if (turnedOn) resetUpskillWindow();
        if (hasAgent) await kv.set("agentSet", true);
        // Turning the timer on pings soon. A shorter interval applies now, not after the old one runs out.
        const resetFailures = compactChanged && state.compact && state.compact.failures > 0
          ? { compact: { ...state.compact, failures: 0, failedAttentionAt: null } }
          : {};
        const closeWaiting = (next.mode === "autonomous" || next.autonomous) && state.subject?.open
          ? { subject: { ...state.subject, open: false } }
          : {};
        const nextAt = turnedOn ? Date.now() + FIRST_PING_MS : Math.min(state.nextAt, sooner);
        if (environmentChanged) Object.assign(agentStatePatch, switchedChat);
        await setState({ ...resetFailures, ...closeWaiting, ...agentStatePatch, nextAt });
        if (explicit) await syncEnvironment();
        const cloudStatePatch = {
          ...(closeWaiting.subject ? { subject: closeWaiting.subject } : {}),
          ...(agentStatePatch.synced === null ? { synced: null } : {}),
          ...(agentStatePatch.activeAgent !== undefined ? { activeAgent: agentStatePatch.activeAgent } : {}),
          ...(agentStatePatch.limitedAgents !== undefined ? { limitedAgents: agentStatePatch.limitedAgents } : {}),
        };
        // Avoid uploading full config while `needsAgent` is true, so we never overwrite another computer's agent or lock the default.
        if (!needsAgent && (!explicit || Object.keys(patch).length > 1)) {
          void pushToCloud({
            config: cloudConfig(), configUpdatedAt, pingEnabled: config.ping, nextPingAt: nextAt,
            ...(Object.keys(cloudStatePatch).length > 0 ? { state: cloudStatePatch } : {}),
          });
        }
        // Starting the summary can take a Cloud wake, so the settings don't wait for it.
        if (state.pendingAgentSync && (environmentChanged || state.handover?.step === "summarize")) runInTurn(async () => flushPendingAgentSync(await director()));
        // Turning auto-compact on or lowering the threshold compacts right away if the Director is already over it.
        if (tighterCompact) runInTurn(async () => maybeAutoCompact(await director(), { force: true }));
      });
    } finally {
      if (hasAgent) syncingAgent--;
    }
  }
  // Discovery from other threads (docs/scopes/director-discovery.md). Jev only: nothing here knows what the Director
  // would say, only that one lesson clearly covers the agent's last message.
  type Offer = { key: string; rule: string; id: string };
  /** Each checked message's answer, from the moment it is asked, so one message goes to Jev once. Only real answers
   *  stay. Newest 200, emptied when the lessons change. */
  const offers = new Map<string, Promise<Offer | null>>();
  let offersFor = "";
  /** Messages already delegated, so their offer never comes back. Kept across restarts. */
  let delegated: string[] = z.array(z.string()).catch([]).parse((await kv.get<unknown>("delegated")) ?? []);
  let matchPausedUntil = 0;
  /** Quiet window after showing an offer so ignored offers never spam across threads; cleared when Delegate is clicked. */
  let offerCooldownUntil = Math.min(z.number().finite().nonnegative().catch(0).parse((await kv.get<unknown>("offerCooldownUntil")) ?? 0), Date.now() + OFFER_COOLDOWN_MS);
  let offerCooldownKey: string | null = null;
  async function discover(threadId: string, verify = false): Promise<Offer | null> {
    if (!config.discovery) return null;
    if (threadId === state.threadId || threadId === state.fallbackThreadId || threadId === state.migratingFromThreadId) return null;
    const known = await learned();
    if (known === null || known.lessons.length === 0) return null;
    const lessonsNow = JSON.stringify(known.lessons);
    if (lessonsNow !== offersFor) offers.clear();
    offersFor = lessonsNow;
    const thread = await room.sdk.threads.get({ threadId }).catch(() => null);
    // Only a stopped, top-level thread with nothing queued; never one the Director already checked since it stopped.
    if (
      thread === null || thread.status !== "idle" || thread.parentThreadId !== null || thread.visibility !== "visible" ||
      thread.archivedAt !== null || thread.deletedAt !== null || thread.queuedMessageCount > 0 ||
      (state.seen[threadId] ?? 0) >= thread.latestAttentionAt
    ) return null;
    const [last] = await room.sdk.threads.events
      .list({ threadId, types: ["item/completed"], experimental_itemKinds: ["agentMessage"], experimental_compact: true, order: "desc", limit: "1" })
      .catch(() => []);
    const item = ((last?.data ?? {}) as { item?: { text?: unknown } }).item;
    const text = typeof item?.text === "string" ? item.text.trim() : "";
    if (last === undefined || text.length < 12) return null;
    const key = `${threadId}:${last.seq}`;
    if (delegated.includes(key)) return null;
    const cooledDown = () => !verify && Date.now() < offerCooldownUntil && key !== offerCooldownKey;
    if (cooledDown()) return null;
    let asking = offers.get(key);
    if (!asking) {
      if (Date.now() < matchPausedUntil) return null;
      asking = (async () => {
        const project = (await projects().catch(() => [])).find(({ id }) => id === thread.projectId)?.name ?? "";
        // The lessons that may apply here: general ones, this project's and this thread's. Never paused ones. Newest first.
        const lessons = known.lessons
          .filter((lesson) => !lesson.disabled && (lesson.scope === "general" || lesson.target === (lesson.scope === "project" ? project : threadId)))
          .slice(-MATCH_LESSONS)
          .reverse();
        if (lessons.length === 0) return null;
        track.count("match");
        const answer = (await room.sdk.cloudroom.director({
          action: "match",
          // Local server redacts secrets and cuts to the last 1,000 chars before anything leaves this computer.
          message: text.slice(-4_000),
          lessons: lessons.map(({ id, words, meaning }) => ({ id, words, meaning })),
        })) as { match?: { id?: unknown } | null; allowed?: unknown } | null;
        // Free plan or out of Cloud Credits: not an answer, so it is not remembered. Stop asking for a while.
        if (answer?.allowed === false) {
          offers.delete(key);
          matchPausedUntil = Date.now() + MATCH_PAUSE_MS;
          return null;
        }
        const lesson = lessons.find(({ id }) => id === answer?.match?.id);
        // `rule` is only what the line shows; Delegate sends the whole lesson.
        return lesson ? { key, id: lesson.id, rule: lesson.words.replace(/\s+/g, " ").trim().slice(0, 140) } : null;
      })().catch((error) => {
        // Rate limit or a failing website: not remembered, so a later look asks again. Left alone for a minute.
        offers.delete(key);
        matchPausedUntil = Date.now() + 60_000;
        room.log.info(`Director match failed: ${message(error)}`);
        return null;
      });
      offers.set(key, asking);
      if (offers.size > 200) offers.delete(offers.keys().next().value as string);
    }
    const offer = await asking;
    if (offer === null || cooledDown()) return null;
    if (!verify && (key !== offerCooldownKey || Date.now() >= offerCooldownUntil)) {
      offerCooldownKey = key;
      offerCooldownUntil = Date.now() + OFFER_COOLDOWN_MS;
      track.count("offer");
      void kv.set("offerCooldownUntil", offerCooldownUntil).catch(() => {});
    }
    return offer;
  }
  /** One very short message to the Director. It acts right away, learning or not. Runs one at a time with pings. */
  const delegate = (threadId: string, key: string) =>
    inTurn(async () => {
      // Checked again (no second Jev call), so a thread that ran on or a lesson that is gone is never delegated.
      const offer = await discover(threadId, true);
      const lesson = (await learned())?.lessons.find(({ id }) => id === offer?.id);
      const thread = await room.sdk.threads.get({ threadId }).catch(() => null);
      if (offer?.key !== key || !lesson || thread === null) throw new Error("This thread moved on. Nothing was delegated.");
      const sent = await say(delegateText(threadId, titleOf(thread), lesson));
      delegated = [...delegated, key].slice(-200);
      await kv.set("delegated", delegated);
      // Clicking Delegate used the offer, so clear the ignored-offer cooldown.
      offerCooldownUntil = 0;
      offerCooldownKey = null;
      await kv.set("offerCooldownUntil", 0);
      // Like a ping (`say` spends its turn): the next ping does not hand the same stop over again.
      const now = Date.now(), seen = pruneSeen({ ...state.seen, [threadId]: Math.max(thread.latestAttentionAt, now) }, now);
      await setState({ seen });
      const after = await director().catch(() => null);
      if (after !== null && after.id === sent && after.executionTarget === "cloud") void pushToCloud({ markSpentTurn: true, state: { seen } });
    });

  /** David's starter pack is offered in a card while the Director has learned nothing (docs/scopes/director-lessons-pack.md). */
  const offersPack = (known: Learned | null) => known !== null && known.lessons.length === 0;
  /** Fast 1-turn scan of recent threads; must run inside `inTurn`. Returns null when fewer than 5 recent threads have the user's own messages. */
  async function startScan(firstOpen: boolean): Promise<{ threadId: string; scannedThreads: number } | null> {
    const live = await director();
    if (!firstOpen && live !== null && live.status !== "idle" && live.status !== "error") {
      throw new Error("The Director is still working. Wait for its current turn to finish.");
    }
    const known = await learned();
    const digest = await buildScanDigest(room, { projectIds: config.projectIds, excludeThreadId: live?.id ?? null });
    if (digest === null) return null;
    const pending = {
      scannedThreads: digest.scannedThreads,
      at: Date.now(),
      projects: digest.projects,
      digest: digest.text,
      firstOpen,
      goal: known?.goal ?? null,
      ...(offersPack(known) ? { pack: [...STARTER_PACK] } : {}),
    };
    scanGeneration++;
    pushingScan = true;
    await setState({ scanPending: pending });
    let synced: RemoteDirector | null;
    try {
      synced = await pushToCloud({ state: { scanPending: pending } });
    } finally {
      pushingScan = false;
      scanGeneration++;
    }
    const at = pending.at;
    const owner = synced?.state?.scanPending?.at === at ? signedIn : null;
    const currentScan = () => owner !== null && owner === signedIn && remoteSnapshot?.state?.scanPending?.at === at;
    const trigger = scanTrigger(digest.scannedThreads, firstOpen);
    try {
      // Only the final destination tells us whether the local digest is enough.
      const threadId = await say((_id, _hadError, target) => {
        if (target === "cloud" && (!currentScan() || !scanOpen({ at }, Date.now()))) {
          throw new ScanSyncError("Could not sync the Director scan. Try again.");
        }
        return trigger;
      });
      track.event("scan", { step: "started", first: firstOpen, threads: digest.scannedThreads });
      return { threadId, scannedThreads: digest.scannedThreads };
    } catch (error) {
      await setState({ scanPending: null });
      if (owner && currentScan()) void syncAccount({ state: { scanPending: null } }, owner);
      throw error;
    }
  }
  /** A Director that has learned nothing starts with the scan, however it was turned on. Null when there is too
   *  little to scan or the scan could not start. Call inside `inTurn`. */
  async function firstScan(): Promise<{ threadId: string | null; reason?: string } | null> {
    const known = await learned();
    if (known === null || known.reviewed !== 0 || known.lessons.length !== 0) return null;
    await requireAgent(); // Hidden below, this error would make `say` check every agent again.
    return startScan(true).catch((error) =>
      error instanceof ScanSyncError ? { threadId: null, reason: "I couldn't sync your thread scan" } : null,
    );
  }
  /** No scan: the first message still ends with a card, holding the starter pack alone. "" when the
   *  pack is not on offer. Call inside `inTurn`. */
  async function packCard(reason = "You don't have enough threads for me to scan yet"): Promise<string> {
    if (!offersPack(await learned())) return "";
    const id = `scan_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const record: ScanRecord = { id, at: Date.now(), scannedThreads: 0, items: [...STARTER_PACK], savedAt: null, keptIds: [], savedMeter: null };
    await saveScans({ ...scans, [id]: record });
    // The website saves a card it knows, and the user's other computers show it.
    void pushToCloud({ state: { scans: { [id]: record } } });
    track.event("scan", { step: "proposed", found: 0, pack: record.items.length });
    return `\n\nEnd your reply with "${reason}, so here are five lessons to start with." and then this line on its own line: ::director-scan{id="${id}"}`;
  }
  const scanNow = () =>
    inTurn(async () => {
      const result = await startScan(false);
      if (result === null) throw new Error("Need at least 5 recent threads with your own messages to scan.");
      return result;
    });
  const activeLessonCount = (lessons: readonly Lesson[]) => lessons.filter((lesson) => !lesson.disabled).length;
  const lessonFingerprints = (lessons: readonly Lesson[]) =>
    new Map(lessons.map((lesson) => [lesson.id, `${lesson.scope}\0${lesson.target ?? ""}\0${lesson.words}\0${lesson.meaning}\0${lesson.disabled ? 1 : 0}`]));
  /** Tracks one in-flight mini-scan turn so both new auto rules and in-place refinements count as progress. */
  let pendingMiniScan: { account: string; generation: number; fingerprints: Map<string, string> } | null = null;
  /** Run inside `inTurn`. Cadence adapts to active learning count and empty-scan streaks; never pauses permanently. */
  async function maybeMiniScan(): Promise<void> {
    const quickCount = saved?.account === signedIn ? activeLessonCount(saved.lessons) : 0;
    if (!config.ping || !config.learning || upskill.entries.length < miniScanThreshold(quickCount, upskill.emptyStreak)) return;
    const known = await learned();
    if (known === null || signedIn === null) return;
    const [status, live] = await Promise.all([cloudStatus(), director()]);
    if (live === null || (effectiveAgent().providerId === "uncensored" && (outOfCredits(status) || (state.creditRetry?.until ?? 0) > Date.now()))) return;
    if (config.environment === "cloud" && !cloudAvailable(status)) return;
    const usingLocalFallback = live.executionTarget === "cloud" && !cloudAvailable(status);
    if (!usingLocalFallback && live.status !== "idle" && live.status !== "error") return;
    if (state.compact?.threadId === live.id && state.compact.pending) return;
    const blocked = await readBlockedProviders(room, [config.agent.providerId], config.usageGuard, Date.now()).catch((): UsageGuardMap => ({}));
    if (blocked[config.agent.providerId]) return;
    const owner = signedIn;
    const activeCount = activeLessonCount(known.lessons);
    const snap = await inUpskill(async () => {
      if (upskill.account !== owner) return null;
      const threshold = miniScanThreshold(activeCount, upskill.emptyStreak);
      return upskill.entries.length >= threshold
        ? { batch: upskill.entries.slice(0, threshold), generation: upskill.generation, threshold }
        : null;
    });
    if (snap === null) return;
    const sent = await say(miniScanPrompt(snap.batch, { activeLessons: activeCount }));
    pendingMiniScan = { account: owner, generation: snap.generation, fingerprints: lessonFingerprints(known.lessons) };
    const after = await director().catch(() => null);
    if (after !== null && after.id === sent && after.executionTarget === "cloud") void pushToCloud({ markSpentTurn: true });
    await inUpskill(async () => {
      if (upskill.account !== owner || upskill.generation !== snap.generation) return;
      upskill = consumeUpskillBatch(upskill, snap.batch.length);
      await kv.set("upskill", upskill);
    });
    room.log.info(`Director mini-scan sent (${snap.batch.length} recent user messages, threshold ${snap.threshold})`);
    track.count("mini_scan");
  }
  function trackHumanMessages(thread: PluginThreadEventPayloads["thread.active"]["thread"]): void {
    if (!config.ping || !config.learning || signedIn === null || saved?.account !== signedIn) return;
    if (
      thread.id === state.threadId ||
      thread.id === state.fallbackThreadId ||
      thread.id === state.migratingFromThreadId ||
      thread.visibility !== "visible" ||
      thread.parentThreadId !== null ||
      thread.deletedAt !== null ||
      thread.originPluginId !== null ||
      (config.projectIds !== null && !config.projectIds.includes(thread.projectId))
    ) return;
    const owner = signedIn;
    void inUpskill(async () => {
      const prevSeq = upskill.account === null || upskill.account === owner ? upskill.seenSeq[thread.id] : undefined;
      const raw = await room.sdk.threads.events
        .list({
          threadId: thread.id,
          types: ["client/turn/requested"],
          ...(prevSeq !== undefined ? { afterSeq: String(prevSeq), order: "asc" as const, limit: "10" } : { order: "desc" as const, limit: "5" }),
        })
        .catch(() => []);
      if (raw.length === 0) return;
      const ordered = prevSeq !== undefined ? raw : [...raw].reverse();
      for (const { data, createdAt } of ordered) if (userText(data) !== null) typedAt = Math.max(typedAt, createdAt);
      const { messages, maxSeq } = extractHumanMessages(ordered, { afterSeq: prevSeq, sinceAt: upskill.startedAt });
      const project = messages.length > 0 ? ((await projects().catch(() => [])).find((p) => p.id === thread.projectId)?.name ?? "Personal") : "Personal";
      const { next, changed } = recordUpskillMessages(upskill, owner, { id: thread.id, project, title: titleOf(thread) }, messages, maxSeq, Date.now());
      if (!changed) return;
      upskill = next;
      await kv.set("upskill", upskill);
      const activeCount = saved?.account === owner ? activeLessonCount(saved.lessons) : 0;
      if (upskill.entries.length >= miniScanThreshold(activeCount, upskill.emptyStreak)) runInTurn(maybeMiniScan);
    }).catch(() => {});
  }
  /** Auto-graduate once when crossing from < goal to >= goal; never overrides a later manual switch back to Learning. */
  async function maybeAutoGraduate(before: Learned | null, after: Learned): Promise<boolean> {
    if (before === null || before.reviewed >= before.goal || after.reviewed < after.goal || isAutonomous(config, before)) return false;
    config = { ...config, mode: "autonomous", autonomous: true };
    await saveConfig();
    track.event("mode", { from: "learning", to: modeOf(), how: "goal" });
    room.realtime.publish(CHANGED, { at: Date.now() });
    return true;
  }
  const saveScan = (id: string, keptIds: readonly string[]) =>
    inTurn(async () => {
      const record = scans[id];
      if (!record) throw new Error("Scan not found.");
      if (record.savedAt !== null) return view();
      const picked = new Set(keptIds);
      const chosen = record.items.filter((item) => picked.has(item.id));
      if (chosen.length === 0) throw new Error("Pick at least one learning to save.");
      const before = await learned();
      const finishSave = async (after: Learned) => {
        const graduated = await maybeAutoGraduate(before, after);
        track.event("scan", { step: "saved", found: ownCount(record.items), kept: ownCount(chosen), pack: chosen.length - ownCount(chosen), meter: after.reviewed });
        // When the post-scan Autonomous modal will fire, record the reached milestone so declining doesn't immediately re-offer on the next turn.
        const reached =
          !graduated && directorState(config, after) !== "autonomous" && qualifiesForPostScanAutonomous(ownCount(chosen), ownCount(record.items))
            ? nextMilestone(after.reviewed, after.goal, state.offeredMilestones)
            : null;
        const offeredMilestones = reached !== null ? [...new Set([...state.offeredMilestones, reached])].sort((a, b) => a - b).slice(0, 10) : null;
        if (offeredMilestones !== null) await setState({ offeredMilestones });
        if (graduated || offeredMilestones !== null) {
          void pushToCloud({
            ...(graduated ? { config: cloudConfig(), configUpdatedAt } : {}),
            ...(offeredMilestones !== null ? { state: { offeredMilestones } } : {}),
          });
        }
        await saveScans({
          ...scans,
          [id]: {
            ...record,
            savedAt: Date.now(),
            keptIds: chosen.map((item) => item.id),
            savedMeter: { reviewed: after.reviewed, goal: after.goal },
          },
        });
        return view();
      };
      // Try syncing saved scan state directly through the website when signed in; fall back to local seed.
      const owner = config.learning ? await account() : null;
      if (owner !== null) {
        const synced = await requestDirector(owner, { action: "save_scan", id, keptIds: chosen.map((item) => item.id) })
          .catch(() => null);
        if (synced !== null) return finishSave(synced);
      }
      const updated = await teachSeed(
        chosen.map((item) => ({ scope: item.scope, target: item.target, words: item.lesson, meaning: item.observation })),
      );
      return finishSave(updated);
    });
  const proposeScan = (args: string[], fromDirector: boolean) =>
    inTurn(async () => {
      const pending = state.scanPending;
      if (fromDirector && (pending === null || Date.now() - pending.at > SCAN_WINDOW_MS)) {
        throw new Error("No active scan. Only propose a scan card during a Director scan.");
      }
      const raw = flag(args, "items");
      if (!raw) throw new Error('Pass the proposed learnings as JSON: --items \'[{"scope":"general","lesson":"...","observation":"..."}]\'.');
      const projectNames = (await projects().catch(() => [])).map(({ name }) => name);
      const items = [...parseScanProposal(raw, projectNames), ...(pending?.pack ?? [])];
      const id = `scan_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
      const record: ScanRecord = {
        id,
        at: Date.now(),
        scannedThreads: pending?.scannedThreads ?? 0,
        items,
        savedAt: null,
        keptIds: [],
        savedMeter: null,
      };
      await saveScans({ ...scans, [id]: record });
      track.event("scan", { step: "proposed", found: ownCount(items), pack: items.length - ownCount(items) });
      if (pending !== null) {
        await setState({ scanPending: null });
        void pushToCloud({ state: { scanPending: null } });
      }
      return `::director-scan{id="${id}"}`;
    });
  const readScanData = () =>
    inTurn(async () => {
      const pending = state.scanPending;
      if (pending === null || Date.now() - pending.at > SCAN_WINDOW_MS) {
        throw new Error("No active scan. Start a scan first.");
      }
      return formatScanData(pending);
    });
  const open = () =>
    inTurn(async () => {
      // The sidebar navigates optimistically. Reconcile a phone or another computer's choice before returning a chat.
      if (pendingEnvironment) await syncEnvironment(true);
      else await syncAccount();
      const status = await cloudStatus();
      let live = await director();
      if (config.environment === "auto" && live?.executionTarget === "cloud" && !cloudAvailable(status) && state.fallbackThreadId) {
        const fallback = await room.sdk.threads.get({ threadId: state.fallbackThreadId }).catch(() => null);
        requireTarget("local"); // Cloud only can sync in during the lookup.
        if (fallback !== null && fallback.archivedAt === null && fallback.deletedAt === null) return { threadId: fallback.id };
      }
      if (live !== null) {
        if (state.pendingAgentSync && (live.status === "idle" || live.status === "error")) {
          // Never block opening the Director thread if a deferred harness switch fails.
          ({ live } = await flushPendingAgentSync(live).catch((error) => {
            room.log.warn(`Deferred Director agent switch failed: ${message(error)}`);
            return { live };
          }));
        } else if (!state.pendingAgentSync) {
          await adoptThreadAgent(live);
        }
      }
      // No main chat, but the Local fallback is still live: open that one instead of sending the intro again (#4741),
      // unless sending could start the Cloud Director. First confirm a missing Cloud chat was deleted, as `say()` does.
      const missing = live === null && config.environment === "auto" && state.fallbackThreadId ? remoteSnapshot?.threadId : null;
      if (missing && cloudAvailable(status)) {
        const remote = await pushToCloud({ recoverThreadId: missing });
        if (remote?.threadId === null && state.threadId === missing) await setState({ threadId: null });
        live = await director();
      }
      if (live === null && config.environment === "auto" && state.fallbackThreadId && (!cloudAvailable(status) || remoteSnapshot?.threadId)) {
        const fallback = await room.sdk.threads.get({ threadId: state.fallbackThreadId }).catch(() => null);
        requireTarget("local"); // Cloud only can sync in during the lookup.
        if (fallback !== null && fallback.archivedAt === null && fallback.deletedAt === null) live = fallback;
      }
      // A first-time user gets the initial thread scan (or plain intro if they have <5 threads), unless the Director is busy.
      const intro = live === null || live.status === "idle" || live.status === "error" ? await welcomeText(live?.id ?? null) : null;
      if (intro === null) return { threadId: live?.id ?? (await say(INTRO)) };
      const scan = await firstScan();
      const threadId = scan?.threadId ?? (await say(intro + (await packCard(scan?.reason)) + WELCOME_ONLY));
      await markWelcomed(threadId);
      return { threadId };
    });
  /** Archive current Director thread(s) and clear local + Cloud thread pointers. Call inside `inTurn`. */
  async function clearThread(): Promise<void> {
    track.event("reset", recentSends(logStore));
    const ids = [...new Set([state.threadId, state.fallbackThreadId, state.migratingFromThreadId].filter((id): id is string => id !== null))];
    await Promise.all(ids.map((threadId) => tokenUsageCache.syncThread(threadId).catch(() => {})));
    await Promise.all(ids.map((threadId) => room.sdk.threads.archive({ threadId }).catch(() => {})));
    cloudSent = null;
    runningNotified = false;
    tokenUsageCache.invalidate();
    await setState({
      threadId: null,
      fallbackThreadId: null,
      migratingFromThreadId: null,
      role: null,
      spawnRole: null,
      subject: null,
      scanPending: null,
      compact: null,
      synced: null,
      activeAgent: null,
      pendingAgentSync: false,
      handover: null,
    });
    await pushToCloud({
      threadId: null,
      state: { role: null, spawnRole: null, subject: null, spentTurn: null, scanPending: null, synced: null, activeAgent: null },
    });
  }
  const fresh = () => inTurn(clearThread);
  const resetChat = () =>
    inTurn(async () => {
      await clearThread();
      const intro = await welcomeText(null);
      const threadId = await say(intro === null ? INTRO : intro + WELCOME_ONLY);
      await markWelcomed(threadId);
      return { threadId };
    });
  /** The thread an answer is about: the one named with --thread, checked to exist, or else the one a waiting ping named.
   *  Its project is looked up, never taken from the caller. */
  async function about(id: string | undefined): Promise<{ id: string; title: string; project: string | null; attentionAt?: number } | null> {
    const subject = state.subject;
    if (subject !== null && subject.threadId && (id === subject.threadId || (id === undefined && subject.open))) {
      return { id: subject.threadId, title: subject.title, project: subject.project };
    }
    if (id === undefined) return null;
    const thread = await room.sdk.threads.get({ threadId: id }).catch(() => null);
    if (thread === null || thread.deletedAt !== null) throw new Error(`No thread ${id}.`);
    return {
      id: thread.id,
      title: titleOf(thread),
      project: (await projects()).find((project) => project.id === thread.projectId)?.name ?? null,
      attentionAt: thread.latestAttentionAt,
    };
  }
  /** The Director records the user's answer to its proposal, or a correction given at any time. Runs one at a time with
   *  pings. From one of the Director's own chats (`threadId`), at most one answer counts per turn of that chat; the user
   *  in a terminal is not limited. */
  const learn = (step: string, args: string[], threadId?: string) => inTurn(() => answer(step, args, threadId));
  async function answer(step: string, args: string[], threadId?: string): Promise<string> {
    const subject = state.subject, fromDirector = threadId !== undefined;
    if (step === "forget") {
      await teach("forget", parseLearnForget(args));
      return "Forgotten.";
    }
    if (step === "update") {
      const patch = parseLearnUpdate(args);
      const known = await teach("update", patch);
      return `Updated lesson ${patch.id}. ${formatLearnings(config, known)}.`;
    }
    if (step === "skip") {
      const named = flag(args, "thread")?.replace(/^@thread:/, "");
      const skipId = named || (subject?.threadId ? subject.threadId : undefined);
      const skipThread = skipId ? await room.sdk.threads.get({ threadId: skipId }).catch(() => null) : null;
      const now = Date.now();
      // The Director's own bare skip ("No proposal?") closes every thread its ping listed; the Skip button does not.
      const swept = fromDirector && args.length === 0 && subject?.open ? skippedStops(subject, now) : {};
      const nextSeen = skipId
        ? pruneSeen({ ...state.seen, [skipId]: Math.max(state.seen[skipId] ?? 0, skipThread?.latestAttentionAt ?? 0, now) }, now)
        : Object.keys(swept).length > 0 ? mergeSeen(state.seen, swept, now) : undefined;
      const patch: Partial<State> = {
        ...(subject?.open ? { subject: { ...subject, open: false } } : {}),
        ...(nextSeen ? { seen: nextSeen } : {}),
      };
      if (Object.keys(patch).length > 0) {
        await setState(patch);
        void pushToCloud({ state: patch });
      }
      return "Skipped. Nothing was counted.";
    }
    if (step !== "approve" && step !== "correct") throw new Error("Use approve, correct, update, skip or forget.");
    // An answer counts whether a ping or the user's own chat message led to the proposal (ADR 20261127-221722), once
    // per Director turn, and only until the meter is full.
    const auto = step === "correct" && args.includes("--auto");
    const named = flag(args, "thread")?.replace(/^@thread:/, "");
    // A general rule with no thread named answers no proposal: it is saved as a plain lesson, and an open one keeps waiting.
    const unrelated =
      step === "correct" && named === undefined && flag(args, "scope") === "general";
    const thread = unrelated || (auto && named === undefined) ? null : await about(named);
    const before = await learned(), autonomous = isAutonomous(config, before);
    const turn = threadId !== undefined && !auto && !unrelated && !autonomous ? await turnOf(threadId) : null;
    const counts =
      !auto && !unrelated && !autonomous && (!fromDirector || (turn !== null && !turn.spent));
    const checkMilestone = (known: Learned) => {
      if (!counts || autonomous) return { milestone: null as number | null, note: "" };
      const milestone = nextMilestone(known.reviewed, known.goal, state.offeredMilestones);
      return milestone === null ? { milestone: null, note: "" } : { milestone, note: milestoneHint(known.reviewed, known.goal) };
    };
    // Answering a waiting ping's proposal closes it; record the thread as seen so it isn't repeated while learning.
    const close = async (milestone: number | null, pushConfig: boolean) => {
      const now = Date.now();
      const answered = !auto && !unrelated && subject?.open && (!subject.threadId || thread?.id === subject.threadId)
        ? { subject: { ...subject, open: false } }
        : {};
      const nextSeen = !auto && !autonomous && !unrelated && thread?.id
        ? { seen: pruneSeen({ ...state.seen, [thread.id]: Math.max(state.seen[thread.id] ?? 0, thread.attentionAt ?? 0, now) }, now) }
        : {};
      const nextOffered = milestone !== null ? [...new Set([...state.offeredMilestones, milestone])].sort((a, b) => a - b).slice(0, 10) : null;
      const statePatch = {
        ...answered,
        ...nextSeen,
        ...(nextOffered !== null ? { offeredMilestones: nextOffered } : {}),
      };
      if (Object.keys(statePatch).length > 0 || (counts && turn !== null)) {
        await setState({
          ...statePatch,
          ...(counts && turn !== null ? { spent: spentWith(turn.id) } : {}),
        });
      }
      if (pushConfig || Object.keys(statePatch).length > 0) {
        void pushToCloud({
          ...(pushConfig ? { config: cloudConfig(), configUpdatedAt } : {}),
          ...(Object.keys(statePatch).length > 0 ? { state: statePatch } : {}),
        });
      }
    };
    if (step === "approve") {
      if (autonomous) return `Nothing to count: acting on its own${before ? ` (${formatLearnings(config, before)})` : ""}.`;
      if (!counts) throw new Error("Only one answer counts per turn, and none before the user answers. Wait for the user's answer.");
      const known = await teach("approved");
      const graduated = await maybeAutoGraduate(before, known);
      const { milestone, note } = checkMilestone(known);
      await close(milestone, graduated);
      return `Counted: ${formatLearnings(config, known)}.${note}`;
    }
    const scope = flag(args, "scope") ?? "thread", words = flag(args, "words");
    if (scope !== "general" && scope !== "project" && scope !== "thread") throw new Error("--scope is thread, project or general.");
    if (!words?.trim()) throw new Error('Give the user\'s exact words: --words "<their words>".');
    const target = scope === "general" ? null : scope === "project" ? thread?.project : thread?.id;
    if (target === undefined) throw new Error("Name the thread this is about: --thread <id>. Or use --scope general.");
    if (target === null && scope !== "general") throw new Error(`Thread ${thread?.id} has no project. Use --scope thread.`);
    // Passive mini-scan (`--auto`) fills the 30-learning meter in Learning mode without silently turning Autonomous on.
    const autoCounts = auto && !autonomous && (before?.reviewed ?? 0) < (before?.goal ?? DEFAULT_GOAL);
    const pinLearningBefore = autoCounts && config.mode === undefined && (before?.reviewed ?? 0) + 1 >= (before?.goal ?? DEFAULT_GOAL);
    if (pinLearningBefore) {
      config = { ...config, mode: "learning", autonomous: false };
      await saveConfig();
    }
    const known = await teach(counts || autoCounts ? "corrected" : "lesson", { scope, target, words, meaning: flag(args, "meaning") ?? "", ...(auto ? { auto: true } : {}) });
    const crossedAutoGoal = auto && !autonomous && (before?.reviewed ?? 0) < known.goal && known.reviewed >= known.goal;
    const pinnedLearning = pinLearningBefore || (crossedAutoGoal && config.mode === undefined);
    if (crossedAutoGoal && config.mode === undefined) {
      config = { ...config, mode: "learning", autonomous: false };
      await saveConfig();
      room.realtime.publish(CHANGED, { at: Date.now() });
    }
    const graduated = auto ? false : await maybeAutoGraduate(before, known);
    const activeLessons = known.lessons.filter((l) => !l.disabled).length;
    const { milestone, note } = auto
      ? crossedAutoGoal && !state.offeredMilestones.includes(known.goal)
        ? { milestone: known.goal, note: goalReachedHint(known.reviewed, known.goal, activeLessons) }
        : { milestone: null as number | null, note: "" }
      : checkMilestone(known);
    await close(milestone, graduated || pinnedLearning);
    const place = scope === "general" ? "for every thread" : scope === "project" ? `for project "${target}"` : `for thread "${thread?.title}"`;
    return `Saved ${place}${unrelated && !auto ? ", not as an answer" : ""}. ${formatLearnings(config, known)}.${note}`;
  }

  const currentLogMode = (): LogMode => (modeOf({ ...config, ping: true }) === "autonomous" ? "autonomous" : "dry_run");

  /** Sync past Director threads once, then incrementally ingest the active Director thread(s). */
  async function ensureLogsSynced(): Promise<void> {
    const ids = [...new Set([state.threadId, state.fallbackThreadId].filter((id): id is string => Boolean(id)))];
    if (!logsBackfilled) {
      logsBackfillPromise ??= syncAllDirectorLogs(room, ids, queuedSync)
        .then(() => {
          logsBackfilled = true;
        })
        .catch(() => {})
        .finally(() => {
          logsBackfillPromise = null;
        });
      await logsBackfillPromise;
      return;
    }
    await Promise.all(ids.map((id) => queuedSync(id).catch(() => 0)));
  }

  // Usage tracking: each call a click makes is counted by name. Background reads and calls with their own event are not.
  const QUIET = new Set(["get", "save", "discover", "logs", "tokenUsage", "track", "endTour", "scanNow", "saveScan", "graduate", "target"]);
  const counted = <T extends Record<string, (input: never) => unknown>>(handlers: T) =>
    Object.fromEntries(
      Object.entries(handlers).map(([name, run]) => [name, (input: never) => {
        if (!QUIET.has(name)) track.count(`ui_${name}`);
        return run(input);
      }]),
    ) as T;
  room.rpc.register(directorRpc, counted<PluginRpcHandlers<typeof directorRpc>>({
    get: view,
    async target({ thread }) {
      const live = thread ? await liveThread(cloudStatus()) : null;
      const { ping, icon, color } = config;
      return { threadId: live?.id ?? null, config: { ping, icon, color } };
    },
    async save(next) {
      await apply(next);
      return view();
    },
    open,
    async endTour() {
      await setTour(false);
      return view();
    },
    async pingNow() {
      await ping(true);
      return view();
    },
    async scanNow() {
      const { threadId } = await scanNow();
      return { threadId };
    },
    resetChat,
    async saveScan({ id, keptIds }) {
      return saveScan(id, keptIds);
    },
    async graduate() {
      await apply(patchForState("autonomous"));
      await pushToCloud({
        config: cloudConfig(),
        configUpdatedAt,
        pingEnabled: config.ping,
        nextPingAt: state.nextAt,
        ...(state.subject ? { state: { subject: state.subject } } : {}),
      });
      return view();
    },
    async dismissModeCard({ key }) {
      await inTurn(async () => {
        if (!state.modeDismissed.includes(key)) {
          await setState({ modeDismissed: [...state.modeDismissed, key].slice(-20) });
        }
      });
      return view();
    },
    async forget({ id }) {
      await teach("forget", { id });
      return view();
    },
    async updateLesson(lesson) {
      await teach("update", lesson);
      return view();
    },
    async addLesson({ scope, target, words }) {
      await teach("lesson", { scope, target: scope === "general" ? null : target, words, meaning: "" });
      return view();
    },
    async skip() {
      await learn("skip", []);
      return view();
    },
    async discover({ threadId }) {
      return { offer: await discover(threadId) };
    },
    async delegate({ threadId, key }) {
      await delegate(threadId, key);
      return { ok: true as const };
    },
    async track({ key }) {
      track.count(`ui_${key}`);
      return null;
    },
    async logs(input) {
      await ensureLogsSynced();
      return listDirectorLogs(logStore, input?.limit);
    },
    tokenUsage() {
      return tokenUsageCache.read(config.agent.providerId, [state.threadId, state.fallbackThreadId]);
    },
  }));

  // Every setting is also a `room-cli director set` away, so agents and scripts can configure it.
  const onOff = (value: string) => ({ on: true, off: false })[value];
  const orDefault = (value: string, fallback: string) => (value === "default" ? fallback : value);
  const parseCompact = (value: string): Partial<Config> => {
    const toggle = onOff(value);
    if (toggle !== undefined) return { autoCompact: toggle };
    const cleaned = value.trim().replace(/%$/, "");
    return { autoCompact: true, autoCompactPercent: cleaned ? Number(cleaned) : Number.NaN };
  };
  const SETTINGS: Record<string, (value: string) => Partial<Config>> = {
    environment: (value) => ({ environment: value.toLowerCase() as Config["environment"] }),
    mode: (value) => (value === "off" || value === "learning" || value === "autonomous" ? patchForState(value) : { mode: value as Config["mode"] }),
    ping: (value) => ({ ping: onOff(value) as boolean }),
    minutes: (value) => ({ minutes: Number(value) }),
    // A model belongs to one harness, so a new harness needs its model too.
    provider: (value) => {
      const [providerId = "", model = ""] = value.split(/\s+/);
      return { agent: { providerId, model, reasoningLevel: config.agent.reasoningLevel } };
    },
    model: (model) => ({ agent: { ...config.agent, model } }),
    effort: (value) => ({ agent: { ...config.agent, reasoningLevel: value as Config["agent"]["reasoningLevel"] } }),
    tier: (value) => ({ agent: { ...config.agent, serviceTier: value as Config["agent"]["serviceTier"] } }),
    fallbacks: (value) => {
      const parsed = parseFallbackSpecs(value, config.agent.reasoningLevel);
      if (parsed === null) throw new Error("Use `clear` or `provider:model[:effort],...` (up to 4).");
      return { fallbacks: parsed };
    },
    pinned: (value) => ({ pinnedOnly: onOff(value) as boolean }),
    projects: (value) => ({ projectIds: value === "all" ? null : value.split(",") }),
    learning: (value) => ({ learning: onOff(value) as boolean }),
    discovery: (value) => ({ discovery: onOff(value) as boolean }),
    autonomous: (value) => {
      const on = onOff(value);
      return on === undefined ? { autonomous: value as never } : on ? patchForState("autonomous") : { mode: "learning", autonomous: false };
    },
    compact: parseCompact,
    "auto-compact": parseCompact,
    guard: (value) => ({ usageGuard: value.trim().replace(/%$/, "") as Config["usageGuard"] }),
    "usage-guard": (value) => ({ usageGuard: value.trim().replace(/%$/, "") as Config["usageGuard"] }),
    icon: (icon) => ({ icon }),
    color: (value) => ({ color: orDefault(value, DEFAULTS.color) }),
    role: (value) => ({ role: orDefault(value, DEFAULT_ROLE) }),
    prompt: (value) => ({ prompt: orDefault(value, DEFAULT_PING) }),
  };
  const USAGE = `Usage:
  room-cli director [status] [--json]          Show the settings and the last ping
  room-cli director set <setting> <value>      Change one setting
  room-cli director ping                       Ping now (rescan stopped threads in focus)
  room-cli director scan                       Scan recent threads and propose learnings
  room-cli director open                       Print the Director's thread ID, starting it if needed
  room-cli director new                        Archive its thread; the next ping starts a new one
  room-cli director tour                       Show the first-use tour again
  room-cli director lessons [--compact] [--json] Show what it learned from you
  room-cli director threads [--exclude id,...] [--json] List more stopped threads in focus
  room-cli director logs [--json] [--limit N]  Show the history of what the Director did and why
  room-cli director usage [--json]             Show Director token usage over the last 7 and 30 days
  room-cli director learn approve|skip [--thread <id>]   Answer its proposal (the Director runs these for you)
  room-cli director learn correct --thread <id> --scope thread|project|general --words <your words> [--meaning <its reading>]
  room-cli director learn update <lesson-id> --words <rule> [--meaning <habit>] [--scope general|project] [--project <name>] [--auto]
  room-cli director learn forget <lesson-id> [--auto]   Delete one lesson
Settings:
  environment auto|local|cloud                 Auto prefers Cloud and falls back to Local
  mode off|learning|autonomous · minutes 1-1440 · provider <id> <model> · model <id> · effort <level> · tier default|fast|ultrafast
  fallbacks clear|<provider:model[:effort],...>
  pinned on|off · projects all|<id,id> · learning on|off · discovery on|off · compact on|off|30-95 · guard auto|80|90|off · icon <name or emoji> · color <CSS color|default>
  role <text|default> · prompt <text|default>
`;
  room.cli.register({
    name: "director",
    summary: "Configure and run the Director",
    commands: [
      { name: "status", summary: "Show the settings and the last ping", usage: "room-cli director [status] [--json]" },
      { name: "set", summary: "Change one setting", usage: "room-cli director set <setting> <value>" },
      { name: "ping", summary: "Rescan stopped threads in focus", usage: "room-cli director ping" },
      { name: "scan", summary: "Scan recent threads and propose learnings", usage: "room-cli director scan" },
      { name: "scan-data", summary: "Read the active scan digest (used by the Director)", usage: "room-cli director scan-data" },
      { name: "scan-propose", summary: "Save a draft scan checklist card (used by the Director)", usage: "room-cli director scan-propose --items <json>" },
      { name: "open", summary: "Print the Director's thread ID, starting it if needed", usage: "room-cli director open" },
      { name: "new", summary: "Archive the Director's thread", usage: "room-cli director new" },
      { name: "tour", summary: "Show the first-use tour again", usage: "room-cli director tour" },
      { name: "lessons", summary: "Show what the Director learned from you", usage: "room-cli director lessons [--compact] [--json]" },
      { name: "threads", summary: "List more stopped threads in focus", usage: "room-cli director threads [--exclude id,...] [--json]" },
      { name: "logs", summary: "Show what the Director did and why", usage: "room-cli director logs [--json] [--limit N]" },
      { name: "usage", summary: "Show Director token usage over the last 7 and 30 days", usage: "room-cli director usage [--json]" },
      { name: "learn", summary: "Answer a proposal, save, update, or forget a lesson", usage: "room-cli director learn approve|correct|update|skip|forget" },
    ],
    async run(argv, context) {
      const asJson = argv.includes("--json");
      const compact = argv.includes("--compact");
      const [command = "status", key = "", ...rest] = argv.filter((arg) => arg !== "--json" && arg !== "--compact");
      const status = async () => {
        await ensureAgent(true);
        const { config: settings, environmentPending, threadId, nextAt, last, learned: known, activeAgent, handover, switchingAgent } = await view();
        if (asJson) return { exitCode: 0, stdout: `${JSON.stringify({ ...settings, environmentPending, threadId, nextAt, last, learned: known, activeAgent, handover }, null, 2)}\n` };
        const currentMode = directorState(settings, known);
        const { agent, fallbacks, role, prompt, mode: _, ping: _ping, autonomous: _auto, ...plain } = settings;
        const fallbackSummary =
          fallbacks.length === 0
            ? "none"
            : fallbacks.map((fb) => `${fb.providerId}:${fb.model}:${fb.reasoningLevel}`).join(", ");
        const lines = Object.entries({ mode: currentMode, ...plain, provider: agent.providerId, model: agent.model, effort: agent.reasoningLevel, tier: agent.serviceTier ?? "default", fallbacks: fallbackSummary, ...(activeAgent ? { active: `${activeAgent.providerId}:${activeAgent.model}:${activeAgent.reasoningLevel}` } : {}), pinned: plain.pinnedOnly, projects: plain.projectIds?.join(",") ?? "all", compact: plain.autoCompact ? `${plain.autoCompactPercent}%` : "off", guard: plain.usageGuard }).filter(([name]) => name !== "pinnedOnly" && name !== "projectIds" && name !== "autoCompact" && name !== "autoCompactPercent" && name !== "usageGuard");
        if (environmentPending) lines.push(["environment sync", "Pending sync"]);
        const actingAlone = isAutonomous(settings, known);
        const text = [...lines.map(([name, value]) => `${name}: ${typeof value === "boolean" ? (value ? "on" : "off") : value || "default"}`), `role: ${role === DEFAULT_ROLE ? "default" : "custom"}`, `prompt: ${prompt === DEFAULT_PING ? "default" : prompt}`, `thread: ${threadId ?? "none"}`, ...(handover?.step === "summarize" ? ["switching: the old model is summarizing the chat first"] : switchingAgent ? ["switching: once its current turn ends"] : []), `last ping: ${last?.text ?? "none"}`, `taught: ${known ? `${formatLearnings(settings, known)} (${actingAlone ? "acting on its own" : "asking first"})` : settings.learning ? "sign in to Cloudroom to teach it" : "off"}`];
        return { exitCode: 0, stdout: `${text.join("\n")}\n` };
      };
      // A help flag anywhere (`learn approve --help`) prints usage and never runs the command (#4199).
      if (command === "help" || argv.includes("--help") || argv.includes("-h")) return { exitCode: 0, stdout: USAGE };
      if (command === "status") return status();
      if (command === "lessons") {
        const known = await learned();
        if (asJson) return { exitCode: 0, stdout: `${JSON.stringify(known, null, 2)}\n` };
        if (known === null) return { exitCode: 0, stdout: config.learning ? "Sign in to Cloudroom to teach the Director.\n" : "Learning is off.\n" };
        if (compact) return { exitCode: 0, stdout: `${formatCompactLessons(known.lessons, scans)}\n` };
        const lines = known.lessons.map((lesson) => `${lesson.id}  ${lesson.disabled ? "[off] " : ""}${lesson.scope}${lesson.target ? ` ${lesson.target}` : ""}  "${lesson.words}"`);
        return { exitCode: 0, stdout: `${formatLearnings(config, known)}\n${lines.join("\n") || "No lessons yet."}\n` };
      }
      if (command === "logs") {
        await ensureLogsSynced();
        const limit = Number(flag(argv, "limit")) || 50;
        const entries = listDirectorLogs(logStore, Math.round(limit));
        if (argv.includes("--json")) return { exitCode: 0, stdout: `${JSON.stringify(entries, null, 2)}\n` };
        if (entries.length === 0) return { exitCode: 0, stdout: "No Director logs yet.\n" };
        const lines = entries.map((e) => {
          const clock = new Date(e.at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
          const verb = e.kind === "needs_you" ? "left for you" : e.kind;
          const mode = e.mode === "dry_run" ? "dry run" : "auto";
          const msgLabel = e.kind === "proposed" ? "draft" : "sent";
          return `${clock}  ${mode.padEnd(7)}  ${verb.padEnd(12)}  ${e.threadTitle} (${e.project}) — ${e.why}${e.sent ? ` | ${msgLabel}: "${e.sent}"` : ""}`;
        });
        return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
      }
      if (command === "usage") {
        const summary = await tokenUsageCache.read(config.agent.providerId, [state.threadId, state.fallbackThreadId]);
        if (asJson) return { exitCode: 0, stdout: `${JSON.stringify(summary, null, 2)}\n` };
        if (summary.providers.length === 0) return { exitCode: 0, stdout: "No Director token usage in the last 30 days.\n" };
        const fmtTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}K` : String(Math.round(n)));
        const fmtTok = (tok: number, turns: number) => (tok === 0 && turns > 0 ? "no token data" : `${fmtTokens(tok)} tokens`);
        const lines = summary.providers.map((p) => {
          const pct =
            p.weeklyPercent !== null
              ? ` (${p.weeklyPercent < 1 && p.tokens7d > 0 ? "<1%" : `~${Math.round(p.weeklyPercent)}%`} weekly limit)`
              : "";
          const cost = (days: number) => estimatedCredits(p.days.slice(-days));
          return [`${p.label}: ${fmtTok(p.tokens7d, p.turns7d)} / ${p.turns7d} turns (7d)${pct}`, cost(7), `${fmtTok(p.tokens30d, p.turns30d)} / ${p.turns30d} turns (30d)`, cost(30)].filter(Boolean).join(" · ");
        });
        return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
      }
      const isDirectorThread = (id: string | undefined) => Boolean(id && (id === state.threadId || id === state.fallbackThreadId));
      if (command === "threads") {
        if (context.threadId && !isDirectorThread(context.threadId)) return { exitCode: 1, stderr: "Only the Director's own thread can list focus threads.\n" };
        const now = Date.now();
        const rawExclude = flag(argv, "exclude");
        const excludeIds = rawExclude
          ? new Set(rawExclude.split(",").map((id) => id.trim().replace(/^@thread:/, "")).filter(Boolean))
          : undefined;
        const [projectList, { unseen }] = await Promise.all([
          projects().catch(() => []),
          loadFocus({
            now,
            seen: pruneSeen(state.seen, now),
            directorThreadId: state.threadId ?? context.threadId ?? null,
            excludeIds,
            deprioritizeIds: state.synced ? sweepIds(state.synced.sweepThreads) : undefined,
          }),
        ]);
        const projectById = new Map(projectList.map(({ id, name }) => [id, name]));
        const items = unseen.map((row) => ({
          id: row.id,
          title: titleOf(row),
          project: projectById.get(row.projectId) ?? NO_PROJECT,
          target: (row.executionTarget === "cloud" ? "Cloud" : "Local") as "Cloud" | "Local",
          pinned: row.pinnedAt != null,
          failed: row.status === "error",
          stoppedAt: row.latestAttentionAt,
        }));
        if (asJson) return { exitCode: 0, stdout: `${JSON.stringify(items, null, 2)}\n` };
        if (items.length === 0) return { exitCode: 0, stdout: "No other stopped threads in focus.\n" };
        return { exitCode: 0, stdout: `${items.map((c) => candidateLine(c, now)).join("\n")}\n` };
      }
      if (command === "learn") {
        // Another agent's thread never teaches the Director: only its own thread, or the user in a terminal.
        if (context.threadId && !isDirectorThread(context.threadId)) return { exitCode: 1, stderr: "Only the Director's own thread can teach it.\n" };
        return learn(key, rest, context.threadId || undefined).then((stdout) => ({ exitCode: 0, stdout: `${stdout}\n` }), (error: unknown) => ({ exitCode: 1, stderr: `${message(error)}\n` }));
      }
      if (command === "scan-data") {
        if (context.threadId && !isDirectorThread(context.threadId)) return { exitCode: 1, stderr: "Only the Director's own thread can read scan data.\n" };
        return readScanData().then(
          (stdout) => ({ exitCode: 0, stdout: `${stdout}\n` }),
          (error: unknown) => ({ exitCode: 1, stderr: `${message(error)}\n` }),
        );
      }
      if (command === "scan-propose") {
        if (context.threadId && !isDirectorThread(context.threadId)) return { exitCode: 1, stderr: "Only the Director's own thread can propose scan learnings.\n" };
        return proposeScan([key, ...rest].filter(Boolean), Boolean(context.threadId)).then(
          (stdout) => ({ exitCode: 0, stdout: `${stdout}\n` }),
          (error: unknown) => ({ exitCode: 1, stderr: `${message(error)}\n` }),
        );
      }
      // Its own thread reads other threads' logs, so a prompt injection there must not rewrite its settings or start scans.
      if ((command === "set" || command === "scan" || command === "tour") && isDirectorThread(context.threadId)) {
        return { exitCode: 1, stderr: `The Director can't run ${command} itself. Ask the user to.\n` };
      }
      if (command === "ping") await ping(true);
      else if (command === "scan") {
        return scanNow().then(
          ({ threadId, scannedThreads }) => ({ exitCode: 0, stdout: `Scanning ${scannedThreads} threads in ${threadId}\n` }),
          (error: unknown) => ({ exitCode: 1, stderr: `${message(error)}\n` }),
        );
      }
      else if (command === "new") await fresh();
      else if (command === "tour") {
        await setTour("replay");
        return { exitCode: 0, stdout: "The tour is showing on the Director's row.\n" };
      }
      else if (command === "open") return { exitCode: 0, stdout: `${(await open()).threadId}\n` };
      else if (command === "set" && SETTINGS[key] && rest.length > 0) {
        if (key === "model" || key === "effort" || key === "tier") await ensureAgent(true);
        let patch: Partial<Config>;
        try {
          patch = SETTINGS[key](rest.join(" "));
        } catch (error) {
          return { exitCode: 2, stderr: `${message(error)}\n${USAGE}` };
        }
        const next = configSchema.safeParse({ ...config, ...patch });
        if (!next.success) return { exitCode: 2, stderr: `Not a valid value for ${key}.\n${USAGE}` };
        try {
          await apply(patch, true);
          if (key === "environment" && pendingEnvironment) return { exitCode: 1, stderr: "Pending sync. Saved on this computer and will retry automatically.\n" };
        } catch (error) {
          return { exitCode: 1, stderr: `${message(error)}\n` };
        }
      } else return { exitCode: 2, stderr: USAGE };
      return status();
    },
  });

  // The row's spinner and unread dot follow the Director starting and ending a turn.
  // An idle turn also applies any deferred harness switch, syncs composer picks, checks auto-compact,
  // and pulls fresh scan cards / lessons written by the Cloud Director through `/api/core/director`.
  let runningNotified = false;
  room.events.on("thread.active", ({ thread }) => {
    // Any other thread: its offer goes away when it runs again, and is asked for again when it stops.
    if (thread.id !== state.threadId && thread.id !== state.fallbackThreadId) {
      trackHumanMessages(thread);
      settle([thread.id]);
      if (config.discovery) room.realtime.publish(MOVED, { threadId: thread.id });
      return;
    }
    runningNotified = true;
    room.realtime.publish(CHANGED, { at: Date.now() });
    // The new model runs: its line in the settings is done. The old one's summary runs as a turn too.
    if (state.handover) runInTurn(async () => (state.compact?.pending ? undefined : setState({ handover: null })));
  });
  room.events.on("thread.idle", ({ thread }) => {
    const endedAt = Date.now();
    // Any other thread that stops: the app asks about it only if the user has it open.
    if (thread.id !== state.threadId && thread.id !== state.fallbackThreadId) {
      trackHumanMessages(thread);
      settle([thread.id]);
      if (config.discovery) room.realtime.publish(MOVED, { threadId: thread.id });
      return;
    }
    runningNotified = false;
    track.count("turns");
    tokenUsageCache.invalidate();
    void tokenUsageCache.syncThread(thread.id, thread.providerId).catch(() => {});
    room.realtime.publish(CHANGED, { at: Date.now() });
    lastLogSyncAttention.set(thread.id, thread.latestAttentionAt);
    void queuedSync(thread.id, false)
      .then((added) => {
        if (added > 0) room.realtime.publish(CHANGED, { at: Date.now() });
      })
      .catch(() => {
        if (lastLogSyncAttention.get(thread.id) === thread.latestAttentionAt) lastLogSyncAttention.delete(thread.id);
      });
    if (cloudSent?.threadId === thread.id) cloudSent = null;
    runInTurn(async () => {
      if (thread.executionTarget === "cloud") {
        // Safe migration completion: archive the old Local Director only after the Cloud Director finishes a turn.
        if (config.environment === "auto" && thread.id === state.threadId && state.migratingFromThreadId && state.migratingFromThreadId !== thread.id) {
          const oldLocal = state.migratingFromThreadId;
          await setState({ migratingFromThreadId: null, fallbackThreadId: null });
          await room.sdk.threads.archive({ threadId: oldLocal }).catch(() => {});
        }
        await syncAccount();
      }
      if (thread.providerId === "uncensored" && state.creditRetry) {
        await setState({ creditRetry: null });
        void pushToCloud({ state: { creditRetry: null } });
      }
      let live = await director();
      // A late idle event from the turn before must not settle a mini-scan that is still running.
      if (pendingMiniScan !== null && (live === null || live.status === "idle" || live.status === "error")) {
        const { account, generation, fingerprints } = pendingMiniScan;
        pendingMiniScan = null;
        const currentLessons = saved?.account === account ? saved.lessons : [];
        const currentFp = lessonFingerprints(currentLessons);
        const added = currentLessons.filter((lesson) => lesson.auto && !fingerprints.has(lesson.id)).length;
        const updated = currentLessons.filter((lesson) => fingerprints.has(lesson.id) && fingerprints.get(lesson.id) !== currentFp.get(lesson.id)).length;
        const changed = added + updated;
        track.count(changed > 0 ? "mini_scan_saved" : "mini_scan_empty");
        track.count("mini_scan_lessons", changed);
        if (live !== null && live.status === "idle") {
          await inUpskill(async () => {
            if (upskill.account !== account || upskill.generation !== generation) return;
            upskill = recordMiniScanOutcome(upskill, changed);
            await kv.set("upskill", upskill);
          });
        }
        room.log.info(`Director mini-scan done (added ${added}, updated ${updated}, emptyStreak ${upskill.emptyStreak})`);
      }
      const compacting = live && compactingOn(live);
      if (live && compacting && endedAt >= (compacting.startedAt ?? 0)) await settleCompact(live, compacting);
      if (state.pendingAgentSync) {
        ({ live } = await flushPendingAgentSync(live));
      } else {
        await adoptThreadAgent(live);
      }
      // Never right after a compaction, or while one that just started still reads as idle.
      if (live && !compacting && !compactingOn(live)) await maybeAutoCompact(live);
      await maybeMiniScan();
    });
  });
  // Reactive failover: when the Director hits a live rate/plan limit mid-turn, immediately switch to the next free
  // agent in `[config.agent, ...config.fallbacks]` and continue the conversation in place (ADR 20261206-111342).
  room.events.on("turn.failed", (event) => {
    if (event.threadId !== state.threadId && event.threadId !== state.fallbackThreadId) return;
    const current = effectiveAgent();
    if (config.fallbacks.length === 0 || current.providerId === "uncensored" || !isRateLimitFailure(event)) return;
    // Claude may report a blocked window alongside a model billing error.
    if (current.providerId === "claude-code" && event.errorInfo?.category === "billing") return;
    // The old model hit it while summing the chat up. The new one takes over anyway.
    if (state.handover?.step === "summarize") return;
    runInTurn(async () => {
      if (event.threadId !== state.threadId && event.threadId !== state.fallbackThreadId) return;
      const live = await room.sdk.threads.get({ threadId: event.threadId }).catch(() => null);
      if (live && allowsTarget(live.executionTarget) && sameAgentCore(current, effectiveAgent())) await failover(live, failureCooldownUntil(event, Date.now()));
    });
  });

  /** Called inside inTurn. A Local handoff owns the original message, so it only needs a model here. */
  async function failover(
    live: NonNullable<Awaited<ReturnType<typeof director>>>,
    until: number,
    failure: ReturnType<typeof uncensoredFailure> = null,
    local = false,
  ) {
    const current = effectiveAgent();
    if (live.archivedAt !== null || live.deletedAt !== null || live.providerId !== current.providerId ||
        (live.status !== "error" && live.status !== "idle")) return false;
    const now = Date.now();
    const { chain, limited, blocked } = await agentAvailability(now, "100");
    const creditRetry = failure === "credits" ? nextCreditRetry(state.creditRetry, now, config.minutes) : state.creditRetry;
    if (failure === "access") {
      // Refresh the cached grant once so the next ping sees a revoked login.
      await room.sdk.cloudroom.uncensored({ action: "refresh" }).catch(() => null);
    } else if (failure !== "credits") {
      limited[agentKey(current)] = Math.max(limited[agentKey(current)] ?? 0, until);
    }
    const shared = { limitedAgents: limited, ...(creditRetry ? { creditRetry } : {}) };
    while (true) {
      const picked = pickAvailableAgent(chain, a => blocked(a) ||
        (a.providerId === "uncensored" && (failure === "credits" || failure === "access")));
      if (!picked) {
        const text = failure === "credits" ? "Out of Cloud Credits" : failure === "access" ? "Check Uncensored access" : "No Director agent is available";
        const paused = { ...shared, last: { at: now, text: `Paused · ${text}` } };
        const nextAt = Math.max(state.nextAt, creditRetry?.until ?? 0);
        await setState({ ...paused, nextAt });
        void pushToCloud({ state: paused, nextPingAt: nextAt });
        return false;
      }
      const next = picked.agent;
      let patch: Partial<State> = {};
      if (!local) {
        try {
          const sync = await syncThreadAgent(live, next, config.role, { resume: true });
          if (sync.deferred) return false;
          patch = sync.statePatch;
          if (!sync.resent) {
            await room.sdk.threads.send({
              threadId: live.id, mode: "auto", model: next.model, reasoningLevel: next.reasoningLevel,
              ...(next.serviceTier ? { serviceTier: next.serviceTier } : {}),
              input: [{ type: "text", text: FAILOVER_CONTINUE, mentions: [] }],
            });
          }
        } catch (error) {
          room.log.warn(`Director failover to ${next.providerId}/${next.model} failed: ${message(error)}`);
          limited[agentKey(next)] = now + SWITCH_FAILURE_COOLDOWN_MS;
          continue;
        }
      }
      const switched = {
        ...shared, activeAgent: picked.index === 0 ? null : next,
        last: { at: now, text: `Switched to ${next.model}` },
        ...(local || patch.synced === null ? { synced: null } : {}),
      };
      await setState({ ...patch, ...switched });
      void pushToCloud({ state: switched });
      track.event("failover", { when: "turn", position: picked.index, provider: next.providerId, model: next.model });
      return true;
    }
  }

  room.events.on("thread.failed", (event) => {
    const { thread } = event;
    if (thread.id !== state.threadId && thread.id !== state.fallbackThreadId) return;
    runningNotified = false;
    track.count("turns_failed");
    room.realtime.publish(CHANGED, { at: Date.now() });
    const failed = effectiveAgent();
    const failure = thread.providerId === "uncensored" ? uncensoredFailure(event.error, event.errorInfo) : null;
    runInTurn(async () => {
      if (thread.id !== state.threadId && thread.id !== state.fallbackThreadId) return;
      if (!allowsTarget(thread.executionTarget)) return;
      const current = state.compact;
      const isCompactFailure = Boolean(current?.threadId === thread.id && current.pending);
      if (isCompactFailure && current) {
        await setState({
          ...(state.handover?.step === "summarize" ? { handover: { ...state.handover, step: "full", at: Date.now() } } : {}),
          compact: {
            ...current,
            attentionAt: thread.latestAttentionAt,
            pending: false,
            wasRead: false,
            failures: current.failures + 1,
            failedAttentionAt: thread.latestAttentionAt,
          },
        });
      }
      const cloud = thread.executionTarget === "cloud" && thread.id === state.threadId;
      const sent = cloudSent?.threadId === thread.id ? cloudSent : null;
      const pending = state.pendingAgentSync;
      const migration = cloud && state.migratingFromThreadId;
      const handledByTurn = !failure && config.fallbacks.length > 0 && isRateLimitErrorInfo(event.errorInfo);
      const local = config.environment === "auto" && cloud && !isCompactFailure && !handledByTurn && (!!migration || !failure || failure === "credits");
      // Consume the send once. Check for work before a failed migration archives its Cloud thread.
      const stop = isCompactFailure || handledByTurn || event.notify === false || failure === "policy" || failure === "request";
      const canReplay = sent && !stop && (local || pending) &&
        await room.sdk.threads.events.list({ threadId: thread.id, types: ["item/started"], order: "desc", limit: "1" })
          .then(rows => (rows[0]?.createdAt ?? 0) < sent.at, () => false);
      // A fresh Cloud Claude failure with no Local thread replays only if Local Claude is ready, so it never spawns a
      // doomed Local thread. The cooldown and a queued agent switch still apply.
      if (local && thread.providerId === "claude-code") cloudClaudeAuth = null;
      let replay = canReplay;
      if (replay && local && !migration && !state.fallbackThreadId && effectiveAgent().providerId === "claude-code") {
        const states = await room.sdk.system.providerStates({ providerId: "claude-code", signal: AbortSignal.timeout(5_000) }).catch(() => null);
        replay = states?.providers?.some((p) => p.providerId === "claude-code" && p.status === "ready") === true;
      }
      if (sent) cloudSent = null;
      if (local) {
        cloudFailedUntil = Date.now() + CLOUD_FALLBACK_COOLDOWN_MS;
        if (migration) {
          await setState({ threadId: migration, fallbackThreadId: null, migratingFromThreadId: null, migrateRetryAt: Date.now() + MIGRATE_RETRY_MS });
          await room.sdk.threads.archive({ threadId: thread.id }).catch(() => {});
          await pushToCloud({ threadId: null, expectedThreadId: thread.id });
        }
      }
      // A user's queued switch takes precedence over automatic recovery, even for turns from another computer.
      const live = await director();
      if (pending) {
        try {
          if ((await flushPendingAgentSync(live)).deferred) return;
        } catch (error) {
          if (!local || failure !== "credits") throw error;
          // Cloud can refuse the switch itself. Local still uses the user's chosen agent.
        }
      }
      if (stop) return;
      if (failure && !pending) {
        if (!sameAgentCore(failed, effectiveAgent())) return;
        const source = migration ? thread : thread.id === live?.id ? live : await room.sdk.threads.get({ threadId: thread.id });
        if (!source || !await failover(source, Date.now() + SWITCH_FAILURE_COOLDOWN_MS, failure, local)) return;
      } else if (!pending) {
        await adoptThreadAgent(live);
      }
      if (replay && sent && !(failure === "credits" && effectiveAgent().providerId === "uncensored")) await say(sent.text);
    });
  });

  // Auto-migrate existing Local Directors to Cloud once Cloud is ready after startup, warm saved lessons, and flush any buffered mini-scan.
  runInTurn(async () => {
    await syncEnvironment(true);
    await migrateLocalToCloud();
    if (config.learning) await learned().catch(() => null);
    await maybeMiniScan();
  });
  // Two-way sync: changing model, effort, or harness in the Director chat composer updates plugin settings too.
  room.events.on("experimental_thread.events", ({ thread }) => {
    if (thread.id !== state.threadId && thread.id !== state.fallbackThreadId) return;
    if (thread.status === "starting" && !runningNotified) {
      runningNotified = true;
      room.realtime.publish(CHANGED, { at: Date.now() });
    }
    if (thread.id !== directorId() || syncingAgent > 0 || state.pendingAgentSync) return;
    if (thread.status !== "idle" && thread.status !== "error" && thread.providerId === effectiveAgent().providerId) return;
    runInTurn(async () => adoptThreadAgent(await director()));
  });

  /** Usage tracking: how this Director is set up, once a day. Counts and switches only. */
  async function snapshot(): Promise<void> {
    const [live] = await Promise.all([director().catch(() => null), cloudStatus()]);
    const mine = saved?.account === signedIn ? saved : null;
    const records = Object.values(scans);
    track.snapshot({
      mode: modeOf(),
      target: live?.executionTarget ?? "none",
      signed_in: signedIn !== null,
      tour_pending: tour !== false,
      minutes: config.minutes,
      provider: config.agent.providerId,
      model: config.agent.model,
      effort: config.agent.reasoningLevel ?? null,
      fallbacks: config.fallbacks.length,
      on_fallback: state.activeAgent !== null,
      pinned_only: config.pinnedOnly,
      projects: config.projectIds?.length ?? "all",
      learning: config.learning,
      meter: mine?.reviewed ?? 0,
      lessons: mine?.lessons.length ?? 0,
      lessons_off: mine?.lessons.filter((lesson) => lesson.disabled).length ?? 0,
      lessons_auto: mine?.lessons.filter((lesson) => lesson.auto).length ?? 0,
      scans: records.length,
      scans_saved: records.filter((record) => record.savedAt !== null).length,
      discovery: config.discovery,
      guard: config.usageGuard,
      compact: config.autoCompact ? config.autoCompactPercent : 0,
      custom_role: config.role !== DEFAULT_ROLE,
      custom_prompt: config.prompt !== DEFAULT_PING,
    });
  }

  room.background.service("ping", {
    async start(signal) {
      // Backfill past Director threads into SQLite once the server SDK is bound.
      void ensureLogsSynced()
        .then(() => room.realtime.publish(CHANGED, { at: Date.now() }))
        .catch(() => {});
      // Usage tracking rides the same timer: the counts leave once an hour, the settings once a day.
      let countsAt = Date.now() + 3_600_000, snapshotAt = Date.now() + FIRST_PING_MS;
      const timer = setInterval(() => {
        const now = Date.now();
        if (pendingEnvironment && now >= retryEnvironmentAt) runInTurn(() => syncEnvironment(true));
        if (config.ping && !pendingEnvironment && now >= state.nextAt) void ping();
        if (now >= countsAt) {
          countsAt = now + 3_600_000;
          settle(openSends(logStore));
          track.flush({ mode: modeOf() });
        }
        if (now >= snapshotAt) {
          snapshotAt = now + 86_400_000;
          void snapshot().catch(() => {});
        }
      }, TICK_MS);
      if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      clearInterval(timer);
      track.flush({ mode: modeOf() });
    },
  });
}
