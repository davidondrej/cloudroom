import { describe, expect, it, vi } from "vitest";
import { createRendererAutoRefresh } from "../src/desktop-renderer-refresh.js";
import {
  guardLocalWindowLoad,
  reloadWhenRendererGone,
  resolveDesktopReloadShortcut,
} from "../src/desktop-reload-shortcut.js";

function input(
  overrides: Partial<Parameters<typeof resolveDesktopReloadShortcut>[0]> = {},
): Parameters<typeof resolveDesktopReloadShortcut>[0] {
  return {
    alt: false,
    control: false,
    isAutoRepeat: false,
    isComposing: false,
    key: "r",
    meta: true,
    shift: false,
    type: "keyDown",
    ...overrides,
  };
}

describe("resolveDesktopReloadShortcut", () => {
  it("maps Cmd+R and Cmd+Shift+R to reload actions", () => {
    expect(resolveDesktopReloadShortcut(input())).toBe("reload");
    expect(resolveDesktopReloadShortcut(input({ shift: true }))).toBe(
      "force-reload",
    );
  });

  it("ignores unrelated, repeated, and composing input", () => {
    expect(resolveDesktopReloadShortcut(input({ key: "x" }))).toBeNull();
    expect(resolveDesktopReloadShortcut(input({ meta: false }))).toBeNull();
    expect(resolveDesktopReloadShortcut(input({ alt: true }))).toBeNull();
    expect(
      resolveDesktopReloadShortcut(input({ isAutoRepeat: true })),
    ).toBeNull();
    expect(
      resolveDesktopReloadShortcut(input({ isComposing: true })),
    ).toBeNull();
    expect(resolveDesktopReloadShortcut(input({ type: "keyUp" }))).toBeNull();
  });
});

describe("reloadWhenRendererGone", () => {
  it("reloads a loaded page at most once a minute, never over a pending load", () => {
    const on: Record<string, (...args: never[]) => void> = {};
    const reload = vi.fn();
    let now = 0;
    let loading = false;
    reloadWhenRendererGone(
      {
        isDestroyed: () => false,
        webContents: {
          on: (name: string, listener: (...args: never[]) => void) =>
            (on[name] = listener),
          isLoading: () => loading,
          reload,
        },
      },
      { isQuitting: () => false, beforeReload: () => {}, now: () => now },
    );
    const load = () => on["did-finish-load"]!();
    const gone = (reason: string) =>
      (on["render-process-gone"] as (e: null, d: { reason: string }) => void)(
        null,
        { reason },
      );
    gone("crashed"); // never loaded
    load();
    on["did-navigate"]!();
    gone("oom"); // the next page hasn't finished loading
    load();
    gone("clean-exit");
    load();
    loading = true;
    gone("oom"); // a navigation is pending
    expect(reload).not.toHaveBeenCalled();
    loading = false;
    load();
    now = 30_000;
    gone("oom"); // the first crash reloads right away
    expect(reload).toHaveBeenCalledTimes(1);
    load();
    now = 80_000;
    gone("killed"); // within a minute of that recovery
    expect(reload).toHaveBeenCalledTimes(1);
    load();
    now = 100_000;
    gone("crashed");
    expect(reload).toHaveBeenCalledTimes(2);
  });
});

describe("createRendererAutoRefresh", () => {
  it("cancels a RAM reload after recovery but keeps a reload for sustained freezes", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const on: Record<string, () => void> = {};
      const reload = vi.fn();
      const refresh = createRendererAutoRefresh({
        platform: "win32",
        beforeReload: () => {},
        isQuitting: () => false,
        log: () => {},
        sendCheck: () => refresh.handleCheckResponse(7, true),
        systemIdleSeconds: () => 0,
      });
      refresh.watch({
        isDestroyed: () => false,
        isFocused: () => true,
        on: () => {},
        webContents: {
          id: 7,
          on: (name: string, fn: () => void) => (on[name] = fn),
          getOSProcessId: () => 42,
          isLoading: () => false,
          isDevToolsOpened: () => false,
          reload,
        },
      } as never);
      on["did-finish-load"]!();
      vi.setSystemTime(30 * 60_000);
      const sample = (mb: number) =>
        refresh.onMetrics([{ type: "Tab", pid: 42, memory: { privateBytes: mb * 1024 } } as never]);
      [1500, 1500, 1500, 1121].forEach(sample);
      refresh.onPowerEvent("lock-screen");
      await Promise.resolve();
      expect(reload).not.toHaveBeenCalled();

      [1500, 1500, 1500].forEach(sample);
      for (const minute of [31, 32, 33]) {
        vi.setSystemTime(minute * 60_000);
        refresh.reportFreezes(7, 3);
      }
      sample(1400);
      refresh.onPowerEvent("lock-screen");
      await Promise.resolve();
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reloads for freezes only after 3 bad minutes within 5 minutes", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const on: Record<string, () => void> = {};
      const reload = vi.fn();
      const webContents = {
        id: 7,
        on: (name: string, fn: () => void) => (on[name] = fn),
        isLoading: () => false,
        isDevToolsOpened: () => false,
        reload,
      };
      const window = {
        id: 1,
        isDestroyed: () => false,
        isFocused: () => false,
        on: () => {},
        webContents,
      };
      const refresh = createRendererAutoRefresh({
        beforeReload: () => {},
        isQuitting: () => false,
        log: () => {},
        sendCheck: () => refresh.handleCheckResponse(7, true),
        systemIdleSeconds: () => 600, // away, so an armed window reloads on the report itself
      });
      refresh.watch(window as never);
      on["did-finish-load"]!();
      const report = async (atMs: number, freezes: number) => {
        vi.setSystemTime(atMs);
        refresh.reportFreezes(7, freezes);
        await Promise.resolve();
      };
      const min = 60_000;
      await report(31 * min, 5);
      await report(31 * min + 10_000, 5); // the same health window catching up counts once
      await report(32 * min, 4);
      await report(37 * min, 6); // minutes 31 and 32 are now stale
      await report(38 * min, 2); // under 3 freezes is a healthy minute
      await report(39 * min, 3);
      expect(reload).not.toHaveBeenCalled();
      await report(40 * min, 3);
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("guardLocalWindowLoad", () => {
  function createHarness(options?: {
    backendReady?: () => boolean;
    checkBlank?: boolean;
    mountState?: () => string;
  }) {
    const wcOn: Record<string, (...args: never[]) => void> = {};
    const winOn: Record<string, () => void> = {};
    let currentUrl = "";
    let loading = false;
    const loadURL = vi.fn(async (url: string) => {
      currentUrl = url;
    });
    const showError = vi.fn(async () => {});
    const beforeReload = vi.fn();
    const logs: string[] = [];
    const guard = guardLocalWindowLoad(
      {
        id: 1,
        isDestroyed: () => false,
        loadURL,
        on: (name, fn) => {
          winOn[name] = fn;
        },
        webContents: {
          executeJavaScript: vi.fn(async () => options?.mountState?.() ?? "ready"),
          getURL: () => currentUrl,
          isLoading: () => loading,
          on: (name: string, fn: (...args: never[]) => void) => {
            wcOn[name] = fn;
          },
        },
      },
      {
        beforeReload,
        checkBlank: options?.checkBlank ?? true,
        isBackendReady: options?.backendReady ?? (() => true),
        isLocalUrl: (url) => url.startsWith("http://127.0.0.1:39886"),
        isQuitting: () => false,
        log: (msg) => logs.push(msg),
        mountPollIntervalMs: 500,
        mountTimeoutMs: 2_000,
        retryDelaysMs: [600, 1_500, 3_000],
        showError,
      },
    );
    return {
      beforeReload,
      guard,
      loadURL,
      logs,
      setLoading: (value: boolean) => {
        loading = value;
      },
      setUrl: (url: string) => {
        currentUrl = url;
      },
      showError,
      startNav: (url: string, isMainFrame = true, isSameDocument = false) => {
        if (isMainFrame) currentUrl = url;
        (
          wcOn["did-start-navigation"] as (details: {
            isMainFrame: boolean;
            isSameDocument: boolean;
            url: string;
          }) => void
        )({ isMainFrame, isSameDocument, url });
      },
      failLoad: (
        errorCode: number,
        errorDescription: string,
        validatedURL: string,
        isMainFrame = true,
      ) =>
        (
          wcOn["did-fail-load"] as (
            e: null,
            code: number,
            desc: string,
            url: string,
            main: boolean,
          ) => void
        )(null, errorCode, errorDescription, validatedURL, isMainFrame),
      finishLoad: () => wcOn["did-finish-load"]!(),
      rendererGone: (reason: string) =>
        (wcOn["render-process-gone"] as (e: null, d: { reason: string }) => void)(
          null,
          { reason },
        ),
    };
  }

  it("retries local did-fail-load with backoff and shows a per-window error after retries fail", async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const url = "http://127.0.0.1:39886/projects/p1";

      // Ignored errors: subframe, ERR_ABORTED (-3), ERR_BLOCKED_BY_CLIENT (-20), remote URL.
      h.failLoad(-101, "ERR_CONNECTION_RESET", url, false);
      h.failLoad(-3, "ERR_ABORTED", url, true);
      h.failLoad(-20, "ERR_BLOCKED_BY_CLIENT", url, true);
      h.failLoad(-102, "ERR_CONNECTION_REFUSED", "https://mac.cloudroom.run/", true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.loadURL).not.toHaveBeenCalled();
      expect(h.showError).not.toHaveBeenCalled();

      // Three backed-off retries, then per-window error screen.
      h.startNav(url);
      h.failLoad(-101, "ERR_CONNECTION_RESET", url, true);
      expect(h.guard.isRecovering()).toBe(true);
      await vi.advanceTimersByTimeAsync(599);
      expect(h.loadURL).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(h.loadURL).toHaveBeenCalledTimes(1);
      expect(h.beforeReload).toHaveBeenCalledTimes(1);

      h.failLoad(-101, "ERR_CONNECTION_RESET", url, true);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(h.loadURL).toHaveBeenCalledTimes(2);

      h.failLoad(-101, "ERR_CONNECTION_RESET", url, true);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(h.loadURL).toHaveBeenCalledTimes(3);

      h.failLoad(-101, "ERR_CONNECTION_RESET", url, true);
      expect(h.showError).toHaveBeenCalledTimes(1);
      expect(h.showError).toHaveBeenCalledWith(
        expect.objectContaining({ retryUrl: url }),
      );
      expect(h.guard.isRecovering()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-arms after reload, reloads a blank root once quiet, and pauses while loading or backend is down", async () => {
    vi.useFakeTimers();
    try {
      let state = "ready";
      let backendReady = true;
      const h = createHarness({
        backendReady: () => backendReady,
        mountState: () => state,
      });
      const url = "http://127.0.0.1:39886/";

      // Initial healthy load logs ready.
      h.startNav(url);
      h.finishLoad();
      await vi.advanceTimersByTimeAsync(500);
      expect(h.logs.some((line) => line.includes("local window ready"))).toBe(true);
      expect(h.loadURL).not.toHaveBeenCalled();

      // Same-document route change does not re-trigger mount polling.
      h.startNav(`${url}threads/t1`, true, true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.loadURL).not.toHaveBeenCalled();

      // Renderer-initiated reload lands blank (v229 scenario): stays paused while loading, then retries after timeout.
      state = "blank";
      h.startNav(url);
      h.setLoading(true);
      h.finishLoad();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.loadURL).not.toHaveBeenCalled();

      h.setLoading(false);
      await vi.advanceTimersByTimeAsync(2_500);
      // After 2s quiet + 600ms backoff, retries.
      await vi.advanceTimersByTimeAsync(600);
      expect(h.loadURL).toHaveBeenCalledTimes(1);

      // Error boundary stops recovery instead of looping over the recovery UI.
      state = "error-boundary";
      h.startNav(url);
      h.finishLoad();
      await vi.advanceTimersByTimeAsync(500);
      expect(
        h.logs.some((line) => line.includes("rendered error boundary")),
      ).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.loadURL).toHaveBeenCalledTimes(1);

      // Startup crash before did-finish-load triggers recovery when backend is up, pauses when backend is down.
      h.startNav(url);
      backendReady = false;
      h.rendererGone("crashed");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.loadURL).toHaveBeenCalledTimes(1);

      backendReady = true;
      h.startNav(url);
      h.rendererGone("crashed");
      await vi.advanceTimersByTimeAsync(600);
      expect(h.loadURL).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
