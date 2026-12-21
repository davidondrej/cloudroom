import {
  COMPUTER,
  DEFAULT_PROMPT_SUGGESTION_PROMPT,
  DIRECTOR_PLUGIN_ID,
  PERSONAL_PROJECT_ID,
  PROMPT_HISTORY_ENTRY_LIMIT,
  type PromptInput,
} from "@cloudroom/domain";
import { appToast } from "@/components/ui/app-toast";
import { sidebarNavigationQueryKey } from "@/hooks/queries/query-keys";
import { appQueryClient } from "@/lib/app-query-client";
import { getAppSurface } from "@/lib/app-surface";
import { isVoiceInputBusy } from "@/lib/voice-recording-backup";
import { formatRelativeTime } from "@/lib/relative-time";
import { wsManager } from "@/lib/ws";
import {
  cloudApi,
  cloudModelOptions,
  type CloudModels,
  type CloudUncensoredCatalog,
  CloudError,
  SignedOutError,
  type CloudAttachmentRef,
  type CloudCreate,
  type CloudProjectSummary,
  type CloudThreadSummary,
} from "./cloud-api";
import { CloudAttachments } from "./cloud-attachments";
import { CloudAutomations } from "./cloud-automations";
import { CloudDirector } from "./cloud-director";
import {
  currentAwakeSeq,
  getCloudThreadAwake,
  setCloudThreadAwake,
} from "./cloud-image-retry";
import { CloudInteractions } from "./cloud-interactions";
import { macOnline, markMacOff, SAVED_API, startupMac } from "./cloud-mode";
import { CloudPlugins } from "./cloud-plugins";
import {
  CloudPromptSuggestions,
  extractCloudStyleSamples,
} from "./cloud-prompt-suggestion";
import {
  CloudThreadEvents,
  cloudPromptHistory,
  cloudTimeline,
  cloudTurnDetails,
  type CloudQueuedPrompt,
  type CloudRecord,
  type CompletedTurnDisplay,
} from "./cloud-timeline";

type Change =
  | "events-appended"
  | "status-changed"
  | "queue-changed"
  | "interactions-changed";
type Outgoing = {
  requestId: string;
  text: string;
  content: PromptInput[];
  at: number;
  after: number;
};

type Json = Record<string, unknown>;
type CloudQueuedRow = Json & CloudQueuedPrompt;
type ThreadEntry = Json & {
  id: string;
  projectId: string;
  title?: string | null;
  providerId?: string;
};
type Project = Json & { id: string; threads: ThreadEntry[] };
type Sidebar = Json & { projects: Project[]; personalProject: Project };

/** Claude's and Codex's limits from the Mac (the provider-usage plugin). The service worker saves its answers. */
const PROVIDER_USAGE = "/api/v1/plugins/provider-usage/rpc/getUsage";
const THREAD = /^\/api\/v1\/threads\/(thr_[a-z0-9]+)(\/.*)?$/;
const UI_PREFERENCE = /^\/api\/v1\/preferences\/ui\/([^/]+)$/;
const PLUGIN_ASSET = /^\/api\/v1\/plugins\/[^/]+\/assets\//;
const PLUGIN_RPC = /^\/api\/v1\/plugins\/([^/]+)\/rpc\/([^/]+)$/;
const PROJECT_ATTACHMENT =
  /^\/api\/v1\/projects\/([^/]+)\/attachments(\/content)?$/;
const PROJECT_DEFAULTS =
  /^\/api\/v1\/projects\/([^/]+)\/default-execution-options$/;
const INTERACTION_PATH = /^\/interactions\/([^/]+)(?:\/(respond|cancel))?$/;
const CLOUD_THREAD = /^\/api\/v1\/cloudroom\/threads\/(thr_[a-z0-9]+)(\/.*)?$/;
const LIST_TTL_MS = 30_000;
const PROJECTS_TTL_MS = 60_000;
// Safety-net sidebar refresh when the live /__cloud/events socket is closed or unavailable.
const SIDEBAR_REFRESH_MS = 60_000;
const SIGNAL_DEBOUNCE_MS = 400;
const READ_STORAGE_KEY = "cloudroom:mac-off-read-v1";
const PREFS_STORAGE_KEY = "cloudroom:mac-off-prefs-v1";
const READ_MAX_ENTRIES = 500;
const WAKE_MS = 90_000;
const FIRST_ROWS_MS = 1500;
const SAVED_TIMEOUT_MS = 700;
const SAVED_REUSE_MS = 30_000;
const OUTBOX_MS = 10 * 60_000;
const MAC_CHECK_MS = 60_000;
const MATCH_CHARS = 3000;
const MAC_CHECK_MAX_MS = 5 * 60_000;
const WARM_EVERY_MS = 60_000;
const RETRY_SOON_MS = 10_000;
const RETRY_SOON_FOR_MS = 2 * 60_000;
const BUSY_RECHECK_MS = 10_000;
const RETRY_HISTORY_MS = 10_000;
const AUTO_RETRIES = 3;
const UNCENSORED_READY_TTL_MS = 24 * 60 * 60_000;
const UNCENSORED_DENIED_TTL_MS = 10 * 60_000;
const DEFAULT_UNCENSORED_MODEL = "deepseek-v4-1-flash-1214-uncensored";
const REQUEST_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const NEEDS_MAC = `This needs your ${COMPUTER} for now. Open Cloudroom on your ${COMPUTER} and try again.`;

const cloudProvider = (id: string, displayName: string) => ({
  id, pluginId: id, displayName, logoUrl: null,
  maintenance: { health: false, usage: false, installation: false },
  capabilities: {
    supportsThreadArchive: true, supportsThreadRename: true, supportsServiceTier: false,
    supportsNativeUserQuestion: false, supportsFork: false, supportsSessionRewind: false,
    permissionModes: ["full"], modelCatalogScope: "host",
  },
  composerActions: [], completedTurnDisplay: "collapse", available: true,
});
const FALLBACK_CLOUD_PROVIDERS = [
  cloudProvider("claude-code", "Claude Code"),
  cloudProvider("codex", "Codex"),
  cloudProvider("acp-antigravity", "Antigravity"),
  cloudProvider("uncensored", "Uncensored"),
];

function cloudProviders(saved: unknown[] | null, catalog: CloudModels) {
  let list = saved ?? FALLBACK_CLOUD_PROVIDERS;
  if (catalog.uncensored?.models?.length && !list.some(p => object(p).id === "uncensored")) {
    const next = [...list];
    next.splice(Math.min(3, next.length), 0, cloudProvider("uncensored", "Uncensored"));
    list = next;
  }
  return catalog.pi?.length && !list.some(p => object(p).id === "pi")
    ? [...list, cloudProvider("pi", "Pi")]
    : list;
}

const UNCENSORED_LEVEL_ORDER = ["none", "low", "medium", "high", "xhigh", "max"] as const;
const FALLBACK_UNCENSORED_MODELS: Json[] = [
  {
    id: `uncensored/${DEFAULT_UNCENSORED_MODEL}`,
    model: `uncensored/${DEFAULT_UNCENSORED_MODEL}`,
    displayName: "DeepSeek V4.1 Flash 1214 Uncensored",
    description: "",
    isDefault: true,
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: ["none", "low", "high", "max"].map((reasoningEffort) => ({
      reasoningEffort,
      description: `${reasoningEffort} reasoning effort`,
    })),
  },
];

function uncensoredModelOptions(catalog: CloudUncensoredCatalog | undefined): Json[] {
  if (!catalog?.models?.length) return [];
  const models = catalog.models
    .filter((entry) => typeof entry?.id === "string" && entry.id.trim().length > 0)
    .map((entry) => {
      const bareId = entry.id.includes("/") ? entry.id.slice(entry.id.indexOf("/") + 1) : entry.id;
      const fullId = entry.id.includes("/") ? entry.id : `uncensored/${entry.id}`;
      const rawMap = entry.thinkingLevelMap && typeof entry.thinkingLevelMap === "object" ? entry.thinkingLevelMap : null;
      const mapped = rawMap
        ? [...new Set(
            Object.entries(rawMap)
              .filter(([, value]) => typeof value === "string" && value.length > 0)
              .map(([key, value]) => (key === "off" ? "none" : value!)),
          )].filter((level): level is (typeof UNCENSORED_LEVEL_ORDER)[number] =>
            (UNCENSORED_LEVEL_ORDER as readonly string[]).includes(level),
          )
        : [];
      const levels = mapped.length
        ? UNCENSORED_LEVEL_ORDER.filter((level) => mapped.includes(level))
        : (["none", "low", "high", "max"] as const);
      const parameterCount = catalog.parameterCounts?.[bareId];
      const modelInfo = catalog.modelInfo?.[bareId];
      return {
        id: fullId,
        model: fullId,
        displayName: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : bareId,
        description: "",
        ...(typeof parameterCount === "string" && parameterCount.trim() ? { parameterCount: parameterCount.trim() } : {}),
        ...(modelInfo && typeof modelInfo === "object" ? { modelInfo } : {}),
        supportedReasoningEfforts: levels.map((reasoningEffort) => ({
          reasoningEffort,
          description: `${reasoningEffort} reasoning effort`,
        })),
        defaultReasoningEffort: levels.includes("high") ? "high" : levels[0]!,
        isDefault: bareId === DEFAULT_UNCENSORED_MODEL,
      };
    });
  if (models.length > 0 && !models.some((model) => model.isDefault)) {
    models[0]!.isDefault = true;
  }
  return models;
}

// Last resort for a phone without a saved Mac catalog or a running sandbox.
const FALLBACK_CLOUD_MODELS: Record<string, Json[]> = {
  "claude-code": [
    ["claude-opus-5-5[1m]", "Opus 5.5 (1M)", "Opus 5.5 with 1M context"],
    ["claude-opus-5[1m]", "Opus 5 (1M)", "Opus 5 with 1M context"],
    ["claude-sonnet-5", "Sonnet 5", "Sonnet 5 for everyday coding"],
  ].map(([model, displayName, description], index) => ({
    ...offlineModel(model!, index, true), displayName, description,
  })),
  codex: [
    ["gpt-6.1-sol", "GPT-6.1 Sol"],
    ["gpt-6.2-astra", "GPT-6.2 Astra"],
    ["gpt-6.1-terra", "GPT-6.1 Terra"],
  ].map(([model, displayName], index) => ({
    ...offlineModel(model!, index, false), displayName, description: displayName,
  })),
};

function offlineModel(model: string, index: number, claude: boolean) {
  const levels = ["low", "medium", "high", "xhigh"];
  if (claude) levels.push("max");
  return {
    id: model, model, isDefault: index === 0,
    defaultReasoningEffort: index === 2 ? "medium" : "high",
    supportedReasoningEfforts: levels.map(reasoningEffort => ({ reasoningEffort, description: `${reasoningEffort} reasoning effort` })),
  };
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
const empty = () => new Response(null, { status: 204 });
const needsMac = (message = NEEDS_MAC) =>
  json({ message, ok: false, error: { code: "needs_mac", message } }, 422);

const projectDefaultsOf = (
  cloudProject?: CloudProjectSummary | null,
): Json | null =>
  cloudProject?.default_harness && cloudProject?.default_model
    ? {
        providerId: cloudProject.default_harness,
        model: cloudProject.default_model,
        reasoningLevel: cloudProject.default_reasoning ?? "high",
        serviceTier: "default",
        permissionMode: "full",
      }
    : null;

const newProject = (
  id: string | null,
  name: string | null,
  cloudProject?: CloudProjectSummary,
): Project => ({
  id: id ?? PERSONAL_PROJECT_ID,
  kind: id === null ? "personal" : "standard",
  name: name ?? cloudProject?.name ?? "Personal",
  gitRemoteUrl: cloudProject?.repository ?? null,
  createdAt: 0,
  updatedAt: 0,
  sources: [],
  defaultExecutionOptions: projectDefaultsOf(cloudProject),
  threads: [],
});

const NO_ACTIVITY = {
  activeBackgroundAgentCount: 0,
  activeBackgroundCommandCount: 0,
  activeGoalCount: 0,
  activePlanModeCount: 0,
  activeWorkflowCount: 0,
};

interface ReadState {
  baseline: number;
  read: Record<string, number>;
}

function loadReadState(): ReadState {
  const now = Date.now();
  try {
    const raw = window.localStorage.getItem(READ_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { baseline?: unknown; read?: unknown };
      const baseline =
        typeof parsed.baseline === "number" && Number.isFinite(parsed.baseline)
          ? parsed.baseline
          : now;
      const read: Record<string, number> = {};
      if (parsed.read && typeof parsed.read === "object") {
        for (const [k, v] of Object.entries(
          parsed.read as Record<string, unknown>,
        )) {
          if (typeof v === "number" && Number.isFinite(v)) read[k] = v;
        }
      }
      return { baseline, read };
    }
  } catch {
    // Ignore storage errors (private mode / tests).
  }
  const initial: ReadState = { baseline: now, read: {} };
  saveReadState(initial);
  return initial;
}

function saveReadState(state: ReadState): void {
  try {
    const entries = Object.entries(state.read);
    const trimmed =
      entries.length > READ_MAX_ENTRIES
        ? Object.fromEntries(
            entries
              .sort((a, b) => b[1] - a[1])
              .slice(0, READ_MAX_ENTRIES),
          )
        : state.read;
    window.localStorage.setItem(
      READ_STORAGE_KEY,
      JSON.stringify({ baseline: state.baseline, read: trimmed }),
    );
  } catch {
    // Ignore storage errors.
  }
}

function loadPreferences(): Json {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    return raw ? object(JSON.parse(raw)) : {};
  } catch {
    return {};
  }
}

function savePreferences(preferences: Json): void {
  try {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(preferences));
  } catch {
    // Ignore storage errors.
  }
}

const parseMs = (iso: string | null | undefined): number => {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
};

const statusFromSummary = (
  summary: CloudThreadSummary | undefined,
): "active" | "error" | "idle" => {
  if (summary?.turn_state === "working") return "active";
  if (summary?.turn_state === "error") return "error";
  return "idle";
};

const cloudEntry = (
  thread: CloudThreadSummary,
  projectId: string,
  parentThreadId: string | null,
  lastReadAt: number,
): ThreadEntry => {
  const wokeAt = parseMs(thread.woke_at);
  const lastTurnAt = parseMs(thread.last_turn_at);
  // Prefer actual turn completion time for unread/attention; fall back to woke_at only for older Cores without last_turn_at.
  const attentionAt = lastTurnAt || wokeAt;
  const at = Math.max(wokeAt, lastTurnAt) || parseMs(thread.created_at);
  const pinnedAt = parseMs(thread.pinned_at) || null;
  const status = statusFromSummary(thread);
  return {
    id: thread.thread_id,
    projectId,
    environmentId: null,
    executionTarget: "cloud",
    providerId: thread.harness || "claude-code",
    title: thread.title,
    titleFallback: null,
    sectionId: null,
    status,
    parentThreadId,
    sourceThreadId: null,
    originKind: null,
    originPluginId: null,
    visibility: "visible",
    archivedAt: null,
    pinnedAt,
    deletedAt: null,
    lastReadAt,
    latestAttentionAt: attentionAt,
    createdAt: wokeAt || at,
    updatedAt: at,
    queuedWork: "none",
    pinSortKey: null,
    hasPendingInteraction: thread.turn_state === "waiting",
    activity: NO_ACTIVITY,
    environmentBranchName: null,
    environmentHostId: null,
    environmentName: null,
    environmentPath: null,
    environmentProviderId: null,
    environmentIsWorktree: false,
    environmentWorkspaceDisplayKind: "other",
  };
};
const object = (value: unknown): Json =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : {};

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function createSoon(body: CloudCreate): Promise<CloudThreadSummary> {
  const until = Date.now() + RETRY_SOON_FOR_MS;
  for (;;) {
    try {
      return await cloudApi.create(body);
    } catch (failure) {
      if (
        !(failure instanceof CloudError) ||
        failure.code !== "retry_soon" ||
        Date.now() + RETRY_SOON_MS > until
      )
        throw failure;
      await new Promise((resolve) => setTimeout(resolve, RETRY_SOON_MS));
    }
  }
}

function queuedPromptContent(
  text: string,
  attachments?: readonly CloudAttachmentRef[],
): PromptInput[] {
  const content: PromptInput[] = [];
  if (text.trim()) content.push({ type: "text", text, mentions: [] });
  for (const att of attachments ?? []) {
    if (!att.path) continue;
    content.push(
      att.kind === "image"
        ? { type: "localImage", path: att.path }
        : { type: "localFile", path: att.path, ...(att.name ? { name: att.name } : {}) },
    );
  }
  return content.length ? content : [{ type: "text", text, mentions: [] }];
}

function projectWorkspacePath(project: CloudProjectSummary): string | null {
  if (project.folder && !project.folder.includes("/")) {
    return `/code/${project.folder}`;
  }
  if (project.workspace === "root") return "/code";
  if (project.workspace && !project.workspace.includes("/")) {
    return `/code/${project.workspace}`;
  }
  return null;
}

class CloudThread {
  readonly events: CloudThreadEvents;
  private ready: Promise<void> | null = null;
  private inflight: Promise<void> | null = null;
  private historyLoaded = false;
  private followAfterLoad = false;
  private unlisten: (() => void) | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private delay = 2000;
  private wakeDelay = 2000;
  private wakingUntil = 0;
  private announced = 0;
  private announceTimer: ReturnType<typeof setTimeout> | undefined;
  private outbox: Outgoing[] = [];
  private started = 0;

  constructor(
    readonly id: string,
    private readonly changed: (id: string, changes: Change[]) => void,
    private readonly onRecords: (
      records: readonly CloudRecord[],
      live: boolean,
    ) => void,
    private readonly onAsleep: () => void,
    private readonly onWorkspace: () => void,
  ) {
    this.events = new CloudThreadEvents(id);
  }

  async send(
    text: string,
    requestId: string | undefined,
    surface?: string,
    attachments?: readonly CloudAttachmentRef[],
    serviceTier?: string,
  ) {
    const content = queuedPromptContent(text, attachments);
    const outgoing: Outgoing | null =
      requestId && this.historyLoaded
        ? {
            requestId,
            text: text.trim(),
            content,
            at: Date.now(),
            after: this.events.promptLog.length,
          }
        : null;
    await cloudApi.send(
      this.id,
      text,
      requestId,
      surface,
      attachments,
      serviceTier,
    );
    setCloudThreadAwake(this.id, true);
    if (outgoing && !this.logged(outgoing)) this.outbox.push(outgoing);
    if (this.historyLoaded) {
      this.keepFollowing();
      this.listen();
    } else {
      this.followAfterLoad = true;
      if (!this.inflight) {
        this.autoRetries = 0;
        this.ready = null;
      }
      void this.loaded().catch(() => {
        this.keepFollowing();
        this.listen(true);
      });
    }
    if (!outgoing) return null;
    const waiting =
      this.outbox.includes(outgoing) ||
      this.events.waiting.has(outgoing.requestId);
    return waiting
      ? this.row(outgoing.requestId, outgoing.content, outgoing.at)
      : null;
  }

  queued(): CloudQueuedRow[] {
    this.outbox = this.outbox.filter(
      (item) => Date.now() - item.at < OUTBOX_MS,
    );
    return [
      ...[...this.events.waiting].map(([id, item]) =>
        this.row(id, item.content, item.at),
      ),
      ...this.outbox
        .filter((item) => !this.known(item.requestId))
        .map((item) => this.row(item.requestId, item.content, item.at)),
    ];
  }

  private known(requestId: string | undefined) {
    return (
      requestId !== undefined &&
      this.events.promptLog.some((prompt) => prompt.requestId === requestId)
    );
  }

  private logged(item: Outgoing) {
    return this.events.promptLog.some(
      (prompt, index) =>
        prompt.requestId === item.requestId ||
        (index >= item.after &&
          prompt.text.slice(0, MATCH_CHARS) ===
            item.text.slice(0, MATCH_CHARS)),
    );
  }

  private row(id: string, content: readonly PromptInput[], at: number): CloudQueuedRow {
    return {
      id,
      initiator: "user",
      senderThreadId: null,
      threadId: this.id,
      content,
      model: this.events.model || "cloud",
      reasoningLevel: "medium",
      permissionMode: "full",
      serviceTier: "default",
      sendAt: null,
      waitingOn: null,
      failureReason: null,
      payload: { kind: "inline" },
      editable: false,
      createdAt: at,
      updatedAt: at,
    };
  }

  private add(
    records: Parameters<CloudThreadEvents["add"]>[0],
    live = true,
  ) {
    this.onRecords(records, live);
    const prevWorkspace = this.events.workspacePath;
    const waiting = this.events.waitingVersion;
    const startedBefore = this.started;
    if (this.events.add(records)) this.announce();
    if (this.events.workspacePath && this.events.workspacePath !== prevWorkspace) {
      this.onWorkspace();
    }
    const before = this.outbox.length;
    const log = this.events.promptLog;
    for (let index = this.started; index < log.length; index++) {
      const prompt = log[index]!;
      const byId = this.outbox.findIndex(
        (item) => item.requestId === prompt.requestId,
      );
      const match =
        byId !== -1
          ? byId
          : this.outbox.findIndex(
              (item) =>
                index >= item.after &&
                item.text.slice(0, MATCH_CHARS) ===
                  prompt.text.slice(0, MATCH_CHARS),
            );
      if (match !== -1) this.outbox.splice(match, 1);
    }
    this.started = this.events.promptLog.length;
    if (
      this.outbox.length !== before ||
      this.events.waitingVersion !== waiting ||
      this.started !== startedBefore
    )
      this.changed(this.id, ["queue-changed"]);
  }

  private autoRetries = 0;

  retryHistory() {
    if (this.autoRetries >= AUTO_RETRIES) {
      appToast.error("Couldn't load this thread. Open it again to retry.");
      return;
    }
    this.autoRetries++;
    setTimeout(() => this.announce(), RETRY_HISTORY_MS + 100);
  }

  loaded(): Promise<void> {
    if (this.ready) return this.ready;
    const ready: Promise<void> = this.load().catch((failure: unknown) => {
      setTimeout(() => {
        if (this.ready === ready) this.ready = null;
      }, RETRY_HISTORY_MS);
      this.retryHistory();
      throw failure;
    });
    this.ready = ready;
    return ready;
  }

  load(): Promise<void> {
    if (this.inflight) return this.inflight;
    const pending = this.runLoad().finally(() => {
      if (this.inflight === pending) this.inflight = null;
    });
    this.inflight = pending;
    return pending;
  }

  private async runLoad(): Promise<void> {
    const seq = currentAwakeSeq();
    const history = await cloudApi
      .history(this.id, this.events.cursor)
      .catch((failure: unknown) => {
        if (failure instanceof SignedOutError) window.location.reload();
        throw failure;
      });
    this.add(history.records, false);
    setCloudThreadAwake(this.id, history.awake, seq);
    if (!history.awake) this.onAsleep();
    this.historyLoaded = true;
    this.autoRetries = 0;
    this.ready = Promise.resolve();
    const sent = this.followAfterLoad;
    this.followAfterLoad = false;
    if (sent) this.keepFollowing();
    if (sent && this.streaming) return;
    if (sent || history.awake || Date.now() < this.wakingUntil)
      this.listen(true);
  }

  refresh() {
    if (!this.inflight) void this.load().catch(() => undefined);
  }

  keepFollowing() {
    this.wakingUntil = Date.now() + WAKE_MS;
    this.wakeDelay = 2000;
  }

  listenIfLoaded() {
    if (this.historyLoaded) this.listen();
  }

  get streaming() {
    return this.unlisten !== null;
  }

  listen(restart = false) {
    if (this.unlisten && !restart) return;
    if (document.visibilityState !== "visible") return;
    this.pause();
    this.unlisten = cloudApi.listen(this.id, this.events.cursor, {
      open: () => {
        this.delay = 2000;
      },
      records: (records) => {
        if (records.length > 0) setCloudThreadAwake(this.id, true);
        this.add(records);
      },
      asleep: () => {
        this.unlisten = null;
        setCloudThreadAwake(this.id, false);
        this.onAsleep();
        if (Date.now() >= this.wakingUntil) return;
        this.retryLater(this.wakeDelay);
        this.wakeDelay = Math.min(this.wakeDelay * 1.5, 15_000);
      },
      error: () => {
        this.unlisten = null;
        this.retryLater(this.delay);
        this.delay = Math.min(this.delay * 2, 30_000);
      },
    });
  }

  private retryLater(delay: number) {
    if (document.visibilityState !== "visible") return;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.listen(), delay);
  }

  pause() {
    clearTimeout(this.retry);
    this.unlisten?.();
    this.unlisten = null;
  }

  private announce() {
    const now = Date.now();
    if (now - this.announced < 250) {
      clearTimeout(this.announceTimer);
      this.announceTimer = setTimeout(() => this.announce(), 250);
      return;
    }
    this.announced = now;
    this.changed(this.id, ["events-appended", "status-changed"]);
  }
}

class CloudServer {
  private readonly threads = new Map<string, CloudThread>();
  private readonly readState: ReadState = loadReadState();
  private readonly summaryById = new Map<string, CloudThreadSummary>();
  private readonly projectNameById = new Map<string, string>();
  private readonly projectWorkspaceById = new Map<string, string>();
  private readonly tabs = new Map<string, Json>();
  private readonly plugins: CloudPlugins;
  private readonly attachments = new CloudAttachments();
  private readonly interactions: CloudInteractions;
  private readonly automations: CloudAutomations;
  private readonly director: CloudDirector;
  private readonly promptSuggestions: CloudPromptSuggestions;
  private busy = 0;
  private warmedAt = 0;
  private unsubscribeEvents: (() => void) | null = null;
  private signalTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly preferences: Json = loadPreferences();
  private readonly savedCopies = new Map<
    string,
    { at: number; value: Promise<Json | null> }
  >();
  private list: { at: number; value: Promise<CloudThreadSummary[]> } | null =
    null;
  private projectsList: {
    at: number;
    value: Promise<CloudProjectSummary[]>;
  } | null = null;
  private uncensoredGrant: { value: Json; until: number } | null = null;
  private uncensoredSeq = 0;

  constructor(private readonly network: typeof fetch) {
    this.plugins = new CloudPlugins(network);
    this.interactions = new CloudInteractions((threadId) =>
      this.emitThreadChanges(threadId, [
        "interactions-changed",
        "status-changed",
      ]),
    );
    this.automations = new CloudAutomations({
      getThreadSummary: (id) => this.summaryById.get(id),
      getProjectName: (projectId) => this.projectNameById.get(projectId) ?? null,
    });
    this.director = new CloudDirector({
      readAtFor: (id) => this.readAtFor(id),
      statusFor: (id, summary) =>
        this.threads.get(id)?.events.working ? "active" : statusFromSummary(summary),
      listProjects: async () =>
        (await this.cloudProjects()).map((p) => ({ id: p.project_id, name: p.name })),
      onChanged: () => this.notifyDirectorChanged(),
    });
    this.promptSuggestions = new CloudPromptSuggestions({
      getPreferences: async () => {
        const merged = {
          ...object((await this.saved("/api/v1/preferences/ui"))?.preferences),
          ...this.preferences,
        };
        const enabled =
          object(merged["promptSuggestions.enabled"]).value !== false;
        const rawPrompt = object(merged["promptSuggestions.prompt"]).value;
        const custom = typeof rawPrompt === "string" ? rawPrompt.trim() : "";
        return {
          enabled,
          prompt:
            custom && custom !== DEFAULT_PROMPT_SUGGESTION_PROMPT.trim()
              ? custom
              : undefined,
        };
      },
      getPurpose: async (threadId) => {
        const entry =
          (await this.saved(`/api/v1/threads/${threadId}`)) ??
          (await this.savedEntry(threadId));
        const text = object(entry?.purpose).text;
        return typeof text === "string" && text.trim()
          ? text.trim()
          : undefined;
      },
      getStyleSamples: (excludeThreadId) =>
        extractCloudStyleSamples(
          [...this.threads.entries()]
            .filter(([id]) => !this.summaryById.get(id)?.parent_thread_id)
            .map(([id, thread]) => ({
              id,
              events: thread.events.events,
            })),
          excludeThreadId,
        ),
      getThreadEvents: async (threadId) => {
        if (this.summaryById.get(threadId)?.parent_thread_id) return null;
        const thread = this.threads.get(threadId);
        if (!thread) return null;
        await thread.loaded().catch(() => undefined);
        return thread.events.events;
      },
      isIdle: (threadId) =>
        this.status(threadId) === "idle" &&
        (this.threads.get(threadId)?.queued().length ?? 0) === 0,
      request: (body, signal) => cloudApi.promptSuggestion(body, signal),
    });
  }

  private emitThreadChanges(id: string, changes: Change[]): void {
    wsManager.handleIncomingMessage(
      JSON.stringify({
        type: "changed",
        entity: "thread",
        id,
        changes,
      }),
    );
    if (this.director.isThread(id) && changes.includes("status-changed")) {
      this.notifyDirectorChanged();
    }
  }

  private notifyDirectorChanged(invalidate = false): void {
    if (invalidate) this.director.invalidate();
    if (!this.director.hasLoaded()) return;
    wsManager.handleIncomingMessage(
      JSON.stringify({
        type: "plugin-signal",
        pluginId: DIRECTOR_PLUGIN_ID,
        channel: "changed",
        payload: null,
      }),
    );
  }

  private summaryFor(id: string): CloudThreadSummary | undefined {
    return this.summaryById.get(id) ?? this.director.summaryFor(id);
  }

  install() {
    document.documentElement.dataset.cloudroomCloudOnly = "true";
    const network = this.network;
    window.fetch = (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (
        url.origin !== window.location.origin ||
        !url.pathname.startsWith("/api/v1/")
      ) {
        return network(input, init);
      }
      const write = request.method !== "GET";
      if (write) this.busy++;
      return this.handle(request, url)
        .finally(() => {
          if (write) this.busy--;
        })
        .catch((failure: unknown) => {
          if (failure instanceof SignedOutError) window.location.reload();
          if (request.signal.aborted) throw failure;
          return json(
            {
              message:
                failure instanceof Error
                  ? failure.message
                  : "Cloudroom is unreachable.",
            },
            503,
          );
        });
    };
    wsManager.runWithoutSocket();
    const reloadIfMacBack = () =>
      void macOnline().then((online) => {
        if (!online) return;
        if (this.busy === 0 && !isVoiceInputBusy()) window.location.reload();
        else setTimeout(reloadIfMacBack, BUSY_RECHECK_MS);
      });
    const checkMac = (delay: number) =>
      setTimeout(() => {
        if (document.visibilityState === "visible") reloadIfMacBack();
        checkMac(Math.min(delay * 2, MAC_CHECK_MAX_MS));
      }, delay);
    checkMac(MAC_CHECK_MS);
    // Safety-net refresh if the live /__cloud/events socket drops or isn't supported yet.
    setInterval(() => {
      if (document.visibilityState === "visible") this.refreshSidebar();
    }, SIDEBAR_REFRESH_MS);
    const connectEvents = () => {
      this.unsubscribeEvents?.();
      this.unsubscribeEvents = cloudApi.subscribeEvents(() =>
        this.scheduleSidebarRefresh(),
      );
    };
    if (document.visibilityState === "visible") connectEvents();
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") {
        this.unsubscribeEvents?.();
        this.unsubscribeEvents = null;
        for (const thread of this.threads.values()) thread.pause();
        return;
      }
      reloadIfMacBack();
      connectEvents();
      this.list = null;
      this.refreshSidebar();
      this.notifyDirectorChanged(true);
      for (const thread of this.threads.values()) thread.refresh();
    });
  }

  private scheduleSidebarRefresh() {
    clearTimeout(this.signalTimer);
    this.signalTimer = setTimeout(() => {
      this.list = null;
      this.refreshSidebar();
      this.notifyDirectorChanged(true);
      for (const thread of this.threads.values()) {
        if (!thread.streaming) thread.refresh();
      }
    }, SIGNAL_DEBOUNCE_MS);
  }

  private readAtFor(id: string): number {
    return Object.hasOwn(this.readState.read, id)
      ? this.readState.read[id]!
      : this.readState.baseline;
  }

  private markRead(id: string, at: number): void {
    this.readState.read[id] = at;
    saveReadState(this.readState);
    if (this.director.isThread(id)) this.notifyDirectorChanged();
  }

  private refreshSidebar() {
    void appQueryClient.invalidateQueries({
      queryKey: sidebarNavigationQueryKey(),
    });
  }

  private async handle(request: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    const thread = THREAD.exec(path);
    const cloudThread = CLOUD_THREAD.exec(path);
    if (path === PROVIDER_USAGE && request.method === "POST") return json(await this.savedProviderUsage());
    if (request.method === "GET") {
      if (path === "/api/v1/sidebar-bootstrap")
        return json(await this.sidebar());
      if (path === "/api/v1/projects")
        return json(await this.projectsEndpoint(url));
      if (path === "/api/v1/cloudroom")
        return json(await this.cloudroomConnection());
      if (path === "/api/v1/cloudroom/account")
        return json(await this.account());
      if (path === "/api/v1/hosts") return json(await this.hosts(url));
      if (path === "/api/v1/system/version")
        return json(await this.systemVersion());
      if (path === "/api/v1/system/providers")
        return json(await this.systemProviders(url));
      if (path === "/api/v1/system/execution-options")
        return json(await this.systemExecutionOptions(url));
      if (path === "/api/v1/system/providers/state") {
        const catalog = await this.cloudCatalog();
        const { connected } = catalog;
        if (!connected) return json(await this.saved(url.pathname + url.search) ?? { providers: [] });
        // Keep picker order. The shared composer chooses the first ready agent when no preference is set.
        const providers = cloudProviders(await this.savedArray("/api/v1/system/providers"), catalog);
        return json({ providers: providers.map(object)
          .filter(({ id }) => typeof id === "string" && connected.includes(id))
          .map(({ id, displayName }) => ({
            providerId: id, displayName, status: "ready", statusMessage: null,
            accountEmail: null, planLabel: null, installedVersion: null, minimumSupportedVersion: null,
            canInstall: false, canUpdate: false, loginCommand: null,
          })) });
      }
      if (
        path === "/api/v1/system/environment-providers" ||
        path === "/api/v1/system/machine-providers"
      )
        return json(
          (await this.saved(url.pathname + url.search)) ?? { providers: [] },
        );
      if (path === "/api/v1/plugins") {
        const result = await this.plugins.list(await this.saved(path));
        if (url.searchParams.get("enabled") === "true") {
          return json({
            plugins: result.plugins.filter((p) => p.enabled !== false),
          });
        }
        return json(result);
      }
      if (PLUGIN_ASSET.test(path)) return this.network(request);
      const projectAttachment = PROJECT_ATTACHMENT.exec(path);
      if (projectAttachment && projectAttachment[2] === "/content") {
        return this.attachments.content(url.searchParams.get("path"));
      }
      const projectDefaults = PROJECT_DEFAULTS.exec(path);
      if (projectDefaults) {
        const projectId = decodeURIComponent(projectDefaults[1]!);
        const synced = (await this.cloudProjects()).find(
          (p) => p.project_id === projectId,
        );
        const fromCloud = projectDefaultsOf(synced);
        if (fromCloud) return json(fromCloud);
        return json((await this.saved(path)) ?? null);
      }
      if (path === "/api/v1/preferences/ui") {
        const saved = object((await this.saved(path))?.preferences);
        return json({ preferences: { ...saved, ...this.preferences } });
      }
      if (thread) return this.threadGet(thread[1], thread[2] ?? "", url);
      if (cloudThread)
        return this.cloudThreadGet(cloudThread[1], cloudThread[2] ?? "");
      return (await this.copy(request, SAVED_TIMEOUT_MS)) ?? needsMac();
    }
    const onMac =
      thread &&
      [
        "",
        "/send",
        "/stop",
        "/archive-all",
        "/unarchive",
        "/pin",
        "/unpin",
      ].includes(thread[2] ?? "")
        ? await this.onMac(thread[1])
        : null;
    if (onMac) return onMac;
    if (thread && thread[2] === "/send") {
      const body = object(await request.json().catch(() => null));
      const parsed = this.attachments.parseInput(body);
      if (parsed instanceof Response) return parsed;
      const requestId =
        typeof body.requestId === "string" && REQUEST_ID.test(body.requestId)
          ? body.requestId
          : undefined;
      const uploaded = parsed.staged.length
        ? await this.attachments.uploadToThread(thread[1], parsed.staged)
        : undefined;
      const serviceTier =
        body.serviceTier === "fast" || body.serviceTier === "default"
          ? body.serviceTier
          : undefined;
      const queuedMessage = await this.thread(thread[1]).send(
        parsed.text,
        requestId,
        await this.usageSurface(),
        uploaded,
        serviceTier,
      );
      this.markRead(thread[1], Date.now());
      return json(
        queuedMessage
          ? { ok: true, delivery: "queued", queuedMessage }
          : { ok: true, delivery: "sent" },
      );
    }
    const interactionMatch = thread ? INTERACTION_PATH.exec(thread[2] ?? "") : null;
    if (
      thread &&
      interactionMatch &&
      interactionMatch[2] &&
      request.method === "POST"
    ) {
      const interactionId = decodeURIComponent(interactionMatch[1]!);
      if (interactionMatch[2] === "respond") {
        const body = object(await request.json().catch(() => null));
        try {
          const resolved = await this.interactions.respond(
            thread[1],
            interactionId,
            body.value,
          );
          return resolved
            ? json(resolved)
            : json({ message: "Interaction not found." }, 404);
        } catch (error) {
          return json(
            {
              message:
                error instanceof Error
                  ? error.message
                  : "Could not submit interaction.",
            },
            error instanceof CloudError ? error.status : 400,
          );
        }
      }
      if (interactionMatch[2] === "cancel") {
        try {
          const cancelled = await this.interactions.cancel(
            thread[1],
            interactionId,
          );
          return cancelled
            ? json(cancelled)
            : json({ message: "Interaction not found." }, 404);
        } catch (error) {
          return json(
            {
              message:
                error instanceof Error
                  ? error.message
                  : "Could not cancel interaction.",
            },
            error instanceof CloudError ? error.status : 502,
          );
        }
      }
    }
    if (thread && (thread[2] === "/read" || thread[2] === "/unread")) {
      this.markRead(thread[1], thread[2] === "/read" ? Date.now() : 0);
      return this.threadGet(thread[1], "", url);
    }
    if (thread && thread[2] === "/stop") {
      await cloudApi.stop(thread[1]);
      this.thread(thread[1]).listenIfLoaded();
      return json({ ok: true, cancelledRetries: 0 });
    }
    if (thread && thread[2] === "/archive-all" && request.method === "POST") {
      const includeLive = url.searchParams.get("includeLive") !== "false";
      const result = await cloudApi.archive(thread[1], includeLive);
      const archivedThreadIds = result.archivedThreadIds?.length
        ? result.archivedThreadIds
        : [thread[1]];
      for (const id of archivedThreadIds) this.summaryById.delete(id);
      this.list = null;
      this.refreshSidebar();
      return json({
        ok: true,
        archivedThreadIds,
        ...(result.keptLiveThreadIds?.length
          ? { keptLiveThreadIds: result.keptLiveThreadIds }
          : {}),
      });
    }
    if (thread && thread[2] === "/unarchive" && request.method === "POST") {
      await cloudApi.unarchive(thread[1]);
      this.list = null;
      this.refreshSidebar();
      return json({ ok: true, unarchivedThreadIds: [thread[1]] });
    }
    if (
      thread &&
      (thread[2] === "/pin" || thread[2] === "/unpin") &&
      request.method === "POST"
    ) {
      const pinned = thread[2] === "/pin";
      await cloudApi.pin(thread[1], pinned);
      const summary = this.summaryById.get(thread[1]);
      if (summary) summary.pinned_at = pinned ? new Date().toISOString() : null;
      this.list = null;
      this.refreshSidebar();
      return this.threadGet(thread[1], "", url);
    }
    if (thread && (thread[2] ?? "") === "" && request.method === "PATCH") {
      const body = object(await request.json().catch(() => null));
      const providerId =
        typeof body.providerId === "string" && body.providerId.trim()
          ? body.providerId.trim()
          : undefined;
      const currentProvider = this.summaryFor(thread[1])?.harness ?? null;
      const sameProvider =
        providerId === currentProvider ||
        (providerId === "claude-code" && currentProvider === "claude");
      if (body.resend === true || (providerId && !sameProvider)) {
        return needsMac(
          `Switching agents on an existing thread needs your ${COMPUTER} for now.`,
        );
      }
      const title =
        typeof body.title === "string" && body.title.trim()
          ? body.title.trim()
          : undefined;
      const model =
        typeof body.model === "string" && body.model.trim()
          ? body.model.trim()
          : undefined;
      const reasoning =
        typeof body.reasoningLevel === "string" && body.reasoningLevel.trim()
          ? body.reasoningLevel.trim()
          : undefined;
      if (!title && !model && !reasoning) return needsMac();
      if (title) {
        await cloudApi.rename(thread[1], title);
        const summary = this.summaryFor(thread[1]);
        if (summary) summary.title = title;
      }
      if (model || reasoning) {
        await cloudApi.setModel(thread[1], {
          ...(model ? { model } : {}),
          ...(reasoning ? { reasoning } : {}),
        });
        const summary = this.summaryFor(thread[1]);
        if (summary) {
          if (model) summary.model = model;
          if (reasoning) summary.reasoning = reasoning;
        }
      }
      this.list = null;
      this.refreshSidebar();
      return this.threadGet(thread[1], "", url);
    }
    if (thread && (thread[2] ?? "") === "" && request.method === "DELETE") {
      await cloudApi.delete(thread[1]);
      this.summaryById.delete(thread[1]);
      this.threads.get(thread[1])?.pause();
      this.threads.delete(thread[1]);
      this.list = null;
      this.refreshSidebar();
      return json({ ok: true });
    }
    if (thread && thread[2] === "/tabs" && request.method === "PUT") {
      const body = object(await request.json().catch(() => null));
      const saved = {
        revision: Number(body.expectedRevision ?? 0) + 1,
        tabs: Array.isArray(body.tabs) ? body.tabs : [],
      };
      this.tabs.set(thread[1], saved);
      void this.savedCache()
        .then((cache) => cache?.put(path, json(saved)))
        .catch(() => undefined);
      return json(saved);
    }
    const preference = UI_PREFERENCE.exec(path);
    if (preference && request.method === "PUT") {
      const body = object(await request.json().catch(() => null));
      const key = decodeURIComponent(preference[1]!);
      const entry = {
        revision: Number(body.expectedRevision ?? 0) + 1,
        value: body.value ?? null,
      };
      this.preferences[key] = entry;
      savePreferences(this.preferences);
      void Promise.all([
        this.savedCache(),
        this.saved("/api/v1/preferences/ui"),
      ])
        .then(([cache, saved]) =>
          cache?.put(
            "/api/v1/preferences/ui",
            json({
              preferences: {
                ...object(saved?.preferences),
                ...this.preferences,
              },
            }),
          ),
        )
        .catch(() => undefined);
      return json({ key, ...entry });
    }
    const pluginRpc = PLUGIN_RPC.exec(path);
    if (pluginRpc && request.method === "POST") {
      const pluginId = decodeURIComponent(pluginRpc[1]!);
      const method = decodeURIComponent(pluginRpc[2]!);
      if (pluginId === "automations") {
        const rpcInput = await request.json().catch(() => null);
        return this.automations.handleRpc(method, rpcInput);
      }
      if (pluginId === DIRECTOR_PLUGIN_ID) {
        const rpcInput = await request.json().catch(() => null);
        return this.director.handleRpc(method, rpcInput);
      }
      return needsMac();
    }
    if (path === "/api/v1/threads" && request.method === "POST")
      return this.create(object(await request.json().catch(() => null)));
    const projectAttachment = PROJECT_ATTACHMENT.exec(path);
    if (
      projectAttachment &&
      !projectAttachment[2] &&
      request.method === "POST"
    ) {
      return this.attachments.stage(request);
    }
    if (
      path === "/api/v1/cloudroom/account/antigravity" &&
      request.method === "POST"
    ) {
      const body = object(await request.json().catch(() => null));
      try {
        return json(await cloudApi.antigravity(body, request.signal));
      } catch (error) {
        if (error instanceof CloudError) {
          return json({ message: error.message }, error.status);
        }
        throw error;
      }
    }
    if (
      path === "/api/v1/cloudroom/account/uncensored" &&
      request.method === "POST"
    ) {
      const body = object(await request.json().catch(() => null));
      const action =
        body.action === "accept" || body.action === "refresh"
          ? body.action
          : "status";
      if (
        action === "status" &&
        this.uncensoredGrant &&
        Date.now() < this.uncensoredGrant.until
      ) {
        return json(this.uncensoredGrant.value);
      }
      const seq = ++this.uncensoredSeq;
      try {
        const value = await cloudApi.uncensored(
          action === "accept" ? { action: "accept" } : {},
          request.signal,
        );
        if (seq === this.uncensoredSeq) {
          const ttl =
            value.eligible === true && value.accepted === true
              ? UNCENSORED_READY_TTL_MS
              : UNCENSORED_DENIED_TTL_MS;
          this.uncensoredGrant = { value, until: Date.now() + ttl };
        }
        return json(value);
      } catch (error) {
        if (error instanceof SignedOutError) {
          this.uncensoredSeq++;
          this.uncensoredGrant = null;
        }
        if (error instanceof CloudError) {
          return json({ message: error.message }, error.status);
        }
        throw error;
      }
    }
    if (
      path === "/api/v1/cloudroom/account/prompt-suggestion" &&
      request.method === "POST"
    ) {
      const body = object(await request.json().catch(() => null));
      const threadId = typeof body.threadId === "string" ? body.threadId : "";
      return json({
        suggestion: threadId
          ? await this.promptSuggestions.suggest(threadId, request.signal)
          : null,
      });
    }
    if (
      path === "/api/v1/cloudroom/account/prompt-suggestion/event" &&
      request.method === "POST"
    ) {
      return json({ ok: true });
    }
    if (path === "/api/v1/cloudroom/account/activity") {
      if (Date.now() - this.warmedAt >= WARM_EVERY_MS) {
        this.warmedAt = Date.now();
        void cloudApi.warm().catch(() => undefined);
      }
      return empty();
    }
    if (path === "/api/v1/system/voice-transcription" && request.method === "POST") {
      const response = await this.network("/__cloud/transcribe", {
        method: "POST",
        body: await request.blob(),
        headers: request.headers.get("content-type")
          ? { "content-type": request.headers.get("content-type")! }
          : undefined,
        signal: request.signal,
      });
      if (!response.ok) return response;
      const body = object(await response.json().catch(() => null));
      return json({ text: body.text ?? "", source: "backup" });
    }
    return needsMac();
  }

  private async create(body: Json): Promise<Response> {
    if (body.executionTarget !== "cloud")
      return needsMac(
        `Local threads need your ${COMPUTER}. Pick Cloud to start one now.`,
      );
    const parsed = this.attachments.parseInput(body);
    if (parsed instanceof Response) return parsed;
    const optional = (value: unknown) =>
      typeof value === "string" ? value : undefined;
    const onMac = [
      "sourceThreadId",
      "parentThreadId",
      "sendAt",
      "pluginSubmission",
    ];
    const startNeedsMac = `Starting a new thread needs your ${COMPUTER} for now.`;
    if (
      typeof body.projectId !== "string" ||
      onMac.some((key) => body[key] != null)
    )
      return needsMac(startNeedsMac);
    const requestId = optional(body.requestId) ?? crypto.randomUUID();
    const surface = await this.usageSurface();
    const hasAttachments = parsed.staged.length > 0;
    const thread = await createSoon({
      project: body.projectId,
      request_id: requestId,
      text: parsed.text,
      title: optional(body.title),
      harness: optional(body.providerId),
      model: optional(body.model),
      reasoning: optional(body.reasoningLevel),
      service_tier: optional(body.serviceTier),
      target: optional(body.cloudTarget),
      base_branch: optional(body.baseBranch),
      // With attachments the prompt follows in a send below, which counts the Mac-off message; counting here too doubled it.
      ...(hasAttachments ? { defer_prompt: true } : { surface }),
      environment_id: optional(body.cloudEnvironmentId),
      ...(body.pinned === true ? { pinned: true } : {}),
    }).catch((failure: unknown) => {
      if (!(failure instanceof CloudError)) throw failure;
      return failure.code === "no_cloud_thread"
        ? needsMac(startNeedsMac)
        : json({ message: failure.message }, failure.status);
    });
    if (thread instanceof Response) return thread;
    if (hasAttachments) {
      const uploaded = await this.attachments.uploadToThread(
        thread.thread_id,
        parsed.staged,
      );
      await cloudApi.send(
        thread.thread_id,
        parsed.text,
        requestId,
        surface,
        uploaded,
        optional(body.serviceTier),
      );
    }
    this.summaryById.set(thread.thread_id, { ...thread, turn_state: "working" });
    setCloudThreadAwake(thread.thread_id, thread.state === "awake");
    this.list = null;
    this.markRead(thread.thread_id, Date.now());
    return json(
      this.live({
        activeBackgroundAgentCount: 0,
        canSpawnChild: false,
        projectCopy: null,
        ...cloudEntry(
          { ...thread, turn_state: "working" },
          body.projectId,
          null,
          Date.now(),
        ),
        providerId: optional(body.providerId) ?? thread.harness ?? "claude-code",
        queuedMessageCount: 0,
      }),
      201,
    );
  }

  /** The Mac is off, so it can't count this message. The website does, but only while the Mac's saved settings
   *  and environment allow usage data. */
  private async usageSurface(): Promise<string | undefined> {
    const config = object(await this.saved("/api/v1/system/config"));
    return config.telemetryAllowed !== false &&
      object(config.generalSettings).telemetryEnabled === true
      ? getAppSurface()
      : undefined;
  }

  private async cloudroomConnection(): Promise<Json> {
    const saved = await this.saved("/api/v1/cloudroom");
    if (saved) return { ...saved, ready: true, error: null };
    return {
      ready: true,
      projectId: null,
      repository: null,
      model: null,
      workspaces: true,
      teleport: false,
      error: null,
      harnesses: null,
    };
  }

  private async systemVersion(): Promise<Json> {
    const saved = await this.saved("/api/v1/system/version");
    if (saved) return saved;
    return {
      currentVersion: "0.0.0",
      latestVersion: null,
      source: "npm",
      updateAvailable: false,
      isDevelopment: false,
      upgradeCommand: "",
    };
  }

  private async savedArray(path: string): Promise<unknown[] | null> {
    const response = await this.copy(path, SAVED_TIMEOUT_MS);
    const body: unknown = response?.ok
      ? await response.json().catch(() => null)
      : null;
    return Array.isArray(body) ? body : null;
  }

  private async systemProviders(url: URL): Promise<unknown[]> {
    const exact = await this.savedArray(url.pathname + url.search);
    if (url.searchParams.get("capability") === "usage") return exact ?? [];
    const providerId = url.searchParams.get("providerId");
    const saved = exact ?? (url.search ? await this.savedArray(url.pathname) : null);
    const list = cloudProviders(saved, await this.cloudCatalog());
    return providerId
      ? list.filter((p) => object(p).id === providerId)
      : list;
  }

  private catalog?: { at: number; value: Promise<CloudModels> };

  private cloudCatalog(): Promise<CloudModels> {
    if (!this.catalog || Date.now() - this.catalog.at >= 60_000) {
      this.catalog = { at: Date.now(), value: cloudApi.models().catch(() => ({})) };
    }
    return this.catalog.value;
  }

  private async systemExecutionOptions(url: URL): Promise<Json> {
    const providerId = url.searchParams.get("providerId");
    const saved = await this.saved(url.pathname + url.search) ??
      (providerId && url.searchParams.has("projectId")
        ? await this.saved(`${url.pathname}?providerId=${encodeURIComponent(providerId)}`)
        : null);
    const catalog = await this.cloudCatalog();
    const providers = cloudProviders(Array.isArray(saved?.providers) ? saved.providers :
      await this.savedArray("/api/v1/system/providers"), catalog);
    const defaultProvider = object(providers.find(p => { const id = object(p).id; return id !== "uncensored" && id !== "cloudroom-agent"; })).id;
    const provider = providerId || (typeof defaultProvider === "string" ? defaultProvider : "claude-code");
    const harness = provider === "acp-antigravity" ? "antigravity" : provider;
    const options = { permissionCeiling: "full", selectedOnlyModels: [], modelLoadError: null, ...saved, providers };
    if (harness === "cloudroom-agent") {
      const known = Array.isArray(saved?.models) ? saved.models : [];
      return { ...options, models: known.length ? known : [{ id: "cloudroom/cloudroom-agent", model: "cloudroom/cloudroom-agent", displayName: "Cloudroom", description: "A mix of frontier models", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: ["low", "medium", "high"].map(reasoningEffort => ({ reasoningEffort, description: `${reasoningEffort} reasoning effort` })) }], modelLoadError: null };
    }
    if (harness === "uncensored") {
      const fromGrant = Array.isArray(this.uncensoredGrant?.value.models)
        ? {
            models: this.uncensoredGrant.value.models as CloudUncensoredCatalog["models"],
            parameterCounts: this.uncensoredGrant.value.parameterCounts as CloudUncensoredCatalog["parameterCounts"],
            modelInfo: this.uncensoredGrant.value.modelInfo as CloudUncensoredCatalog["modelInfo"],
          }
        : undefined;
      const live = uncensoredModelOptions(catalog.uncensored ?? fromGrant);
      const known = Array.isArray(saved?.models) ? saved.models : [];
      return {
        ...options,
        models: live.length ? live : known.length ? known : FALLBACK_UNCENSORED_MODELS,
        modelLoadError: null,
      };
    }
    if (harness !== "codex" && harness !== "claude-code" && harness !== "antigravity" && harness !== "pi") return { models: [], ...options };
    const live = catalog[harness] ?? [];
    const known = Array.isArray(saved?.models) ? saved.models : [];
    if (!live.length && known.length) return options;
    const models = live.length ? cloudModelOptions(live, "high", known) : FALLBACK_CLOUD_MODELS[harness] ?? [];
    return { ...options, models, modelLoadError: null };
  }

  private usage: { value: Json | null; next: number } | null = null;

  /** The account's Cloud Credits from the website, so they match the Mac's (phone roadmap Phase 5c). Asked again after
   *  the website's `recheck_seconds`, like the Mac. Undefined when the website didn't answer: the saved card stays. */
  private async liveUsage(): Promise<Json | null | undefined> {
    if (this.usage && Date.now() < this.usage.next) return this.usage.value;
    try {
      const usage = await cloudApi.usage();
      const value =
        usage.plan && typeof usage.credits_limit === "number"
          ? {
              plan: usage.plan,
              credits: usage.credits ?? null,
              creditsLimit: usage.credits_limit,
              resetsAt: usage.resets_at ?? null,
              extraCredits: usage.extra_credits ?? 0,
              extraCreditsTotal: usage.extra_credits_total ?? 0,
            }
          : null;
      this.usage = { value, next: Date.now() + Math.max(usage.recheck_seconds ?? 600, 60) * 1000 };
      return value;
    } catch {
      return undefined;
    }
  }

  /** Claude's and Codex's limits come from the Mac's CLIs: with it off, the last answer the phone saved, its computers
   *  marked offline with the answer's age. Never numbers the Mac didn't send. */
  private async savedProviderUsage(): Promise<Json> {
    const saved = await this.copy(PROVIDER_USAGE, SAVED_TIMEOUT_MS);
    const body = object(await saved?.json().catch(() => null));
    const machines = object(body.result).machines;
    if (body.ok !== true || !Array.isArray(machines)) return { ok: true, result: { machines: [] } };
    const at = Date.parse(saved?.headers.get("date") ?? "");
    const age = Number.isFinite(at) ? formatRelativeTime({ timestamp: at, now: Date.now() }) : null;
    return {
      ok: true,
      result: {
        machines: machines.map((machine) => ({
          ...object(machine),
          status: "disconnected",
          error: age ? `Saved from your ${COMPUTER} ${age}.` : null,
        })),
      },
    };
  }

  private async account(): Promise<Json> {
    const [saved, usage] = await Promise.all([this.saved("/api/v1/cloudroom/account"), this.liveUsage()]);
    const live = usage === undefined ? {} : { planUsage: usage, ...(usage ? { plan: object(usage).plan } : {}) };
    if (saved?.account)
      return {
        ...saved,
        ...live,
        ready: true,
        error: null,
        previews: undefined,
        sync: undefined,
        macAccess: false,
        macAccessLevel: "off",
      };
    return {
      ready: true,
      account: { id: "phone", email: "" },
      projectId: null,
      repository: null,
      model: null,
      error: null,
      signingIn: false,
      signInError: null,
      macAccess: false,
      copyLogins: false,
      ...live,
    };
  }

  private async hosts(url: URL): Promise<unknown[]> {
    const response = await this.copy(
      url.pathname + url.search,
      SAVED_TIMEOUT_MS,
    );
    const saved: unknown = response?.ok
      ? await response.json().catch(() => null)
      : null;
    return (Array.isArray(saved) ? saved : []).map((host) => ({
      ...object(host),
      status: "disconnected",
    }));
  }

  private thread(id: string): CloudThread {
    let thread = this.threads.get(id);
    if (!thread) {
      thread = new CloudThread(
        id,
        (changed, changes) => this.emitThreadChanges(changed, changes),
        (records, live) => this.interactions.follow(id, records, live),
        () => this.interactions.clearSecrets(id),
        () =>
          void appQueryClient.invalidateQueries({
            queryKey: ["cloudroom-thread-workspace", id],
          }),
      );
      this.threads.set(id, thread);
    }
    return thread;
  }

  private live(entry: ThreadEntry): ThreadEntry {
    const summary = this.summaryFor(entry.id);
    const status = this.status(entry.id);
    const readAt = this.readAtFor(entry.id);
    // The website's pin is the thread's (ADR 20261216-204144); a saved row it hasn't listed keeps the Mac's.
    const pinnedAt = summary
      ? parseMs(summary.pinned_at) || null
      : typeof entry.pinnedAt === "number" ? entry.pinnedAt : null;
    const summaryLastTurn = parseMs(summary?.last_turn_at);
    const summaryWoke = parseMs(summary?.woke_at);
    // Avoid marking threads unread on simple wakes when last_turn_at is available.
    const summaryAttention = summaryLastTurn || summaryWoke;
    const attentionAt = Math.max(
      summaryAttention,
      typeof entry.latestAttentionAt === "number" ? entry.latestAttentionAt : 0,
    );
    const hasPendingInteraction =
      this.interactions.hasPending(entry.id) ||
      (summary?.turn_state !== undefined
        ? summary.turn_state === "waiting" && status !== "active"
        : Boolean(entry.hasPendingInteraction));
    const activeBackgroundCommandCount =
      this.threads.get(entry.id)?.events.activeBackgroundCommandCount ?? 0;
    const activity =
      entry.activity && typeof entry.activity === "object"
        ? {
            ...(entry.activity as Json),
            activeBackgroundCommandCount,
          }
        : undefined;
    return {
      ...entry,
      ...(summary?.title ? { title: summary.title } : {}),
      ...(summary?.harness ? { providerId: summary.harness } : {}),
      ...(activity ? { activity } : {}),
      activeBackgroundCommandCount,
      pinnedAt,
      status,
      hasPendingInteraction,
      latestAttentionAt: attentionAt,
      updatedAt: Math.max(
        summaryLastTurn,
        summaryWoke,
        attentionAt,
        typeof entry.updatedAt === "number" ? entry.updatedAt : 0,
      ),
      runtime: { displayStatus: status, hostReconnectGraceExpiresAt: null },
      lastReadAt: readAt,
    };
  }

  private status(id: string): "active" | "error" | "idle" {
    const open = this.threads.get(id);
    if (open?.events.working) return "active";
    return statusFromSummary(this.summaryFor(id));
  }

  private syncSummaries(items: readonly CloudThreadSummary[], seq: number): void {
    this.summaryById.clear();
    this.listedOnce = true;
    for (const item of items) {
      this.summaryById.set(item.thread_id, item);
      setCloudThreadAwake(item.thread_id, item.state === "awake", seq);
    }
  }

  private recordProjects(items: readonly CloudProjectSummary[]): void {
    let addedWorkspace = false;
    for (const item of items) {
      this.projectNameById.set(item.project_id, item.name);
      const workspace = projectWorkspacePath(item);
      if (workspace && this.projectWorkspaceById.get(item.project_id) !== workspace) {
        this.projectWorkspaceById.set(item.project_id, workspace);
        addedWorkspace = true;
      }
    }
    if (addedWorkspace) {
      void appQueryClient.invalidateQueries({
        queryKey: ["cloudroom-thread-workspace"],
      });
    }
  }

  private cloudThreads(): Promise<CloudThreadSummary[]> {
    if (!this.list || Date.now() - this.list.at > LIST_TTL_MS) {
      const seq = currentAwakeSeq();
      const value = cloudApi.threads().then((items) => {
        this.syncSummaries(items, seq);
        return items;
      });
      this.list = { at: Date.now(), value };
      value.catch(() => {
        this.list = null;
      });
    }
    return this.list.value;
  }

  private cloudProjects(): Promise<CloudProjectSummary[]> {
    if (
      !this.projectsList ||
      Date.now() - this.projectsList.at > PROJECTS_TTL_MS
    ) {
      const value = cloudApi.projects().then((items) => {
        this.recordProjects(items);
        return items;
      });
      this.projectsList = { at: Date.now(), value };
      value.catch(() => {
        this.projectsList = null;
      });
    }
    return this.projectsList.value;
  }

  private async loadSidebarCloud(): Promise<
    [CloudThreadSummary[], CloudProjectSummary[]]
  > {
    const now = Date.now();
    const listFresh = this.list && now - this.list.at <= LIST_TTL_MS;
    const projectsFresh =
      this.projectsList && now - this.projectsList.at <= PROJECTS_TTL_MS;
    if (!listFresh && !projectsFresh) {
      const seq = currentAwakeSeq();
      const boot = cloudApi.bootstrap();
      const threadsValue = boot.then(({ threads }) => {
        this.syncSummaries(threads, seq);
        return threads;
      });
      this.list = { at: now, value: threadsValue };
      threadsValue.catch(() => {
        if (this.list?.value === threadsValue) this.list = null;
      });
      const projectsValue = boot.then(async ({ projects }) => {
        const items = projects ?? (await cloudApi.projects());
        this.recordProjects(items);
        return items;
      });
      this.projectsList = { at: now, value: projectsValue };
      projectsValue.catch(() => {
        if (this.projectsList?.value === projectsValue) this.projectsList = null;
      });
      return Promise.all([threadsValue, projectsValue]);
    }
    return Promise.all([this.cloudThreads(), this.cloudProjects()]);
  }

  private async projectsEndpoint(url: URL): Promise<unknown[]> {
    const sidebar = await this.sidebar();
    const includeThreads = (url.searchParams.get("include") ?? "")
      .split(",")
      .includes("threads");
    const includePersonal = url.searchParams.get("includePersonal") === "true";
    const list = includePersonal
      ? [sidebar.personalProject, ...sidebar.projects]
      : sidebar.projects;
    if (includeThreads) return list;
    return list.map(({ threads: _threads, ...project }) => project);
  }

  private async copy(
    request: Request | string,
    _timeoutMs?: number,
  ): Promise<Response | null> {
    const cache = await this.savedCache();
    return (await cache?.match(request).catch(() => undefined)) ?? null;
  }

  private savedCache(): Promise<Cache | null> {
    if (!this.macCache) {
      const pending = this.openSavedCache().then((cache) => {
        if (cache === null && this.macCache === pending) this.macCache = null;
        return cache;
      });
      this.macCache = pending;
    }
    return this.macCache;
  }

  private macCache: Promise<Cache | null> | null = null;
  private listedOnce = false;

  /** The last good Cloud list (kept current by archives and new threads), or null before any list arrived. */
  private lastCloud(): CloudThreadSummary[] | null {
    return this.listedOnce ? [...this.summaryById.values()] : null;
  }

  private async openSavedCache(): Promise<Cache | null> {
    const mac = await startupMac();
    if (typeof caches === "undefined" || mac === null) return null;
    return caches.open(`${SAVED_API}:${mac}`).catch(() => null);
  }

  private async cachedOnly(path: string): Promise<Json | null> {
    const response = await (
      await this.savedCache()
    )
      ?.match(path)
      .catch(() => undefined);
    const body: unknown = await response?.json().catch(() => null);
    return body !== null && typeof body === "object" ? (body as Json) : null;
  }

  private saved(path: string): Promise<Json | null> {
    const hit = this.savedCopies.get(path);
    if (hit && Date.now() - hit.at < SAVED_REUSE_MS) return hit.value;
    const value = this.copy(path, SAVED_TIMEOUT_MS).then(async (response) => {
      if (!response?.ok) return null;
      const body: unknown = await response.json().catch(() => null);
      return body !== null && typeof body === "object" ? (body as Json) : null;
    });
    this.savedCopies.set(path, { at: Date.now(), value });
    return value;
  }

  private async sidebar(): Promise<Sidebar> {
    // A failed list keeps the last good one, or with none, the saved Cloud rows: a blip must not empty the sidebar.
    const [saved, [listed, syncedProjects]] = await Promise.all([
      this.saved("/api/v1/sidebar-bootstrap"),
      this.loadSidebarCloud().catch(
        (failure: unknown): [CloudThreadSummary[] | null, CloudProjectSummary[]] => {
          if (failure instanceof SignedOutError) throw failure;
          return [this.lastCloud(), []];
        },
      ),
    ]);
    const cloud = listed ?? [];
    const ids = new Set(cloud.map((thread) => thread.thread_id));
    const parents = new Map(
      cloud.map((thread) => [thread.thread_id, thread.parent_thread_id]),
    );
    const localIds = new Set(
      [saved?.personalProject, ...((saved?.projects as Project[]) ?? [])]
        .flatMap((project) => (project as Project | undefined)?.threads ?? [])
        .filter((entry) => entry.executionTarget !== "cloud")
        .map((entry) => entry.id),
    );
    const shown = (id: unknown): id is string =>
      typeof id === "string" && (ids.has(id) || localIds.has(id));
    const listedParent = (id: string) => {
      const parent = parents.get(id) ?? null;
      return shown(parent) ? parent : null;
    };
    // Local threads stay in their place from the Mac's last list, idle and read-only, so the phone keeps the shape
    // of the user's work. Cloud ones the website no longer lists (archived, deleted, moved to the Mac) drop out.
    const keep = (project: Project): Project => ({
      ...project,
      threads: project.threads.flatMap((entry) =>
        ids.has(entry.id)
          ? [
              this.live({
                ...entry,
                executionTarget: "cloud",
                // The saved parent only while it's still shown; else the website's.
                parentThreadId: shown(entry.parentThreadId)
                  ? (entry.parentThreadId as string)
                  : listedParent(entry.id),
              }),
            ]
          : entry.executionTarget === "cloud"
            ? listed
              ? []
              : // Not confirmed by any list: shown read-only, like a Local row, so no action reaches a thread
                // that may have moved to the Mac.
                [{ ...this.live(entry), executionTarget: "local" }]
            : [
                {
                  ...entry,
                  status: "idle",
                  runtime: {
                    displayStatus: "idle",
                    hostReconnectGraceExpiresAt: null,
                  },
                  hasPendingInteraction: false,
                  queuedWork: "none",
                  activity: NO_ACTIVITY,
                  teleport: null,
                },
              ],
      ),
    });
    const sidebar = saved as Sidebar | undefined;
    const personal = keep(sidebar?.personalProject ?? newProject(null, null));
    const projects = new Map(
      (sidebar?.projects ?? []).map((project) => [project.id, keep(project)]),
    );
    // Merge synced Cloudroom projects so fresh Mac-off phones see every project even without a Mac cache.
    for (const synced of syncedProjects) {
      if (synced.project_id === personal.id) continue;
      const existing = projects.get(synced.project_id);
      if (!existing) {
        projects.set(
          synced.project_id,
          newProject(synced.project_id, synced.name, synced),
        );
      } else if (!existing.gitRemoteUrl && synced.repository) {
        existing.gitRemoteUrl = synced.repository;
      }
    }
    const known = new Set(
      [personal, ...projects.values()].flatMap((project) =>
        project.threads.map((entry) => entry.id),
      ),
    );
    const hidden = new Set(
      (
        await Promise.all(
          cloud
            .filter((thread) => !known.has(thread.thread_id))
            .map(async (thread) =>
              (await this.cachedOnly(`/api/v1/threads/${thread.thread_id}`))
                ?.visibility === "hidden"
                ? thread.thread_id
                : null,
            ),
        )
      ).filter((id) => id !== null),
    );
    for (const thread of cloud) {
      if (known.has(thread.thread_id) || hidden.has(thread.thread_id)) continue;
      const projectId = thread.project_id;
      let project =
        projectId === null || projectId === personal.id
          ? personal
          : projects.get(projectId);
      if (!project) {
        project = newProject(projectId, thread.project_name);
        projects.set(projectId!, project);
      }
      // A subagent sits under its parent, as on the desktop, when the parent is listed too: a Cloud thread, or a
      // Local one kept from the Mac's saved list.
      project.threads.push(
        this.live(
          cloudEntry(
            thread,
            project.id,
            listedParent(thread.thread_id),
            this.readAtFor(thread.thread_id),
          ),
        ),
      );
    }
    return {
      ...sidebar,
      sections: Array.isArray(sidebar?.sections) ? sidebar.sections : [],
      projects: [...projects.values()],
      personalProject: personal,
      mentionableHiddenThreads: [],
    };
  }

  private async entry(
    id: string,
    timeoutMs?: number,
  ): Promise<ThreadEntry | null> {
    const saved = await this.saved(`/api/v1/threads/${id}`);
    if (saved) return saved as ThreadEntry;
    const sidebar =
      timeoutMs === undefined
        ? await this.sidebar()
        : await withTimeout(this.sidebar(), timeoutMs);
    const listed = sidebar
      ? ([sidebar.personalProject, ...sidebar.projects]
          .flatMap((project) => project.threads)
          .find((entry) => entry.id === id) ?? null)
      : null;
    if (listed) return listed;
    const directorSummary = await this.director.resolveSummary(id);
    if (!directorSummary) return null;
    return {
      ...cloudEntry(
        directorSummary,
        directorSummary.project_id || PERSONAL_PROJECT_ID,
        null,
        this.readAtFor(id),
      ),
      title: directorSummary.title || "Director",
      visibility: "hidden",
      originPluginId: DIRECTOR_PLUGIN_ID,
    };
  }

  // Same rule as the sidebar: listed by the website means Cloud. Otherwise the saved sidebar row decides, then the
  // saved thread, so an older saved Cloud thread can't send a prompt for a thread that moved to the Mac.
  private async onMac(id: string): Promise<Response | null> {
    // A thread in the last good list is Cloud at once, so a slow list never holds up Send or Stop; the list refreshes
    // behind it. Otherwise wait at most 3 s for a fresh one. A thread moved to the Mac since is refused by the website.
    if (this.summaryFor(id)) return null;
    const fresh = await withTimeout(this.cloudThreads().catch(() => null), 3000);
    if (fresh?.some((thread) => thread.thread_id === id)) return null;
    if (await withTimeout(this.director.resolveSummary(id).catch(() => undefined), 3000)) return null;
    const saved =
      (await this.savedEntry(id)) ??
      ((await this.saved(`/api/v1/threads/${id}`)) as ThreadEntry | null);
    if (!saved || saved.executionTarget === "cloud") return null;
    return needsMac(
      `This thread runs on your ${COMPUTER}. Open it again when your ${COMPUTER} is on.`,
    );
  }

  private async savedEntry(id: string): Promise<ThreadEntry | null> {
    const saved = (await this.saved("/api/v1/sidebar-bootstrap")) as
      | Sidebar
      | undefined;
    if (!saved) return null;
    return (
      [saved.personalProject, ...saved.projects]
        .flatMap((project) => project?.threads ?? [])
        .find((entry) => entry.id === id) ?? null
    );
  }

  private async turnDisplay(): Promise<CompletedTurnDisplay> {
    const config = await this.saved("/api/v1/system/config");
    return object(object(config).generalSettings).collapseFinishedTurns === false
      ? "flat"
      : "collapse";
  }

  private async threadGet(
    id: string,
    rest: string,
    url: URL,
  ): Promise<Response> {
    // Tabs answer from the saved copy even for a Mac thread: its 422 would pop a "Couldn't sync tabs" error.
    const onMac = rest === "/tabs" ? null : await this.onMac(id);
    if (onMac) return onMac;
    if (rest === "") {
      const entry = (await this.entry(id)) ?? (await this.savedEntry(id));
      if (!entry) return json({ message: "Thread not found." }, 404);
      return json(
        this.live({
          activeBackgroundAgentCount: 0,
          canSpawnChild: false,
          projectCopy: null,
          ...entry,
          executionTarget: "cloud",
          queuedMessageCount: this.threads.get(id)?.queued().length ?? 0,
        }),
      );
    }
    if (rest === "/timeline" || rest === "/timeline/turn-summary-details") {
      const thread = this.thread(id);
      const ready = thread.loaded();
      const details = this.entry(id, SAVED_TIMEOUT_MS)
        .catch(() => null)
        .then(async (entry) => ({
          entry,
          display: await this.turnDisplay().catch(
            () => "collapse" as const,
          ),
        }));
      const loading = `cloud-history-${id}`;
      let early = false;
      let settled = false;
      void ready
        .catch(() => undefined)
        .finally(() => {
          settled = true;
          appToast.dismiss(loading);
        });
      if (rest !== "/timeline") await ready;
      early =
        (await withTimeout(
          ready.then(() => true),
          FIRST_ROWS_MS,
        )) === null;
      if (early && !settled)
        appToast.loading("Loading this thread…", {
          id: loading,
          duration: Infinity,
        });
      const { entry, display } = await details;
      const title = (entry?.title as string | null | undefined) ?? "";
      if (rest === "/timeline/turn-summary-details") {
        const rows = cloudTurnDetails(thread.events, title, display, {
          turnId: url.searchParams.get("turnId") ?? "",
          sourceSeqStart: Number(url.searchParams.get("sourceSeqStart")),
          sourceSeqEnd: Number(url.searchParams.get("sourceSeqEnd")),
        });
        return rows
          ? json({
              rows,
              olderCursor: null,
              historySnapshot: `cloud:${thread.events.cursor}`,
            })
          : json({ message: "Turn not found." }, 404);
      }
      const { rows, activeBackgroundCommands } = cloudTimeline(thread.events, title, display);
      const maxSeq = thread.events.events.length;
      const status = this.status(id);
      return json({
        maxSeq,
        rows,
        contextBoundarySeq: null,
        completedTurnDisplay: display,
        activePromptMode: null,
        activeThinking: null,
        activeWorkflows: [],
        activeBackgroundCommands,
        pendingTodos: null,
        goal: null,
        modelFallback: null,
        contextWindowUsage: null,
        timelinePage: {
          kind: "latest",
          segmentLimit: 20,
          returnedSegmentCount: rows.length,
          hasOlderRows: false,
          olderCursor: null,
          historySnapshot: JSON.stringify({
            version: 1,
            threadId: id,
            maxSeq,
            status,
          }),
          olderRowsSourceSeqEnd: null,
        },
      });
    }
    if (rest === "/default-execution-options") {
      const summary = this.summaryFor(id);
      const saved = await this.saved(`/api/v1/threads/${id}/default-execution-options`);
      const model =
        this.threads.get(id)?.events.model ||
        summary?.model ||
        (typeof saved?.model === "string" ? saved.model : "");
      if (!model) return json(saved ?? null);
      return json({
        serviceTier: "default",
        permissionMode: "full",
        source: "override",
        ...saved,
        model,
        reasoningLevel:
          summary?.reasoning ||
          (typeof saved?.reasoningLevel === "string" ? saved.reasoningLevel : "high"),
      });
    }
    if (rest === "/queued-messages")
      return json(this.threads.get(id)?.queued() ?? []);
    if (rest === "/prompt-history") {
      const thread = this.thread(id);
      await thread.loaded().catch(() => undefined);
      const rawLimit = Number(url.searchParams.get("limit"));
      const limit =
        Number.isInteger(rawLimit) && rawLimit > 0
          ? Math.min(rawLimit, PROMPT_HISTORY_ENTRY_LIMIT)
          : PROMPT_HISTORY_ENTRY_LIMIT;
      return json(cloudPromptHistory(thread.events, thread.queued(), limit));
    }
    if (rest === "/interactions") {
      const thread = this.thread(id);
      await thread.loaded().catch(() => undefined);
      return json(this.interactions.list(id));
    }
    const interactionMatch = INTERACTION_PATH.exec(rest);
    if (interactionMatch && !interactionMatch[2]) {
      const found = this.interactions.get(
        id,
        decodeURIComponent(interactionMatch[1]!),
      );
      return found
        ? json(found)
        : json({ message: "Interaction not found." }, 404);
    }
    if (rest === "/tabs")
      return json(
        this.tabs.get(id) ??
          (await this.saved(`/api/v1/threads/${id}/tabs`)) ?? {
            revision: 0,
            tabs: [],
          },
      );
    return json(
      { message: `Not available while your ${COMPUTER} is off.` },
      404,
    );
  }

  private async cloudThreadGet(id: string, rest: string): Promise<Response> {
    if (rest === "/running") {
      const running: string[] = [];
      if (this.status(id) === "active") running.push(id);
      for (const summary of this.summaryById.values()) {
        if (
          summary.parent_thread_id === id &&
          this.status(summary.thread_id) === "active"
        ) {
          running.push(summary.thread_id);
        }
      }
      return json({ running });
    }
    const saved = await this.saved(`/api/v1/cloudroom/threads/${id}${rest}`);
    if (rest === "") {
      const summary = this.summaryFor(id);
      const thread = this.threads.get(id);
      const model = thread?.events.model || summary?.model || "";
      const awake = getCloudThreadAwake(id) ?? summary?.state === "awake";
      return json({
        authRequired: false,
        starting: false,
        sessionId: null,
        paused: false,
        failedStart: false,
        model: "",
        reasoning: "high",
        serviceTier: "default",
        error: null,
        reconnecting: false,
        usageLimit: false,
        disk: null,
        pendingDelivery: 0,
        ...saved,
        awake,
        ...(model ? { model } : {}),
        ...(summary?.reasoning ? { reasoning: summary.reasoning } : {}),
      });
    }
    if (rest === "/workspace") {
      if (typeof saved?.path === "string" && saved.path.startsWith("/")) {
        return json(saved);
      }
      const summary = this.summaryFor(id);
      const path =
        this.threads.get(id)?.events.workspacePath ??
        (summary?.project_id && summary.project_id !== PERSONAL_PROJECT_ID
          ? (this.projectWorkspaceById.get(summary.project_id) ?? null)
          : summary
            ? "/code"
            : null);
      return json(path ? { path, branch: null, head: null } : null);
    }
    if (rest === "/share") return json(saved);
    return saved
      ? json(saved)
      : json({ message: `Not available while your ${COMPUTER} is off.` }, 404);
  }
}

export function installCloudServer(): void {
  markMacOff();
  new CloudServer(window.fetch.bind(window)).install();
}
