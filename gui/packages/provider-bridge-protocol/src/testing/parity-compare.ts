import type { ThreadEvent } from "@cloudroom/domain";
import { THREAD_DELTA_NOTIFICATION_METHOD } from "../thread-delta.js";
import { ThreadEventGrammar } from "../thread-event-grammar.js";
import {
  diffCalibrationStreams,
  normalizeCalibrationEvents,
} from "./calibration-diff.js";
import type { BridgeRecording } from "./recording.js";

export interface ParityAssembler {
  assembleMessage(message: {
    method?: string;
    params?: unknown;
  }): ThreadEvent[];
}

export type CreateParityAssembler = (providerId: string) => ParityAssembler;

export type ParityRowProjector = (args: {
  events: readonly ThreadEvent[];
  providerId: string;
}) => unknown[];

export interface ParityGrammarViolation {
  rule: string;
  reason: string;
  eventType: string;
}

export interface ParityAllowlistEntry {
  provider: string | "*";
  cell: string | "*";
  layer: "events" | "rows";
  path: string;
  pr: string;
  reason: string;
}

export interface ParityLayerDiff {
  onlyInOld: unknown[];
  onlyInNew: unknown[];
}

export interface ParityComparison {
  provider: string;
  cell: string;
  events: ParityLayerDiff;
  rows: ParityLayerDiff;
  grammar: ParityLayerDiff;
  staleAllowlist: ParityAllowlistEntry[];
  passed: boolean;
}

export interface ParityInputs {
  events: readonly ThreadEvent[];
  rows: readonly unknown[];
  grammarViolations?: readonly ParityGrammarViolation[];
}

const TIMESTAMP_KEYS = new Set([
  "createdAt",
  "updatedAt",
  "startedAt",
  "completedAt",
  "startedAtMs",
  "completedAtMs",
  "timestamp",
  "ts",
  "resetsAtMs",
  "resetsAt",
  "expiresAt",
]);

const INTERNED_ROW_ID_KEYS = [
  "turnId",
  "itemId",
  "id",
  "parentToolCallId",
  "toolCallId",
  "callId",
  "requestId",
  "messageId",
  "rowId",
  "reasoningId",
  "agentId",
  "taskId",
  "backgroundTaskId",
  "sourceItemId",
  "interactionId",
] as const;

export function decodeWireMessage(
  rawLine: string,
): Record<string, unknown> | null {
  try {
    const val: unknown = JSON.parse(rawLine);
    return val && typeof val === "object" && !Array.isArray(val)
      ? (val as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function extractReleaseStopThreadId(
  frame: Record<string, unknown>,
): string | null {
  if (frame.method !== "thread/stop") return null;
  const params = frame.params;
  if (!params || typeof params !== "object") return null;
  const intent = Reflect.get(params, "intent");
  const threadId = Reflect.get(params, "threadId");
  return intent === "release" && typeof threadId === "string" ? threadId : null;
}

export function recordAssembledBatch(
  batch: readonly ThreadEvent[],
  grammar: ThreadEventGrammar,
  eventsOut: ThreadEvent[],
  violationsOut: ParityGrammarViolation[],
): void {
  for (const ev of batch) {
    const check = grammar.observe(ev);
    if (check.kind === "violation") {
      violationsOut.push({
        rule: check.rule,
        reason: check.reason,
        eventType: ev.type,
      });
    } else {
      eventsOut.push(ev);
    }
  }
}

export function assembleRecordedEvents(
  recording: BridgeRecording,
  createAssembler: CreateParityAssembler,
  providerId: string,
): {
  events: ThreadEvent[];
  grammarViolations: ParityGrammarViolation[];
  invalidDeltas: string[];
} {
  const assembler = createAssembler(providerId);
  const grammar = new ThreadEventGrammar();
  const events: ThreadEvent[] = [];
  const grammarViolations: ParityGrammarViolation[] = [];
  const invalidDeltas: string[] = [];

  for (const item of recording.entries) {
    const frame = decodeWireMessage(item.line);
    if (frame === null) continue;

    if (item.dir === "runtime→bridge") {
      const released = extractReleaseStopThreadId(frame);
      if (released !== null) grammar.clearThread(released);
      continue;
    }

    if (
      item.dir !== "bridge→runtime" ||
      frame.method !== THREAD_DELTA_NOTIFICATION_METHOD
    ) {
      continue;
    }

    try {
      const assembled = assembler.assembleMessage(
        frame as { method?: string; params?: unknown },
      );
      recordAssembledBatch(assembled, grammar, events, grammarViolations);
    } catch (caught) {
      invalidDeltas.push(
        caught instanceof Error ? caught.message : String(caught),
      );
    }
  }

  return { events, grammarViolations, invalidDeltas };
}

function scrubTimestampValues(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(scrubTimestampValues);
  if (!node || typeof node !== "object") return node;

  const cleaned: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(node)) {
    const isStamp =
      TIMESTAMP_KEYS.has(key) &&
      (typeof val === "number" || typeof val === "string");
    cleaned[key] = isStamp ? 0 : scrubTimestampValues(val);
  }
  return cleaned;
}

export function normalizeParityEvents(
  events: readonly ThreadEvent[],
): unknown[] {
  return scrubTimestampValues(normalizeCalibrationEvents(events)) as unknown[];
}

export function normalizeParityRows(rows: readonly unknown[]): unknown[] {
  return scrubTimestampValues(
    normalizeCalibrationEvents(rows as unknown as readonly ThreadEvent[], {
      internedIdFields: INTERNED_ROW_ID_KEYS,
    }),
  ) as unknown[];
}

function applyMaskSegments(
  target: unknown,
  tokens: readonly string[],
  pos: number,
): number {
  if (pos >= tokens.length || !target || typeof target !== "object") return 0;
  const token = tokens[pos]!;
  const isFinal = pos === tokens.length - 1;

  if (token === "**") {
    let hits = applyMaskSegments(target, tokens, pos + 1);
    for (const child of Object.values(target as Record<string, unknown>)) {
      hits += applyMaskSegments(child, tokens, pos);
    }
    return hits;
  }

  const keys =
    token === "*"
      ? Object.keys(target as Record<string, unknown>)
      : Object.hasOwn(target, token)
        ? [token]
        : [];

  let removed = 0;
  for (const k of keys) {
    if (!isFinal) {
      removed += applyMaskSegments(
        (target as Record<string, unknown>)[k],
        tokens,
        pos + 1,
      );
      continue;
    }
    if (Array.isArray(target)) {
      target[Number(k)] = null;
    } else {
      delete (target as Record<string, unknown>)[k];
    }
    removed += 1;
  }
  return removed;
}

export function maskPath(value: unknown, path: string): number {
  const tokens = path.split("/").filter(Boolean);
  if (tokens.length === 0) {
    if (!Array.isArray(value)) return 0;
    const len = value.length;
    value.length = 0;
    return len;
  }
  return applyMaskSegments(value, tokens, 0);
}

function toLayerDiff(
  oldList: readonly unknown[],
  newList: readonly unknown[],
): ParityLayerDiff {
  const { onlyInLegacy, onlyInBridge } = diffCalibrationStreams(
    oldList,
    newList,
  );
  return { onlyInOld: onlyInLegacy, onlyInNew: onlyInBridge };
}

function layerMatches(diff: ParityLayerDiff): boolean {
  return diff.onlyInOld.length === 0 && diff.onlyInNew.length === 0;
}

function allowlistApplies(
  entry: ParityAllowlistEntry,
  scope: { provider: string; cell: string },
): boolean {
  return (
    (entry.provider === "*" || entry.provider === scope.provider) &&
    (entry.cell === "*" || entry.cell === scope.cell)
  );
}

export function compareParity(
  oldRun: ParityInputs,
  newRun: ParityInputs,
  allowlist: readonly ParityAllowlistEntry[],
  scope: { provider: string; cell: string },
): ParityComparison {
  const pairByLayer: Record<"events" | "rows", [unknown[], unknown[]]> = {
    events: [
      normalizeParityEvents(oldRun.events),
      normalizeParityEvents(newRun.events),
    ],
    rows: [normalizeParityRows(oldRun.rows), normalizeParityRows(newRun.rows)],
  };

  const staleAllowlist = allowlist.filter((rule) => {
    if (!allowlistApplies(rule, scope)) return false;
    const [left, right] = pairByLayer[rule.layer];
    return maskPath(left, rule.path) + maskPath(right, rule.path) === 0;
  });

  const events = toLayerDiff(pairByLayer.events[0], pairByLayer.events[1]);
  const rows = toLayerDiff(pairByLayer.rows[0], pairByLayer.rows[1]);
  const formatViolation = (v: ParityGrammarViolation) =>
    `${v.rule}:${v.eventType}`;
  const grammar = toLayerDiff(
    (oldRun.grammarViolations ?? []).map(formatViolation),
    (newRun.grammarViolations ?? []).map(formatViolation),
  );

  return {
    provider: scope.provider,
    cell: scope.cell,
    events,
    rows,
    grammar,
    staleAllowlist,
    passed:
      layerMatches(events) &&
      layerMatches(rows) &&
      layerMatches(grammar) &&
      staleAllowlist.length === 0,
  };
}

export function describeParityValue(value: unknown): string {
  if (!value || typeof value !== "object") return String(value);
  const rec = value as Record<string, unknown>;
  const head =
    typeof rec.type === "string"
      ? rec.type
      : typeof rec.kind === "string"
        ? rec.kind
        : "?";
  const nested = rec.item;
  const sub =
    nested && typeof nested === "object" && "type" in nested
      ? `:${String(Reflect.get(nested, "type"))}`
      : "";
  return `${head}${sub} ${JSON.stringify(value).slice(0, 160)}`;
}
