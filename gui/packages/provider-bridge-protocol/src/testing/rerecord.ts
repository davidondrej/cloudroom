import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  BridgeRecordingDirection,
  BridgeRecordingEntry,
} from "../bridge-kit/bridge-recorder.js";
import {
  PARITY_INITIALIZE_ID,
  type ReplayRecordingOptions,
  replayRecording,
} from "./parity.js";
import { CURRENT_BRIDGE_LANE_FILE, readBridgeRecording } from "./recording.js";

export type RerecordCurrentBridgeLaneOptions = Omit<
  ReplayRecordingOptions,
  "planFromCurrentLane"
>;

export interface RerecordCurrentBridgeLaneResult {
  file: string | null;
  lines: number;
  events: number;
  stalls: string[];
}

interface AnchorPoint {
  readonly ts: number;
  readonly run: number;
  readonly seq: number;
}

const LANE_DIR: BridgeRecordingDirection = "bridge→runtime";

function parseJsonRecord(line: string): Record<string, unknown> | null {
  try {
    const decoded: unknown = JSON.parse(line);
    return decoded && typeof decoded === "object" && !Array.isArray(decoded)
      ? (decoded as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function indexRecordedBridgeRequestIds(
  entries: readonly BridgeRecordingEntry[],
): Map<string, Array<string | number>> {
  const queues = new Map<string, Array<string | number>>();
  for (const entry of entries) {
    if (entry.dir !== LANE_DIR) continue;
    const obj = parseJsonRecord(entry.line);
    if (!obj || typeof obj.method !== "string") continue;
    if (typeof obj.id !== "string" && typeof obj.id !== "number") continue;
    const queue = queues.get(obj.method);
    if (queue) queue.push(obj.id);
    else queues.set(obj.method, [obj.id]);
  }
  return queues;
}

function deriveInitialAnchor(
  entries: readonly BridgeRecordingEntry[],
): AnchorPoint {
  const firstInbound = entries.find((entry) => entry.dir === "runtime→bridge");
  return firstInbound
    ? { run: firstInbound.run, seq: firstInbound.seq - 1, ts: firstInbound.ts }
    : { run: 0, seq: 0, ts: 0 };
}

function rewriteInboundRequestId(
  line: string,
  obj: Record<string, unknown> | null,
  recordedIds: Map<string, Array<string | number>>,
): string {
  if (!obj || typeof obj.method !== "string" || obj.id === undefined) {
    return line;
  }
  const originalId = recordedIds.get(obj.method)?.shift();
  return originalId !== undefined && originalId !== obj.id
    ? JSON.stringify({ ...obj, id: originalId })
    : line;
}

export async function rerecordCurrentBridgeLane(
  options: RerecordCurrentBridgeLaneOptions,
): Promise<RerecordCurrentBridgeLaneResult> {
  const source = readBridgeRecording(options.recordingDir);
  const replayed = await replayRecording({
    ...options,
    planFromCurrentLane: false,
  });

  if (replayed.stalls.length > 0) {
    return {
      file: null,
      lines: 0,
      events: replayed.events.length,
      stalls: replayed.stalls,
    };
  }

  const idQueues = indexRecordedBridgeRequestIds(source.entries);
  const baseAnchor = deriveInitialAnchor(source.entries);
  const stepDivisor = replayed.lines.length + 1;
  const seenPerAnchor = new Map<string, number>();
  const rows: string[] = [];

  replayed.lines.forEach((rawLine, index) => {
    const obj = parseJsonRecord(rawLine);
    if (obj?.id === PARITY_INITIALIZE_ID) return;

    const line = rewriteInboundRequestId(rawLine, obj, idQueues);
    const anchor = replayed.lineAfter[index] ?? baseAnchor;
    const bucket = `${anchor.run}:${anchor.seq}`;
    const offset = (seenPerAnchor.get(bucket) ?? 0) + 1;
    seenPerAnchor.set(bucket, offset);

    rows.push(
      JSON.stringify({
        ts: anchor.ts + offset,
        run: anchor.run,
        seq: anchor.seq + offset / stepDivisor,
        dir: LANE_DIR,
        line,
      }),
    );
  });

  const targetFile = join(options.recordingDir, CURRENT_BRIDGE_LANE_FILE);
  writeFileSync(targetFile, rows.length > 0 ? `${rows.join("\n")}\n` : "");

  return {
    file: targetFile,
    lines: rows.length,
    events: replayed.events.length,
    stalls: [],
  };
}
