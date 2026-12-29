import { closeSync, fstatSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, freemem, totalmem } from "node:os";
import { join } from "node:path";
import { app, type BrowserWindow, type ProcessMetric } from "electron";

export const CRASH_FILE_NAME = "last-crash.json";

interface Crash {
  what: string;
  reason: string;
  exit_code: number | null;
  logs?: string;
  /** Backend only: 1 for the first start, 2 and up when the app started it again by itself (main.ts). */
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

const BACKEND_LOG_FILES = ["server-stdio.log", "host-daemon-stdio.log"] as const;
export type BackendLogOffsets = Partial<Record<(typeof BACKEND_LOG_FILES)[number], number>>;

const ANSI_ESCAPE = /\u001b\[[0-9;]*m/gu;
const STRUCTURED_LOG_LINE = /^(\[\d{2}:\d{2}:\d{2}\]\s+(?:TRACE|DEBUG|INFO|WARN|ERROR|FATAL):\s+\[(?:server|host-daemon)\]\s+)(.*)$/u;
const SAFE_STRUCTURED_MESSAGES = [
  /^Shutting down host daemon\b/u,
  /^(?:Host daemon )?[Ee]vent loop stalled\b/u,
  /^Daemon lock\b/u,
  /^Re-acquiring the compromised daemon lock failed\b/u,
  /^Disconnected from server\b/u,
  /^Waiting for server connection\b/u,
  /^WebSocket error\b/u,
  /^Failed to finish websocket open handling\b/u,
  /^Memory guard check failed\b/u,
  /^Shutdown step failed\b/u,
  /^Self-update shutdown failed\b/u,
  /^Startup recovery sweep failed\b/u,
  /^Plugin startup failed\b/u,
  /^Fatal\b/u,
];
const SAFE_STRUCTURED_KEYS = new Set([
  "mode", "reason", "code", "cycle", "step",
  "stallMs", "maxDelayMs", "p99DelayMs", "cpuMs", "gcMs", "maxGcMs", "heapUsedMb", "rssMb",
  "count", "exitCode", "signal",
]);
const SAFE_RAW_CRASH_LINE =
  /^(?:FATAL ERROR:|<--- (?:Last few GCs|JS stacktrace) --->$|Node\.js v[\d.]+$|(?:Aborted|Segmentation fault|Bus error|Killed|Trace\/BPT trap)\b|(?:Uncaught )?(?:[A-Z][A-Za-z0-9]*Error|Error)(?:\s+\[[A-Z0-9_]+\])?:)/u;
const SAFE_INDENTED_CRASH_LINE =
  /^(?:\s+at\s+|\s+(?:errno|code|syscall|address|port|signal):\s+|\s+\d+:\s+0x[0-9a-f]+\s+|\s+(?:Uncaught )?(?:[A-Z][A-Za-z0-9]*Error|Error)(?:\s+\[[A-Z0-9_]+\])?:)/u;

function sanitizeStructuredLine(prefix: string, body: string): string | null {
  if (!SAFE_STRUCTURED_MESSAGES.some((pattern) => pattern.test(body))) return null;
  const jsonIndex = body.indexOf(" {");
  if (jsonIndex === -1) return `${prefix}${body.trimEnd()}`;
  const message = body.slice(0, jsonIndex).trimEnd();
  try {
    const parsed = JSON.parse(body.slice(jsonIndex + 1)) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const safe: Record<string, string | number | boolean> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!SAFE_STRUCTURED_KEYS.has(key)) continue;
        if (typeof value === "number" || typeof value === "boolean") safe[key] = value;
        else if (typeof value === "string") safe[key] = value.slice(0, 80);
      }
      if (Object.keys(safe).length > 0) return `${prefix}${message} ${JSON.stringify(safe)}`;
    }
  } catch {}
  return `${prefix}${message}`;
}

/** Keeps only allowlisted Cloudroom crash/lifecycle/stall diagnostics; drops plugin stderr and arbitrary text. */
function filterSafeBackendLogLines(text: string): string[] {
  const out: string[] = [];
  let allowIndented = false;
  for (const rawLine of text.split(/\r?\n/u)) {
    const clean = rawLine.replace(ANSI_ESCAPE, "");
    if (!clean.trim()) continue;
    const structured = STRUCTURED_LOG_LINE.exec(clean);
    if (structured) {
      const safe = sanitizeStructuredLine(structured[1]!, structured[2]!);
      if (safe) {
        out.push(safe);
        allowIndented = true;
      } else {
        allowIndented = false;
      }
      continue;
    }
    if (/^\s/u.test(clean)) {
      if (allowIndented && SAFE_INDENTED_CRASH_LINE.test(clean)) out.push(clean);
      continue;
    }
    if (SAFE_RAW_CRASH_LINE.test(clean)) {
      out.push(clean);
      allowIndented = true;
    } else {
      allowIndented = false;
    }
  }
  return out;
}

/** Snapshots backend stdio log sizes before spawning a backend run so crash tails never pull prior runs. */
export function captureBackendLogStart(dataDir?: string): BackendLogOffsets {
  const dir = dataDir ?? target?.dataDir;
  if (!dir) return {};
  const offsets: BackendLogOffsets = {};
  for (const name of BACKEND_LOG_FILES) {
    try {
      offsets[name] = statSync(join(dir, "logs", name)).size;
    } catch {
      offsets[name] = 0;
    }
  }
  return offsets;
}

function readLogTail(filePath: string, startOffset: number, maxLines: number, maxBytes = 32_768, maxChars = 2_800): string {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const size = fstatSync(fd).size;
    // Only bytes appended during this run; if the log rotated and shrank, start from 0.
    const floor = size < startOffset ? 0 : startOffset;
    const available = size - floor;
    if (available <= 0) return "";
    const len = Math.min(available, maxBytes);
    const start = size - len;
    const buf = Buffer.alloc(len);
    const bytesRead = readSync(fd, buf, 0, len, start);
    let raw = buf.subarray(0, bytesRead).toString("utf8");
    if (start > floor) {
      const nl = raw.indexOf("\n");
      raw = nl === -1 ? "" : raw.slice(nl + 1);
    }
    const lines = filterSafeBackendLogLines(raw).slice(-maxLines).join("\n");
    return lines.length > maxChars ? lines.slice(-maxChars) : lines;
  } catch {
    return "";
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

/**
 * Runtime backend crashes stop printing to launcher stdout after "Press Ctrl+C to stop", so attach
 * bounded, allowlisted tails of server-stdio.log and host-daemon-stdio.log from this run only.
 */
export function buildBackendCrashLogs(
  launcherLogs: string,
  options?: { dataDir?: string; offsets?: BackendLogOffsets },
): string {
  const rawLines = launcherLogs.split(/\r?\n/u);
  const serviceIdx = rawLines.findIndex((line) => line.includes("Recent service output:"));
  if (serviceIdx !== -1) {
    const header = rawLines.slice(Math.max(0, serviceIdx - 20), serviceIdx + 1).join("\n").trimEnd();
    const safeService = filterSafeBackendLogLines(rawLines.slice(serviceIdx + 1).join("\n")).slice(-30).join("\n");
    return safeService ? `${header}\n${safeService}` : header;
  }
  const launcherTail = rawLines.slice(-50).join("\n").trimEnd();
  const dir = options?.dataDir ?? target?.dataDir;
  if (!dir) return launcherTail;
  const sections: string[] = [];
  const compactLauncher = launcherTail.split(/\r?\n/u).slice(-20).join("\n").slice(-2_000);
  if (compactLauncher) sections.push(compactLauncher);
  for (const name of BACKEND_LOG_FILES) {
    const tail = readLogTail(join(dir, "logs", name), options?.offsets?.[name] ?? 0, 20, 32_768, 2_800);
    if (tail) sections.push(`--- ${name} ---\n${tail}`);
  }
  return sections.join("\n");
}

function processMemoryMb(m: ProcessMetric): number {
  // Prefer privateBytes when Electron exposes it (Windows); fall back to workingSetSize.
  return (m.memory.privateBytes ?? m.memory.workingSetSize) / 1024;
}

function summarizeProcessMetrics(metrics: readonly ProcessMetric[]) {
  let rendererCpu = 0, rendererMb = 0, rendererSumMb = 0, rendererCount = 0;
  let gpuCpu = 0, gpuMb = 0;
  let browserCpu = 0, browserMb = 0;
  let utilityMb = 0, utilityCount = 0;
  let totalMb = 0;
  for (const m of metrics) {
    const cpu = m.cpu.percentCPUUsage;
    const mb = processMemoryMb(m);
    totalMb += mb;
    if (m.type === "Tab") {
      rendererCount += 1;
      rendererCpu = Math.max(rendererCpu, cpu);
      rendererMb = Math.max(rendererMb, mb);
      rendererSumMb += mb;
    } else if (m.type === "GPU") {
      gpuCpu += cpu;
      gpuMb += mb;
    } else if (m.type === "Browser") {
      browserCpu += cpu;
      browserMb += mb;
    } else {
      utilityCount += 1;
      utilityMb += mb;
    }
  }
  lastMetrics = {
    renderer_mb: Math.round(rendererMb),
    gpu_mb: Math.round(gpuMb),
    renderer_count: rendererCount,
  };
  return {
    rendererCpu,
    rendererMb,
    rendererSumMb,
    rendererCount,
    gpuCpu,
    gpuMb,
    browserCpu,
    browserMb,
    utilityMb,
    utilityCount,
    totalMb,
  };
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
    if (details.reason !== "clean-exit" && details.reason !== "killed") {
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
  onMetrics?: (metrics: readonly ProcessMetric[], elapsedMs: number) => void,
): () => void {
  let lastCpu = readHostCpuTimes();
  let lastSample = Date.now();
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
    const now = Date.now();
    onMetrics?.(metrics, now - lastSample);
    lastSample = now;
    const {
      rendererCpu,
      rendererMb,
      rendererSumMb,
      rendererCount,
      gpuCpu,
      gpuMb,
      browserCpu,
      browserMb,
      utilityMb,
      utilityCount,
      totalMb,
    } = summarizeProcessMetrics(metrics);
    const spike = rendererCpu >= RENDERER_CPU_SPIKE || gpuCpu >= GPU_CPU_SPIKE || rendererMb >= RENDERER_MB_SPIKE;
    if (!spike && ticks % BASELINE_EVERY_SAMPLES !== 0) return;
    log(
      `[desktop-perf] ${spike ? "spike" : "baseline"} hostCpu=${hostCpuPct}% total=${Math.round(totalMb)}MB ` +
      `renderer=${Math.round(rendererCpu)}%/${Math.round(rendererMb)}MB(sum=${Math.round(rendererSumMb)}MB,n=${rendererCount}) ` +
      `gpu=${Math.round(gpuCpu)}%/${Math.round(gpuMb)}MB ` +
      `browser=${Math.round(browserCpu)}%/${Math.round(browserMb)}MB ` +
      `utility=${Math.round(utilityMb)}MB(n=${utilityCount})`,
    );
  }, METRICS_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

export interface DesktopGraphicsEnv {
  gpuMode?: "hardware" | "software";
  displayServer?: "wayland" | "x11" | "other";
}

export function detectDesktopGraphicsEnv(
  gpuStatus: { gpu_compositing?: string } | null | undefined,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): DesktopGraphicsEnv {
  const compositing = gpuStatus?.gpu_compositing;
  const gpuMode: DesktopGraphicsEnv["gpuMode"] =
    typeof compositing === "string"
      ? compositing.startsWith("enabled")
        ? "hardware"
        : "software"
      : undefined;
  let displayServer: DesktopGraphicsEnv["displayServer"];
  if (platform === "linux") {
    const session = env.XDG_SESSION_TYPE?.trim().toLowerCase();
    if (session === "wayland" || (!session && Boolean(env.WAYLAND_DISPLAY))) {
      displayServer = "wayland";
    } else if (session === "x11" || (!session && Boolean(env.DISPLAY))) {
      displayServer = "x11";
    } else {
      displayServer = "other";
    }
  }
  return {
    ...(gpuMode ? { gpuMode } : {}),
    ...(displayServer ? { displayServer } : {}),
  };
}

const TELEMETRY_OFF_VALUES = new Set(["0", "false", "no", "n", "off"]);

function isTelemetryEnvOptedOut(env: NodeJS.ProcessEnv = process.env): boolean {
  for (const raw of [env.ROOM_TELEMETRY ?? env.BB_TELEMETRY, env.CLOUDROOM_TELEMETRY]) {
    const val = raw?.trim().toLowerCase();
    if (val && TELEMETRY_OFF_VALUES.has(val)) return true;
  }
  const dnt = env.DO_NOT_TRACK?.trim().toLowerCase();
  return Boolean(dnt && !TELEMETRY_OFF_VALUES.has(dnt));
}

export function saveCrash(crash: Crash): void {
  if (!target || target.isQuitting() || sessionEnding || isTelemetryEnvOptedOut()) return;
  const file = join(target.dataDir, CRASH_FILE_NAME);
  try {
    let crashes: unknown[] = [];
    try { crashes = JSON.parse(readFileSync(file, "utf8")) as unknown[]; } catch {}
    crashes = [...(Array.isArray(crashes) ? crashes : []), { ...crash, version: target.version, at: Date.now() }].slice(-5);
    writeFileSync(file, JSON.stringify(crashes), { mode: 0o600 });
  } catch {}
}
