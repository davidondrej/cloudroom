import { closeSync, fstatSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { cpus, freemem, totalmem } from "node:os";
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
  /** Window and Electron helper crashes: recent renderer/GPU RAM, computer RAM, and app uptime. */
  renderer_mb?: number;
  gpu_mb?: number;
  renderer_count?: number;
  free_mem_mb?: number;
  total_mem_mb?: number;
  uptime_s?: number;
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
let lastMetrics: { renderer_mb: number; gpu_mb: number; renderer_count: number } | null = null;

function readLogTail(filePath: string, maxLines: number, maxBytes = 8_192, maxChars = 2_800): string {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const size = fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    if (len <= 0) return "";
    const buf = Buffer.alloc(len);
    const bytesRead = readSync(fd, buf, 0, len, size - len);
    const lines = buf.subarray(0, bytesRead).toString("utf8").trimEnd().split(/\r?\n/u).slice(-maxLines).join("\n");
    return lines.length > maxChars ? lines.slice(-maxChars) : lines;
  } catch {
    return "";
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

/**
 * Runtime backend crashes stop printing to launcher stdout after "Press Ctrl+C to stop", so attach
 * bounded tails of server-stdio.log and host-daemon-stdio.log when startup failure logs aren't already there.
 */
export function buildBackendCrashLogs(launcherLogs: string, dataDir?: string): string {
  const launcherTail = launcherLogs.split(/\r?\n/u).slice(-50).join("\n").trimEnd();
  if (launcherTail.includes("Recent service output:")) return launcherTail;
  const dir = dataDir ?? target?.dataDir;
  if (!dir) return launcherTail;
  const sections: string[] = [];
  const compactLauncher = launcherTail.split(/\r?\n/u).slice(-20).join("\n").slice(-2_000);
  if (compactLauncher) sections.push(compactLauncher);
  for (const name of ["server-stdio.log", "host-daemon-stdio.log"] as const) {
    const tail = readLogTail(join(dir, "logs", name), 20, 8_192, 2_800);
    if (tail) sections.push(`--- ${name} ---\n${tail}`);
  }
  return sections.join("\n");
}

function summarizeProcessMetrics(metrics: readonly ProcessMetric[]) {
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
  lastMetrics = {
    renderer_mb: Math.round(rendererMb),
    gpu_mb: Math.round(gpuMb),
    renderer_count: rendererCount,
  };
  return { rendererCpu, rendererMb, rendererCount, gpuCpu, gpuMb, browserCpu, browserMb };
}

function crashMemoryContext(): Pick<Crash, "renderer_mb" | "gpu_mb" | "renderer_count" | "free_mem_mb" | "total_mem_mb" | "uptime_s"> {
  return {
    ...(lastMetrics ?? {}),
    free_mem_mb: Math.round(freemem() / 2 ** 20),
    total_mem_mb: Math.round(totalmem() / 2 ** 20),
    ...(startedAt > 0 ? { uptime_s: Math.max(0, Math.round((Date.now() - startedAt) / 1_000)) } : {}),
  };
}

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
    if (details.reason !== "clean-exit") {
      saveCrash({ what: (details.name ?? details.type).toLowerCase(), reason: details.reason, exit_code: details.exitCode, ...crashMemoryContext() });
    }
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
    if (details.reason !== "clean-exit") saveCrash({ what: "window", reason: details.reason, exit_code: details.exitCode, ...crashMemoryContext() });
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
  // Prime Chromium's per-process CPU counters and capture initial RAM so early crashes still have context.
  try { summarizeProcessMetrics(app.getAppMetrics()); } catch {}
  const timer = setInterval(() => {
    ticks += 1;
    const nowCpu = readHostCpuTimes();
    const hostCpuPct = nowCpu.total > lastCpu.total
      ? Math.round((1 - (nowCpu.idle - lastCpu.idle) / (nowCpu.total - lastCpu.total)) * 100)
      : 0;
    lastCpu = nowCpu;
    const metrics = app.getAppMetrics();
    onMetrics?.(metrics);
    const { rendererCpu, rendererMb, rendererCount, gpuCpu, gpuMb, browserCpu, browserMb } = summarizeProcessMetrics(metrics);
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
