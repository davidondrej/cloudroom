import type { TimelineRow } from "@cloudroom/server-contract";
import { expect, it } from "vitest";
import {
  mergeLoadedTimelineWithLatest,
  recoverLoadedTimelineAfterStaleCursor,
  type LoadedTimelineState,
} from "../../src/timeline/loaded-rows.js";

const at = (id: string, seq: number) => {
  const time = { startedAt: seq, createdAt: seq };
  const source = { sourceSeqStart: seq, sourceSeqEnd: seq };
  return { id, threadId: "thr", turnId: "turn", ...source, ...time };
};
const reply = (id: string, seq: number, text = id): TimelineRow => ({
  ...at(id, seq),
  kind: "conversation",
  role: "assistant",
  text,
  attachments: null,
  turnRequest: null,
});
const turn = (children: TimelineRow[]): TimelineRow => ({
  ...at("turn", 4),
  kind: "turn",
  turnId: "turn",
  status: "completed",
  summaryCount: children.length,
  completedAt: 4,
  children,
});
const surfaceKey = "main";
const cursor = (seq: number) => ({ anchorSeq: seq, anchorId: `at-${seq}` });

/** Everything up to event 4 is loaded. */
const loaded = (rows: TimelineRow[], snapshot = {}): LoadedTimelineState => ({
  latestWindowEndSequence: 4,
  olderCursor: cursor(1),
  rows,
  surfaceKey,
  ...snapshot,
});
/** The newest window: it starts and ends with the given rows. */
const latest = (rows: TimelineRow[], page = {}) => ({
  rows,
  maxSeq: rows.at(-1)?.sourceSeqEnd ?? 0,
  timelinePage: {
    kind: "latest" as const,
    segmentLimit: 1,
    returnedSegmentCount: 1,
    hasOlderRows: true,
    olderCursor: cursor(rows[0]?.sourceSeqStart ?? 0),
    ...page,
  },
});
const merge = (
  current: LoadedTimelineState,
  latestTimeline: ReturnType<typeof latest>,
) => mergeLoadedTimelineWithLatest({ current, latestTimeline, surfaceKey });
const ids = (state: LoadedTimelineState) => state.rows.map((row) => row.id);

const history = [reply("a", 2), reply("b", 3), reply("c", 4)];

it("returns the same state when a refresh brings nothing new", () => {
  const current = loaded(history);
  expect(merge(current, latest(structuredClone(history.slice(1))))).toBe(
    current,
  );
});

it("keeps older rows when the window moves on, and replaces only changed ones", () => {
  const next = merge(
    loaded(history),
    latest([reply("b", 3), reply("c", 4, "longer"), reply("d", 5)]),
  );
  expect(ids(next)).toEqual(["a", "b", "c", "d"]);
  expect(next.rows[1]).toBe(history[1]);
  expect(next.rows[2]).toMatchObject({ text: "longer" });
  expect(next.olderCursor).toEqual(cursor(1));
});

it("starts over when events between the two windows are missing", () => {
  const next = merge(loaded(history), latest([reply("z", 9)]));
  expect(ids(next)).toEqual(["z"]);
});

it("keeps loaded children when the page cuts a group in half", () => {
  const snapshot = { historySnapshot: "s1" };
  const { rows } = merge(
    loaded([turn(history)], snapshot),
    latest([turn(history.slice(2))], snapshot),
  );
  expect(rows).toMatchObject([{ children: history }]);
});

it("keeps the loaded steps of a turn when a new message moves the snapshot on", () => {
  const page = { historySnapshot: "s2", olderRowsSourceSeqEnd: 0 };
  const next = merge(
    loaded([turn(history)], { historySnapshot: "s1" }),
    latest([turn(history.slice(2)), reply("new", 5)], page),
  );
  expect(next.rows).toMatchObject([{ children: history }, { id: "new" }]);
});

it("replaces the unsent copy of a message in a new snapshot", () => {
  const unsent = reply("optimistic-user-1", 4);
  const page = { historySnapshot: "s2", olderRowsSourceSeqEnd: 4 };
  const next = merge(
    loaded([...history, unsent], { historySnapshot: "s1" }),
    latest([reply("sent", 5)], page),
  );
  expect(ids(next)).toEqual(["a", "b", "c", "sent"]);
});

it("keeps the rows but takes the new cursor after a stale one", () => {
  const next = recoverLoadedTimelineAfterStaleCursor({
    current: loaded(history),
    latestTimeline: latest([reply("c", 4)]),
    surfaceKey,
  });
  expect(ids(next)).toEqual(["a", "b", "c"]);
  expect(next.olderCursor).toEqual(cursor(4));
});
