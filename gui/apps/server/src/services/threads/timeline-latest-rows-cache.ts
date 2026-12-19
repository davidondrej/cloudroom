import type { TimelineRow } from "@cloudroom/server-contract";
import { estimateTimelinePayloadBytes } from "./timeline-cache.js";

const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_RING_SIZE = 4;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

interface TimelineLatestRows {
  maxSeq: number;
  rows: readonly TimelineRow[];
}

interface TimelineLatestRowsCache {
  get(
    threadId: string,
    paramsKey: string,
    maxSeq: number,
  ): TimelineLatestRows | undefined;
  invalidateThread(threadId: string): void;
  set(threadId: string, paramsKey: string, value: TimelineLatestRows): void;
  readonly size: number;
}

interface TimelineLatestRowsRingItem {
  bytes: number;
  value: TimelineLatestRows;
}

interface TimelineLatestRowsCacheEntry {
  bytes: number;
  ring: TimelineLatestRowsRingItem[];
  threadId: string;
}

export function createTimelineLatestRowsCache(
  options: { maxEntries?: number; ringSize?: number; maxBytes?: number } = {},
): TimelineLatestRowsCache {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const ringSize = options.ringSize ?? DEFAULT_RING_SIZE;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const entries = new Map<string, TimelineLatestRowsCacheEntry>();
  let totalBytes = 0;

  function touch(paramsKey: string, entry: TimelineLatestRowsCacheEntry): void {
    entries.delete(paramsKey);
    entries.set(paramsKey, entry);
  }

  function removeEntry(paramsKey: string): void {
    const existing = entries.get(paramsKey);
    if (existing === undefined) return;
    entries.delete(paramsKey);
    totalBytes = Math.max(0, totalBytes - existing.bytes);
  }

  return {
    get(threadId, paramsKey, maxSeq) {
      const entry = entries.get(paramsKey);
      if (entry === undefined || entry.threadId !== threadId) {
        return undefined;
      }
      touch(paramsKey, entry);
      return entry.ring.find((item) => item.value.maxSeq === maxSeq)?.value;
    },
    invalidateThread(threadId) {
      for (const [paramsKey, entry] of entries) {
        if (entry.threadId === threadId) {
          removeEntry(paramsKey);
        }
      }
    },
    set(threadId, paramsKey, value) {
      const itemBytes = estimateTimelinePayloadBytes(value.rows);
      if (itemBytes > maxBytes) {
        return;
      }
      const cached = entries.get(paramsKey);
      let entry: TimelineLatestRowsCacheEntry;
      if (cached?.threadId === threadId) {
        entry = cached;
      } else {
        if (cached !== undefined) removeEntry(paramsKey);
        entry = { bytes: 0, ring: [], threadId };
      }
      const ring = entry.ring;
      const existingIndex = ring.findIndex(
        (item) => item.value.maxSeq === value.maxSeq,
      );
      if (existingIndex !== -1) {
        const [removed] = ring.splice(existingIndex, 1);
        if (removed !== undefined) {
          entry.bytes = Math.max(0, entry.bytes - removed.bytes);
          totalBytes = Math.max(0, totalBytes - removed.bytes);
        }
      }
      ring.push({ bytes: itemBytes, value });
      entry.bytes += itemBytes;
      totalBytes += itemBytes;
      while (ring.length > ringSize) {
        const shifted = ring.shift();
        if (shifted !== undefined) {
          entry.bytes = Math.max(0, entry.bytes - shifted.bytes);
          totalBytes = Math.max(0, totalBytes - shifted.bytes);
        }
      }
      touch(paramsKey, entry);
      while (entries.size > maxEntries || totalBytes > maxBytes) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        removeEntry(oldest);
      }
    },
    get size() {
      return entries.size;
    },
  };
}
