import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ThreadEvent } from "@cloudroom/domain";
import {
  assembleRecordedEvents,
  COMMITTED_RECORDINGS_ROOT,
  createBridgeDeltaEventCollector,
  listRecordedCells,
  readBridgeRecording,
  resolveReplayProfile,
  UnreplayableProviderError,
  withCurrentBridgeLane,
} from "@cloudroom/provider-bridge-protocol/testing";
import {
  buildThreadTimelineFromEvents,
  compactThreadTimelineSummaryEvents,
  THREAD_TIMELINE_EXCLUDED_EVENT_TYPES,
  type ThreadEventWithMeta,
} from "@cloudroom/thread-view";

interface RowCountPin {
  events: number;
  rows: number;
  unhandled: number;
  grammarDrops: number;
}

const ROW_COUNTS_PATH = join(COMMITTED_RECORDINGS_ROOT, "row-counts.json");
const BASE_CREATED_AT = 1_700_000_000_000;
const EXCLUDED_EVENTS = new Set<ThreadEvent["type"]>(
  THREAD_TIMELINE_EXCLUDED_EVENT_TYPES,
);

function isReplayableProvider(providerId: string): boolean {
  try {
    resolveReplayProfile(providerId);
    return true;
  } catch (err) {
    if (err instanceof UnreplayableProviderError) return false;
    throw err;
  }
}

function projectTimelineRowCount(
  events: ThreadEvent[],
  providerId: string,
): number {
  const withMeta: ThreadEventWithMeta[] = events
    .map((event, i) => ({
      event,
      meta: {
        id: `evt_${i + 1}`,
        seq: i + 1,
        createdAt: BASE_CREATED_AT + i,
      },
    }))
    .filter(({ event }) => !EXCLUDED_EVENTS.has(event.type));
  const contextWindowEvents = withMeta.filter(
    ({ event }) => event.type === "thread/contextWindowUsage/updated",
  );
  const timeline = buildThreadTimelineFromEvents({
    acceptedClientRequestContext: {
      acceptedClientRequestEvents: [],
      rejectedClientRequestEvents: [],
    },
    contextWindowEvents,
    events: compactThreadTimelineSummaryEvents(withMeta),
    options: {
      completedTurnDisplay: "collapse",
      includeDiagnosticOperations: true,
      includeNestedRows: true,
      isLatestPage: true,
      providerId,
      threadStatus: "idle",
      threadName: "parity",
      turnMessageDetail: "full",
      workspaceRoot: "/home/user/workspace",
    },
  });
  return timeline.rows.length;
}

describe("recorded provider row counts", () => {
  const cells = listRecordedCells(COMMITTED_RECORDINGS_ROOT);

  it("includes every matrix provider", () => {
    const providers = [...new Set(cells.map((c) => c.provider))].sort();
    expect(providers).toEqual(["acp-cursor", "claude-code", "codex", "pi"]);
  });

  it("assembles every recorded cell to its pinned counts", () => {
    const pinned: Record<string, RowCountPin> = existsSync(ROW_COUNTS_PATH)
      ? (JSON.parse(readFileSync(ROW_COUNTS_PATH, "utf8")) as Record<
          string,
          RowCountPin
        >)
      : {};
    const actual: Record<string, RowCountPin> = {};
    const failures: string[] = [];

    for (const cell of cells) {
      const key = `${cell.provider}/${cell.cell}`;
      const recording = withCurrentBridgeLane(readBridgeRecording(cell.dir));
      const assembled = assembleRecordedEvents(
        recording,
        (providerId) => {
          const collector = createBridgeDeltaEventCollector(providerId);
          return {
            assembleMessage: (msg) => collector.assembleMessage(msg),
          };
        },
        cell.provider,
      );

      if (
        assembled.invalidDeltas.length > 0 &&
        !isReplayableProvider(cell.provider)
      ) {
        if (pinned[key] !== undefined) actual[key] = pinned[key];
        continue;
      }
      if (assembled.invalidDeltas.length > 0) {
        failures.push(
          `${key}: ${assembled.invalidDeltas.length} thread/delta lines failed to parse: ${assembled.invalidDeltas[0]}`,
        );
      }

      const counts: RowCountPin = {
        events: assembled.events.length,
        rows: projectTimelineRowCount(assembled.events, cell.provider),
        unhandled: assembled.events.filter(
          (e) => e.type === "provider/unhandled",
        ).length,
        grammarDrops: assembled.grammarViolations.length,
      };
      actual[key] = counts;

      const expected = pinned[key];
      if (!expected) {
        failures.push(`${key}: missing from row-counts.json`);
        continue;
      }
      if (expected.events !== counts.events || expected.rows !== counts.rows) {
        failures.push(
          `${key}: got ${counts.events} events / ${counts.rows} rows, pinned ${expected.events}/${expected.rows}`,
        );
      }
      if (counts.unhandled > expected.unhandled) {
        failures.push(
          `${key}: provider/unhandled rose from ${expected.unhandled} to ${counts.unhandled}`,
        );
      }
      if (counts.grammarDrops > expected.grammarDrops) {
        failures.push(
          `${key}: grammar drops rose from ${expected.grammarDrops} to ${counts.grammarDrops}`,
        );
      }
    }

    for (const key of Object.keys(pinned)) {
      if (!(key in actual)) failures.push(`${key}: pinned with no recording`);
    }

    if (process.env.UPDATE_PARITY_ROW_COUNTS === "1") {
      writeFileSync(ROW_COUNTS_PATH, `${JSON.stringify(actual, null, 2)}\n`);
      return;
    }
    expect(failures).toEqual([]);
  });
});
