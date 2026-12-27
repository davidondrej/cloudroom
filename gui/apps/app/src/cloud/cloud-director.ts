import { COMPUTER } from "@cloudroom/domain";
import { DEFAULT_MINUTES, DEFAULT_PING, DEFAULT_ROLE } from "../../../../plugins/director/src/prompt";
import { cloudApi, CloudError, type CloudThreadSummary } from "./cloud-api";

type Json = Record<string, unknown>;

interface RemoteDirectorResponse {
  reviewed?: number;
  approved?: number;
  goal?: number;
  lessons?: unknown[];
  threadId?: string | null;
  config?: Json | null;
  state?: Json;
  pingEnabled?: boolean;
  nextPingAt?: number | null;
  thread?: CloudThreadSummary | null;
}

interface DirectorConfig {
  ping: boolean;
  environment: "auto" | "local" | "cloud";
  minutes: number;
  role: string;
  prompt: string;
  agent: { providerId: string; model: string; reasoningLevel: string; serviceTier?: string };
  fallbacks: Array<{ providerId: string; model: string; reasoningLevel: string; serviceTier?: string }>;
  pinnedOnly: boolean;
  projectIds: string[] | null;
  learning: boolean;
  discovery: boolean;
  autonomous: boolean;
  mode?: "learning" | "autonomous";
  autoCompact: boolean;
  autoCompactPercent: number;
  usageGuard: "auto" | "80" | "90" | "off";
  icon: string;
  color: string;
}

interface CloudDirectorDeps {
  readAtFor: (threadId: string) => number;
  statusFor: (
    threadId: string,
    summary: CloudThreadSummary | undefined,
  ) => "active" | "error" | "idle";
  listProjects: () => Promise<Array<{ id: string; name: string }>>;
  onChanged: () => void;
}

const CACHE_MS = 15_000;
const FIRST_PING_MS = 60_000;
const ANSWER_WAIT_MS = 24 * 60 * 60_000;
const DISMISSED_KEY = "cloudroom:mac-off-director-dismissed-v1";
const EMPTY_UNREAD = { acted: 0, needsYou: 0, sinceAt: null, items: [] };

const DEFAULT_CONFIG: DirectorConfig = {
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
  autoCompact: true,
  autoCompactPercent: 50,
  usageGuard: "auto",
  icon: "Rank",
  color: "#a78bfa",
};

const ok = (result: unknown) =>
  new Response(JSON.stringify({ ok: true, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const rpcError = (code: string, message: string, status = 422) =>
  new Response(JSON.stringify({ ok: false, error: { code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });

const obj = (v: unknown): Json =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};

const parseMs = (iso: string | null | undefined): number => {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
};

function loadDismissed(): string[] {
  try {
    const raw = window.localStorage.getItem(DISMISSED_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string").slice(-20)
      : [];
  } catch {
    return [];
  }
}

function saveDismissed(keys: string[]): void {
  try {
    window.localStorage.setItem(DISMISSED_KEY, JSON.stringify(keys.slice(-20)));
  } catch {
    // Ignore storage errors (private mode / quota).
  }
}

function mergeConfig(raw: Json | null | undefined, pingEnabled?: boolean): DirectorConfig {
  const src = obj(raw);
  const agent = obj(src.agent);
  const validAgent =
    typeof agent.providerId === "string" &&
    agent.providerId &&
    typeof agent.model === "string" &&
    agent.model
      ? {
          providerId: agent.providerId,
          model: agent.model,
          reasoningLevel: typeof agent.reasoningLevel === "string" && agent.reasoningLevel ? agent.reasoningLevel : "high",
          ...(typeof agent.serviceTier === "string" ? { serviceTier: agent.serviceTier } : {}),
        }
      : DEFAULT_CONFIG.agent;
  return {
    ...DEFAULT_CONFIG,
    ...(src as Partial<DirectorConfig>),
    agent: validAgent,
    environment: src.environment === "local" || src.environment === "cloud" ? src.environment : "auto",
    ping: typeof src.ping === "boolean" ? src.ping : pingEnabled === true,
    minutes: typeof src.minutes === "number" && src.minutes >= 1 ? src.minutes : DEFAULT_CONFIG.minutes,
    role: typeof src.role === "string" && src.role.trim() ? src.role : DEFAULT_ROLE,
    prompt: typeof src.prompt === "string" && src.prompt.trim() ? src.prompt : DEFAULT_PING,
    fallbacks: Array.isArray(src.fallbacks) ? (src.fallbacks as DirectorConfig["fallbacks"]) : [],
    icon: typeof src.icon === "string" && src.icon.trim() ? src.icon : DEFAULT_CONFIG.icon,
    color: typeof src.color === "string" ? src.color : DEFAULT_CONFIG.color,
  };
}

const THREAD_ID = /^thr_[a-z0-9]{1,40}$/;

/** Handles Director plugin RPCs in Mac-off mode over `/__cloud/director`. */
export class CloudDirector {
  private data: RemoteDirectorResponse | null = null;
  private fetchedAt = 0;
  private inflight: Promise<RemoteDirectorResponse> | null = null;
  private mounted = false;

  constructor(private readonly deps: CloudDirectorDeps) {}

  hasLoaded(): boolean {
    return this.mounted;
  }

  invalidate(): void {
    this.fetchedAt = 0;
  }

  isThread(threadId: string): boolean {
    return this.data?.threadId === threadId;
  }

  summaryFor(threadId: string): CloudThreadSummary | undefined {
    const thread = this.data?.thread;
    return thread && thread.thread_id === threadId ? thread : undefined;
  }

  async resolveSummary(threadId: string): Promise<CloudThreadSummary | undefined> {
    const current = this.summaryFor(threadId);
    if (current) return current;
    if (this.data !== null) return undefined;
    const data = await this.read().catch(() => null);
    return data?.thread && data.thread.thread_id === threadId ? data.thread : undefined;
  }

  private read(force = false): Promise<RemoteDirectorResponse> {
    if (!force && this.data && Date.now() - this.fetchedAt < CACHE_MS) {
      return Promise.resolve(this.data);
    }
    if (!force && this.inflight) return this.inflight;
    const pending = cloudApi
      .director<RemoteDirectorResponse>({ action: "read" })
      .then((data) => {
        this.data = data;
        this.fetchedAt = Date.now();
        return data;
      })
      .finally(() => {
        if (this.inflight === pending) this.inflight = null;
      });
    this.inflight = pending;
    return pending;
  }

  private async mutate(body: Json): Promise<RemoteDirectorResponse> {
    const data = await cloudApi.director<RemoteDirectorResponse>(body);
    this.data = data;
    this.fetchedAt = Date.now();
    this.deps.onChanged();
    return data;
  }

  private async toView(data: RemoteDirectorResponse): Promise<Json | null> {
    const threadId = typeof data.threadId === "string" ? data.threadId : null;
    const thread = data.thread && data.thread.thread_id === threadId ? data.thread : undefined;
    if (!threadId || !thread) return null;
    const config = mergeConfig(data.config, data.pingEnabled);
    const state = obj(data.state);
    // Keep settings available while the computer is off, without opening the parked Cloud chat.
    const local = config.environment === "local";
    const status = this.deps.statusFor(threadId, thread);
    const running = status === "active";
    const attentionAt = parseMs(thread.last_turn_at) || parseMs(thread.woke_at) || null;
    const unread = !running && attentionAt !== null && attentionAt > this.deps.readAtFor(threadId);
    const learned = {
      reviewed: typeof data.reviewed === "number" ? data.reviewed : 0,
      approved: typeof data.approved === "number" ? data.approved : 0,
      goal: typeof data.goal === "number" ? data.goal : 30,
      lessons: Array.isArray(data.lessons) ? data.lessons : [],
    };
    const autonomous =
      config.learning === false ||
      (config.mode !== undefined
        ? config.mode === "autonomous"
        : config.autonomous || learned.reviewed >= learned.goal);
    const subject = obj(state.subject);
    const waiting =
      !autonomous &&
      subject.open === true &&
      typeof subject.at === "number" &&
      Date.now() - subject.at <= ANSWER_WAIT_MS &&
      status !== "error";
    const projects = await this.deps.listProjects().catch(() => []);
    return {
      config,
      environmentPending: false,
      threadId: local ? null : threadId,
      nextAt: typeof data.nextPingAt === "number" && Number.isFinite(data.nextPingAt) ? data.nextPingAt : 0,
      last: state.last && typeof state.last === "object" ? state.last : null,
      unread: !local && unread,
      attentionAt: local ? null : attentionAt,
      unreadActivity: EMPTY_UNREAD,
      running: !local && running,
      projects,
      defaults: { role: DEFAULT_ROLE, prompt: DEFAULT_PING },
      learned,
      waiting: !local && waiting,
      modelCheck: null,
      resolvingAgent: false,
      switchingAgent: false,
      scans: obj(state.scans),
      modeDismissed: loadDismissed(),
      supportsAutoCompact: true,
      tour: false,
      activeAgent: state.activeAgent && typeof state.activeAgent === "object" ? state.activeAgent : null,
    };
  }

  private async saveConfig(patch: Json): Promise<Response> {
    const current = await this.read(true);
    const threadId = typeof current.threadId === "string" ? current.threadId : null;
    if (!threadId || current.thread?.thread_id !== threadId) {
      return rpcError("not_configured", "No Cloud Director set up.", 404);
    }
    const prev = mergeConfig(current.config, current.pingEnabled);
    const patchAgent = obj(patch.agent);
    if (
      typeof patchAgent.providerId === "string" &&
      patchAgent.providerId &&
      patchAgent.providerId !== prev.agent.providerId
    ) {
      return rpcError(
        "needs_mac",
        `Switching the Director's harness needs your ${COMPUTER}.`,
        422,
      );
    }
    const syncedMode: Partial<DirectorConfig> =
      patch.mode === "learning" || patch.mode === "autonomous"
        ? { autonomous: patch.mode === "autonomous" }
        : typeof patch.autonomous === "boolean"
          ? { mode: patch.autonomous ? "autonomous" : "learning" }
          : {};
    const next = mergeConfig({ ...prev, ...patch, ...syncedMode }, prev.ping);
    if ("agent" in patch) {
      const modelChanged = next.agent.model !== (current.thread.model || prev.agent.model);
      const reasoningChanged = next.agent.reasoningLevel !== (current.thread.reasoning || prev.agent.reasoningLevel);
      if (modelChanged || reasoningChanged) {
        await cloudApi.setModel(threadId, {
          ...(modelChanged ? { model: next.agent.model } : {}),
          ...(reasoningChanged ? { reasoning: next.agent.reasoningLevel } : {}),
        });
      }
    }
    const configPatch: Json = { ...patch, ...syncedMode };
    if ("role" in configPatch) configPatch.role = next.role === DEFAULT_ROLE ? null : next.role;
    if ("prompt" in configPatch) configPatch.prompt = next.prompt === DEFAULT_PING ? null : next.prompt;
    if ("agent" in configPatch) configPatch.agent = next.agent;
    const turnedOn = next.ping && !prev.ping;
    const turnedOff = !next.ping && prev.ping;
    const sooner = Date.now() + next.minutes * 60_000;
    const prevNextAt =
      typeof current.nextPingAt === "number" && Number.isFinite(current.nextPingAt)
        ? current.nextPingAt
        : sooner;
    const nextPingAt = turnedOff
      ? null
      : turnedOn
        ? Date.now() + FIRST_PING_MS
        : next.ping && next.minutes !== prev.minutes
          ? Math.min(prevNextAt, sooner)
          : undefined;
    const subject = obj(obj(current.state).subject);
    const closeWaiting =
      (next.mode === "autonomous" || next.autonomous) && subject.open === true
        ? { subject: { ...subject, open: false } }
        : undefined;
    const saved = await this.mutate({
      action: "sync",
      configPatch,
      ...(next.ping !== prev.ping ? { pingEnabled: next.ping } : {}),
      ...(nextPingAt !== undefined ? { nextPingAt } : {}),
      ...(closeWaiting ? { state: closeWaiting } : {}),
    });
    const view = await this.toView(saved);
    return view ? ok(view) : rpcError("not_configured", "No Cloud Director set up.", 404);
  }

  async handleRpc(method: string, rawInput: unknown): Promise<Response> {
    const input = obj(rawInput);
    try {
      if (method === "track") return ok(null);
      if (method === "discover") return ok({ offer: null });
      if (method === "logs") return ok([]);
      if (method === "tokenUsage") {
        const provider = mergeConfig(this.data?.config, this.data?.pingEnabled).agent.providerId;
        return ok({ primaryProviderId: provider, providers: [], updatedAt: Date.now() });
      }
      if (method === "get" || method === "endTour") {
        this.mounted = true;
        const view = await this.toView(await this.read());
        return view ? ok(view) : rpcError("not_configured", "No Cloud Director set up.", 404);
      }
      if (method === "open") {
        const data = await this.read();
        if (data.config?.environment === "local") {
          return rpcError("needs_mac", `Open Cloudroom on your ${COMPUTER} to use the Local Director.`);
        }
        if (typeof data.threadId === "string" && data.threadId && data.thread?.thread_id === data.threadId) {
          return ok({ threadId: data.threadId });
        }
        return rpcError(
          "needs_mac",
          `Starting your Director for the first time needs your ${COMPUTER}.`,
          422,
        );
      }
      if (method === "save") return this.saveConfig(input);
      if (method === "graduate") {
        return this.saveConfig({ ping: true, mode: "autonomous", autonomous: true });
      }
      if (method === "dismissModeCard") {
        const key = typeof input.key === "string" ? input.key.trim() : "";
        if (key) {
          const prev = loadDismissed();
          if (!prev.includes(key)) {
            saveDismissed([...prev, key]);
            this.deps.onChanged();
          }
        }
        const view = await this.toView(await this.read());
        return view ? ok(view) : rpcError("not_configured", "No Cloud Director set up.", 404);
      }
      if (method === "skip") {
        const current = await this.read(true);
        const subject = obj(obj(current.state).subject);
        const skipId =
          typeof subject.threadId === "string" && THREAD_ID.test(subject.threadId)
            ? subject.threadId
            : null;
        const saved = await this.mutate({
          action: "sync",
          state: {
            subject: subject.open === true ? { ...subject, open: false } : null,
            ...(skipId ? { seen: { [skipId]: Date.now() } } : {}),
          },
        });
        const view = await this.toView(saved);
        return view ? ok(view) : rpcError("not_configured", "No Cloud Director set up.", 404);
      }
      if (method === "saveScan") {
        const saved = await this.mutate({
          action: "save_scan",
          id: input.id,
          keptIds: input.keptIds,
        });
        const view = await this.toView(saved);
        return view ? ok(view) : rpcError("not_configured", "No Cloud Director set up.", 404);
      }
      if (method === "forget") {
        const saved = await this.mutate({
          action: "teach",
          event: "forget",
          lesson: { id: input.id },
        });
        const view = await this.toView(saved);
        return view ? ok(view) : rpcError("not_configured", "No Cloud Director set up.", 404);
      }
      if (method === "updateLesson") {
        const saved = await this.mutate({
          action: "teach",
          event: "update",
          lesson: input,
        });
        const view = await this.toView(saved);
        return view ? ok(view) : rpcError("not_configured", "No Cloud Director set up.", 404);
      }
      if (method === "addLesson") {
        const scope = input.scope === "project" ? "project" : "general";
        const saved = await this.mutate({
          action: "teach",
          event: "lesson",
          lesson: {
            scope,
            target: scope === "general" ? null : input.target,
            words: input.words,
            meaning: "",
          },
        });
        const view = await this.toView(saved);
        return view ? ok(view) : rpcError("not_configured", "No Cloud Director set up.", 404);
      }
      return rpcError(
        "needs_mac",
        `This Director action needs your ${COMPUTER}.`,
        422,
      );
    } catch (error) {
      const status = error instanceof CloudError ? error.status : 502;
      const code = status === 404 ? "not_configured" : "cloud_error";
      const message =
        error instanceof Error ? error.message : "Cloud Director request failed.";
      return rpcError(code, message, status);
    }
  }
}
