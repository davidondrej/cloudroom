import type { BrowserWindowConstructorOptions } from "electron";
import {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  PRIMARY_WINDOW_STATE_KEY,
  type DisplayWorkArea,
  type PersistedWindowState,
  type PersistedWindowStateEntry,
  type WindowBounds,
  type WindowStateKey,
} from "./types.js";
import {
  getDisplayWorkAreas,
  readPersistedWindowStateEntries,
  restoreBrowserWindowState,
  restoreWindowState,
  snapshotBrowserWindowState,
  writePersistedWindowStateEntries,
  type StatefulBrowserWindow,
} from "./window-state.js";
import type { DesktopContextMenuWebContents } from "./desktop-context-menu.js";

type DesktopWindowIcon = BrowserWindowConstructorOptions["icon"];

const MACOS_TRAFFIC_LIGHT_DIAGONAL_INSET = 18;
const MACOS_TRAFFIC_LIGHT_POSITION = {
  x: MACOS_TRAFFIC_LIGHT_DIAGONAL_INSET,
  y: MACOS_TRAFFIC_LIGHT_DIAGONAL_INSET,
};
const WINDOW_STATE_PERSIST_DEBOUNCE_MS = 400;

interface DesktopWindowOpenDetails {
  url: string;
}

interface DesktopWindowOpenHandlerResult {
  action: "deny";
}

export type DesktopWindowOpenHandler = (
  details: DesktopWindowOpenDetails,
) => DesktopWindowOpenHandlerResult;

export interface DesktopWindowOpenDevToolsOptions {
  mode: "detach";
}

export interface DesktopWindowWebContents extends DesktopContextMenuWebContents {
  id: number;
  getURL(): string;
  on(
    eventName: "context-menu",
    listener: Parameters<DesktopContextMenuWebContents["on"]>[1],
  ): void;
  on(
    eventName: "did-navigate",
    listener: (event: unknown, url: string) => void,
  ): void;
  on(
    eventName: "did-navigate-in-page",
    listener: (event: unknown, url: string, isMainFrame: boolean) => void,
  ): void;
  openDevTools(options: DesktopWindowOpenDevToolsOptions): void;
  setWindowOpenHandler(handler: DesktopWindowOpenHandler): void;
  setZoomFactor(factor: number): void;
}

export interface DesktopBrowserWindow extends StatefulBrowserWindow {
  readonly id: number;
  focus(): void;
  isMinimized(): boolean;
  loadURL(url: string): Promise<void>;
  maximize(): void;
  minimize(): void;
  on(
    eventName:
      | "close"
      | "closed"
      | "enter-full-screen"
      | "leave-full-screen"
      | "maximize"
      | "move"
      | "resize"
      | "unmaximize",
    listener: () => void,
  ): void;
  once(eventName: "ready-to-show" | "restore", listener: () => void): void;
  restore(): void;
  setFullScreen(isFullScreen: boolean): void;
  show(): void;
  showInactive(): void;
  webContents: DesktopWindowWebContents;
}

export interface DesktopBrowserWindowCreator {
  create(options: BrowserWindowConstructorOptions): DesktopBrowserWindow;
}

interface OpenExternalUrlArgs {
  url: string;
}

interface CreateDesktopWindowFactoryArgs {
  backgroundColor?: () => string;
  browserWindowCreator: DesktopBrowserWindowCreator;
  createWindowStateKey(): WindowStateKey;
  displayWorkAreas: DisplayWorkArea[] | null;
  hideWindows?: boolean;
  /** The windows restored at start wait in the taskbar: an idle update must not open them over a film or a game. */
  startMinimized?: boolean;
  icon: DesktopWindowIcon;
  isLinuxTransparent: boolean;
  isMac: boolean;
  isWindows?: boolean;
  isLinuxFrameless: boolean;
  isQuitting(): boolean;
  openExternalUrl(args: OpenExternalUrlArgs): void;
  // Called once per window right after creation and before its first load, so identity and IPC
  // guards are in place before the renderer can send anything.
  registerWindow?(browserWindow: DesktopBrowserWindow): void;
  preloadPath: string;
  userDataPath: string;
}

interface CreateDesktopWindowArgs {
  initialRoute?: string;
  initialUrl: string | null;
  persistedState?: PersistedWindowState | null;
  stateKey: WindowStateKey | null;
}

interface RestoreDesktopWindowsArgs {
  initialUrl: string | null;
}

interface LoadDesktopWindowsUrlArgs {
  url: string;
}

export interface DesktopWindowFactory {
  createWindow(args: CreateDesktopWindowArgs): Promise<DesktopBrowserWindow>;
  focusFirstWindow(): boolean;
  hasOpenWindows(): boolean;
  loadUrl(args: LoadDesktopWindowsUrlArgs): Promise<void>;
  openDevTools(): void;
  persistOpenWindows(): Promise<void>;
  restoreSavedWindows(
    args: RestoreDesktopWindowsArgs,
  ): Promise<DesktopBrowserWindow[]>;
}

interface ResolveWindowStateKeyArgs {
  activeWindows: ReadonlyMap<WindowStateKey, unknown>;
  createWindowStateKey(): WindowStateKey;
  pendingStateKeys: Set<WindowStateKey>;
  requestedStateKey: WindowStateKey | null;
}

interface ActiveWindowRecord {
  browserWindow: DesktopBrowserWindow;
  lastRoute: string | null;
  pendingRoute: string | null;
}

interface LoadUrlIntoWindowArgs {
  browserWindow: DesktopBrowserWindow;
  url: string;
}

interface CreateWindowOptionsArgs {
  backgroundColor?: string;
  bounds: WindowBounds;
  icon: DesktopWindowIcon;
  isLinuxTransparent: boolean;
  isMac: boolean;
  isWindows: boolean;
  isLinuxFrameless: boolean;
  preloadPath: string;
}

function resolveWindowStateKey(
  args: ResolveWindowStateKeyArgs,
): WindowStateKey {
  if (
    args.requestedStateKey !== null &&
    !args.activeWindows.has(args.requestedStateKey) &&
    !args.pendingStateKeys.has(args.requestedStateKey)
  ) {
    return args.requestedStateKey;
  }
  if (
    !args.activeWindows.has(PRIMARY_WINDOW_STATE_KEY) &&
    !args.pendingStateKeys.has(PRIMARY_WINDOW_STATE_KEY)
  ) {
    return PRIMARY_WINDOW_STATE_KEY;
  }

  let stateKey = args.createWindowStateKey();
  while (
    args.activeWindows.has(stateKey) ||
    args.pendingStateKeys.has(stateKey)
  ) {
    stateKey = args.createWindowStateKey();
  }
  return stateKey;
}

function createWindowOptions(
  args: CreateWindowOptionsArgs,
): BrowserWindowConstructorOptions {
  return {
    ...(args.isLinuxFrameless ? { frame: false } : {}),
    ...(args.isLinuxTransparent
      ? { backgroundColor: "#00000000", transparent: true }
      : args.backgroundColor !== undefined
        ? { backgroundColor: args.backgroundColor }
        : {}),
    ...(args.isMac
      ? {
          frame: false,
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: MACOS_TRAFFIC_LIGHT_POSITION,
        }
      : {}),
    ...(args.isWindows ? { autoHideMenuBar: true } : {}),
    height: args.bounds.height,
    icon: args.icon,
    minHeight: MIN_WINDOW_HEIGHT,
    minWidth: MIN_WINDOW_WIDTH,
    show: false,
    title: "Cloudroom",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: args.preloadPath,
      sandbox: true,
      spellcheck: true,
    },
    width: args.bounds.width,
    x: args.bounds.x,
    y: args.bounds.y,
  };
}

// App page path (e.g. "/threads/thr_abc") to reopen after a restart.
// Loading and error views are data: URLs, so they have no route.
export function routeFromUrl(url: string): string | null {
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    return null;
  }
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

export function applyRoute(url: string, route: string): string {
  const parsed = new URL(url);
  const target = new URL(route, parsed);
  parsed.pathname = target.pathname;
  if (target.search !== "") {
    parsed.search = target.search;
  }
  parsed.hash = target.hash;
  return parsed.toString();
}

async function loadUrlIntoWindow(args: LoadUrlIntoWindowArgs): Promise<void> {
  try {
    await args.browserWindow.loadURL(args.url);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // ERR_BLOCKED_BY_CLIENT: the app's server proof check refused the page and shows its own error (main.ts).
    if (message.includes("ERR_ABORTED") || message.includes("ERR_BLOCKED_BY_CLIENT")) {
      return;
    }
    throw error;
  }
}

export function createDesktopWindowFactory(
  args: CreateDesktopWindowFactoryArgs,
): DesktopWindowFactory {
  const activeWindows = new Map<WindowStateKey, ActiveWindowRecord>();
  const pendingStateKeys = new Set<WindowStateKey>();
  let restoreState: "idle" | "restoring" | "aborted" = "idle";
  let stateWriteChain: Promise<void> = Promise.resolve();
  let quitPersistPromise: Promise<void> | null = null;
  let writeGeneration = 0;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;

  function enqueueStateWrite(task: () => Promise<void>): Promise<void> {
    const next = stateWriteChain.catch(() => undefined).then(task);
    stateWriteChain = next.catch(() => undefined);
    return next;
  }

  function clearPersistTimer(): void {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
  }

  function snapshotWindow(
    stateKey: WindowStateKey,
    record: ActiveWindowRecord,
    persistedKey: WindowStateKey = stateKey,
  ): PersistedWindowStateEntry | null {
    if (record.browserWindow.isDestroyed()) {
      return null;
    }
    const liveRoute = routeFromUrl(record.browserWindow.webContents.getURL());
    if (liveRoute !== null) {
      record.lastRoute = liveRoute;
    }
    return snapshotBrowserWindowState({
      browserWindow: record.browserWindow,
      route: liveRoute ?? record.pendingRoute ?? record.lastRoute,
      stateKey: persistedKey,
    });
  }

  function snapshotActiveWindows(): PersistedWindowStateEntry[] {
    const entries: PersistedWindowStateEntry[] = [];
    for (const [stateKey, record] of activeWindows.entries()) {
      const entry = snapshotWindow(stateKey, record);
      if (entry !== null) {
        entries.push(entry);
      }
    }
    return entries;
  }

  function persistEntries(entries: PersistedWindowStateEntry[]): Promise<void> {
    if (entries.length === 0) {
      return stateWriteChain;
    }
    const generation = ++writeGeneration;
    return enqueueStateWrite(async () => {
      if (generation !== writeGeneration) {
        return;
      }
      await writePersistedWindowStateEntries({
        entries,
        userDataPath: args.userDataPath,
      });
    });
  }

  function schedulePersist(): void {
    if (restoreState !== "idle" || args.isQuitting() || activeWindows.size === 0) {
      return;
    }
    clearPersistTimer();
    persistTimer = setTimeout(() => {
      persistTimer = null;
      if (restoreState !== "idle" || args.isQuitting() || activeWindows.size === 0) {
        return;
      }
      void persistEntries(snapshotActiveWindows()).catch(() => undefined);
    }, WINDOW_STATE_PERSIST_DEBOUNCE_MS);
    persistTimer.unref?.();
  }

  // The first app page load after a restart reopens the saved route.
  function urlForWindow(record: ActiveWindowRecord, url: string): string {
    const baseRoute = routeFromUrl(url);
    if (baseRoute === null) {
      return url;
    }
    if (record.pendingRoute !== null) {
      const targetUrl = applyRoute(url, record.pendingRoute);
      record.lastRoute = routeFromUrl(targetUrl) ?? record.pendingRoute;
      record.pendingRoute = null;
      return targetUrl;
    }
    record.lastRoute = baseRoute;
    return url;
  }

  async function createWindow(
    createArgs: CreateDesktopWindowArgs,
  ): Promise<DesktopBrowserWindow> {
    const stateKey = resolveWindowStateKey({
      activeWindows,
      createWindowStateKey: args.createWindowStateKey,
      pendingStateKeys,
      requestedStateKey: createArgs.stateKey,
    });
    pendingStateKeys.add(stateKey);

    try {
      let restoredState: PersistedWindowState;
      if (createArgs.persistedState !== undefined) {
        restoredState = restoreWindowState({
          displayWorkAreas: args.displayWorkAreas ?? getDisplayWorkAreas(),
          persistedState: createArgs.persistedState,
        });
      } else {
        await stateWriteChain;
        restoredState = await restoreBrowserWindowState({
          displayWorkAreas: args.displayWorkAreas,
          stateKey,
          userDataPath: args.userDataPath,
        });
      }
      const browserWindow = args.browserWindowCreator.create(
        createWindowOptions({
          backgroundColor: args.backgroundColor?.(),
          bounds: restoredState.bounds,
          icon: args.icon,
          isLinuxTransparent: args.isLinuxTransparent,
          isMac: args.isMac,
          isWindows: args.isWindows === true,
          isLinuxFrameless: args.isLinuxFrameless,
          preloadPath: args.preloadPath,
        }),
      );

      const record: ActiveWindowRecord = {
        browserWindow,
        lastRoute: createArgs.initialRoute ?? null,
        pendingRoute: createArgs.initialRoute ?? null,
      };
      activeWindows.set(stateKey, record);
      args.registerWindow?.(browserWindow);

      const minimized = args.startMinimized === true && restoreState === "restoring";
      // maximize() and setFullScreen() also show a hidden window.
      if (restoredState.isMaximized && !args.hideWindows) {
        if (minimized) browserWindow.once("restore", () => browserWindow.maximize());
        else browserWindow.maximize();
      }
      if (restoredState.isFullScreen && !args.hideWindows && !minimized) {
        browserWindow.setFullScreen(true);
      }

      browserWindow.once("ready-to-show", () => {
        if (args.hideWindows) return;
        if (minimized) {
          // minimize() alone still takes the focus from whatever is on screen.
          browserWindow.showInactive();
          browserWindow.minimize();
        } else browserWindow.show();
      });
      const scheduleIfNormal = () => {
        if (!browserWindow.isMinimized()) {
          schedulePersist();
        }
      };
      const recordNavigation = (url: string) => {
        const route = routeFromUrl(url);
        if (route === null || route === record.lastRoute) {
          return;
        }
        record.lastRoute = route;
        schedulePersist();
      };
      browserWindow.on("move", scheduleIfNormal);
      browserWindow.on("resize", scheduleIfNormal);
      browserWindow.on("maximize", schedulePersist);
      browserWindow.on("unmaximize", schedulePersist);
      browserWindow.on("enter-full-screen", schedulePersist);
      browserWindow.on("leave-full-screen", schedulePersist);
      browserWindow.webContents.on("did-navigate", (_event, url) => {
        recordNavigation(url);
      });
      browserWindow.webContents.on(
        "did-navigate-in-page",
        (_event, url, isMainFrame) => {
          if (isMainFrame) {
            recordNavigation(url);
          }
        },
      );
      browserWindow.on("close", () => {
        if (args.isQuitting() || restoreState !== "idle") {
          return;
        }
        // Snapshot the last open window before destruction: on Linux closing it triggers
        // app.quit() after `closed` (when activeWindows is empty), and on macOS reopening
        // from the Dock should reuse its geometry. Windows mostly just hides it.
        if (
          activeWindows.size === 1 &&
          activeWindows.get(stateKey) === record
        ) {
          clearPersistTimer();
          const entry = snapshotWindow(
            stateKey,
            record,
            PRIMARY_WINDOW_STATE_KEY,
          );
          if (entry !== null) {
            void persistEntries([entry]).catch(() => undefined);
          }
        }
      });
      browserWindow.on("closed", () => {
        activeWindows.delete(stateKey);
        if (activeWindows.size === 0) {
          clearPersistTimer();
          return;
        }
        if (!args.isQuitting() && restoreState === "idle") {
          clearPersistTimer();
          void persistEntries(snapshotActiveWindows()).catch(() => undefined);
        }
      });
      browserWindow.webContents.setWindowOpenHandler((details) => {
        args.openExternalUrl({ url: details.url });
        return { action: "deny" };
      });

      if (createArgs.initialUrl !== null) {
        await loadUrlIntoWindow({
          browserWindow,
          url: urlForWindow(record, createArgs.initialUrl),
        });
      }

      if (
        restoreState === "idle" &&
        !args.isQuitting() &&
        activeWindows.has(stateKey)
      ) {
        await persistEntries(snapshotActiveWindows()).catch(() => undefined);
      }

      return browserWindow;
    } finally {
      pendingStateKeys.delete(stateKey);
    }
  }

  async function restoreSavedWindows(
    restoreArgs: RestoreDesktopWindowsArgs,
  ): Promise<DesktopBrowserWindow[]> {
    restoreState = "restoring";
    let completed = false;
    try {
      await stateWriteChain;
      const entries = await readPersistedWindowStateEntries({
        userDataPath: args.userDataPath,
      });
      if (args.isQuitting()) {
        return [];
      }
      if (entries.length === 0) {
        const window = await createWindow({
          initialUrl: restoreArgs.initialUrl,
          persistedState: null,
          stateKey: PRIMARY_WINDOW_STATE_KEY,
        });
        completed = !args.isQuitting();
        return [window];
      }

      const restoredWindows: DesktopBrowserWindow[] = [];
      for (const entry of entries) {
        if (args.isQuitting()) {
          return restoredWindows;
        }
        restoredWindows.push(
          await createWindow({
            ...(entry.route === undefined ? {} : { initialRoute: entry.route }),
            initialUrl: restoreArgs.initialUrl,
            persistedState: {
              bounds: entry.bounds,
              isFullScreen: entry.isFullScreen,
              isMaximized: entry.isMaximized,
            },
            stateKey: entry.stateKey,
          }),
        );
      }
      completed = !args.isQuitting();
      return restoredWindows;
    } finally {
      restoreState = completed ? "idle" : "aborted";
    }
  }

  async function loadUrl(args: LoadDesktopWindowsUrlArgs): Promise<void> {
    const loadPromises: Promise<void>[] = [];
    for (const record of activeWindows.values()) {
      loadPromises.push(
        loadUrlIntoWindow({
          browserWindow: record.browserWindow,
          url: urlForWindow(record, args.url),
        }),
      );
    }
    await Promise.all(loadPromises);
  }

  function focusFirstWindow(): boolean {
    for (const { browserWindow } of activeWindows.values()) {
      if (browserWindow.isMinimized()) {
        browserWindow.restore();
      }
      if (!args.hideWindows) {
        browserWindow.show();
      }
      browserWindow.focus();
      return true;
    }
    return false;
  }

  function openDevTools(): void {
    for (const { browserWindow } of activeWindows.values()) {
      browserWindow.webContents.openDevTools({ mode: "detach" });
    }
  }

  async function persistOpenWindows(): Promise<void> {
    clearPersistTimer();
    const persistNow = () =>
      restoreState !== "idle" || activeWindows.size === 0
        ? stateWriteChain
        : persistEntries(snapshotActiveWindows());
    if (args.isQuitting()) {
      quitPersistPromise ??= persistNow();
      return quitPersistPromise;
    }
    await persistNow();
  }

  return {
    createWindow,
    focusFirstWindow,
    hasOpenWindows() {
      return (
        activeWindows.size > 0 ||
        pendingStateKeys.size > 0 ||
        restoreState === "restoring"
      );
    },
    loadUrl,
    openDevTools,
    persistOpenWindows,
    restoreSavedWindows,
  };
}
