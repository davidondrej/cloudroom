import type {
  ThreadEventItemType,
  ThreadEventScopeKind,
  ThreadEventType,
} from "@cloudroom/domain";
import type { StoredEventRow } from "../data/events.js";

const LIVE_STREAM_EVENT_TYPES: ReadonlySet<ThreadEventType> = new Set<ThreadEventType>([
  "item/agentMessage/delta",
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
  "item/plan/delta",
  "item/mcpToolCall/progress",
  "item/toolCall/progress",
]);

const MAX_BUFFERED_DELTA_CHARS = 256 * 1024;
const MAX_BUFFERED_ITEMS_PER_THREAD = 64;

export interface LiveStreamEventInput {
  createdAt?: number;
  data: string;
  itemId: string | null;
  itemKind: ThreadEventItemType | null;
  parentToolCallId: string | null;
  providerThreadId: string | null;
  scopeKind: ThreadEventScopeKind;
  threadId: string;
  turnId: string | null;
  type: ThreadEventType;
}

interface BufferedEntry {
  createdAt: number;
  data: string;
  deltaText: string | null;
  id: string;
  itemId: string | null;
  itemKind: ThreadEventItemType | null;
  order: number;
  parentToolCallId: string | null;
  providerThreadId: string | null;
  scopeKind: ThreadEventScopeKind;
  threadId: string;
  turnId: string | null;
  type: ThreadEventType;
}

interface ThreadStreamState {
  entries: Map<string, BufferedEntry>;
  nextOrder: number;
  version: number;
}

export function isLiveStreamEventType(type: ThreadEventType): boolean {
  return LIVE_STREAM_EVENT_TYPES.has(type);
}

function entryKey(input: LiveStreamEventInput): string {
  return `${input.turnId ?? ""}\0${input.parentToolCallId ?? ""}\0${input.itemId ?? ""}\0${input.type}`;
}

function parseDeltaPayload(data: string): { delta?: string; reset?: boolean } | null {
  try {
    const parsed: unknown = JSON.parse(data);
    if (parsed === null || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    return {
      ...(typeof record.delta === "string" ? { delta: record.delta } : {}),
      ...(record.reset === true ? { reset: true } : {}),
    };
  } catch {
    return null;
  }
}

function mergeDeltaData(existingData: string, existingDelta: string, incomingDelta: string): {
  data: string;
  delta: string;
} {
  let merged = existingDelta + incomingDelta;
  if (merged.length > MAX_BUFFERED_DELTA_CHARS) {
    merged = merged.slice(merged.length - MAX_BUFFERED_DELTA_CHARS);
  }
  try {
    const parsed = JSON.parse(existingData) as Record<string, unknown>;
    parsed.delta = merged;
    return { data: JSON.stringify(parsed), delta: merged };
  } catch {
    return { data: existingData, delta: merged };
  }
}

/**
 * In-memory ring buffer for live streaming deltas (ADR 20261208-123313).
 * Keeps token/output deltas off SQLite so streaming causes zero B-tree write amplification
 * or WAL churn; settled `item/completed` and `turn/completed` events clear buffered entries.
 */
export class LiveStreamBuffer {
  private readonly threads = new Map<string, ThreadStreamState>();

  push(input: LiveStreamEventInput): number {
    let state = this.threads.get(input.threadId);
    if (!state) {
      state = { entries: new Map(), nextOrder: 1, version: 0 };
      this.threads.set(input.threadId, state);
    }

    const now = input.createdAt ?? Date.now();
    const key = entryKey(input);
    const existing = state.entries.get(key);
    const parsed = parseDeltaPayload(input.data);

    if (
      existing &&
      existing.deltaText !== null &&
      parsed?.delta !== undefined &&
      !parsed.reset
    ) {
      const merged = mergeDeltaData(existing.data, existing.deltaText, parsed.delta);
      existing.data = merged.data;
      existing.deltaText = merged.delta;
      existing.createdAt = now;
    } else {
      const order = state.nextOrder++;
      state.entries.set(key, {
        createdAt: now,
        data: input.data,
        deltaText: parsed?.delta ?? null,
        id: `live_${input.threadId}_${order}`,
        itemId: input.itemId,
        itemKind: input.itemKind,
        order,
        parentToolCallId: input.parentToolCallId,
        providerThreadId: input.providerThreadId,
        scopeKind: input.scopeKind,
        threadId: input.threadId,
        turnId: input.turnId,
        type: input.type,
      });
      while (state.entries.size > MAX_BUFFERED_ITEMS_PER_THREAD) {
        const oldestKey = state.entries.keys().next().value;
        if (oldestKey === undefined) break;
        state.entries.delete(oldestKey);
      }
    }

    state.version += 1;
    return state.version;
  }

  clearItem(threadId: string, itemId: string | null): void {
    if (!itemId) return;
    const state = this.threads.get(threadId);
    if (!state) return;
    let changed = false;
    for (const [key, entry] of state.entries) {
      if (entry.itemId === itemId) {
        state.entries.delete(key);
        changed = true;
      }
    }
    if (changed) {
      state.version += 1;
      if (state.entries.size === 0) {
        this.threads.delete(threadId);
      }
    }
  }

  clearTurn(threadId: string, turnId: string | null): void {
    const state = this.threads.get(threadId);
    if (!state) return;
    if (!turnId) {
      this.clearThread(threadId);
      return;
    }
    let changed = false;
    for (const [key, entry] of state.entries) {
      if (entry.turnId === turnId) {
        state.entries.delete(key);
        changed = true;
      }
    }
    if (changed) {
      state.version += 1;
      if (state.entries.size === 0) {
        this.threads.delete(threadId);
      }
    }
  }

  clearThread(threadId: string): void {
    this.threads.delete(threadId);
  }

  hasThread(threadId: string): boolean {
    const state = this.threads.get(threadId);
    return state !== undefined && state.entries.size > 0;
  }

  listThreadIds(): string[] {
    return [...this.threads.keys()];
  }

  getVersion(threadId: string): number {
    return this.threads.get(threadId)?.version ?? 0;
  }

  getThreadRows(threadId: string, baseSequence: number): StoredEventRow[] {
    const state = this.threads.get(threadId);
    if (!state || state.entries.size === 0) return [];
    const ordered = [...state.entries.values()].sort((a, b) => a.order - b.order);
    return ordered.map((entry, index) => ({
      createdAt: entry.createdAt,
      data: entry.data,
      id: entry.id,
      itemId: entry.itemId,
      itemKind: entry.itemKind,
      parentToolCallId: entry.parentToolCallId,
      providerThreadId: entry.providerThreadId,
      scopeKind: entry.scopeKind,
      sequence: baseSequence + index + 1,
      threadId: entry.threadId,
      turnId: entry.turnId,
      type: entry.type,
    }));
  }

  getUnfinishedAgentMessageText(threadId: string): string | null {
    const state = this.threads.get(threadId);
    if (!state || state.entries.size === 0) return null;
    const parts: string[] = [];
    const ordered = [...state.entries.values()].sort((a, b) => a.order - b.order);
    for (const entry of ordered) {
      if (
        entry.type === "item/agentMessage/delta" &&
        entry.parentToolCallId === null &&
        entry.deltaText
      ) {
        parts.push(entry.deltaText);
      }
    }
    return parts.length > 0 ? parts.join("") : null;
  }
}
