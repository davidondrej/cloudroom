import { getThreadEventRewriteGeneration } from "@cloudroom/db";
import type { ThreadTimelineResponse } from "@cloudroom/server-contract";
import type { CompletedTurnDisplay, ThreadStatus } from "@cloudroom/domain";
import type { ThreadTimelinePageRequest } from "./timeline-pagination.js";

const DEFAULT_MAX_ENTRIES = 128;
const DEFAULT_MAX_CACHEABLE_ROWS = 200;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

interface ThreadTimelineCacheOptions {
  maxEntries?: number;
  maxCacheableRows?: number;
  maxBytes?: number;
}

interface ThreadTimelineCache {
  getOrBuild(
    threadId: string,
    key: string,
    build: () => ThreadTimelineResponse,
  ): ThreadTimelineResponse;
  invalidateThread(threadId: string): void;
  readonly size: number;
}

interface ThreadTimelineCacheEntry {
  bytes: number;
  response: ThreadTimelineResponse;
  threadId: string;
}

export function estimateTimelinePayloadBytes(
  value: unknown,
  budget: { remaining: number } = { remaining: 50_000 },
): number {
  if (budget.remaining <= 0 || value === null || value === undefined) return 0;
  budget.remaining -= 1;
  switch (typeof value) {
    case "string":
      return value.length * 2 + 16;
    case "number":
    case "boolean":
      return 8;
    case "object": {
      let bytes = 32;
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length && budget.remaining > 0; i += 1) {
          bytes += estimateTimelinePayloadBytes(value[i], budget);
        }
        return bytes;
      }
      for (const [k, v] of Object.entries(value)) {
        if (budget.remaining <= 0) break;
        bytes += k.length * 2 + 16 + estimateTimelinePayloadBytes(v, budget);
      }
      return bytes;
    }
    default:
      return 0;
  }
}

export function createThreadTimelineCache(
  options: ThreadTimelineCacheOptions = {},
): ThreadTimelineCache {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxCacheableRows =
    options.maxCacheableRows ?? DEFAULT_MAX_CACHEABLE_ROWS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const entries = new Map<string, ThreadTimelineCacheEntry>();
  let totalBytes = 0;
  let invalidationEpoch = 0;

  function removeEntry(key: string): void {
    const existing = entries.get(key);
    if (existing === undefined) return;
    entries.delete(key);
    totalBytes = Math.max(0, totalBytes - existing.bytes);
  }

  return {
    getOrBuild(threadId, key, build) {
      const cached = entries.get(key);
      if (cached !== undefined) {
        entries.delete(key);
        entries.set(key, cached);
        return cached.response;
      }

      const buildEpoch = invalidationEpoch;
      const value = build();
      if (
        buildEpoch === invalidationEpoch &&
        value.rows.length <= maxCacheableRows
      ) {
        const bytes = estimateTimelinePayloadBytes(value);
        if (bytes <= maxBytes) {
          removeEntry(key);
          entries.set(key, { bytes, response: value, threadId });
          totalBytes += bytes;
          while (entries.size > maxEntries || totalBytes > maxBytes) {
            const oldest = entries.keys().next().value;
            if (oldest === undefined) {
              break;
            }
            removeEntry(oldest);
          }
        }
      }
      return value;
    },
    invalidateThread(threadId) {
      invalidationEpoch += 1;
      for (const [key, entry] of entries) {
        if (entry.threadId === threadId) {
          removeEntry(key);
        }
      }
    },
    get size() {
      return entries.size;
    },
  };
}

export interface ThreadTimelineCacheKeyArgs {
  threadId: string;
  maxSeq: number;
  liveVersion?: number;
  status: ThreadStatus;
  environmentId: string | null;
  providerDisplayName?: string;
  page: ThreadTimelinePageRequest;
  includeNestedRows: boolean;
  summaryOnly: boolean;
  includeDiagnosticOperations: boolean;
  completedTurnDisplay: CompletedTurnDisplay;
}

function pageKeyPart(page: ThreadTimelinePageRequest): string {
  return page.kind === "older"
    ? `older:${page.segmentLimit}:${page.beforeCursor.anchorSeq}:${page.beforeCursor.anchorId}`
    : `latest:${page.segmentLimit}`;
}

export function buildThreadTimelineParamsKey(
  args: Omit<ThreadTimelineCacheKeyArgs, "maxSeq" | "liveVersion">,
): string {
  return [
    args.threadId,
    args.status,
    args.environmentId ?? "-",
    args.providerDisplayName ?? "-",
    pageKeyPart(args.page),
    args.includeNestedRows ? "1" : "0",
    args.summaryOnly ? "1" : "0",
    args.includeDiagnosticOperations ? "1" : "0",
    args.completedTurnDisplay,
  ].join("|");
}

export function buildThreadTimelineCacheKey(
  args: ThreadTimelineCacheKeyArgs,
): string {
  // Pruning deletes rows without adding one, so the newest sequence alone would keep serving the page built before it.
  return `${args.maxSeq}|${args.liveVersion ?? 0}|${getThreadEventRewriteGeneration(args.threadId)}|${buildThreadTimelineParamsKey(args)}`;
}
