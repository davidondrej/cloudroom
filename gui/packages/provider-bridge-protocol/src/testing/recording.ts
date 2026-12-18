import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BRIDGE_RECORDING_DIRECTIONS,
  type BridgeRecordingDirection,
  type BridgeRecordingEntry,
  bridgeRecordingFileName,
} from "../bridge-kit/bridge-recorder.js";

export const COMMITTED_RECORDINGS_ROOT = fileURLToPath(
  new URL("../../recordings", import.meta.url),
);

export const RECORDINGS_CHECKOUT_ROOT = resolve(
  COMMITTED_RECORDINGS_ROOT,
  "../../..",
);

export const CURRENT_BRIDGE_LANE_FILE = "bridge→runtime.current.ndjson";

export interface BridgeRecordingManifest {
  provider: string;
  cell: string;
  threadId: string | null;
  scope: "thread" | "process";
  cliVersion: string;
  recordedAt: string;
  description: string;
  note: string;
  bridgeRuns: number;
  lines: Partial<Record<BridgeRecordingDirection, number>>;
}

export interface BridgeRecording {
  dir: string;
  manifest: BridgeRecordingManifest | null;
  entries: BridgeRecordingEntry[];
}

export interface RecordedCell {
  provider: string;
  cell: string;
  dir: string;
}

export function compareRecordingEntries(
  a: BridgeRecordingEntry,
  b: BridgeRecordingEntry,
): number {
  return a.run !== b.run ? a.run - b.run : a.seq - b.seq;
}

function validateEntry(
  raw: unknown,
  location: string,
  expectedDirection: BridgeRecordingDirection,
  laneLabel: string,
): BridgeRecordingEntry {
  if (!raw || typeof raw !== "object") {
    throw new Error(`${location}: not a recording entry`);
  }
  const fields = raw as Record<string, unknown>;
  if (
    typeof fields.line !== "string" ||
    typeof fields.seq !== "number" ||
    typeof fields.dir !== "string"
  ) {
    throw new Error(`${location}: not a recording entry`);
  }
  if (fields.dir !== expectedDirection) {
    throw new Error(
      `${location}: entry direction ${fields.dir} in the ${laneLabel}`,
    );
  }
  return {
    ...(fields as unknown as BridgeRecordingEntry),
    run: typeof fields.run === "number" ? fields.run : 0,
  };
}

function parseNdjsonLane(
  path: string,
  expectedDirection: BridgeRecordingDirection,
  laneLabel: string,
): BridgeRecordingEntry[] {
  const output: BridgeRecordingEntry[] = [];
  const text = readFileSync(path, "utf8");
  let lineNo = 0;
  for (const rawLine of text.split("\n")) {
    lineNo += 1;
    if (!rawLine) continue;
    const loc = `${path}:${lineNo}`;
    let decoded: unknown;
    try {
      decoded = JSON.parse(rawLine);
    } catch (caught) {
      const reason = caught instanceof Error ? caught.message : String(caught);
      throw new Error(`${loc}: not JSON (${reason})`);
    }
    output.push(validateEntry(decoded, loc, expectedDirection, laneLabel));
  }
  return output;
}

export function readBridgeRecordingLane(
  dir: string,
  direction: BridgeRecordingDirection,
): BridgeRecordingEntry[] {
  const target = join(dir, bridgeRecordingFileName(direction));
  return existsSync(target)
    ? parseNdjsonLane(target, direction, `${direction} lane`)
    : [];
}

export function readCurrentBridgeLane(
  dir: string,
): BridgeRecordingEntry[] | null {
  const target = join(dir, CURRENT_BRIDGE_LANE_FILE);
  return existsSync(target)
    ? parseNdjsonLane(target, "bridge→runtime", "current bridge lane")
    : null;
}

export function withCurrentBridgeLane(
  recording: BridgeRecording,
): BridgeRecording {
  const currentLane = readCurrentBridgeLane(recording.dir);
  if (currentLane === null) return recording;
  const kept = recording.entries.filter(
    (item) => item.dir !== "bridge→runtime",
  );
  return {
    ...recording,
    entries: kept.concat(currentLane).sort(compareRecordingEntries),
  };
}

export function readBridgeRecording(dir: string): BridgeRecording {
  const manifestFile = join(dir, "manifest.json");
  const manifest: BridgeRecordingManifest | null = existsSync(manifestFile)
    ? (JSON.parse(
        readFileSync(manifestFile, "utf8"),
      ) as BridgeRecordingManifest)
    : null;
  const entries = BRIDGE_RECORDING_DIRECTIONS.flatMap((dirName) =>
    readBridgeRecordingLane(dir, dirName),
  ).sort(compareRecordingEntries);
  return { dir, manifest, entries };
}

function listSubdirsSorted(parent: string): string[] {
  return readdirSync(parent)
    .sort()
    .filter((name) => statSync(join(parent, name)).isDirectory());
}

export function listRecordedCells(root: string): RecordedCell[] {
  if (!existsSync(root)) return [];
  const discovered: RecordedCell[] = [];
  for (const provider of listSubdirsSorted(root)) {
    const providerPath = join(root, provider);
    for (const cell of listSubdirsSorted(providerPath)) {
      const cellDir = join(providerPath, cell);
      if (
        BRIDGE_RECORDING_DIRECTIONS.some((dirName) =>
          existsSync(join(cellDir, bridgeRecordingFileName(dirName))),
        )
      ) {
        discovered.push({ provider, cell, dir: cellDir });
      }
    }
  }
  return discovered;
}
