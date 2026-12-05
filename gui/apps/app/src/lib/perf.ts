import { useEffect, useLayoutEffect, useRef } from "react";
import { fetchWithAppSurface } from "./app-surface";
import { getRoomDesktopInfo } from "./room-desktop";

type PerfMetric =
  | "app_ready"
  | "thread_open"
  | "new_thread_open"
  | "ui_freeze"
  | "ui_health"
  | "panel_toggle_noop"
  | "top_right_window_drag";

interface PerfEntry {
  metric: PerfMetric;
  ms: number;
  threadId?: string;
  fromThreadId?: string;
  detail?: string;
  heapMb?: number;
  domNodes?: number;
  queries?: number;
  panes?: number;
  kept?: number;
  panel?: string;
  wsMsgs?: number;
  uptimeMin?: number;
  freezeCount?: number;
  maxFreezeMs?: number;
}

interface PendingThreadOpen {
  metric: PerfMetric;
  reported: boolean;
  startedAt: number;
  threadId: string;
}

interface SlowSpan {
  name: string;
  startedAt: number;
  endedAt: number;
  ms: number;
}

const PERF_ENDPOINT = "/api/v1/perf";
const FLUSH_INTERVAL_MS = 10_000;
const HEALTH_INTERVAL_MS = 60_000;
const MAX_QUEUED_ENTRIES = 100;
const UI_FREEZE_THRESHOLD_MS = 200;
const SLOW_SPAN_MS = 16;
const MAX_SLOW_SPANS = 24;
const WS_WINDOW_SECONDS = 10;
const DETAIL_MAX_LEN = 600;
const INPUT_TO_OPEN_WINDOW_MS = 2_000;
// Past React's 5 s transition limit; an older click (a focused pane that never mounted) is stale.
const NAVIGATION_TO_OPEN_MAX_MS = 10_000;
const PANEL_OPEN_CHECK_MS = 500;

const queue: PerfEntry[] = [];
const slowSpans: SlowSpan[] = [];
const wsBuckets = new Uint32Array(WS_WINDOW_SECONDS);
const wsBucketSec = new Int32Array(WS_WINDOW_SECONDS).fill(-999);
const uiState = { panes: 1, kept: 0, panel: "none" };
let getQueryCount: (() => number) | null = null;
let lastInputAt: number | null = null;
let hasOpenedThread = false;
let lastOpenedThreadId: string | null = null;
let threadNavigation: { startedAt: number; threadId: string } | null = null;
let newThreadNavigationStartedAt: number | null = null;
let healthWsMsgs = 0;
let healthFreezeCount = 0;
let healthFreezeMsSum = 0;
let healthMaxFreezeMs = 0;

export function setPerfUiState(next: Partial<typeof uiState>): void {
  if (next.panes !== undefined) uiState.panes = next.panes;
  if (next.kept !== undefined) uiState.kept = next.kept;
  if (next.panel !== undefined) uiState.panel = next.panel.slice(0, 48);
}

export function notePerfWsMessage(): void {
  const sec = Math.floor(performance.now() / 1000);
  const slot = sec % WS_WINDOW_SECONDS;
  if (wsBucketSec[slot] !== sec) {
    wsBucketSec[slot] = sec;
    wsBuckets[slot] = 0;
  }
  wsBuckets[slot] = (wsBuckets[slot] ?? 0) + 1;
  healthWsMsgs += 1;
}

function recentWsMessages(): number {
  const nowSec = Math.floor(performance.now() / 1000);
  let total = 0;
  for (let i = 0; i < WS_WINDOW_SECONDS; i++) {
    if (nowSec - (wsBucketSec[i] ?? -999) < WS_WINDOW_SECONDS) {
      total += wsBuckets[i] ?? 0;
    }
  }
  return total;
}

export function recordSlowWork(name: string, startedAt: number): void {
  const endedAt = performance.now();
  const ms = endedAt - startedAt;
  if (ms < SLOW_SPAN_MS || ms > 60_000) return;
  if (slowSpans.length >= MAX_SLOW_SPANS) slowSpans.shift();
  slowSpans.push({ name, startedAt, endedAt, ms });
}

// Intentional render-to-commit timing for freeze attribution.
const nowMs = () => performance.now();

export function useSlowRenderSpan(name: string): void {
  const startedAt = nowMs();
  useLayoutEffect(() => {
    recordSlowWork(name, startedAt);
  });
}

function readHeapMb(): number | undefined {
  const bytes = (
    performance as Performance & { memory?: { usedJSHeapSize?: number } }
  ).memory?.usedJSHeapSize;
  return typeof bytes === "number" && Number.isFinite(bytes)
    ? Math.round(bytes / (1024 * 1024))
    : undefined;
}

function readPerfSnapshot(options?: {
  includeDom?: boolean;
  wsMsgs?: number;
}): Partial<PerfEntry> {
  const heapMb = readHeapMb();
  const queries = getQueryCount?.();
  return {
    ...(heapMb !== undefined ? { heapMb } : {}),
    ...(options?.includeDom && typeof document !== "undefined"
      ? { domNodes: document.getElementsByTagName("*").length }
      : {}),
    ...(queries !== undefined ? { queries } : {}),
    panes: uiState.panes,
    kept: uiState.kept,
    panel: uiState.panel,
    wsMsgs: options?.wsMsgs ?? recentWsMessages(),
    uptimeMin: Math.round(performance.now() / 60_000),
  };
}

function recordPerf(entry: PerfEntry): void {
  if (queue.length >= MAX_QUEUED_ENTRIES) return;
  queue.push({ ...entry, ms: Math.max(0, Math.round(entry.ms)) });
}

function flushPerf(): void {
  if (queue.length === 0) return;
  const entries = queue.splice(0);
  void fetchWithAppSurface(PERF_ENDPOINT, {
    body: JSON.stringify({ entries }),
    headers: { "content-type": "application/json" },
    keepalive: true,
    method: "POST",
  }).catch(() => {});
}

function recordHealth(): void {
  const wsMsgs = healthWsMsgs;
  const freezeCount = healthFreezeCount;
  const freezeMsSum = healthFreezeMsSum;
  const maxFreezeMs = Math.round(healthMaxFreezeMs);
  healthWsMsgs = 0;
  healthFreezeCount = 0;
  healthFreezeMsSum = 0;
  healthMaxFreezeMs = 0;
  if (
    typeof document !== "undefined" &&
    document.visibilityState !== "visible" &&
    freezeCount === 0
  ) {
    return;
  }
  recordPerf({
    metric: "ui_health",
    ms: freezeMsSum,
    freezeCount,
    maxFreezeMs,
    ...readPerfSnapshot({ includeDom: true, wsMsgs }),
  });
}

/** The URL moved to `threadId` (null: elsewhere). Its open time starts at that input, however slow the mount or later clicks. */
export function markThreadNavigation(threadId: string | null): void {
  const now = performance.now();
  if (threadId !== null) newThreadNavigationStartedAt = null;
  if (threadId !== null && savedNavigationStart(threadId, now) !== null) return;
  threadNavigation =
    threadId !== null &&
    lastInputAt !== null &&
    now - lastInputAt <= INPUT_TO_OPEN_WINDOW_MS
      ? { startedAt: lastInputAt, threadId }
      : null;
}

export function markNewThreadNavigation(): void {
  const now = performance.now();
  newThreadNavigationStartedAt =
    lastInputAt !== null && now - lastInputAt <= INPUT_TO_OPEN_WINDOW_MS
      ? lastInputAt
      : null;
}

function consumeNewThreadNavigationStart(): number | null {
  const startedAt = newThreadNavigationStartedAt;
  newThreadNavigationStartedAt = null;
  if (
    startedAt === null ||
    performance.now() - startedAt > NAVIGATION_TO_OPEN_MAX_MS
  ) {
    return null;
  }
  return startedAt;
}

function savedNavigationStart(threadId: string, now: number): number | null {
  return threadNavigation?.threadId === threadId &&
    now - threadNavigation.startedAt <= NAVIGATION_TO_OPEN_MAX_MS
    ? threadNavigation.startedAt
    : null;
}

function startThreadOpen(threadId: string): PendingThreadOpen {
  const now = performance.now();
  const isFirstOpen = !hasOpenedThread;
  hasOpenedThread = true;
  const navigationStart = savedNavigationStart(threadId, now);
  if (navigationStart !== null) {
    threadNavigation = null;
    return {
      metric: "thread_open",
      reported: false,
      startedAt: navigationStart,
      threadId,
    };
  }
  if (lastInputAt !== null && now - lastInputAt <= INPUT_TO_OPEN_WINDOW_MS) {
    return {
      metric: "thread_open",
      reported: false,
      startedAt: lastInputAt,
      threadId,
    };
  }
  if (isFirstOpen && lastInputAt === null) {
    return { metric: "app_ready", reported: false, startedAt: 0, threadId };
  }
  return { metric: "thread_open", reported: false, startedAt: now, threadId };
}

function afterNextPaint(callback: () => void): void {
  requestAnimationFrame(() => setTimeout(callback, 0));
}

// Long animation frame entries (Chromium 123+). Not in TypeScript's DOM lib yet.
interface FrameScript {
  duration: number;
  invoker: string;
  sourceCharPosition: number;
  sourceFunctionName: string;
  sourceURL: string;
}

interface LongFrame extends PerformanceEntry {
  scripts: readonly FrameScript[];
  styleAndLayoutStart: number;
}

const lastPathPart = (value: string) =>
  value.split("/").pop()?.split("?")[0] ?? "";

function spansDuring(startTime: number, endTime: number): string | null {
  const hits = slowSpans
    .filter((s) => s.startedAt >= startTime - 5 && s.endedAt <= endTime + 5)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 3)
    .map((s) => `${s.name} ${Math.round(s.ms)}ms`);
  return hits.length > 0 ? `spans: ${hits.join(", ")}` : null;
}

// Names what froze the UI, e.g. "MessagePort.onmessage Bp@Split-x.js:180895 240ms | layout 30ms | /projects/:id".
function describeFreeze(entry: PerformanceEntry): string {
  const route = location.pathname.replace(/\/[a-z]+_[\w-]+/g, "/:id");
  const spans = spansDuring(entry.startTime, entry.startTime + entry.duration);
  if (!("scripts" in entry)) {
    return [...(spans ? [spans] : []), route]
      .join(" | ")
      .slice(0, DETAIL_MAX_LEN);
  }
  const frame = entry as LongFrame;
  const scripts = [...frame.scripts]
    .sort((a, b) => b.duration - a.duration)
    .slice(0, 2)
    .map((s) => {
      const where = s.sourceURL
        ? ` ${s.sourceFunctionName || "?"}@${lastPathPart(s.sourceURL)}:${s.sourceCharPosition}`
        : "";
      return `${lastPathPart(s.invoker)}${where} ${Math.round(s.duration)}ms`;
    });
  const layoutMs =
    frame.styleAndLayoutStart > 0
      ? frame.startTime + frame.duration - frame.styleAndLayoutStart
      : 0;
  return [
    ...scripts,
    ...(spans ? [spans] : []),
    `layout ${Math.round(layoutMs)}ms`,
    route,
  ]
    .join(" | ")
    .slice(0, DETAIL_MAX_LEN);
}

// Prefer long animation frames: they name the script behind a freeze. Fall back to long tasks (Safari has neither).
function watchFreezes(): void {
  const supported = PerformanceObserver.supportedEntryTypes;
  const type = supported.includes("long-animation-frame")
    ? "long-animation-frame"
    : supported.includes("longtask")
      ? "longtask"
      : null;
  if (type === null) return;
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.duration < UI_FREEZE_THRESHOLD_MS) continue;
      healthFreezeCount += 1;
      healthFreezeMsSum += entry.duration;
      if (entry.duration > healthMaxFreezeMs) {
        healthMaxFreezeMs = entry.duration;
      }
      recordPerf({
        metric: "ui_freeze",
        ms: entry.duration,
        detail: describeFreeze(entry),
        ...readPerfSnapshot(),
      });
    }
  }).observe({ buffered: true, type });
}

export function installPerfMonitor(options?: {
  getQueryCount?: () => number;
}): void {
  getQueryCount = options?.getQueryCount ?? null;
  const rememberInput = (event: Event) => {
    lastInputAt = event.timeStamp;
  };
  window.addEventListener("click", rememberInput, {
    capture: true,
    passive: true,
  });
  window.addEventListener("keydown", rememberInput, {
    capture: true,
    passive: true,
  });
  watchFreezes();
  getRoomDesktopInfo()?.onTopRightWindowDrag?.((position) => {
    recordPerf({ metric: "top_right_window_drag", ms: 0, detail: position });
  });
  window.setInterval(flushPerf, FLUSH_INTERVAL_MS);
  window.setInterval(recordHealth, HEALTH_INTERVAL_MS);
  window.addEventListener("pagehide", flushPerf);
}

export function watchPanelOpen(
  threadId: string,
  stillClosed: () => string | null,
): void {
  window.setTimeout(() => {
    const detail = stillClosed();
    if (detail === null) return;
    recordPerf({
      metric: "panel_toggle_noop",
      ms: PANEL_OPEN_CHECK_MS,
      threadId,
      detail: detail.slice(0, 300),
    });
  }, PANEL_OPEN_CHECK_MS);
}

export function useThreadOpenTiming(
  threadId: string,
  ready: boolean,
  active = true,
): void {
  const pending = useRef<PendingThreadOpen | null>(null);
  const wasActiveRef = useRef(false);
  useLayoutEffect(() => {
    if (!active) {
      wasActiveRef.current = false;
      return;
    }
    const becameActive = !wasActiveRef.current;
    wasActiveRef.current = true;
    if (becameActive || pending.current?.threadId !== threadId) {
      pending.current = startThreadOpen(threadId);
    }
    return () => {
      wasActiveRef.current = false;
    };
  }, [active, threadId]);
  useEffect(() => {
    const open = pending.current;
    if (
      !active ||
      !ready ||
      open === null ||
      open.threadId !== threadId ||
      open.reported
    ) {
      return;
    }
    open.reported = true;
    const fromThreadId =
      lastOpenedThreadId !== null && lastOpenedThreadId !== threadId
        ? lastOpenedThreadId
        : undefined;
    lastOpenedThreadId = threadId;
    afterNextPaint(() => {
      recordPerf({
        metric: open.metric,
        ms: performance.now() - open.startedAt,
        threadId,
        ...(fromThreadId ? { fromThreadId } : {}),
        ...readPerfSnapshot(),
      });
      if (open.metric === "app_ready") flushPerf();
    });
  }, [active, ready, threadId]);
}

export function useNewThreadOpenTiming(active: boolean): void {
  const wasWarmRef = useRef(!active);
  const pending = useRef<{ startedAt: number; detail: "warm" | "cold" } | null>(
    null,
  );
  useLayoutEffect(() => {
    if (!active) return;
    const startedAt = consumeNewThreadNavigationStart();
    if (startedAt !== null) {
      pending.current = {
        startedAt,
        detail: wasWarmRef.current ? "warm" : "cold",
      };
    }
    return () => {
      wasWarmRef.current = true;
    };
  }, [active]);
  useEffect(() => {
    const open = pending.current;
    if (!active || open === null) return;
    pending.current = null;
    afterNextPaint(() => {
      recordPerf({
        metric: "new_thread_open",
        ms: performance.now() - open.startedAt,
        detail: open.detail,
      });
    });
  }, [active]);
}
