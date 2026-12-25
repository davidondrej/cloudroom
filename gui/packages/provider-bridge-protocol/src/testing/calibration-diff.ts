import type { ThreadEvent } from "@cloudroom/domain";

export interface NormalizeCalibrationEventsOptions {
  internedIdFields?: readonly string[];
}

export interface CalibrationStreamDiff {
  onlyInBridge: unknown[];
  onlyInLegacy: unknown[];
}

const DEFAULT_ID_KEYS: readonly string[] = [
  "turnId",
  "itemId",
  "id",
  "parentToolCallId",
];

const ZEROED_THREAD_KEYS = new Set(["threadId", "providerThreadId"]);
const STRIPPED_KEYS = new Set(["providerCheckpointId"]);

class EventNormalizer {
  readonly #seenIds = new Map<string, string>();
  readonly #idKeys: ReadonlySet<string>;

  constructor(idKeys: readonly string[]) {
    this.#idKeys = new Set(idKeys);
  }

  transform(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.map((item) => this.transform(item));
    }
    if (!value || typeof value !== "object") return value;

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || STRIPPED_KEYS.has(k)) continue;
      if (ZEROED_THREAD_KEYS.has(k)) {
        out[k] = v === null ? null : "";
      } else if (this.#idKeys.has(k) && typeof v === "string") {
        out[k] = this.#alias(v);
      } else {
        out[k] = this.transform(v);
      }
    }
    return out;
  }

  #alias(raw: string): string {
    let token = this.#seenIds.get(raw);
    if (token === undefined) {
      token = `#${this.#seenIds.size + 1}`;
      this.#seenIds.set(raw, token);
    }
    return token;
  }
}

export function normalizeCalibrationEvents(
  events: readonly ThreadEvent[],
  options: NormalizeCalibrationEventsOptions = {},
): unknown[] {
  const cloned: unknown = JSON.parse(JSON.stringify(events));
  if (!Array.isArray(cloned)) return [];
  const normalizer = new EventNormalizer(
    options.internedIdFields ?? DEFAULT_ID_KEYS,
  );
  return cloned.map((ev) => normalizer.transform(ev));
}

function buildLcsTable(
  left: readonly string[],
  right: readonly string[],
): Uint32Array {
  const width = right.length + 1;
  const grid = new Uint32Array((left.length + 1) * width);
  for (let r = left.length - 1; r >= 0; r -= 1) {
    const curRow = r * width;
    const belowRow = curRow + width;
    for (let c = right.length - 1; c >= 0; c -= 1) {
      grid[curRow + c] =
        left[r] === right[c]
          ? grid[belowRow + c + 1]! + 1
          : Math.max(grid[belowRow + c]!, grid[curRow + c + 1]!);
    }
  }
  return grid;
}

export function diffCalibrationStreams(
  legacy: readonly unknown[],
  bridge: readonly unknown[],
): CalibrationStreamDiff {
  const leftKeys = legacy.map((v) => JSON.stringify(v));
  const rightKeys = bridge.map((v) => JSON.stringify(v));
  const width = rightKeys.length + 1;
  const grid = buildLcsTable(leftKeys, rightKeys);

  const onlyInLegacy: unknown[] = [];
  const onlyInBridge: unknown[] = [];
  let r = 0;
  let c = 0;

  while (r < leftKeys.length || c < rightKeys.length) {
    if (
      r < leftKeys.length &&
      c < rightKeys.length &&
      leftKeys[r] === rightKeys[c]
    ) {
      r += 1;
      c += 1;
    } else if (
      c >= rightKeys.length ||
      (r < leftKeys.length &&
        grid[(r + 1) * width + c]! >= grid[r * width + c + 1]!)
    ) {
      onlyInLegacy.push(legacy[r]);
      r += 1;
    } else {
      onlyInBridge.push(bridge[c]);
      c += 1;
    }
  }
  return { onlyInLegacy, onlyInBridge };
}

export function describeCalibrationEvents(
  events: readonly unknown[],
): string[] {
  return events.map((entry) => {
    if (!entry || typeof entry !== "object") return String(entry);
    const kind = Reflect.get(entry, "type");
    const prefix = typeof kind === "string" ? kind : "?";
    const item = Reflect.get(entry, "item");
    if (item && typeof item === "object" && "type" in item) {
      return `${prefix}:${String(Reflect.get(item, "type"))}`;
    }
    return prefix;
  });
}
