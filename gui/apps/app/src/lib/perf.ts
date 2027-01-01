import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import { getRoomDesktopInfo } from "./room-desktop";

type PerfMetric =
  | "app_ready"
  | "thread_open"
  | "new_thread_open"
  | "ui_freeze"
  | "ui_health"
  | "ui_crash"
  | "sidebar_reveal"
  | "sidebar_window_churn"
  | "sidebar_scroll_jank"
  | "panel_toggle_noop"
  | "top_right_window_drag"
  | "thread_scroll_jump"
  | "thread_scroll_event";

export type UiFreezeCause =
  | "thread_open"
  | "timeline"
  | "sidebar"
  | "composer"
  | "ws"
  | "panel"
  | "plugin"
  | "terminal"
  | "diff"
  | "settings"
  | "compose"
  | "query"
  | "react"
  | "timer"
  | "input"
  | "layout"
  | "other";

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
  forcedStyleMs?: number;
  jankMs?: number;
  pluginCss?: number;
  hidden?: boolean;
  scriptMs?: number;
  layoutMs?: number;
  jumpPx?: number;
  cause?: UiFreezeCause;
  sends?: number;
  failedSends?: number;
  keys?: number;
  slowKeys?: number;
}

interface PendingThreadOpen {
  metric: PerfMetric;
  reported: boolean;
  startedAt: number;
  threadId: string;
  warm: boolean;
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
const SIDEBAR_REVEAL_SLOW_MS = 50;
const SIDEBAR_SCROLL_JANK_FRAME_MS = 50;
const SIDEBAR_SCROLL_SETTLE_MS = 250;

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
let activeThreadOpenStartedAt: number | null = null;
let lastEditorCreate: { at: number; ms: number } | null = null;
let healthWsMsgs = 0;
let healthFreezeCount = 0;
let healthFreezeMsSum = 0;
let healthMaxFreezeMs = 0;
let healthJankMs = 0;
let chatHealth = { sends: 0, failedSends: 0, keys: 0, slowKeys: 0 };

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

export function recordEditorCreate(startedAt: number): void {
  const endedAt = performance.now();
  lastEditorCreate = { at: endedAt, ms: endedAt - startedAt };
  recordSlowWork("prompt_editor", startedAt);
}

// Intentional render-to-commit timing for freeze attribution.
const nowMs = () => performance.now();

export function useSlowRenderSpan(name: string): void {
  "use no memo"; // The compiler would keep the first draw's start time forever.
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
  const jankMs = Math.round(healthJankMs);
  healthWsMsgs = 0;
  healthFreezeCount = 0;
  healthFreezeMsSum = 0;
  healthMaxFreezeMs = 0;
  healthJankMs = 0;
  if (
    typeof document !== "undefined" &&
    document.visibilityState !== "visible" &&
    freezeCount === 0
  ) {
    return;
  }
  if (freezeCount > 0) {
    getRoomDesktopInfo()?.reportRendererFreezes?.(freezeCount);
  }
  const pluginCss =
    typeof document !== "undefined"
      ? document.head.querySelectorAll("link[data-room-plugin-css]").length
      : undefined;
  recordPerf({
    metric: "ui_health",
    ms: freezeMsSum,
    freezeCount,
    maxFreezeMs,
    jankMs,
    ...(pluginCss !== undefined ? { pluginCss } : {}),
    ...chatHealth,
    ...readPerfSnapshot({ includeDom: true, wsMsgs }),
  });
  chatHealth = { sends: 0, failedSends: 0, keys: 0, slowKeys: 0 };
}

/** The SDK's fetch. It also counts the messages sent, and those the server didn't take. */
export const countedFetch: typeof fetch = async (input, init) => {
  const request = fetchWithAppSurface(input, init);
  if (init?.method === "POST" && /\/threads\/[^/]+\/(send|queued-messages)$/.test(String(input))) {
    chatHealth.sends += 1;
    if (!(await request.catch(() => null))?.ok) chatHealth.failedSends += 1;
  }
  return request;
};

/** The whole screen crashed. The text stays in this computer's log: only the count is shared. */
export function recordCrash(error: unknown): void {
  const text = error instanceof Error ? error.stack : String(error);
  recordPerf({ metric: "ui_crash", ms: 0, detail: text?.slice(0, DETAIL_MAX_LEN) });
}

const isTextBox = (target: unknown) => target instanceof Element && target.closest("[role='textbox']") !== null;

// Keys that take 100 ms or more to show, as the browser measures it. Older Safari doesn't.
function watchSlowKeys(): void {
  if (!PerformanceObserver.supportedEntryTypes.includes("event")) return;
  new PerformanceObserver((list) => {
    for (const { name, target } of list.getEntries() as PerformanceEventTiming[]) {
      if (name === "keydown" && isTextBox(target)) chatHealth.slowKeys += 1;
    }
  }).observe({ type: "event", durationThreshold: 100 } as PerformanceObserverInit);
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

function startThreadOpen(threadId: string, warm: boolean): PendingThreadOpen {
  const now = performance.now();
  const isFirstOpen = !hasOpenedThread;
  hasOpenedThread = true;
  const navigationStart = savedNavigationStart(threadId, now);
  if (navigationStart !== null) {
    threadNavigation = null;
    activeThreadOpenStartedAt = navigationStart;
    return {
      metric: "thread_open",
      reported: false,
      startedAt: navigationStart,
      threadId,
      warm,
    };
  }
  if (lastInputAt !== null && now - lastInputAt <= INPUT_TO_OPEN_WINDOW_MS) {
    activeThreadOpenStartedAt = lastInputAt;
    return {
      metric: "thread_open",
      reported: false,
      startedAt: lastInputAt,
      threadId,
      warm,
    };
  }
  if (isFirstOpen && lastInputAt === null) {
    activeThreadOpenStartedAt = 0;
    return { metric: "app_ready", reported: false, startedAt: 0, threadId, warm };
  }
  activeThreadOpenStartedAt = now;
  return { metric: "thread_open", reported: false, startedAt: now, threadId, warm };
}

function afterNextPaint(callback: () => void): void {
  requestAnimationFrame(() => setTimeout(callback, 0));
}

// Long animation frame entries (Chromium 123+). Not in TypeScript's DOM lib yet.
interface FrameScript {
  duration: number;
  forcedStyleAndLayoutDuration?: number;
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

function overlappingSpans(startTime: number, endTime: number): SlowSpan[] {
  return slowSpans
    .filter((s) => s.endedAt >= startTime - 5 && s.startedAt <= endTime + 5)
    .sort((a, b) => b.ms - a.ms);
}

function spansDuring(spans: readonly SlowSpan[]): string | null {
  const hits = spans
    .slice(0, 3)
    .map((s) => `${s.name} ${Math.round(s.ms)}ms`);
  return hits.length > 0 ? `spans: ${hits.join(", ")}` : null;
}

function causeFromScript(
  script: Pick<FrameScript, "invoker" | "sourceURL">,
): UiFreezeCause | null {
  const url = script.sourceURL.toLowerCase();
  if (url) {
    if (url.includes("/plugins/") || /\/plugin[^/]*\.js/.test(url)) return "plugin";
    if (/ghostty|xterm|terminal/.test(url)) return "terminal";
    if (/pierre|diff|shiki|code-theme/.test(url)) return "diff";
    if (/settings|toolsview|skillsview/.test(url)) return "settings";
    if (/rootcompose/.test(url)) return "compose";
    if (/sidebar/.test(url)) return "sidebar";
    if (/splitthread|threaddetail|timeline|markdown/.test(url)) return "timeline";
  }
  const invoker = script.invoker.toLowerCase();
  if (invoker.includes("websocket")) return "ws";
  if (/fetch|xmlhttprequest|promise/.test(invoker)) return "query";
  if (invoker.includes("messageport")) return "react";
  if (/timer|timeout|interval|framerequestcallback/.test(invoker)) return "timer";
  if (/click|key|input|pointer|wheel|scroll|paste|mouse|focus|blur|change|submit/.test(invoker)) {
    return "input";
  }
  return null;
}

export function classifyFreezeCause(
  spans: readonly { name: string }[],
  openActive: boolean,
  wsMsgs: number,
  context?: {
    scripts?: readonly Pick<FrameScript, "duration" | "invoker" | "sourceURL">[];
    layoutMs?: number;
    scriptMs?: number;
  },
): UiFreezeCause {
  if (openActive) return "thread_open";
  const top = spans[0]?.name;
  if (
    top === "timeline_rows" ||
    top === "markdown" ||
    top === "thread_detail" ||
    top === "split_area"
  ) {
    return "timeline";
  }
  if (top === "sidebar") return "sidebar";
  if (
    top === "prompt_editor" ||
    top === "composer_sync" ||
    top === "composer_focus"
  ) {
    return "composer";
  }
  if (top === "terminal") return "terminal";
  if (top === "plugin" || top?.startsWith("ws:plugin:")) return "plugin";
  if (top === "diff") return "diff";
  if (top === "settings") return "settings";
  if (top === "compose") return "compose";
  if (top?.startsWith("ws:")) return "ws";
  if (top === "right_panel") return "panel";
  if (context?.scripts && context.scripts.length > 0) {
    const heaviest = [...context.scripts]
      .filter((s) => s.duration > 0)
      .sort((a, b) => b.duration - a.duration);
    for (const script of heaviest) {
      const match = causeFromScript(script);
      if (match !== null) return match;
    }
  }
  if (wsMsgs >= 30) return "ws";
  if (
    (context?.layoutMs ?? 0) >= UI_FREEZE_THRESHOLD_MS &&
    (context?.layoutMs ?? 0) >= (context?.scriptMs ?? 0)
  ) {
    return "layout";
  }
  return "other";
}

function scriptDurationMsOf(entry: PerformanceEntry): number | undefined {
  if (!("scripts" in entry)) return undefined;
  let total = 0;
  for (const s of (entry as LongFrame).scripts) {
    if (typeof s.duration === "number" && Number.isFinite(s.duration)) {
      total += s.duration;
    }
  }
  return Math.max(0, Math.min(3_600_000, Math.round(total)));
}

function layoutDurationMsOf(entry: PerformanceEntry): number | undefined {
  if (!("scripts" in entry)) return undefined;
  const frame = entry as LongFrame;
  if (frame.styleAndLayoutStart <= 0) return 0;
  return Math.max(
    0,
    Math.min(
      3_600_000,
      Math.round(frame.startTime + frame.duration - frame.styleAndLayoutStart),
    ),
  );
}

// Names what froze the UI, e.g. "MessagePort.onmessage Bp@Split-x.js:180895 240ms | layout 30ms | /projects/:id".
function describeFreeze(
  entry: PerformanceEntry,
  overlapping: readonly SlowSpan[],
  layoutMs: number | undefined,
): string {
  const route = location.pathname.replace(/\/[a-z]+_[\w-]+/g, "/:id");
  const spans = spansDuring(overlapping);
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
  return [
    ...scripts,
    ...(spans ? [spans] : []),
    `style+layout ${layoutMs ?? 0}ms`,
    route,
  ]
    .join(" | ")
    .slice(0, DETAIL_MAX_LEN);
}

function forcedStyleMsOf(entry: PerformanceEntry): number | undefined {
  if (!("scripts" in entry)) return undefined;
  let total = 0;
  for (const s of (entry as LongFrame).scripts) {
    if (typeof s.forcedStyleAndLayoutDuration === "number") {
      total += s.forcedStyleAndLayoutDuration;
    }
  }
  return Math.max(0, Math.min(3_600_000, Math.round(total)));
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
      const scriptMs = scriptDurationMsOf(entry);
      const layoutMs = layoutDurationMsOf(entry);
      // Occluded or screen-locked windows stall rAF without blocking JS or layout; skip non-blocking compositor waits.
      if (
        scriptMs !== undefined &&
        layoutMs !== undefined &&
        entry.duration >= UI_FREEZE_THRESHOLD_MS &&
        scriptMs + layoutMs < UI_FREEZE_THRESHOLD_MS
      ) {
        continue;
      }
      healthJankMs += entry.duration;
      if (entry.duration < UI_FREEZE_THRESHOLD_MS) continue;
      healthFreezeCount += 1;
      healthFreezeMsSum += entry.duration;
      if (entry.duration > healthMaxFreezeMs) {
        healthMaxFreezeMs = entry.duration;
      }
      const snapshot = readPerfSnapshot();
      const overlapping = overlappingSpans(
        entry.startTime,
        entry.startTime + entry.duration,
      );
      const hidden =
        typeof document !== "undefined" &&
        document.visibilityState !== "visible";
      const forcedStyleMs = forcedStyleMsOf(entry);
      const openActive =
        activeThreadOpenStartedAt !== null &&
        entry.startTime - activeThreadOpenStartedAt <= NAVIGATION_TO_OPEN_MAX_MS;
      const cause = classifyFreezeCause(
        overlapping,
        openActive,
        snapshot.wsMsgs ?? 0,
        {
          scripts: "scripts" in entry ? (entry as LongFrame).scripts : undefined,
          layoutMs,
          scriptMs,
        },
      );
      recordPerf({
        metric: "ui_freeze",
        ms: entry.duration,
        detail: describeFreeze(entry, overlapping, layoutMs),
        hidden,
        cause,
        ...(scriptMs !== undefined ? { scriptMs } : {}),
        ...(layoutMs !== undefined ? { layoutMs } : {}),
        ...(forcedStyleMs !== undefined ? { forcedStyleMs } : {}),
        ...snapshot,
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
    if (event.type === "keydown" && isTextBox(event.target)) chatHealth.keys += 1;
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
  watchSlowKeys();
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
  const warmThreadIdRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!active) {
      wasActiveRef.current = false;
      return;
    }
    const becameActive = !wasActiveRef.current;
    wasActiveRef.current = true;
    if (becameActive || pending.current?.threadId !== threadId) {
      pending.current = startThreadOpen(
        threadId,
        warmThreadIdRef.current === threadId,
      );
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
    warmThreadIdRef.current = threadId;
    const fromThreadId =
      lastOpenedThreadId !== null && lastOpenedThreadId !== threadId
        ? lastOpenedThreadId
        : undefined;
    lastOpenedThreadId = threadId;
    afterNextPaint(() => {
      if (activeThreadOpenStartedAt === open.startedAt) {
        activeThreadOpenStartedAt = null;
      }
      const editorMs =
        lastEditorCreate !== null && lastEditorCreate.at >= open.startedAt
          ? Math.round(lastEditorCreate.ms)
          : null;
      const mode = open.warm ? "warm" : "cold";
      recordPerf({
        metric: open.metric,
        ms: performance.now() - open.startedAt,
        threadId,
        ...(fromThreadId ? { fromThreadId } : {}),
        detail: editorMs !== null ? `${mode} editor=${editorMs}ms` : mode,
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

export function recordSidebarReveal(args: {
  threadId: string;
  ms: number;
  hitPlaceholder: boolean;
  blankNeighbors: number;
  frames: number;
}): void {
  if (
    !args.hitPlaceholder &&
    args.blankNeighbors === 0 &&
    args.ms < SIDEBAR_REVEAL_SLOW_MS
  ) {
    return;
  }
  recordPerf({
    metric: "sidebar_reveal",
    ms: args.ms,
    threadId: args.threadId,
    detail: `placeholder=${args.hitPlaceholder ? 1 : 0} blank=${args.blankNeighbors} frames=${args.frames}`,
  });
}

export function recordSidebarWindowChurn(args: {
  ms: number;
  mounted: number;
  unmounted: number;
  realized: number;
  total: number;
}): void {
  if (args.ms < SLOW_SPAN_MS || args.ms > 60_000) return;
  recordPerf({
    metric: "sidebar_window_churn",
    ms: args.ms,
    detail: `mounted=${args.mounted} unmounted=${args.unmounted} realized=${args.realized}/${args.total}`,
  });
}

export function countVisibleSidebarBlanks(scroller: HTMLElement): number {
  const placeholders = scroller.querySelectorAll<HTMLElement>(
    "[data-sidebar-windowed-nav]",
  );
  if (placeholders.length === 0) return 0;
  const viewport = scroller.getBoundingClientRect();
  if (viewport.height <= 0) return 0;
  let blanks = 0;
  for (const el of placeholders) {
    const rect = el.getBoundingClientRect();
    if (rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom) {
      blanks += 1;
    }
  }
  return blanks;
}

export function useSidebarScrollJankMonitor(
  sidebarRef: RefObject<HTMLElement | null>,
  disabled: boolean,
): void {
  useEffect(() => {
    const root = sidebarRef.current;
    if (!root || disabled) return;
    let rafId: number | null = null;
    let settleTimer: number | null = null;
    let activeScroller: HTMLElement | null = null;
    let startScrollTop = 0;
    let lastFrameAt = 0;
    let maxFrameMs = 0;
    let frames = 0;
    let dropped = 0;

    const finishGesture = () => {
      settleTimer = null;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      const scroller = activeScroller;
      activeScroller = null;
      if (
        !scroller ||
        maxFrameMs <= SIDEBAR_SCROLL_JANK_FRAME_MS ||
        maxFrameMs > 60_000
      ) {
        return;
      }
      const distPx = Math.round(Math.abs(scroller.scrollTop - startScrollTop));
      const blanks = countVisibleSidebarBlanks(scroller);
      recordPerf({
        metric: "sidebar_scroll_jank",
        ms: maxFrameMs,
        detail: `frames=${frames} dropped=${dropped} distPx=${distPx} blanks=${blanks}`,
      });
    };

    const tick = (now: number) => {
      if (!document.hidden && lastFrameAt > 0) {
        const delta = now - lastFrameAt;
        if (delta > 0) {
          frames += 1;
          if (delta > maxFrameMs) maxFrameMs = delta;
          if (delta > SIDEBAR_SCROLL_JANK_FRAME_MS) dropped += 1;
        }
      }
      lastFrameAt = document.hidden ? 0 : now;
      if (settleTimer !== null) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        rafId = null;
      }
    };

    const onScroll = (event: Event) => {
      const target = event.target;
      if (
        !(target instanceof HTMLElement) ||
        target.dataset.sidebar !== "content"
      ) {
        return;
      }
      if (settleTimer === null) {
        activeScroller = target;
        startScrollTop = target.scrollTop;
        lastFrameAt = performance.now();
        maxFrameMs = 0;
        frames = 0;
        dropped = 0;
        rafId = window.requestAnimationFrame(tick);
      } else {
        window.clearTimeout(settleTimer);
      }
      settleTimer = window.setTimeout(finishGesture, SIDEBAR_SCROLL_SETTLE_MS);
    };

    root.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      root.removeEventListener("scroll", onScroll, { capture: true });
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [disabled, sidebarRef]);
}

interface ScrollWriteCrumb {
  at: number;
  source: string;
  to: number;
}

const MAX_SCROLL_WRITE_CRUMBS = 4;
const SCROLL_WRITE_BREADCRUMB_MAX_AGE_MS = 1_500;
const scrollWritesByElement = new WeakMap<Element, ScrollWriteCrumb[]>();

export function noteScrollWrite(
  element: Element | null | undefined,
  source: string,
  to: number,
): void {
  if (!element) return;
  const list = scrollWritesByElement.get(element) ?? [];
  if (list.length >= MAX_SCROLL_WRITE_CRUMBS) list.shift();
  list.push({ at: performance.now(), source, to: Math.round(to) });
  scrollWritesByElement.set(element, list);
}

export function hasRecentVirtualizerScrollWrite(
  element: Element | null | undefined,
  maxAgeMs = 100,
): boolean {
  const list = element ? scrollWritesByElement.get(element) : undefined;
  const last = list?.[list.length - 1];
  return (
    last !== undefined &&
    performance.now() - last.at <= maxAgeMs &&
    (last.source.startsWith("virt:resize") ||
      last.source.startsWith("virt:iosFlush"))
  );
}

export function formatRecentScrollWrites(
  element: Element | null | undefined,
  now = performance.now(),
): string {
  const list = element ? scrollWritesByElement.get(element) : undefined;
  if (!list || list.length === 0) return "none";
  const recent = list.filter(
    (entry) => now - entry.at <= SCROLL_WRITE_BREADCRUMB_MAX_AGE_MS,
  );
  if (recent.length === 0) return "none";
  return recent
    .map(
      (entry) =>
        `${entry.source}->${entry.to}@-${Math.round(now - entry.at)}ms`,
    )
    .join(",");
}

export function recordThreadScrollJump(args: {
  threadId?: string;
  detail: string;
  jumpPx?: number;
}): void {
  recordPerf({
    metric: "thread_scroll_jump",
    ms: 0,
    ...(args.threadId ? { threadId: args.threadId.slice(0, 64) } : {}),
    ...(args.jumpPx !== undefined ? { jumpPx: Math.round(args.jumpPx) } : {}),
    detail: args.detail.slice(0, DETAIL_MAX_LEN),
  });
}

export function recordThreadScrollEvent(args: {
  threadId?: string;
  detail: string;
}): void {
  recordPerf({
    metric: "thread_scroll_event",
    ms: 0,
    ...(args.threadId ? { threadId: args.threadId.slice(0, 64) } : {}),
    detail: args.detail.slice(0, DETAIL_MAX_LEN),
  });
}
