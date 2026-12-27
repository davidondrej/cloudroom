import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_WATCH_BATCH_BYTES,
  MAX_WATCH_CHANGED_PATHS,
  MAX_WATCH_PATH_BYTES,
  WatchEventBatcher,
  parseWatchStartRequest,
  type HostWatchBatchEvent,
} from "./plugin-host-watch-batcher.js";

describe("WatchEventBatcher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("debounces bursts and deduplicates updates per path", () => {
    const delivered: Array<{ sequence: number; event: HostWatchBatchEvent }> =
      [];
    const batcher = new WatchEventBatcher({
      debounceMs: 50,
      maxWaitMs: 200,
      deliver: (sequence, event) => {
        delivered.push({ sequence, event });
        return true;
      },
    });

    batcher.enqueueChanges([{ path: "/repo/a.ts", type: "create" }]);
    vi.advanceTimersByTime(30);
    expect(delivered).toHaveLength(0);

    // Extending the burst resets the debounce timer and updates the path type.
    batcher.enqueueChanges([
      { path: "/repo/a.ts", type: "update" },
      { path: "/repo/b.ts", type: "delete" },
    ]);
    vi.advanceTimersByTime(30);
    expect(delivered).toHaveLength(0);

    vi.advanceTimersByTime(20);
    expect(delivered).toEqual([
      {
        sequence: 1,
        event: {
          kind: "changed",
          changes: [
            { path: "/repo/a.ts", type: "update" },
            { path: "/repo/b.ts", type: "delete" },
          ],
        },
      },
    ]);
  });

  it("flushes at maxWaitMs even while continuous changes keep resetting debounce", () => {
    const delivered: Array<{ sequence: number; event: HostWatchBatchEvent }> =
      [];
    const batcher = new WatchEventBatcher({
      debounceMs: 60,
      maxWaitMs: 150,
      deliver: (sequence, event) => {
        delivered.push({ sequence, event });
        return true;
      },
    });

    batcher.enqueueChanges([{ path: "/repo/0.ts", type: "update" }]);
    vi.advanceTimersByTime(40);
    batcher.enqueueChanges([{ path: "/repo/1.ts", type: "update" }]);
    vi.advanceTimersByTime(40);
    batcher.enqueueChanges([{ path: "/repo/2.ts", type: "update" }]);
    vi.advanceTimersByTime(40);
    batcher.enqueueChanges([{ path: "/repo/3.ts", type: "update" }]);
    expect(delivered).toHaveLength(0);

    // At 150ms total elapsed, maxWait fires even though debounce was reset at 120ms.
    vi.advanceTimersByTime(30);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toEqual({
      sequence: 1,
      event: {
        kind: "changed",
        changes: [
          { path: "/repo/0.ts", type: "update" },
          { path: "/repo/1.ts", type: "update" },
          { path: "/repo/2.ts", type: "update" },
          { path: "/repo/3.ts", type: "update" },
        ],
      },
    });
  });

  it("holds subsequent changes while an event is in flight and flushes on matching ack", () => {
    const delivered: Array<{ sequence: number; event: HostWatchBatchEvent }> =
      [];
    const batcher = new WatchEventBatcher({
      debounceMs: 25,
      maxWaitMs: 100,
      deliver: (sequence, event) => {
        delivered.push({ sequence, event });
        return true;
      },
    });

    batcher.enqueueChanges([{ path: "/repo/first.ts", type: "create" }]);
    vi.advanceTimersByTime(25);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.sequence).toBe(1);

    // Enqueue changes while sequence 1 is still unacknowledged.
    batcher.enqueueChanges([{ path: "/repo/second.ts", type: "update" }]);
    vi.advanceTimersByTime(500);
    expect(delivered).toHaveLength(1);

    // Stale or mismatched sequence numbers are ignored.
    batcher.acknowledge(99);
    batcher.acknowledge(0);
    expect(delivered).toHaveLength(1);

    // Matching ack immediately flushes the queued batch as sequence 2.
    batcher.acknowledge(1);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toEqual({
      sequence: 2,
      event: {
        kind: "changed",
        changes: [{ path: "/repo/second.ts", type: "update" }],
      },
    });
  });

  it("flushes rescan-required immediately when idle and after ack when busy", () => {
    const delivered: Array<{ sequence: number; event: HostWatchBatchEvent }> =
      [];
    const batcher = new WatchEventBatcher({
      debounceMs: 50,
      maxWaitMs: 200,
      deliver: (sequence, event) => {
        delivered.push({ sequence, event });
        return true;
      },
    });

    batcher.enqueueChanges([{ path: "/repo/drop-me.ts", type: "update" }]);
    batcher.signalRescanRequired();
    expect(delivered).toEqual([
      { sequence: 1, event: { kind: "rescan-required" } },
    ]);

    // While sequence 1 is in flight, queue changes then trigger rescan overflow.
    batcher.enqueueChanges([{ path: "/repo/also-dropped.ts", type: "create" }]);
    batcher.signalRescanRequired();
    expect(delivered).toHaveLength(1);

    batcher.acknowledge(1);
    expect(delivered).toEqual([
      { sequence: 1, event: { kind: "rescan-required" } },
      { sequence: 2, event: { kind: "rescan-required" } },
    ]);
  });

  it("promotes oversized path or excessive changed path counts to rescan-required", () => {
    const delivered: Array<{ sequence: number; event: HostWatchBatchEvent }> =
      [];
    const batcher = new WatchEventBatcher({
      debounceMs: 20,
      maxWaitMs: 100,
      deliver: (sequence, event) => {
        delivered.push({ sequence, event });
        return true;
      },
    });

    batcher.enqueueChanges([
      { path: "/" + "x".repeat(MAX_WATCH_PATH_BYTES + 1), type: "create" },
    ]);
    vi.advanceTimersByTime(20);
    expect(delivered).toEqual([
      { sequence: 1, event: { kind: "rescan-required" } },
    ]);
    batcher.acknowledge(1);

    const manyChanges = Array.from(
      { length: MAX_WATCH_CHANGED_PATHS + 1 },
      (_, idx) => ({ path: `/repo/file-${idx}.ts`, type: "update" as const }),
    );
    batcher.enqueueChanges(manyChanges);
    vi.advanceTimersByTime(20);
    expect(delivered[1]).toEqual({
      sequence: 2,
      event: { kind: "rescan-required" },
    });
  });

  it("prioritizes watch-error over rescan and chunks large batches by byte budget", () => {
    const delivered: Array<{ sequence: number; event: HostWatchBatchEvent }> =
      [];
    const batcher = new WatchEventBatcher({
      debounceMs: 20,
      maxWaitMs: 100,
      deliver: (sequence, event) => {
        delivered.push({ sequence, event });
        return true;
      },
    });

    // Lock the channel in flight first.
    batcher.enqueueChanges([{ path: "/repo/init.ts", type: "create" }]);
    vi.advanceTimersByTime(20);
    expect(delivered).toHaveLength(1);

    // Queue both rescan and error while in flight; error takes precedence on ack.
    batcher.signalRescanRequired();
    batcher.signalWatchError("inotify limit reached");
    batcher.acknowledge(1);
    expect(delivered[1]).toEqual({
      sequence: 2,
      event: { kind: "watch-error", message: "inotify limit reached" },
    });

    // Next ack delivers the remaining rescan.
    batcher.acknowledge(2);
    expect(delivered[2]).toEqual({
      sequence: 3,
      event: { kind: "rescan-required" },
    });
    batcher.acknowledge(3);

    // Enqueue enough large paths to exceed MAX_WATCH_BATCH_BYTES (1 MiB) in 2 chunks.
    const segment = "a".repeat(10_000);
    const totalCount = Math.floor(MAX_WATCH_BATCH_BYTES / 10_032) + 5;
    batcher.enqueueChanges(
      Array.from({ length: totalCount }, (_, i) => ({
        path: `/repo/${i}-${segment}`,
        type: "update" as const,
      })),
    );
    vi.advanceTimersByTime(20);
    expect(delivered).toHaveLength(4);
    const firstChunk = delivered[3]!.event;
    expect(firstChunk.kind).toBe("changed");
    if (firstChunk.kind === "changed") {
      expect(firstChunk.changes.length).toBeLessThan(totalCount);
      expect(firstChunk.changes.length).toBeGreaterThan(0);
    }

    batcher.acknowledge(4);
    expect(delivered).toHaveLength(5);
    const secondChunk = delivered[4]!.event;
    expect(secondChunk.kind).toBe("changed");
    if (firstChunk.kind === "changed" && secondChunk.kind === "changed") {
      expect(firstChunk.changes.length + secondChunk.changes.length).toBe(
        totalCount,
      );
    }
  });

  it("suppresses deliveries after stop and recovers when deliver returns false", () => {
    let allowDeliver = false;
    const delivered: HostWatchBatchEvent[] = [];
    const batcher = new WatchEventBatcher({
      debounceMs: 20,
      maxWaitMs: 100,
      deliver: (_sequence, event) => {
        if (!allowDeliver) return false;
        delivered.push(event);
        return true;
      },
    });

    batcher.enqueueChanges([{ path: "/repo/a.ts", type: "update" }]);
    vi.advanceTimersByTime(20);
    expect(delivered).toHaveLength(0);

    // Since deliver returned false, inFlight was cleared and a later event can flush.
    allowDeliver = true;
    batcher.enqueueChanges([{ path: "/repo/b.ts", type: "create" }]);
    vi.advanceTimersByTime(20);
    expect(delivered).toEqual([
      { kind: "changed", changes: [{ path: "/repo/b.ts", type: "create" }] },
    ]);

    batcher.stop();
    batcher.enqueueChanges([{ path: "/repo/c.ts", type: "delete" }]);
    vi.advanceTimersByTime(200);
    expect(delivered).toHaveLength(1);
  });

  it("validates watch-start request parameters", () => {
    expect(
      parseWatchStartRequest({
        watchId: "1",
        rootPath: "/repo",
        ignoredPaths: [".git"],
        debounceMs: 50,
        maxWaitMs: 250,
      }),
    ).toEqual({
      ok: true,
      request: {
        watchId: "1",
        rootPath: "/repo",
        ignoredPaths: [".git"],
        debounceMs: 50,
        maxWaitMs: 250,
      },
    });

    expect(
      parseWatchStartRequest({
        watchId: "2",
        rootPath: "relative/path",
        ignoredPaths: [],
        debounceMs: 50,
        maxWaitMs: 250,
      }),
    ).toEqual({ ok: false, watchId: "2" });

    expect(
      parseWatchStartRequest({
        watchId: "3",
        rootPath: "/repo",
        ignoredPaths: [],
        debounceMs: 500,
        maxWaitMs: 100,
      }),
    ).toEqual({ ok: false, watchId: "3" });
  });
});
