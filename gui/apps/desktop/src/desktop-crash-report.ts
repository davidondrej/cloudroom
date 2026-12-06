import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { app, type BrowserWindow, type ProcessMetric } from "electron";

export const CRASH_FILE_NAME = "last-crash.json";

interface Crash {
  what: string;
  reason: string;
  exit_code: number | null;
  logs?: string;
  /** Backend only: 1 for the first start, 2 and up for retries after a missing file (main.ts). */
  attempt?: number;
  /** App unclean-exit only: "hung" if a window was unresponsive, else "unknown". */
  cause?: "hung" | "unknown";
}

let target: { dataDir: string; version: string; isQuitting: () => boolean } | null = null;
let runningFile: string | null = null;
// Windows is shutting down or logging off. It ends our processes, which isn't a crash. macOS quits apps normally.
let sessionEnding = false;
// Windows confirmed it is ending the session (a cancelled shutdown never gets here).
let sessionEnded = false;
export const isSessionEnding = () => sessionEnded;
let startedAt = 0;
// Set once quitting: no more writes, but each clear still retries the delete.
let stopped = false;
const unresponsiveSince = new Map<number, number>();

// Through a temp file, so a kill mid-write (likely while frozen) can't leave bad JSON.
const writeRunningFile = () => {
  if (runningFile && target && !stopped) try {
    writeFileSync(`${runningFile}.tmp`, JSON.stringify({ version: target.version, at: startedAt, unresponsive: unresponsiveSince.size > 0 }), { mode: 0o600 });
    renameSync(`${runningFile}.tmp`, runningFile);
  } catch {}
};
const clearRunningFile = () => {
  stopped = true;
  if (runningFile) try { rmSync(runningFile, { force: true }); } catch {}
};

export function startCrashReports(dataDir: string, version: string, isQuitting: () => boolean): void {
  target = { dataDir, version, isQuitting };
  app.on("child-process-gone", (_event, details) => {
    if (details.reason !== "clean-exit") saveCrash({ what: (details.name ?? details.type).toLowerCase(), reason: details.reason, exit_code: details.exitCode });
  });
  // running.json lives while the app runs. Still there at launch means the last run never quit: the app crashed,
  // was ended in Task Manager, or the PC lost power. Nothing else sees the main process die.
  runningFile = join(dataDir, "running.json");
  try {
    // Another version ran last: it ended for an update, and the installer may have had to kill it.
    const last = JSON.parse(readFileSync(runningFile, "utf8")) as { version?: unknown; unresponsive?: unknown };
    if (last.version === version) saveCrash({ what: "app", reason: "unclean-exit", exit_code: null, cause: last.unresponsive === true ? "hung" : "unknown" });
  } catch {}
  startedAt = Date.now();
  writeRunningFile();
  // will-quit covers app.quit(); "exit" covers app.exit(), which skips will-quit.
  app.on("will-quit", clearRunningFile);
  process.on("exit", clearRunningFile);
}

/** App windows only (main.ts's window factory), not the log viewer or dialogs. */
export function watchWindowCrashes(window: BrowserWindow, log?: (message: string) => void): void {
  // A frozen window. The main process fires these, so a frozen main process itself stays "unknown".
  const id = window.id;
  const clearUnresponsive = (recovered: boolean) => {
    const since = unresponsiveSince.get(id);
    if (since === undefined) return;
    unresponsiveSince.delete(id);
    writeRunningFile();
    if (recovered) log?.(`[desktop-perf] window responsive after ${Date.now() - since}ms (id=${id})`);
  };
  window.webContents.on("render-process-gone", (_event, details) => {
    clearUnresponsive(false);
    if (details.reason !== "clean-exit") saveCrash({ what: "window", reason: details.reason, exit_code: details.exitCode });
  });
  window.on("unresponsive", () => {
    if (!unresponsiveSince.has(id)) {
      unresponsiveSince.set(id, Date.now());
      writeRunningFile();
      log?.(`[desktop-perf] window unresponsive (id=${id})`);
    }
  });
  window.on("responsive", () => clearUnresponsive(true));
  window.on("closed", () => clearUnresponsive(false));
  window.on("session-end", () => { sessionEnded = true; });
  window.on("query-session-end", () => {
    sessionEnding = true;
    clearRunningFile();
  });
}

const METRICS_INTERVAL_MS = 30_000;
const BASELINE_EVERY_SAMPLES = 10;
const RENDERER_CPU_SPIKE = 35;
const GPU_CPU_SPIKE = 25;
const RENDERER_MB_SPIKE = 800;

function readHostCpuTimes() {
  let idle = 0;
  let total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.idle + times.user + times.nice + times.sys + times.irq;
  }
  return { idle, total };
}

/** Samples Electron process CPU/RAM every 30s; logs spikes immediately and a baseline every 5 min. */
export function startProcessMetricsLog(
  log: (message: string) => void,
  onMetrics?: (metrics: readonly ProcessMetric[]) => void,
): () => void {
  let lastCpu = readHostCpuTimes();
  let ticks = 0;
  // Prime Chromium's per-process CPU counters so the first interval reads real usage.
  try { app.getAppMetrics(); } catch {}
  const timer = setInterval(() => {
    ticks += 1;
    const nowCpu = readHostCpuTimes();
    const hostCpuPct = nowCpu.total > lastCpu.total
      ? Math.round((1 - (nowCpu.idle - lastCpu.idle) / (nowCpu.total - lastCpu.total)) * 100)
      : 0;
    lastCpu = nowCpu;
    const metrics = app.getAppMetrics();
    onMetrics?.(metrics);
    let rendererCpu = 0, rendererMb = 0, rendererCount = 0;
    let gpuCpu = 0, gpuMb = 0;
    let browserCpu = 0, browserMb = 0;
    for (const m of metrics) {
      const cpu = m.cpu.percentCPUUsage;
      const mb = m.memory.workingSetSize / 1024;
      if (m.type === "Tab") {
        rendererCount += 1;
        rendererCpu = Math.max(rendererCpu, cpu);
        rendererMb = Math.max(rendererMb, mb);
      } else if (m.type === "GPU") {
        gpuCpu += cpu;
        gpuMb += mb;
      } else if (m.type === "Browser") {
        browserCpu += cpu;
        browserMb += mb;
      }
    }
    const spike = rendererCpu >= RENDERER_CPU_SPIKE || gpuCpu >= GPU_CPU_SPIKE || rendererMb >= RENDERER_MB_SPIKE;
    if (!spike && ticks % BASELINE_EVERY_SAMPLES !== 0) return;
    log(
      `[desktop-perf] ${spike ? "spike" : "baseline"} hostCpu=${hostCpuPct}% ` +
      `renderer=${Math.round(rendererCpu)}%/${Math.round(rendererMb)}MB(${rendererCount}) ` +
      `gpu=${Math.round(gpuCpu)}%/${Math.round(gpuMb)}MB ` +
      `browser=${Math.round(browserCpu)}%/${Math.round(browserMb)}MB`,
    );
  }, METRICS_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

export function saveCrash(crash: Crash): void {
  if (!target || target.isQuitting() || sessionEnding) return;
  const file = join(target.dataDir, CRASH_FILE_NAME);
  try {
    let crashes: unknown[] = [];
    try { crashes = JSON.parse(readFileSync(file, "utf8")) as unknown[]; } catch {}
    crashes = [...(Array.isArray(crashes) ? crashes : []), { ...crash, version: target.version, at: Date.now() }].slice(-5);
    writeFileSync(file, JSON.stringify(crashes), { mode: 0o600 });
  } catch {}
}
