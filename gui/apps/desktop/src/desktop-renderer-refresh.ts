import type { BrowserWindow, ProcessMetric } from "electron";

const RAM_MB = 1400;
const RAM_SAMPLES = 3;
const FREEZE_COUNT = 3;
// Freezes arm only when sustained: 3 bad health reports (60 s each) within 5 minutes, not one burst (#4567).
const FREEZE_BAD_REPORTS = 3;
const FREEZE_WINDOW_MS = 5 * 60_000;
// Reports closer than this are one health window (a late timer catching up), so they count once.
const FREEZE_REPORT_GAP_MS = 30_000;
const HEALTH_COOLDOWN_MS = 30 * 60_000;
const BLUR_IDLE_MS = 30_000;
const SYSTEM_IDLE_S = 120;
const CHECK_TIMEOUT_MS = 1_000;

type Reason = "ram" | "freezes";

interface TrackedWindow {
  window: BrowserWindow;
  loaded: boolean;
  loadedAt: number;
  armed: Reason | null;
  highRamSamples: number;
  badFreezeAt: number[];
  lastRamMb: number;
  blurredAt: number | null;
  generation: number;
  pending: { resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> } | null;
}

export interface RendererAutoRefreshController {
  watch(window: BrowserWindow): void;
  onMetrics(metrics: readonly ProcessMetric[]): void;
  reportFreezes(webContentsId: number, freezeCount: number): void;
  onPowerEvent(kind: "lock-screen" | "resume"): void;
  handleCheckResponse(webContentsId: number, allowed: boolean): void;
}

export function createRendererAutoRefresh(args: {
  beforeReload(window: BrowserWindow): void;
  isQuitting(): boolean;
  log(message: string): void;
  platform?: NodeJS.Platform;
  sendCheck(window: BrowserWindow): void;
  systemIdleSeconds(): number;
}): RendererAutoRefreshController {
  const platform = args.platform ?? process.platform;
  const windows = new Map<number, TrackedWindow>();

  const settle = (entry: TrackedWindow, ok: boolean) => {
    const p = entry.pending;
    if (!p) return;
    entry.pending = null;
    clearTimeout(p.timer);
    p.resolve(ok);
  };

  const canReload = (entry: TrackedWindow, forceAway: boolean): boolean => {
    const { window } = entry;
    if (
      args.isQuitting() ||
      !entry.loaded ||
      !entry.armed ||
      window.isDestroyed() ||
      window.webContents.isLoading() ||
      window.webContents.isDevToolsOpened()
    ) {
      return false;
    }
    if (forceAway) return true;
    const blurred = !window.isFocused() && entry.blurredAt !== null && Date.now() - entry.blurredAt >= BLUR_IDLE_MS;
    return blurred || args.systemIdleSeconds() >= SYSTEM_IDLE_S;
  };

  const arm = (entry: TrackedWindow, reason: Reason, minAgeMs: number, now: number) => {
    if (entry.loaded && (!entry.armed || reason === "freezes") && now - entry.loadedAt >= minAgeMs) {
      entry.armed = reason;
    }
  };

  const attemptReload = (entry: TrackedWindow, forceAway: boolean) => {
    if (entry.pending || !canReload(entry, forceAway)) return;
    const gen = entry.generation;
    const ok = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => settle(entry, false), CHECK_TIMEOUT_MS);
      timer.unref?.();
      entry.pending = { resolve, timer };
      try {
        args.sendCheck(entry.window);
      } catch {
        settle(entry, false);
      }
    });
    void ok.then((allowed) => {
      if (!allowed || entry.generation !== gen || !canReload(entry, forceAway)) return;
      const reason = entry.armed;
      const uptimeMin = Math.round((Date.now() - entry.loadedAt) / 60_000);
      entry.loaded = false;
      entry.armed = null;
      entry.highRamSamples = 0;
      args.log(
        `[desktop-refresh] reloading window id=${entry.window.id} reason=${reason} uptimeMin=${uptimeMin} ramMb=${Math.round(entry.lastRamMb)}`,
      );
      args.beforeReload(entry.window);
      entry.window.webContents.reload();
    });
  };

  return {
    watch(window) {
      const id = window.webContents.id;
      const now = Date.now();
      const entry: TrackedWindow = {
        window,
        loaded: false,
        loadedAt: now,
        armed: null,
        highRamSamples: 0,
        badFreezeAt: [],
        lastRamMb: 0,
        blurredAt: window.isFocused() ? null : now,
        generation: 0,
        pending: null,
      };
      windows.set(id, entry);

      const away = () => { entry.blurredAt ??= Date.now(); };
      window.on("blur", away);
      window.on("hide", away);
      window.on("minimize", away);
      window.on("focus", () => {
        entry.blurredAt = null;
        entry.generation += 1;
      });
      window.on("closed", () => {
        entry.generation += 1;
        settle(entry, false);
        windows.delete(id);
      });
      window.webContents.on("did-finish-load", () => {
        entry.loaded = true;
        entry.loadedAt = Date.now();
        entry.armed = null;
        entry.highRamSamples = 0;
        entry.badFreezeAt = [];
      });
      window.webContents.on("did-navigate", () => {
        entry.loaded = false;
        entry.armed = null;
        entry.highRamSamples = 0;
        entry.badFreezeAt = [];
        entry.generation += 1;
      });
    },

    onMetrics(metrics) {
      const now = Date.now();
      const mbByPid = new Map<number, number>();
      for (const m of metrics) {
        if (m.type === "Tab") {
          // Prefer privateBytes when Electron exposes it (Windows); workingSetSize includes shared/reclaimable pages.
          mbByPid.set(m.pid, (m.memory.privateBytes ?? m.memory.workingSetSize) / 1024);
        }
      }
      for (const entry of windows.values()) {
        if (!entry.loaded || entry.window.isDestroyed()) continue;
        const ramMb = mbByPid.get(entry.window.webContents.getOSProcessId());
        if (ramMb !== undefined) {
          entry.lastRamMb = ramMb;
          // On macOS, workingSetSize counts MADV_FREE reclaimable + shared pages, and same-process reload
          // does not shrink OS working set (it fragments VM and causes reload freezes). Keep RAM reloads
          // on Windows/Linux where memory pressure leads to OOM crashes; macOS still recovers via freezes.
          if (platform !== "darwin") {
            entry.highRamSamples = ramMb > RAM_MB ? entry.highRamSamples + 1 : 0;
            if (ramMb <= RAM_MB && entry.armed === "ram") entry.armed = null;
          }
        }
        if (entry.highRamSamples >= RAM_SAMPLES) arm(entry, "ram", HEALTH_COOLDOWN_MS, now);
        attemptReload(entry, false);
      }
    },

    reportFreezes(webContentsId, freezeCount) {
      const entry = windows.get(webContentsId);
      if (!entry?.loaded) return;
      if (freezeCount >= FREEZE_COUNT) {
        const now = Date.now();
        const recent = entry.badFreezeAt.filter(
          (at) => now - at < FREEZE_WINDOW_MS,
        );
        if (now - (recent.at(-1) ?? -Infinity) >= FREEZE_REPORT_GAP_MS)
          recent.push(now);
        entry.badFreezeAt = recent;
        if (recent.length >= FREEZE_BAD_REPORTS)
          arm(entry, "freezes", HEALTH_COOLDOWN_MS, now);
      }
      attemptReload(entry, false);
    },

    onPowerEvent(kind) {
      for (const entry of windows.values()) {
        if (!entry.loaded || entry.window.isDestroyed()) continue;
        if (kind === "lock-screen" || !entry.window.isFocused() || !entry.window.isVisible()) {
          attemptReload(entry, true);
        }
      }
    },

    handleCheckResponse(webContentsId, allowed) {
      const entry = windows.get(webContentsId);
      if (entry) settle(entry, allowed);
    },
  };
}
