import { type ThreadEvent, threadEventSchema } from "@cloudroom/domain";
import { ThreadEventGrammar } from "../thread-event-grammar.js";
import type { ConformanceCheckResult } from "./types.js";

export const RECORDED_CONFORMANCE_CELLS = [
  "turn-tools",
  "steer",
  "stop-interrupt",
  "approval-allow",
  "approval-deny",
  "user-question",
  "resume",
  "fork",
] as const;

export type RecordedConformanceCell =
  (typeof RECORDED_CONFORMANCE_CELLS)[number];

export interface RecordedCellReplay {
  provider: string;
  cell: string;
  events: readonly ThreadEvent[];
  recordedEvents: readonly ThreadEvent[];
  stalls: readonly string[];
}

export function countTurns(events: readonly ThreadEvent[]): {
  started: number;
  completed: number;
} {
  let started = 0;
  let completed = 0;
  for (const event of events) {
    if (event.type === "turn/started") started += 1;
    else if (event.type === "turn/completed") completed += 1;
  }
  return { started, completed };
}

function makeCheck(
  id: string,
  title: string,
  failureDetail: string | null,
): ConformanceCheckResult {
  return failureDetail === null
    ? { id, title, status: "pass", detail: "" }
    : { id, title, status: "fail", detail: failureDetail };
}

function findFirstSchemaFailure(events: readonly ThreadEvent[]): string | null {
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    const parsed = threadEventSchema.safeParse(event);
    if (!parsed.success) {
      const msg = parsed.error.issues[0]?.message ?? "invalid";
      return `event ${i} (${event.type}) failed: ${msg}`;
    }
  }
  return null;
}

function findFirstGrammarViolation(
  events: readonly ThreadEvent[],
): string | null {
  const grammar = new ThreadEventGrammar();
  for (const event of events) {
    const verdict = grammar.observe(event);
    if (verdict.kind === "violation") {
      return `${verdict.rule} on ${event.type}: ${verdict.reason}`;
    }
  }
  return null;
}

export function checkRecordedCellReplay(
  replay: RecordedCellReplay,
): ConformanceCheckResult[] {
  const prefix = `recorded/${replay.cell}`;
  const expectedTurns = countTurns(replay.recordedEvents);
  const actualTurns = countTurns(replay.events);
  const turnsMatch =
    actualTurns.started === expectedTurns.started &&
    actualTurns.completed === expectedTurns.completed &&
    actualTurns.started === actualTurns.completed;

  return [
    makeCheck(
      `${prefix}/replays`,
      "the bridge answers every recorded runtime request and the replay needs no help",
      replay.stalls.length === 0 ? null : replay.stalls.join("; "),
    ),
    makeCheck(
      `${prefix}/events-schema-valid`,
      "every assembled event is a valid ThreadEvent",
      findFirstSchemaFailure(replay.events),
    ),
    makeCheck(
      `${prefix}/grammar`,
      "the event stream breaks no thread-event grammar rule",
      findFirstGrammarViolation(replay.events),
    ),
    makeCheck(
      `${prefix}/turn-lifecycle`,
      "the replay opens and settles as many turns as the recording did",
      turnsMatch
        ? null
        : `replay ${actualTurns.started} started/${actualTurns.completed} completed, recording ${expectedTurns.started}/${expectedTurns.completed}`,
    ),
    makeCheck(
      `${prefix}/not-empty`,
      "a recorded session that produced events still does",
      replay.recordedEvents.length === 0 || replay.events.length > 0
        ? null
        : `the recording assembled ${replay.recordedEvents.length} events, the replay none`,
    ),
  ];
}
