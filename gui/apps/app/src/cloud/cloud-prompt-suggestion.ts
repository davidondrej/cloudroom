import { THREAD_CONTEXT_CLEAR_OPERATION } from "@cloudroom/domain";
import type { ThreadEventWithMeta } from "@cloudroom/thread-view";
import type { CloudPromptSuggestionInput } from "./cloud-api";

const MAX_MESSAGE = 600;
const MAX_REPLY = 3_000;
const MAX_SAMPLE = 200;
const MAX_SAMPLES = 15;
const MAX_CACHED = 50;
const MACHINE_PREFIXES = [
  "[room-cli automation due:",
  '[Cloudroom automation "',
  "[Cloudroom]",
  "[message from thread:",
  "[bb message from thread:",
  "Automatic Cloudroom note",
];

const cleanText = (text: string) =>
  text
    .replace(/<cloudroom_[a-z_]+>[\s\S]*?<\/cloudroom_[a-z_]+>/gu, "")
    .replace(/\s+/gu, " ")
    .trim();

const clip = (text: string, max: number) => {
  const s = cleanText(text);
  return s.length <= max ? s : `${s.slice(0, max - 3)}...`;
};

const tail = (text: string, max: number) => {
  const s = cleanText(text);
  return s.length <= max ? s : `...${s.slice(-(max - 3))}`;
};

function userText(
  event: Extract<ThreadEventWithMeta["event"], { type: "client/turn/requested" }>,
  max: number,
): string | null {
  if (event.initiator !== "user" || event.senderThreadId || event.retryOfRequestId) {
    return null;
  }
  const text = clip(
    event.input
      .map((p) => (p.type === "text" && p.visibility !== "agent-only" ? p.text : ""))
      .join(" "),
    max,
  );
  return text && !MACHINE_PREFIXES.some((prefix) => text.startsWith(prefix)) ? text : null;
}

export interface CloudPromptTurnContext {
  seq: number;
  userMessage: string;
  agentReply: string;
}

/** Extracts the last completed turn's user message and agent reply from in-memory Cloud thread events. */
export function extractCloudPromptContext(
  events: readonly ThreadEventWithMeta[],
): CloudPromptTurnContext | null {
  let clearIndex = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!.event;
    if (
      e.type === "system/operation" &&
      e.operation === THREAD_CONTEXT_CLEAR_OPERATION &&
      e.status === "completed"
    ) {
      clearIndex = i;
      break;
    }
  }

  let completedIndex = -1;
  let turnId = "";
  for (let i = events.length - 1; i > clearIndex; i--) {
    const e = events[i]!.event;
    if (e.type === "turn/started") return null;
    if (e.type === "turn/completed") {
      if (e.status !== "completed" || e.scope.kind !== "turn") return null;
      completedIndex = i;
      turnId = e.scope.turnId;
      break;
    }
  }
  if (completedIndex === -1) return null;

  let agentReply = "";
  let deltaItemId: string | null = null;
  const deltaChunks: string[] = [];
  let userMessage: string | null = null;

  for (let i = completedIndex - 1; i > clearIndex; i--) {
    const e = events[i]!.event;
    if (
      !agentReply &&
      e.type === "item/completed" &&
      e.scope.kind === "turn" &&
      e.scope.turnId === turnId &&
      e.item.type === "agentMessage" &&
      !e.item.parentToolCallId
    ) {
      agentReply = e.item.text.trim();
    } else if (
      !agentReply &&
      e.type === "item/agentMessage/delta" &&
      e.scope.kind === "turn" &&
      e.scope.turnId === turnId
    ) {
      deltaItemId ??= e.itemId;
      if (e.itemId === deltaItemId) deltaChunks.push(e.delta);
    } else if (!userMessage && e.type === "client/turn/requested") {
      userMessage = userText(e, MAX_MESSAGE);
    }
    if (agentReply && userMessage) break;
  }

  const reply = agentReply || deltaChunks.reverse().join("").trim();
  if (!reply || !userMessage) return null;

  return {
    seq: events[completedIndex]!.meta.seq,
    userMessage,
    agentReply: tail(reply, MAX_REPLY),
  };
}

export function extractCloudStyleSamples(
  threads: Iterable<{ id: string; events: readonly ThreadEventWithMeta[] }>,
  excludeThreadId: string,
): string[] {
  const samples: string[] = [];
  for (const thread of threads) {
    if (thread.id === excludeThreadId) continue;
    for (let i = thread.events.length - 1; i >= 0; i--) {
      const e = thread.events[i]!.event;
      if (e.type === "client/turn/requested") {
        const text = userText(e, MAX_SAMPLE);
        if (text) {
          samples.push(text);
          break;
        }
      }
    }
    if (samples.length >= MAX_SAMPLES) break;
  }
  return samples;
}

interface CloudPromptSuggestionsDeps {
  getPreferences: () => Promise<{ enabled: boolean; prompt?: string }>;
  getPurpose: (threadId: string) => Promise<string | undefined>;
  getStyleSamples: (excludeThreadId: string) => string[];
  getThreadEvents: (threadId: string) => Promise<readonly ThreadEventWithMeta[] | null>;
  isIdle: (threadId: string) => boolean;
  request: (
    body: CloudPromptSuggestionInput,
    signal?: AbortSignal,
  ) => Promise<{ suggestion: string | null }>;
}

/** Mac-off prompt suggestions: single in-flight request with thread-switch abort and turn-keyed memory cache. */
export class CloudPromptSuggestions {
  private readonly cache = new Map<string, Promise<string | null>>();
  private activeRun: {
    key: string;
    controller: AbortController;
    waiters: number;
  } | null = null;

  constructor(private readonly deps: CloudPromptSuggestionsDeps) {}

  private attachSignal(
    run: NonNullable<typeof this.activeRun>,
    signal?: AbortSignal,
  ): () => void {
    run.waiters += 1;
    let done = false;
    const detach = () => {
      if (done) return;
      done = true;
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

  private reuseCached(key: string, signal?: AbortSignal): Promise<string | null> | null {
    const cached = this.cache.get(key);
    if (!cached) return null;
    return this.activeRun?.key === key
      ? cached.finally(this.attachSignal(this.activeRun, signal))
      : cached;
  }

  async suggest(threadId: string, signal?: AbortSignal): Promise<string | null> {
    if (signal?.aborted) return null;
    const prefs = await this.deps.getPreferences();
    if (!prefs.enabled || signal?.aborted || !this.deps.isIdle(threadId)) return null;

    const events = await this.deps.getThreadEvents(threadId);
    if (!events || signal?.aborted || !this.deps.isIdle(threadId)) return null;

    const context = extractCloudPromptContext(events);
    if (!context) return null;

    const key = `${threadId}:${context.seq}:${prefs.prompt ?? ""}`;
    const hit = this.reuseCached(key, signal);
    if (hit) return hit;

    const purpose = await this.deps.getPurpose(threadId);
    if (signal?.aborted || !this.deps.isIdle(threadId)) return null;

    const raceHit = this.reuseCached(key, signal);
    if (raceHit) return raceHit;

    if (this.activeRun && this.activeRun.key !== key) {
      this.activeRun.controller.abort();
    }

    const controller = new AbortController();
    const run = { key, controller, waiters: 0 };
    this.activeRun = run;
    const detach = this.attachSignal(run, signal);

    const styleSamples = this.deps.getStyleSamples(threadId);
    const value = this.deps
      .request(
        {
          userMessage: context.userMessage,
          agentReply: context.agentReply,
          ...(purpose ? { purpose } : {}),
          ...(prefs.prompt ? { instructions: prefs.prompt } : {}),
          ...(styleSamples.length > 0 ? { styleSamples } : {}),
        },
        controller.signal,
      )
      .then((res) => {
        if (!controller.signal.aborted) return res.suggestion ?? null;
        if (this.cache.get(key) === value) this.cache.delete(key);
        return null;
      })
      .catch(() => {
        if (this.cache.get(key) === value) this.cache.delete(key);
        return null;
      })
      .finally(() => {
        if (this.activeRun === run) this.activeRun = null;
      });

    this.cache.delete(key);
    this.cache.set(key, value);
    if (this.cache.size > MAX_CACHED) {
      this.cache.delete(this.cache.keys().next().value!);
    }
    return value.finally(detach);
  }
}
