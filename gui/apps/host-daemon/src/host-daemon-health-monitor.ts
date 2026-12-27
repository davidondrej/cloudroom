import fs from "node:fs";
import type { HostDaemonLogger } from "./logger.js";

const DEFAULT_POLL_INTERVAL_MS = 60_000;
const DEFAULT_INOTIFY_WARN_LIMIT = 8;

interface IntervalControl {
  clear(): void;
  unref(): void;
}

type ScheduleInterval = (tick: () => void, delayMs: number) => IntervalControl;

export interface HostDaemonResourceUsage {
  rssBytes: number;
  openFds: number | null;
  inotifyInstances: number | null;
  threads: number | null;
}

export interface HostDaemonHealthMonitorOptions {
  readonly logger: Pick<HostDaemonLogger, "warn">;
  readonly getWatchCounts: () => {
    workspaceWatches: number;
    threadStorageTargets: number;
  };
  readonly readResourceUsage?: () => HostDaemonResourceUsage;
  readonly setIntervalFn?: ScheduleInterval;
  readonly intervalMs?: number;
  readonly inotifyInstanceWarnThreshold?: number;
}

export interface HostDaemonHealthMonitorHandle {
  stop(): void;
}

function sampleProcResources(): HostDaemonResourceUsage {
  const rssBytes = process.memoryUsage().rss;
  let openFds: number | null = null;
  let inotifyInstances: number | null = null;
  let threads: number | null = null;

  try {
    const fdNames = fs.readdirSync("/proc/self/fd");
    openFds = fdNames.length;
    let inotifyTotal = 0;
    for (const fdName of fdNames) {
      try {
        if (fs.readlinkSync(`/proc/self/fd/${fdName}`).includes("inotify")) {
          inotifyTotal += 1;
        }
      } catch {
        // FD may have closed between readdir and readlink.
      }
    }
    inotifyInstances = inotifyTotal;
  } catch {
    // Non-Linux or restricted procfs.
  }

  try {
    threads = fs.readdirSync("/proc/self/task").length;
  } catch {
    // Non-Linux or restricted procfs.
  }

  return { rssBytes, openFds, inotifyInstances, threads };
}

function defaultInterval(tick: () => void, delayMs: number): IntervalControl {
  const handle = setInterval(tick, delayMs);
  return {
    clear() {
      clearInterval(handle);
    },
    unref() {
      handle.unref();
    },
  };
}

export function startHostDaemonHealthMonitor(
  options: HostDaemonHealthMonitorOptions,
): HostDaemonHealthMonitorHandle {
  const intervalMs = options.intervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const warnThreshold =
    options.inotifyInstanceWarnThreshold ?? DEFAULT_INOTIFY_WARN_LIMIT;
  const sampleUsage = options.readResourceUsage ?? sampleProcResources;
  const schedule = options.setIntervalFn ?? defaultInterval;

  const control = schedule(() => {
    const snapshot = sampleUsage();
    if (
      snapshot.inotifyInstances === null ||
      snapshot.inotifyInstances <= warnThreshold
    ) {
      return;
    }
    const counts = options.getWatchCounts();
    options.logger.warn(
      {
        rssBytes: snapshot.rssBytes,
        openFds: snapshot.openFds,
        inotifyInstances: snapshot.inotifyInstances,
        threads: snapshot.threads,
        workspaceWatches: counts.workspaceWatches,
        threadStorageTargets: counts.threadStorageTargets,
        warnThreshold,
      },
      "Host daemon inotify instance count is high; filesystem watchers are likely leaking (dead backends after poll interruptions)",
    );
  }, intervalMs);

  control.unref();

  return {
    stop() {
      control.clear();
    },
  };
}
