import { LOCAL_BASH_TASK_TYPE, backgroundTaskItemStatus } from "./event-items.js";
import {
  type ProviderRateLimitState,
  type ProviderRateLimitStatus,
  threadEventSchema,
  type ThreadEventScope,
} from "./events.js";
import type { PromptTextMention } from "./prompts.js";

// Turns Cloud thread records from Core into the chat's thread events. The desktop server and the phone (with the Mac
// off) both use these, so a record shows the same everywhere. Callers own turns, storage, and validation.

type Data = Record<string, unknown>;
export type CloudEventBase = { threadId: string; providerThreadId: string; scope: ThreadEventScope };

const plain = (value: unknown): Data | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Data) : null;
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** A note Cloudroom itself sent the agent, not the user: a child's report, RepoSync, how a resize went, a child that didn't
 *  start, or a message that didn't arrive. The tag alone isn't enough: a fork's or /swarm's prompt has it too. */
export const isCloudroomNote = (requestId: string, prompt: unknown): prompt is string =>
  /^(?:notice|resize|start|slow|relay)_/.test(requestId) && text(prompt).startsWith("[Cloudroom] ");

/** A child's report. Core joins those of several children into one note. */
export const CHILD_NOTICE = /^\[Cloudroom\] Child thread (?:"(.*)" \((\S+)\)|(\S+)) (completed:|was interrupted\.|failed or)/;

/** The children a note reports on, as thread mentions, like Local reports have. Core names a child by its thread, or by
 *  its session when it shares its parent's sandbox: `threadOf` finds that one's thread. */
export const childReportMentions = (note: string, threadOf?: (session: string) => string | undefined): PromptTextMention[] =>
  [...note.matchAll(new RegExp(CHILD_NOTICE, "gm"))].flatMap((match) => {
    const [, title, titledId, untitledId] = match, child = (titledId ?? untitledId)!;
    const threadId = child.startsWith("thr_") ? child : threadOf?.(child);
    if (!threadId) return [];
    const start = match.index + "[Cloudroom] Child thread ".length;
    const end = start + (title === undefined ? child : `"${title}" (${child})`).length;
    return [{ start, end, resource: { kind: "thread" as const, threadId, label: title ?? child } }];
  });

/** A streamed piece of a reply (`text_delta`) or of reasoning (`thinking_delta`). */
export function cloudDeltaEvent(kind: string, data: Data, base: CloudEventBase, itemId: string): Data | null {
  if (kind !== "text_delta" && kind !== "thinking_delta") return null;
  return { ...base, type: kind === "text_delta" ? "item/agentMessage/delta" : "item/reasoning/textDelta", itemId, delta: data.delta };
}

/** A reply, reasoning, or tool call record (`item_started`, `item_completed`, `tool_snapshot`). ACP agents describe tools
 *  in `tool`; Claude Code (`tool_use`) and Pi name them in `tool_name`. */
export function cloudItemEvent(kind: string, data: Data, base: CloudEventBase, id: string): Data | null {
  const completed = kind === "item_completed";
  if (!completed && kind !== "item_started" && kind !== "tool_snapshot") return null;
  const type = completed ? "item/completed" : "item/started";
  if (kind !== "tool_snapshot" && (data.item_type === "text" || data.item_type === "agentMessage")) {
    const checkpoint = completed && data.harness === "claude-code" && text(data.provider_checkpoint_id);
    return { ...base, type, item: { type: "agentMessage", id, text: text(data.text), ...(checkpoint ? { providerCheckpointId: checkpoint } : {}) } };
  }
  if (kind !== "tool_snapshot" && (data.item_type === "thinking" || data.item_type === "reasoning")) {
    return { ...base, type, item: { type: "reasoning", id, summary: [], content: text(data.text) ? [text(data.text)] : [] } };
  }
  const tool = plain(data.tool);
  if (tool) {
    if (kind === "tool_snapshot") return { ...base, type: "item/toolCall/progress", itemId: id, message: JSON.stringify(tool.content ?? []) };
    const args = plain(tool.rawInput);
    return { ...base, type, item: {
      type: "toolCall", id, tool: String(tool.title ?? tool.kind ?? "Cursor tool"),
      status: !completed ? "pending" : tool.status === "completed" ? "completed" : "failed",
      ...(args ? { arguments: args } : {}),
      ...(completed ? { result: tool.rawOutput ?? tool.content ?? null } : {}),
    } };
  }
  if (kind !== "tool_snapshot" && (data.item_type === "tool_use" || (data.item_type === undefined && typeof data.tool_name === "string"))) {
    return { ...base, type, item: {
      type: "toolCall", id, tool: text(data.tool_name) || "Claude tool",
      status: !completed ? "pending" : data.is_error === true || data.status === "failed" ? "failed" : "completed",
      ...(data.input && typeof data.input === "object" ? { arguments: data.input } : {}),
      ...(data.result !== undefined ? { result: data.result } : {}),
    } };
  }
  return null;
}

/** Core states in which the agent's process, and every background command it ran, is gone. */
export const CLOUD_AGENT_GONE_STATES: readonly string[] = ["failed", "process_lost", "closed", "sleeping", "suspended", "resuming"];
/** A background command that started and has not ended: its description, and when it started (ms) if known. */
export type CloudBackgroundCommand = { description: string; startedAt: number | null };

/** A background command ending, with how long it ran when known. A command whose agent went away ends `stopped`. */
export function cloudBackgroundCommandEnd(base: CloudEventBase, id: string, command: CloudBackgroundCommand, taskStatus: "completed" | "failed" | "stopped", at: number | null, extra: { durationMs?: unknown; summary?: unknown } = {}): Data {
  const durationMs = typeof extra.durationMs === "number" ? extra.durationMs : at !== null && command.startedAt !== null ? at - command.startedAt : null;
  return { ...base, type: "item/backgroundTask/completed", item: {
    type: "backgroundTask", id, familyId: id.slice("task:".length), taskType: LOCAL_BASH_TASK_TYPE, description: command.description,
    status: backgroundTaskItemStatus(taskStatus), taskStatus, skipTranscript: false,
    ...(durationMs !== null && durationMs >= 0 ? { usage: { totalTokens: 0, toolUses: 0, durationMs } } : {}),
    ...(text(extra.summary) ? { summary: text(extra.summary) } : {}),
  } };
}

/** A background command starting or ending — Claude's `system` frame (`task_started` / `task_notification`) or Core's
 *  `background_task` record (ACP commands surviving `end_turn`). `started` returns an open command or null. */
export function cloudBackgroundCommandEvent(frame: Data, base: CloudEventBase, started: (id: string) => CloudBackgroundCommand | null, at: number | null): Data | null {
  const claude = frame.type === "system";
  const rawId = text(claude ? frame.task_id : frame.id);
  if (!rawId) return null;
  const id = `task:${rawId}`;
  if (claude ? frame.subtype === "task_started" && frame.task_type === LOCAL_BASH_TASK_TYPE : frame.status === "running") {
    // Claude registers foreground Bash calls >3s with `is_backgrounded: false`; only truly backgrounded commands get a divider.
    if (claude && frame.is_backgrounded === false) return null;
    if (!claude && started(id) !== null) return null;
    return { ...base, type: "item/backgroundTask/progress", item: {
      type: "backgroundTask", id, familyId: rawId, taskType: LOCAL_BASH_TASK_TYPE,
      description: text(frame.description) || (claude ? "" : "background command"),
      status: "pending", taskStatus: "running", skipTranscript: false,
    } };
  }
  const command = !claude || frame.subtype === "task_notification" ? started(id) : null;
  if (command === null) return null;
  const status = frame.status === "completed" || frame.status === "failed" ? frame.status : "stopped";
  return cloudBackgroundCommandEnd(base, id, command, status, at, { durationMs: plain(frame.usage)?.duration_ms, summary: frame.summary });
}

const CODEX_DELTA = /^item\/(agentMessage\/delta|commandExecution\/outputDelta|fileChange\/outputDelta|reasoning\/(summaryTextDelta|textDelta)|plan\/delta)$/;

/** A Codex item or streamed-output frame. Its user messages are skipped: the prompt already shows. Callers handle
 *  sub-agent items first. An item type the chat doesn't know shows as a generic tool call. */
export function codexItemEvent(method: string, params: Data, base: CloudEventBase, itemId: (id: unknown) => string): Data | null {
  if (CODEX_DELTA.test(method)) return { ...base, type: method, itemId: itemId(params.itemId), delta: params.delta };
  if (method !== "item/started" && method !== "item/completed") return null;
  const native = plain(params.item) ?? {};
  if (native.type === "userMessage") return null;
  const status = method === "item/started" ? "pending"
    : ["failed", "declined"].includes(String(native.status)) ? "failed"
      : native.status === "interrupted" ? "interrupted" : "completed";
  const item: Data = { ...native, id: itemId(native.id), status, approvalStatus: null };
  for (const key of ["exitCode", "durationMs", "aggregatedOutput"]) if (item[key] === null) delete item[key];
  if (native.type === "fileChange" && Array.isArray(native.changes)) {
    item.changes = native.changes.map((entry) => {
      const change = plain(entry) ?? {};
      return { ...change, kind: typeof change.kind === "string" ? change.kind : (plain(change.kind) ?? {}).type };
    });
  }
  const event = { ...base, type: method, item };
  return threadEventSchema.safeParse(event).success
    ? event
    : { ...base, type: method, item: { type: "toolCall", id: itemId(native.id), tool: String(native.type), status, result: native } };
}

function claudeRateLimitStatus(value: unknown): ProviderRateLimitStatus {
  switch (value) {
    case "allowed":
      return "allowed";
    case "allowed_warning":
      return "warning";
    case "rejected":
      return "blocked";
    default:
      return "unknown";
  }
}

function claudeRateLimitLabel(key: string | null): string | null {
  switch (key) {
    case "five_hour":
      return "Five-hour limit";
    case "seven_day":
      return "Weekly limit";
    case "seven_day_opus":
      return "Weekly Opus limit";
    case "seven_day_sonnet":
      return "Weekly Sonnet limit";
    case "seven_day_overage_included":
      return "Weekly included overage";
    case "overage":
      return "Overage";
    default:
      return null;
  }
}

function rateLimitEpochMs(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const numeric = typeof value === "number" ? value : Number(value);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return Math.round(numeric < 1e12 ? numeric * 1_000 : numeric);
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function rateLimitPercent(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(Math.min(100, Math.max(0, value * 100)) * 10) / 10
    : undefined;
}

function scopeModelName(scope: Data, fallbackKey?: string): string | null {
  const named = text(scope.display_name).trim() || text(scope.model).trim();
  if (named) return named.toLowerCase();
  const raw = (text(scope.usage_scope) || fallbackKey || "").toLowerCase();
  return raw.match(/\b(fable|opus|sonnet|haiku)\b/)?.[1] ?? null;
}

/** Normalizes a Claude Code `rate_limit_info` payload (from Local stream-json or Cloud Core) into `ProviderRateLimitState`. */
export function normalizeClaudeRateLimitInfo(raw: unknown): ProviderRateLimitState | null {
  const info = plain(raw);
  if (!info || typeof info.status !== "string" || !info.status) return null;
  const windowStatus = claudeRateLimitStatus(info.status);
  const overageStatus =
    info.overageStatus === undefined || info.overageStatus === null
      ? null
      : info.overageStatus === "allowed"
        ? "allowed"
        : info.overageStatus === "allowed_warning"
          ? "warning"
          : info.overageStatus === "rejected"
            ? "rejected"
            : "unavailable";
  const status =
    windowStatus === "blocked" && overageStatus === "allowed"
      ? "allowed"
      : windowStatus === "blocked" && overageStatus === "warning"
        ? "warning"
        : windowStatus;
  const providerKey = typeof info.rateLimitType === "string" && info.rateLimitType ? info.rateLimitType : null;
  const windows: ProviderRateLimitState["windows"] = [];
  const seen = new Set<string>();
  const addWindow = (entry: ProviderRateLimitState["windows"][number]) => {
    const key = entry.providerKey ?? entry.label ?? "";
    if (key && seen.has(key)) return;
    if (key) seen.add(key);
    windows.push(entry);
  };

  const unified = plain(info.unifiedWindows);
  if (unified) {
    for (const [key, rawWin] of Object.entries(unified)) {
      const win = plain(rawWin);
      const label = claudeRateLimitLabel(key);
      if (!win || !label) continue;
      const isRep = key === providerKey;
      const winStatus =
        isRep && windowStatus === "blocked"
          ? "blocked"
          : typeof win.status === "string" && win.status
            ? claudeRateLimitStatus(win.status)
            : isRep
              ? windowStatus
              : "allowed";
      const usedPercent = rateLimitPercent(win.utilization ?? (isRep ? info.utilization : undefined));
      const resetsAtMs =
        rateLimitEpochMs(win.resetsAt ?? win.resets_at) ??
        (isRep ? rateLimitEpochMs(info.resetsAt) : null);
      addWindow({
        providerKey: key,
        label,
        status: winStatus,
        resetsAtMs,
        ...(usedPercent !== undefined ? { usedPercent } : {}),
      });
    }
  }

  const scopes = plain(info.usageScopes ?? info.usage_scopes);
  if (scopes) {
    const entries: Array<[string | undefined, Data]> = [];
    const claimed = plain(scopes.claimed);
    if (claimed) entries.push([undefined, claimed]);
    const others = plain(scopes.others);
    if (others) {
      for (const [key, value] of Object.entries(others)) {
        const entry = plain(value);
        if (entry) entries.push([key, entry]);
      }
    }
    for (const [key, entry] of entries) {
      const model = scopeModelName(entry, key);
      const usedPercent = rateLimitPercent(entry.utilization);
      if (!model || usedPercent === undefined) continue;
      addWindow({
        providerKey: `seven_day_${model}`,
        label: `Weekly · ${model.charAt(0).toUpperCase()}${model.slice(1)}`,
        status: typeof entry.status === "string" && entry.status ? claudeRateLimitStatus(entry.status) : "allowed",
        resetsAtMs: rateLimitEpochMs(entry.resetsAt ?? entry.resets_at),
        usedPercent,
        model,
      });
    }
  }

  if (windows.length === 0 || (providerKey !== null && !seen.has(providerKey))) {
    const usedPercent = rateLimitPercent(info.utilization);
    addWindow({
      providerKey,
      label: claudeRateLimitLabel(providerKey),
      status: windowStatus,
      resetsAtMs: rateLimitEpochMs(info.resetsAt),
      ...(usedPercent !== undefined ? { usedPercent } : {}),
    });
  }

  return {
    providerId: "claude-code",
    status,
    kind:
      providerKey === "overage"
        ? "credits"
        : providerKey === null
          ? "unknown"
          : "subscription-window",
    windows,
    reachedReason: windowStatus === "blocked" ? (providerKey ?? "rate_limit_rejected") : null,
    overageStatus,
    overageReason: typeof info.overageDisabledReason === "string" && info.overageDisabledReason ? info.overageDisabledReason : null,
    ...(typeof info.isUsingOverage === "boolean" ? { isUsingOverage: info.isUsingOverage } : {}),
  };
}

/** A Core `rate_limits` record from Claude Code turned into a `provider/rateLimits/updated` thread event. */
export function cloudClaudeRateLimitsEvent(data: Data, base: CloudEventBase): { event: Data; rateLimits: ProviderRateLimitState } | null {
  const rateLimits = normalizeClaudeRateLimitInfo(data.rate_limit_info);
  if (!rateLimits) return null;
  return {
    event: { ...base, type: "provider/rateLimits/updated", rateLimits },
    rateLimits,
  };
}
