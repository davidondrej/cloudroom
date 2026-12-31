interface DesktopReloadShortcutInput {
  alt: boolean;
  control: boolean;
  isAutoRepeat: boolean;
  isComposing: boolean;
  key: string;
  meta: boolean;
  shift: boolean;
  type: string;
}

type DesktopReloadShortcut = "reload" | "force-reload";

export function resolveDesktopReloadShortcut(
  input: DesktopReloadShortcutInput,
): DesktopReloadShortcut | null {
  if (
    input.type !== "keyDown" ||
    input.isAutoRepeat ||
    input.isComposing ||
    input.alt ||
    input.control ||
    !input.meta ||
    input.key.toLowerCase() !== "r"
  ) {
    return null;
  }
  return input.shift ? "force-reload" : "reload";
}

// Reasons a reload can't fix, or that aren't a failure.
const NO_RELOAD_REASONS = new Set([
  "clean-exit",
  "launch-failed",
  "integrity-failure",
]);
const RETRY_AFTER_MS = 60_000;
const ERR_ABORTED = -3;
const ERR_BLOCKED_BY_CLIENT = -20;
const LOCAL_LOAD_RETRY_DELAYS_MS = [600, 1_500, 3_000] as const;
const LOCAL_MOUNT_POLL_INTERVAL_MS = 500;
const LOCAL_MOUNT_TIMEOUT_MS = 10_000;

// Checks whether the local page rendered real UI instead of staying blank.
// App pages always include #root; stub smoke pages lack #root and put content in body.
const LOCAL_MOUNT_STATE_SCRIPT = `(() => {
  const root = document.getElementById("root");
  if (root !== null) {
    const mounted = root.childElementCount > 0 || (root.textContent ?? "").trim().length > 0;
    if (!mounted) return "blank";
    return root.querySelector('[data-app-error-boundary="true"]') !== null ? "error-boundary" : "ready";
  }
  const body = document.body;
  return body !== null && (body.childElementCount > 0 || (body.textContent ?? "").trim().length > 0)
    ? "ready"
    : "blank";
})()`;

interface ReloadableWindow {
  isDestroyed(): boolean;
  webContents: {
    on(event: "did-finish-load", listener: () => void): unknown;
    on(event: "did-navigate", listener: () => void): unknown;
    on(
      event: "render-process-gone",
      listener: (event: unknown, details: { reason: string }) => void,
    ): unknown;
    isLoading(): boolean;
    reload(): void;
  };
}

export interface LocalLoadGuardWindow {
  readonly id: number;
  isDestroyed(): boolean;
  loadURL(url: string): Promise<void>;
  on(event: "closed", listener: () => void): unknown;
  webContents: {
    executeJavaScript(code: string): Promise<unknown>;
    getURL(): string;
    isLoading(): boolean;
    on(
      event: "did-start-navigation",
      listener: (details: {
        isMainFrame: boolean;
        isSameDocument: boolean;
        url: string;
      }) => void,
    ): unknown;
    on(
      event: "did-fail-load",
      listener: (
        event: unknown,
        errorCode: number,
        errorDescription: string,
        validatedURL: string,
        isMainFrame: boolean,
      ) => void,
    ): unknown;
    on(event: "did-finish-load", listener: () => void): unknown;
    on(
      event: "render-process-gone",
      listener: (event: unknown, details: { reason: string }) => void,
    ): unknown;
  };
}

export interface LocalLoadGuardHandle {
  isRecovering(): boolean;
  reset(): void;
}

/**
 * Guards one app window against blank local pages from failed loads, failed
 * reloads, startup renderer crashes, or a page whose bundle never mounts into
 * `#root`. Retries with backoff while the local backend is up, then shows a
 * retryable error screen in that window alone.
 */
export function guardLocalWindowLoad(
  window: LocalLoadGuardWindow,
  options: {
    beforeReload: () => void;
    checkBlank?: boolean;
    isBackendReady: () => boolean;
    isLocalUrl: (url: string) => boolean;
    isQuitting: () => boolean;
    log: (message: string) => void;
    mountPollIntervalMs?: number;
    mountTimeoutMs?: number;
    now?: () => number;
    retryDelaysMs?: readonly number[];
    showError: (args: { details: string; retryUrl: string }) => Promise<void>;
  },
): LocalLoadGuardHandle {
  const { webContents } = window;
  const checkBlank = options.checkBlank ?? true;
  const retryDelaysMs = options.retryDelaysMs ?? LOCAL_LOAD_RETRY_DELAYS_MS;
  const mountPollIntervalMs =
    options.mountPollIntervalMs ?? LOCAL_MOUNT_POLL_INTERVAL_MS;
  const mountTimeoutMs = options.mountTimeoutMs ?? LOCAL_MOUNT_TIMEOUT_MS;
  const now = options.now ?? Date.now;

  let generation = 0;
  let attempts = 0;
  let loaded = false;
  let recovering = false;
  let pendingLocalUrl: string | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let mountTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (mountTimer !== null) {
      clearTimeout(mountTimer);
      mountTimer = null;
    }
  };

  const reset = () => {
    generation += 1;
    attempts = 0;
    recovering = false;
    clearTimers();
  };

  const scheduleRecovery = (targetUrl: string, reason: string) => {
    if (
      options.isQuitting() ||
      window.isDestroyed() ||
      !options.isLocalUrl(targetUrl)
    ) {
      return;
    }
    if (!options.isBackendReady()) {
      clearTimers();
      recovering = false;
      return;
    }
    clearTimers();
    const delayMs = retryDelaysMs[attempts];
    if (delayMs !== undefined) {
      attempts += 1;
      recovering = true;
      const gen = ++generation;
      options.log(
        `[desktop] local window load failed (id=${window.id}, attempt ${attempts}/${retryDelaysMs.length}, retrying in ${delayMs}ms): ${reason}`,
      );
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (
          gen !== generation ||
          options.isQuitting() ||
          window.isDestroyed() ||
          !options.isBackendReady() ||
          !options.isLocalUrl(targetUrl)
        ) {
          recovering = false;
          return;
        }
        options.beforeReload();
        void window.loadURL(targetUrl).catch(() => undefined);
      }, delayMs);
      retryTimer.unref?.();
      return;
    }

    attempts = 0;
    recovering = false;
    generation += 1;
    options.log(
      `[desktop] local window failed to load after ${retryDelaysMs.length} retries (id=${window.id}): ${reason}`,
    );
    void options
      .showError({
        details: `Cloudroom could not load its interface (${reason}). Click Try again to reload.`,
        retryUrl: targetUrl,
      })
      .catch(() => undefined);
  };

  const watchMount = (gen: number, url: string) => {
    let quietSince: number | null = null;
    const poll = () => {
      mountTimer = setTimeout(() => {
        mountTimer = null;
        void (async () => {
          if (
            gen !== generation ||
            options.isQuitting() ||
            window.isDestroyed()
          ) {
            return;
          }
          const currentUrl = webContents.getURL();
          if (!options.isLocalUrl(currentUrl)) return;
          if (webContents.isLoading()) {
            quietSince = null;
            poll();
            return;
          }
          let state: unknown = "blank";
          try {
            state = await webContents.executeJavaScript(
              LOCAL_MOUNT_STATE_SCRIPT,
            );
          } catch {
            state = "blank";
          }
          if (
            gen !== generation ||
            options.isQuitting() ||
            window.isDestroyed()
          ) {
            return;
          }
          if (state === "ready") {
            attempts = 0;
            recovering = false;
            options.log(`[desktop] local window ready (id=${window.id})`);
            return;
          }
          if (state === "error-boundary") {
            attempts = 0;
            recovering = false;
            options.log(
              `[desktop] local window rendered error boundary (id=${window.id})`,
            );
            return;
          }
          const currentTime = now();
          quietSince ??= currentTime;
          if (currentTime - quietSince >= mountTimeoutMs) {
            scheduleRecovery(
              currentUrl || url,
              "the interface stayed blank after loading",
            );
            return;
          }
          poll();
        })();
      }, mountPollIntervalMs);
      mountTimer.unref?.();
    };
    poll();
  };

  window.on("closed", () => {
    generation += 1;
    recovering = false;
    pendingLocalUrl = null;
    clearTimers();
  });

  webContents.on("did-start-navigation", (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    clearTimers();
    generation += 1;
    loaded = false;
    if (options.isLocalUrl(details.url)) {
      pendingLocalUrl = details.url;
    } else {
      pendingLocalUrl = null;
      if (!recovering) attempts = 0;
    }
  });

  webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (
        !isMainFrame ||
        errorCode === ERR_ABORTED ||
        errorCode === ERR_BLOCKED_BY_CLIENT
      ) {
        return;
      }
      const targetUrl = options.isLocalUrl(validatedURL)
        ? validatedURL
        : pendingLocalUrl;
      if (targetUrl === null || !options.isLocalUrl(targetUrl)) return;
      loaded = false;
      scheduleRecovery(
        targetUrl,
        `${errorDescription || "load failed"} (${errorCode})`,
      );
    },
  );

  webContents.on("render-process-gone", (_event, { reason }) => {
    if (
      loaded ||
      NO_RELOAD_REASONS.has(reason) ||
      pendingLocalUrl === null ||
      !options.isLocalUrl(pendingLocalUrl)
    ) {
      return;
    }
    scheduleRecovery(pendingLocalUrl, `renderer ${reason} during startup`);
  });

  webContents.on("did-finish-load", () => {
    loaded = true;
    clearTimers();
    const url = webContents.getURL();
    if (!options.isLocalUrl(url)) {
      pendingLocalUrl = null;
      recovering = false;
      attempts = 0;
      return;
    }
    pendingLocalUrl = url;
    if (!checkBlank) {
      attempts = 0;
      recovering = false;
      return;
    }
    watchMount(generation, url);
  });

  return {
    isRecovering: () => recovering,
    reset,
  };
}

/**
 * A window whose page process died stays blank and ignores every click while
 * the agents keep working (#3109). Reload a page that had loaded, but not again
 * within a minute of the last recovery, so a page that keeps dying stays down.
 * A pending navigation (startup, a server switch) owns the window: reload() would cancel it.
 */
export function reloadWhenRendererGone(
  window: ReloadableWindow,
  {
    isQuitting,
    beforeReload,
    now = Date.now,
  }: {
    isQuitting: () => boolean;
    beforeReload: () => void;
    now?: () => number;
  },
): void {
  const { webContents } = window;
  let loaded = false;
  let reloadedAt = Number.NEGATIVE_INFINITY;
  webContents.on("did-finish-load", () => {
    loaded = true;
  });
  // A new page is not loaded until it finishes, even after it commits. A blocked or
  // cancelled navigation never commits, so the old page stays loaded.
  webContents.on("did-navigate", () => {
    loaded = false;
  });
  webContents.on("render-process-gone", (_event, { reason }) => {
    const eligible = loaded && now() - reloadedAt >= RETRY_AFTER_MS;
    loaded = false;
    if (
      !eligible ||
      NO_RELOAD_REASONS.has(reason) ||
      isQuitting() ||
      window.isDestroyed() ||
      webContents.isLoading()
    )
      return;
    reloadedAt = now();
    beforeReload();
    webContents.reload();
  });
}
