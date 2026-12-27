import type { ThreadEvent } from "@cloudroom/domain";
import { getThreadEventScopeTurnId } from "@cloudroom/domain";

export const ITEM_STREAMING_EVENT_TYPES = new Set<ThreadEvent["type"]>([
  "item/agentMessage/delta",
  "item/plan/delta",
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
  "item/mcpToolCall/progress",
  "item/toolCall/progress",
]);

export const THREAD_EVENT_GRAMMAR_RULES = {
  itemOpensBeforeDelta: "item/opens-before-delta",
  itemSettlesOnce: "item/settles-once",
  turnStartsOnce: "turn/starts-once",
  turnSettlesOnce: "turn/settles-once",
  turnKnown: "turn/known",
} as const;

export type ThreadEventGrammarRule =
  (typeof THREAD_EVENT_GRAMMAR_RULES)[keyof typeof THREAD_EVENT_GRAMMAR_RULES];

export type ThreadEventGrammarResult =
  | { kind: "ok" }
  | { kind: "violation"; rule: ThreadEventGrammarRule; reason: string };

const ITEM_HISTORY_LIMIT = 512;
const OK_VERDICT: ThreadEventGrammarResult = { kind: "ok" };

class BoundedIdSet {
  readonly #values = new Set<string>();

  constructor(private readonly maxEntries: number) {}

  contains(value: string): boolean {
    return this.#values.has(value);
  }

  insert(value: string): void {
    this.#values.add(value);
    if (this.#values.size <= this.maxEntries) return;
    const oldest = this.#values.values().next();
    if (!oldest.done) {
      this.#values.delete(oldest.value);
    }
  }

  remove(value: string): void {
    this.#values.delete(value);
  }
}

class ThreadLedger {
  readonly openItems = new BoundedIdSet(ITEM_HISTORY_LIMIT);
  readonly settledItems = new BoundedIdSet(ITEM_HISTORY_LIMIT);
  readonly turnPhase = new Map<string, "open" | "completed">();

  recordTurnStart(turnId: string): ThreadEventGrammarResult {
    const phase = this.turnPhase.get(turnId);
    if (phase === "completed") {
      return violation(
        THREAD_EVENT_GRAMMAR_RULES.turnStartsOnce,
        `turn/started for turn "${turnId}", which already completed`,
      );
    }
    if (phase === "open") {
      return violation(
        THREAD_EVENT_GRAMMAR_RULES.turnStartsOnce,
        `turn/started for turn "${turnId}", which is already open`,
      );
    }
    this.turnPhase.set(turnId, "open");
    return OK_VERDICT;
  }

  recordTurnEnd(turnId: string): ThreadEventGrammarResult {
    const phase = this.turnPhase.get(turnId);
    if (phase === "completed") {
      return violation(
        THREAD_EVENT_GRAMMAR_RULES.turnSettlesOnce,
        `turn/completed for turn "${turnId}", which already completed`,
      );
    }
    if (phase !== "open") {
      return violation(
        THREAD_EVENT_GRAMMAR_RULES.turnKnown,
        `turn/completed for turn "${turnId}", which never started`,
      );
    }
    this.turnPhase.set(turnId, "completed");
    return OK_VERDICT;
  }

  markItemOpen(itemId: string): ThreadEventGrammarResult {
    this.settledItems.remove(itemId);
    this.openItems.insert(itemId);
    return OK_VERDICT;
  }

  markItemSettled(eventType: string, itemId: string): ThreadEventGrammarResult {
    if (this.settledItems.contains(itemId)) {
      return violation(
        THREAD_EVENT_GRAMMAR_RULES.itemSettlesOnce,
        `${eventType} for item "${itemId}", which already settled`,
      );
    }
    this.openItems.remove(itemId);
    this.settledItems.insert(itemId);
    return OK_VERDICT;
  }

  verifyItemOpen(eventType: string, itemId: string): ThreadEventGrammarResult {
    return this.openItems.contains(itemId)
      ? OK_VERDICT
      : violation(
          THREAD_EVENT_GRAMMAR_RULES.itemOpensBeforeDelta,
          `${eventType} for item "${itemId}" arrived before item/started`,
        );
  }
}

function violation(
  rule: ThreadEventGrammarRule,
  reason: string,
): ThreadEventGrammarResult {
  return { kind: "violation", rule, reason };
}

function scopeTurnId(event: ThreadEvent): string | undefined {
  return "scope" in event ? getThreadEventScopeTurnId(event.scope) : undefined;
}

function extractTargetItemId(event: ThreadEvent): string | undefined {
  if ("item" in event && event.item && typeof event.item.id === "string") {
    return event.item.id;
  }
  if ("itemId" in event && typeof event.itemId === "string") {
    return event.itemId;
  }
  return undefined;
}

const ITEM_SETTLING_EVENTS = new Set<ThreadEvent["type"]>([
  "item/completed",
  "item/backgroundTask/completed",
  "item/delegation/completed",
]);

const ITEM_PROGRESS_EVENTS = new Set<ThreadEvent["type"]>([
  "item/backgroundTask/progress",
  "item/delegation/progress",
]);

export class ThreadEventGrammar {
  readonly #ledgers = new Map<string, ThreadLedger>();

  clear(): void {
    this.#ledgers.clear();
  }

  clearThread(threadId: string): void {
    this.#ledgers.delete(threadId);
  }

  observe(event: ThreadEvent): ThreadEventGrammarResult {
    const ledger = this.#ledgerFor(event.threadId);
    const kind = event.type;

    if (kind === "turn/started" || kind === "turn/completed") {
      const turnId = scopeTurnId(event);
      if (turnId === undefined) return OK_VERDICT;
      return kind === "turn/started"
        ? ledger.recordTurnStart(turnId)
        : ledger.recordTurnEnd(turnId);
    }

    const itemId = extractTargetItemId(event);
    if (itemId === undefined) return OK_VERDICT;

    if (kind === "item/started") {
      return ledger.markItemOpen(itemId);
    }
    if (ITEM_SETTLING_EVENTS.has(kind)) {
      return ledger.markItemSettled(kind, itemId);
    }
    if (
      ITEM_PROGRESS_EVENTS.has(kind) ||
      ITEM_STREAMING_EVENT_TYPES.has(kind)
    ) {
      return ledger.verifyItemOpen(kind, itemId);
    }

    return OK_VERDICT;
  }

  #ledgerFor(threadId: string): ThreadLedger {
    const existing = this.#ledgers.get(threadId);
    if (existing !== undefined) return existing;
    const created = new ThreadLedger();
    this.#ledgers.set(threadId, created);
    return created;
  }
}
