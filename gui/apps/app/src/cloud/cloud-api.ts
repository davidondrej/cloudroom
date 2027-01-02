import { reasoningLevelSchema, type AvailableModel, type ReasoningLevel } from "@cloudroom/domain";
import { formatModelName } from "../../../../plugins/automations/lib/format-schedule";
import { takeEarlyFetch } from "./cloud-mode";
import type { CloudRecord } from "./cloud-timeline";

export type CloudTurnState = "working" | "waiting" | "error" | "idle";

export interface CloudThreadSummary {
  thread_id: string;
  title: string | null;
  project_id: string | null;
  project_name: string | null;
  state: string;
  woke_at: string | null;
  /** The date of a thread that never woke. */
  created_at?: string | null;
  /** Missing from older websites and from create replies. */
  parent_thread_id?: string | null;
  harness?: string | null;
  model?: string | null;
  reasoning?: string | null;
  pinned_at?: string | null;
  turn_state?: CloudTurnState | null;
  last_turn_at?: string | null;
  /** Where it runs; missing from older websites. */
  machine?: "cloud" | "vps";
  experiment?: boolean;
  /** A shared-sandbox child's: the thread whose sandbox it runs in. It keeps its agent. */
  sandbox_thread_id?: string | null;
}

export interface CloudProjectSummary {
  project_id: string;
  name: string;
  repository: string | null;
  folder: string | null;
  workspace?: string | null;
  default_harness: string | null;
  default_model: string | null;
  default_reasoning: string | null;
  /** The listed project this is another computer's copy of. */
  copy_of?: string;
}

/** The account's Cloud Credits, as the website tells the Mac (`planUsage` in web/lib/sandbox/limits.ts). */
export interface CloudUsage {
  plan: string | null;
  credits?: number | null;
  credits_limit?: number;
  resets_at?: string | null;
  extra_credits?: number;
  extra_credits_total?: number;
  locked_models?: string[];
  recheck_seconds?: number;
}

export interface CloudHistory {
  records: CloudRecord[];
  truncated: boolean;
  awake: boolean;
  /** The Core session read. An agent switch starts a new one, whose sequences count from 1 again. Older websites omit it. */
  session?: string;
  /** A first read's: the session this one continued (an agent switch), null when none, absent when not known. */
  continued_from?: string | null;
  /** A `session` read's: that session's own agent, from its start. */
  continued_agent?: { harness: string; model: string | null } | null;
}
/** `pending`: Core is still finishing the switch; the thread's row shows how it ends. */
export type CloudSwitch = { harness: string; model: string | null; reasoning: string | null; pending: boolean };

export interface CloudListeners {
  records: (records: CloudRecord[]) => void;
  /** The stream's first frame: the session it follows. Older websites don't send it. */
  session?: (session: string) => void;
  asleep: () => void;
  error: () => void;
  open: () => void;
}

export interface CloudAttachmentRef {
  id: string;
  name: string;
  kind: "image" | "file";
  path: string;
}

export interface CloudAttachChunkParams {
  requestId: string;
  name: string;
  kind: "image" | "file";
  offset?: number;
  total?: number;
}

export interface CloudPromptSuggestionInput {
  userMessage: string;
  agentReply: string;
  purpose?: string;
  instructions?: string;
  styleSamples?: string[];
}

/** The first page of open Cloud threads by latest activity, plus every running and pinned one (#5002). `next` loads
 *  the following page as `threads?before=<next>`; pages can repeat a thread, so merge them by ID. This sidebar shows
 *  the first page only: paging it needs a load-more hook from the shared sidebar, which it doesn't have yet. */
export interface CloudBootstrap {
  threads: CloudThreadSummary[];
  projects?: CloudProjectSummary[];
  next?: string | null;
}

/** `name` and `hidden` (runs when asked, never offered) come from Core 0.1.174 on. */
export type CloudModel = { model: string; reasoning_levels: string[]; name?: string; hidden?: boolean };
export interface CloudUncensoredModel {
  id: string;
  name?: string;
  thinkingLevelMap?: Record<string, string | null>;
}
export interface CloudUncensoredCatalog {
  models: CloudUncensoredModel[];
  parameterCounts?: Record<string, string>;
  modelInfo?: Record<string, Record<string, unknown>>;
}
export type CloudModels = Partial<Record<"codex" | "claude-code" | "antigravity" | "pi" | "cursor" | "opencode" | "hermes", CloudModel[]>> & {
  connected?: string[];
  uncensored?: CloudUncensoredCatalog;
  /** This website switches a thread's agent (`switch_agent`). */
  switch_agent?: boolean;
};

/** Claude's moving names, beside the exact models they mean (ADR 0249), and Codex's internal models. Neither Cores
 *  before 0.1.174 nor the computer's saved copy mark them `hidden`. */
const UNLISTED: Record<string, RegExp> = {
  "claude-code": /^(default|best|opus|fable|sonnet|haiku)(\[1m\])?$/u,
  codex: /^(gpt-reserve|codex-auto-review)$/u,
};

export const visibleCloudModels = (core: string, rows: CloudModel[]) =>
  rows.filter(({ model, hidden }) => !hidden && !UNLISTED[core]?.test(model));

/** The provider stays in front, since several offer the same model: "opencode-go/claude-haiku-5-5" is "opencode-go/Haiku 5.5". */
export const formatModelId = (model: string) =>
  model === "default" || model === "acp-default" ? "Agent default" : model.replace(HERMES_MODEL, "").replace(/[^/]+$/u, formatModelName);

/** Hermes's IDs start with the account that runs the model: "openrouter:anthropic/claude-opus-5.6". */
export const HERMES_MODEL = /^(custom:cloudroom|openai-codex|openai-api|openrouter|anthropic|nous):(?:.*\/)?/u;

/** Supplement a saved picker without losing its labels, default or newer local models. */
export function cloudModelOptions(rows: CloudModel[], preferred: ReasoningLevel = "high", saved: AvailableModel[] = []): AvailableModel[] {
  const models = [...saved];
  const known = new Set(saved.map(m => m.model === "acp-default" ? "default" : m.model));
  for (const { model, reasoning_levels, name } of rows) {
    if (known.has(model)) continue;
    known.add(model);
    const levels = reasoningLevelSchema.options.filter(level => reasoning_levels.includes(level));
    if (!levels.length) continue;
    models.push({
      id: model, model, displayName: name ?? formatModelId(model), description: "",
      supportedReasoningEfforts: levels.map(reasoningEffort => ({ reasoningEffort, description: "" })),
      defaultReasoningEffort: levels.includes(preferred) ? preferred : levels[0]!,
      isDefault: models.length === 0,
    });
  }
  return models;
}

export interface CloudApi {
  models(): Promise<CloudModels>;
  bootstrap(): Promise<CloudBootstrap>;
  threads(): Promise<CloudThreadSummary[]>;
  projects(): Promise<CloudProjectSummary[]>;
  usage(): Promise<CloudUsage>;
  /** `session`: an earlier one's saved records (from before an agent switch); never wakes the sandbox. */
  history(threadId: string, after: number, session?: string): Promise<CloudHistory>;
  send(
    threadId: string,
    text: string,
    requestId?: string,
    surface?: string,
    attachments?: readonly CloudAttachmentRef[],
    serviceTier?: string,
  ): Promise<void>;
  attachChunk(
    threadId: string,
    params: CloudAttachChunkParams,
    bytes: Uint8Array,
  ): Promise<Record<string, unknown>>;
  answerSecret(
    threadId: string,
    body: { id: string; values: Record<string, string> | null; reason?: string },
  ): Promise<void>;
  answerAccessUnlock(
    threadId: string,
    body: { request_id: string; allowed: boolean },
  ): Promise<void>;
  automations<T = Record<string, unknown>>(
    body: Record<string, unknown>,
  ): Promise<T>;
  director<T = Record<string, unknown>>(
    body: Record<string, unknown>,
  ): Promise<T>;
  gpu<T = Record<string, unknown>>(body: Record<string, unknown>): Promise<T>;
  sandboxResize<T = Record<string, unknown>>(body: Record<string, unknown>): Promise<T>;
  antigravity(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>>;
  uncensored(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>>;
  promptSuggestion(
    body: CloudPromptSuggestionInput,
    signal?: AbortSignal,
  ): Promise<{ suggestion: string | null }>;
  stop(threadId: string): Promise<void>;
  archive(
    threadId: string,
    includeLive?: boolean,
  ): Promise<{ archivedThreadIds?: string[]; keptLiveThreadIds?: string[] }>;
  unarchive(threadId: string): Promise<void>;
  rename(threadId: string, title: string): Promise<void>;
  pin(threadId: string, pinned: boolean): Promise<void>;
  delete(threadId: string): Promise<void>;
  setModel(
    threadId: string,
    input: { model?: string; reasoning?: string },
  ): Promise<void>;
  setSpeed(threadId: string, speed: "fast" | "default"): Promise<void>;
  /** Another agent, or a model its session can't change in place. A website without it answers 400. */
  switchAgent(
    threadId: string,
    input: { requestId: string; harness: string; model: string; reasoning?: string },
  ): Promise<CloudSwitch>;
  create(body: CloudCreate): Promise<CloudThreadSummary>;
  warm(): Promise<void>;
  listen(
    threadId: string,
    after: number,
    listeners: CloudListeners,
    /** The session `after` is from. Another one than the thread's gets only its `session` frame, then the end. */
    session?: string | null,
  ): () => void;
  subscribeEvents(onChanged: () => void): () => void;
}

export interface CloudCreate {
  project: string;
  request_id?: string;
  text: string;
  title?: string;
  harness?: string;
  model?: string;
  reasoning?: string;
  service_tier?: string;
  target?: string;
  base_branch?: string;
  defer_prompt?: boolean;
  environment_id?: string;
  /** Saved with the thread, so the pin never rides a second request a locked phone could drop. */
  pinned?: boolean;
  /** Set only while usage data is on: the website then counts the message as sent from this surface. */
  surface?: string;
}

export class SignedOutError extends Error {}

export class CloudError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
  ) {
    super(message);
  }
}

/** A refusal the website lifts by itself. Each means the website did nothing, and a send repeats its request ID, so
 *  asking again never doubles it. 409: another call holds the sandbox's lock, such as the wake an earlier message
 *  started (web/lib/sandbox/shared.ts `SandboxBusy`). 429: its server is restoring, restarting, repairing, full or out
 *  (routing.ts `SERVER_WAITS`). `retry_soon`, whatever status it kept: not ready yet. */
export function temporary(failure: unknown): boolean {
  if (!(failure instanceof CloudError)) return false;
  const { status, code } = failure;
  if (code === "retry_soon") return true;
  if (status === 409) return code === "sandbox_busy" || code === "sandbox_claim_busy";
  return status === 429 && ["sandbox_restoring", "sandbox_restarting", "sandbox_repairing", "sandbox_full", "sandbox_outage"].includes(code ?? "");
}

/** Asked again for up to 30 s at most: the composer has cleared the text, and a reload meanwhile would lose it. */
const HOLD_MS = 30_000;

/** Runs `run` until it works, asking again every 3 s, growing to 10 s, while the refusal is a temporary one, for up to
 *  `HOLD_MS` (checked again after each pause: a page in the background sleeps longer). `waiting` is told at the first
 *  pause; `still()` false or an aborted `signal` (Stop) ends it immediately with the last refusal. */
export async function patient<T>(
  run: () => Promise<T>,
  on: { waiting?: () => void; still?: () => boolean; signal?: AbortSignal } = {},
): Promise<T> {
  const started = Date.now();
  let notified = false;
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (failure) {
      const delay = Math.min(10_000, Math.round(3000 * 1.5 ** attempt));
      if (
        !temporary(failure) ||
        Date.now() - started + delay > HOLD_MS ||
        on.still?.() === false ||
        on.signal?.aborted
      )
        throw failure;
      if (!notified) {
        notified = true;
        on.waiting?.();
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          on.signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, delay);
        on.signal?.addEventListener("abort", done, { once: true });
      });
      if (
        Date.now() - started > HOLD_MS ||
        on.still?.() === false ||
        on.signal?.aborted
      )
        throw failure;
    }
  }
}

const HISTORY_TIMEOUT_MS = 120_000;

async function parseJsonResponse<T>(response: Response): Promise<T> {
  if (response.status === 401) throw new SignedOutError("Sign in again.");
  const value = (await response.json().catch(() => null)) as
    | (T & { error?: string; code?: string })
    | null;
  if (!response.ok || value === null)
    throw new CloudError(
      value?.error ?? "Cloudroom is unreachable. Try again.",
      response.ok ? 502 : response.status,
      value?.code ?? null,
    );
  return value;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/__cloud/${path}`, {
    cache: "no-store",
    ...init,
  });
  return parseJsonResponse<T>(response);
}

const post = (threadId: string, body: unknown) =>
  request<{ ok: true }>(`threads/${threadId}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

let catalog: { at: number; value: Promise<CloudModels> } | undefined;

export const cloudApi: CloudApi = {
  // Asked at most once a minute. A failed answer isn't kept, so the next caller asks again.
  models: () => {
    if (!catalog || Date.now() - catalog.at >= 60_000) {
      catalog = { at: Date.now(), value: request<CloudModels>("models", { signal: AbortSignal.timeout(5000) }).catch(() => { catalog = undefined; return {}; }) };
    }
    return catalog.value;
  },
  bootstrap: async () => {
    const early = takeEarlyFetch("__roomEarlyCloudBoot");
    if (early) return parseJsonResponse<CloudBootstrap>(await early);
    return request<CloudBootstrap>("threads?include=projects");
  },
  threads: async () =>
    (await request<{ threads: CloudThreadSummary[] }>("threads")).threads,
  projects: async () =>
    (
      await request<{ projects: CloudProjectSummary[] }>("projects").catch(
        () => ({ projects: [] }),
      )
    ).projects,
  usage: () => request<CloudUsage>("usage"),
  history: (threadId, after, session) =>
    request<CloudHistory>(`threads/${threadId}?after=${after}${session ? `&session=${encodeURIComponent(session)}` : ""}`, {
      signal: AbortSignal.timeout(HISTORY_TIMEOUT_MS),
    }),
  send: async (threadId, text, requestId, surface, attachments, serviceTier) =>
    void (await post(threadId, {
      action: "send",
      text,
      request_id: requestId,
      surface,
      ...(attachments?.length ? { attachments } : {}),
      ...(serviceTier ? { service_tier: serviceTier } : {}),
    })),
  attachChunk: (threadId, params, bytes) => {
    const query = new URLSearchParams({
      request_id: params.requestId,
      name: params.name,
      kind: params.kind,
      ...(params.offset !== undefined && params.total !== undefined
        ? { offset: String(params.offset), total: String(params.total) }
        : {}),
    });
    return request<Record<string, unknown>>(
      `threads/${threadId}/attachments?${query}`,
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: bytes as unknown as BodyInit,
      },
    );
  },
  answerSecret: async (threadId, body) =>
    void (await request<{ ok: true }>(`threads/${threadId}/secrets`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })),
  answerAccessUnlock: async (threadId, body) =>
    void (await post(threadId, { action: "unlock_access", ...body })),
  automations: <T = Record<string, unknown>>(body: Record<string, unknown>) =>
    request<T>("automations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  director: <T = Record<string, unknown>>(body: Record<string, unknown>) =>
    request<T>("director", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  gpu: <T = Record<string, unknown>>(body: Record<string, unknown>) =>
    request<T>("gpu", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  sandboxResize: <T = Record<string, unknown>>(body: Record<string, unknown>) =>
    request<T>("sandbox-resize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  antigravity: (body, signal) =>
    request<Record<string, unknown>>("antigravity", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    }),
  uncensored: (body, signal) =>
    request<Record<string, unknown>>("uncensored", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    }),
  promptSuggestion: (body, signal) =>
    request<{ suggestion: string | null }>("prompt-suggestion", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    }),
  stop: async (threadId) => void (await post(threadId, { action: "stop" })),
  archive: (threadId, includeLive = true) =>
    request<{
      ok: true;
      archivedThreadIds?: string[];
      keptLiveThreadIds?: string[];
    }>(`threads/${threadId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "archive", include_live: includeLive }),
    }),
  unarchive: async (threadId) =>
    void (await post(threadId, { action: "unarchive" })),
  rename: async (threadId, title) =>
    void (await post(threadId, { action: "rename", title })),
  pin: async (threadId, pinned) =>
    void (await post(threadId, { action: pinned ? "pin" : "unpin" })),
  delete: async (threadId) =>
    void (await post(threadId, { action: "delete" })),
  setModel: async (threadId, input) =>
    void (await post(threadId, { action: "set_model", ...input })),
  setSpeed: async (threadId, speed) =>
    void (await post(threadId, { action: "set_speed", service_tier: speed })),
  switchAgent: async (threadId, { requestId, ...input }) =>
    (await post(threadId, { action: "switch_agent", request_id: requestId, ...input })) as unknown as CloudSwitch,
  create: async (body) =>
    (
      await request<{ thread: CloudThreadSummary }>("threads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    ).thread,
  warm: async () =>
    void (await request<{ ok: true }>("warm", { method: "POST" })),
  listen(threadId, after, listeners, session) {
    const source = new EventSource(
      `/__cloud/threads/${threadId}/stream?after=${after}&forms=1${session ? `&session=${encodeURIComponent(session)}` : ""}`,
    );
    source.onopen = listeners.open;
    source.onmessage = (event) =>
      listeners.records(JSON.parse(event.data) as CloudRecord[]);
    source.addEventListener("session", (event) => {
      const { session } = JSON.parse((event as MessageEvent<string>).data) as { session?: unknown };
      if (typeof session === "string") listeners.session?.(session);
    });
    source.addEventListener("asleep", () => {
      source.close();
      listeners.asleep();
    });
    source.onerror = () => {
      source.close();
      listeners.error();
    };
    return () => source.close();
  },
  subscribeEvents(onChanged) {
    if (typeof WebSocket === "undefined") return () => undefined;
    let closed = false;
    let socket: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let delay = 2000;
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const connect = () => {
      if (closed || document.visibilityState !== "visible") return;
      try {
        socket = new WebSocket(`${protocol}//${window.location.host}/__cloud/events`);
      } catch {
        return;
      }
      socket.onopen = () => {
        delay = 2000;
        // One initial client frame arms hibernatable DO close propagation immediately on session revoke.
        try {
          socket?.send("hello");
        } catch {
          // Ignore if closing.
        }
      };
      socket.onmessage = (event) => {
        if (typeof event.data === "string" && event.data.includes("threads-changed")) {
          onChanged();
        }
      };
      socket.onclose = () => {
        socket = null;
        if (closed || document.visibilityState !== "visible") return;
        retryTimer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 30_000);
      };
      socket.onerror = () => {
        socket?.close();
      };
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(retryTimer);
      socket?.close();
      socket = null;
    };
  },
};
