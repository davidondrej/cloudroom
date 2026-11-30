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
