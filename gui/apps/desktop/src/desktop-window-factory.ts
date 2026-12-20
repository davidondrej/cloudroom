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
  once(eventName: "ready-to-show", listener: () => void): void;
  restore(): void;
  setFullScreen(isFullScreen: boolean): void;
  show(): void;
  webContents: DesktopWindowWebContents;
}

export interface DesktopBrowserWindowCreator {
  create(options: BrowserWindowConstructorOptions): DesktopBrowserWindow;
}

interface OpenExternalUrlArgs {
  url: string;
}

interface CreateDesktopWindowFactoryArgs {
  browserWindowCreator: DesktopBrowserWindowCreator;
  createWindowStateKey(): WindowStateKey;
  displayWorkAreas: DisplayWorkArea[] | null;
  hideWindows?: boolean;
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
  activeWindows: Map<WindowStateKey, DesktopBrowserWindow>;
  createWindowStateKey(): WindowStateKey;
  pendingStateKeys: Set<WindowStateKey>;
  requestedStateKey: WindowStateKey | null;
}

interface LoadUrlIntoWindowArgs {
  browserWindow: DesktopBrowserWindow;
  url: string;
}

interface CreateWindowOptionsArgs {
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
  args.browserWindow.webContents.setZoomFactor(1);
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
  const activeWindows = new Map<WindowStateKey, DesktopBrowserWindow>();
  const pendingStateKeys = new Set<WindowStateKey>();
  const pendingRoutes = new Map<WindowStateKey, string>();
  let restoringSavedWindows = false;
  let stateWriteChain: Promise<void> = Promise.resolve();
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
    browserWindow: DesktopBrowserWindow,
    persistedKey: WindowStateKey = stateKey,
  ): PersistedWindowStateEntry | null {
    if (browserWindow.isDestroyed()) {
      return null;
    }
    const route =
      routeFromUrl(browserWindow.webContents.getURL()) ??
      pendingRoutes.get(stateKey) ??
      null;
    return snapshotBrowserWindowState({
      browserWindow,
      route,
      stateKey: persistedKey,
    });
  }

  function snapshotActiveWindows(): PersistedWindowStateEntry[] {
    const entries: PersistedWindowStateEntry[] = [];
    for (const [stateKey, browserWindow] of activeWindows.entries()) {
      const entry = snapshotWindow(stateKey, browserWindow);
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
    if (restoringSavedWindows || args.isQuitting() || activeWindows.size === 0) {
      return;
    }
    clearPersistTimer();
    persistTimer = setTimeout(() => {
      persistTimer = null;
      if (restoringSavedWindows || args.isQuitting() || activeWindows.size === 0) {
        return;
      }
      void persistEntries(snapshotActiveWindows()).catch(() => undefined);
    }, WINDOW_STATE_PERSIST_DEBOUNCE_MS);
    persistTimer.unref?.();
  }

  // The first app page load after a restart reopens the saved route.
  function urlForWindow(stateKey: WindowStateKey, url: string): string {
    const route = pendingRoutes.get(stateKey);
    if (route === undefined || routeFromUrl(url) === null) {
      return url;
    }
    pendingRoutes.delete(stateKey);
    return applyRoute(url, route);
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
          bounds: restoredState.bounds,
          icon: args.icon,
          isLinuxTransparent: args.isLinuxTransparent,
          isMac: args.isMac,
          isWindows: args.isWindows === true,
          isLinuxFrameless: args.isLinuxFrameless,
          preloadPath: args.preloadPath,
        }),
      );

      activeWindows.set(stateKey, browserWindow);
      args.registerWindow?.(browserWindow);

      // On macOS, maximize() and setFullScreen() also show a hidden window.
      if (restoredState.isMaximized && !args.hideWindows) {
        browserWindow.maximize();
      }
      if (restoredState.isFullScreen && !args.hideWindows) {
        browserWindow.setFullScreen(true);
      }

      browserWindow.once("ready-to-show", () => {
        if (!args.hideWindows) {
          browserWindow.show();
        }
      });
      const scheduleIfNormal = () => {
        if (!browserWindow.isMinimized()) {
          schedulePersist();
        }
      };
      browserWindow.on("move", scheduleIfNormal);
      browserWindow.on("resize", scheduleIfNormal);
      browserWindow.on("maximize", schedulePersist);
      browserWindow.on("unmaximize", schedulePersist);
      browserWindow.on("enter-full-screen", schedulePersist);
      browserWindow.on("leave-full-screen", schedulePersist);
      browserWindow.on("close", () => {
        if (args.isQuitting() || restoringSavedWindows) {
          return;
        }
        // Snapshot the last open window before destruction: on Linux/Windows closing it
        // triggers app.quit() after `closed` (when activeWindows is empty), and on macOS
        // reopening from the Dock should reuse its geometry.
        if (
          activeWindows.size === 1 &&
          activeWindows.get(stateKey) === browserWindow
        ) {
          clearPersistTimer();
          const entry = snapshotWindow(
            stateKey,
            browserWindow,
            PRIMARY_WINDOW_STATE_KEY,
          );
          if (entry !== null) {
            void persistEntries([entry]).catch(() => undefined);
          }
        }
      });
      browserWindow.on("closed", () => {
        activeWindows.delete(stateKey);
        pendingRoutes.delete(stateKey);
        if (activeWindows.size === 0) {
          clearPersistTimer();
          return;
        }
        if (!args.isQuitting() && !restoringSavedWindows) {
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
          url: urlForWindow(stateKey, createArgs.initialUrl),
        });
      }

      return browserWindow;
    } finally {
      pendingStateKeys.delete(stateKey);
    }
  }

  async function restoreSavedWindows(
    restoreArgs: RestoreDesktopWindowsArgs,
  ): Promise<DesktopBrowserWindow[]> {
    restoringSavedWindows = true;
    try {
      await stateWriteChain;
      const entries = await readPersistedWindowStateEntries({
        userDataPath: args.userDataPath,
      });
      if (args.isQuitting()) {
        return [];
      }
      if (entries.length === 0) {
        return [
          await createWindow({
            initialUrl: restoreArgs.initialUrl,
            persistedState: null,
            stateKey: PRIMARY_WINDOW_STATE_KEY,
          }),
        ];
      }

      const restoredWindows: DesktopBrowserWindow[] = [];
      for (const entry of entries) {
        if (args.isQuitting()) {
          break;
        }
        if (entry.route !== undefined) {
          pendingRoutes.set(entry.stateKey, entry.route);
        }
        restoredWindows.push(
          await createWindow({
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
      return restoredWindows;
    } finally {
      restoringSavedWindows = false;
    }
  }

  async function loadUrl(args: LoadDesktopWindowsUrlArgs): Promise<void> {
    const loadPromises: Promise<void>[] = [];
    for (const [stateKey, browserWindow] of activeWindows.entries()) {
      loadPromises.push(
        loadUrlIntoWindow({
          browserWindow,
          url: urlForWindow(stateKey, args.url),
        }),
      );
    }
    await Promise.all(loadPromises);
  }

  function focusFirstWindow(): boolean {
    for (const browserWindow of activeWindows.values()) {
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
    for (const browserWindow of activeWindows.values()) {
      browserWindow.webContents.openDevTools({ mode: "detach" });
    }
  }

  async function persistOpenWindows(): Promise<void> {
    clearPersistTimer();
    if (activeWindows.size === 0) {
      await stateWriteChain;
      return;
    }
    await persistEntries(snapshotActiveWindows());
  }

  return {
    createWindow,
    focusFirstWindow,
    hasOpenWindows() {
      return (
        activeWindows.size > 0 ||
        pendingStateKeys.size > 0 ||
        restoringSavedWindows
      );
    },
    loadUrl,
    openDevTools,
    persistOpenWindows,
    restoreSavedWindows,
  };
}
