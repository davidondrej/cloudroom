import { useEffect, useState } from "react";
import type { FileContents as PierreFileContents } from "@pierre/diffs";
import type { WorkerPoolManager } from "@pierre/diffs/worker";
import {
  usePierreWorkerPool,
  useRequirePierreWorkerPool,
} from "@/lib/pierre-worker-pool-gate";

type WorkerManagerState = "waiting" | "initializing" | "initialized";

interface TrackedPoolSnapshot {
  activeTasks: number;
  busyWorkers: number;
  fileCacheSize: number;
  managerState: WorkerManagerState;
  pool: WorkerPoolManager;
  queuedTasks: number;
  workersFailed: boolean;
}

interface PierrePoolReadiness {
  isFileHighlighted: boolean;
  isReady: boolean;
  workersFailed: boolean;
}

function sameSnapshot(
  prev: TrackedPoolSnapshot | null,
  next: TrackedPoolSnapshot,
): boolean {
  return (
    prev !== null &&
    prev.pool === next.pool &&
    prev.managerState === next.managerState &&
    prev.workersFailed === next.workersFailed &&
    prev.busyWorkers === next.busyWorkers &&
    prev.queuedTasks === next.queuedTasks &&
    prev.activeTasks === next.activeTasks &&
    prev.fileCacheSize === next.fileCacheSize
  );
}

// Passing `_cacheVersion` ties React Compiler memoization to `fileCacheSize`
// so compiled production builds re-read Pierre's mutable cache after worker highlights land.
function hasCachedFileHighlight(
  pool: WorkerPoolManager | undefined,
  file: PierreFileContents,
  _cacheVersion: number,
): boolean {
  return pool?.getFileResultCache(file) !== undefined;
}

/**
 * Tracks the Pierre worker pool with a single equality-guarded state value so
 * unrelated stat broadcasts (`themeSubscribers`, `diffCacheSize`,
 * `totalWorkers`) do not trigger redundant renders.
 */
export function usePierrePoolReadiness(
  renderedFile: PierreFileContents,
): PierrePoolReadiness {
  const isGateReady = useRequirePierreWorkerPool();
  const workerPool = usePierreWorkerPool();
  const [rawSnapshot, setRawSnapshot] = useState<TrackedPoolSnapshot | null>(
    null,
  );

  useEffect(() => {
    if (workerPool === undefined) return;
    return workerPool.subscribeToStatChanges((stats) => {
      const next: TrackedPoolSnapshot = {
        activeTasks: stats.activeTasks,
        busyWorkers: stats.busyWorkers,
        fileCacheSize: stats.fileCacheSize,
        managerState: stats.managerState,
        pool: workerPool,
        queuedTasks: stats.queuedTasks,
        workersFailed: stats.workersFailed,
      };
      setRawSnapshot((prev) => (sameSnapshot(prev, next) ? prev : next));
    });
  }, [workerPool]);

  const activeSnapshot =
    workerPool !== undefined && rawSnapshot?.pool === workerPool
      ? rawSnapshot
      : null;

  const isWaitingForPool =
    workerPool !== undefined &&
    activeSnapshot?.managerState !== "initialized" &&
    activeSnapshot?.workersFailed !== true;

  const fileCacheVersion = activeSnapshot?.fileCacheSize ?? -1;

  return {
    isFileHighlighted: hasCachedFileHighlight(
      workerPool,
      renderedFile,
      fileCacheVersion,
    ),
    isReady: isGateReady && !isWaitingForPool,
    workersFailed: activeSnapshot?.workersFailed === true,
  };
}
