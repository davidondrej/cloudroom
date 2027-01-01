import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindowConstructorOptions } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDesktopWindowFactory,
  type DesktopBrowserWindow,
  type DesktopBrowserWindowCreator,
  type DesktopWindowOpenHandler,
  type DesktopWindowOpenDevToolsOptions,
  type DesktopWindowWebContents,
} from "../src/desktop-window-factory.js";
import type { DesktopContextMenuWebContents } from "../src/desktop-context-menu.js";
import {
  readPersistedWindowStateEntries,
  writePersistedWindowStateEntries,
} from "../src/window-state.js";
import {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  type WindowBounds,
  type WindowStateKey,
} from "../src/types.js";

interface TempDir {
  path: string;
}

interface FakeDesktopWindowArgs {
  options: BrowserWindowConstructorOptions;
}

const tempDirs: TempDir[] = [];

async function createTempDir(): Promise<TempDir> {
  const path = await mkdtemp(join(tmpdir(), "bb-desktop-window-factory-"));
  const tempDir = { path };
  tempDirs.push(tempDir);
  return tempDir;
}

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const tempDir = tempDirs.pop();
    if (tempDir !== undefined) {
      await rm(tempDir.path, { force: true, recursive: true });
    }
  }
});

class FakeDesktopWindowWebContents implements DesktopWindowWebContents {
  public devToolsOpenCount = 0;
  public id: number;
  public readonly addedDictionaryWords: string[] = [];
  public readonly spellCheckerEnabledValues: boolean[] = [];
  public readonly session: DesktopContextMenuWebContents["session"] = {
    addWordToSpellCheckerDictionary: (word) => {
      this.addedDictionaryWords.push(word);
      return true;
    },
    availableSpellCheckerLanguages: ["en-US"],
    getSpellCheckerLanguages: () => ["en-US"],
    isSpellCheckerEnabled: () => true,
    setSpellCheckerEnabled: (enabled) => {
      this.spellCheckerEnabledValues.push(enabled);
    },
    setSpellCheckerLanguages: () => {},
    once: () => {},
  };
  public readonly contextMenuListeners: Parameters<
    DesktopContextMenuWebContents["on"]
  >[1][] = [];
  private readonly didNavigateListeners: Array<
    (event: unknown, url: string) => void
  > = [];
  private readonly didNavigateInPageListeners: Array<
    (event: unknown, url: string, isMainFrame: boolean) => void
  > = [];
  public readonly replacedMisspellings: string[] = [];
  public windowOpenHandler: DesktopWindowOpenHandler | null = null;
  public zoomFactor = 1;
  public url = "";

  constructor(id: number) {
    this.id = id;
  }

  emitNavigateInPage(url: string, isMainFrame = true): void {
    if (isMainFrame) {
      this.url = url;
    }
    for (const listener of this.didNavigateInPageListeners) {
      listener({}, url, isMainFrame);
    }
  }

  getURL(): string {
    return this.url;
  }

  openDevTools(options: DesktopWindowOpenDevToolsOptions): void {
    if (options.mode === "detach") {
      this.devToolsOpenCount += 1;
    }
  }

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
  on(eventName: string, listener: (...args: never[]) => void): void {
    if (eventName === "context-menu") {
      this.contextMenuListeners.push(
        listener as Parameters<DesktopContextMenuWebContents["on"]>[1],
      );
    } else if (eventName === "did-navigate") {
      this.didNavigateListeners.push(
        listener as (event: unknown, url: string) => void,
      );
    } else if (eventName === "did-navigate-in-page") {
      this.didNavigateInPageListeners.push(
        listener as (event: unknown, url: string, isMainFrame: boolean) => void,
      );
    }
  }

  copyImageAt(): void {}

  downloadURL(): void {}

  send(): void {}

  replaceMisspelling(text: string): void {
    this.replacedMisspellings.push(text);
  }

  setWindowOpenHandler(handler: DesktopWindowOpenHandler): void {
    this.windowOpenHandler = handler;
  }

  setZoomFactor(factor: number): void {
    this.zoomFactor = factor;
  }
}

class FakeDesktopWindow implements DesktopBrowserWindow {
  public readonly id: number;
  public readonly loadedUrls: string[] = [];
  public readonly options: BrowserWindowConstructorOptions;
  public readonly webContents: FakeDesktopWindowWebContents;
  public fullScreen = false;
  public maximized = false;
  public minimized = false;
  public shown = false;
  public bounds: WindowBounds;
  public normalBounds: WindowBounds;
  private destroyed = false;
  private readonly listeners = new Map<string, Array<() => void>>();
  private readyToShowListener: (() => void) | null = null;

  constructor(args: FakeDesktopWindowArgs) {
    this.options = args.options;
    this.id = FakeDesktopWindow.nextWindowId;
    FakeDesktopWindow.nextWindowId += 1;
    this.webContents = new FakeDesktopWindowWebContents(
      FakeDesktopWindow.nextWebContentsId,
    );
    FakeDesktopWindow.nextWebContentsId += 1;
    this.bounds = {
      height: args.options.height ?? 0,
      width: args.options.width ?? 0,
      x: args.options.x ?? 0,
      y: args.options.y ?? 0,
    };
    this.normalBounds = { ...this.bounds };
  }

  private static nextWindowId = 1;
  private static nextWebContentsId = 1;

  emit(eventName: string): void {
    for (const listener of this.listeners.get(eventName) ?? []) {
      listener();
    }
  }

  emitCloseAndClosed(): void {
    this.emit("close");
    this.emitClosed();
  }

  emitClosed(): void {
    this.destroyed = true;
    this.emit("closed");
  }

  emitReadyToShow(): void {
    this.readyToShowListener?.();
  }

  focus(): void {}

  getBounds(): WindowBounds {
    return this.bounds;
  }

  getNormalBounds(): WindowBounds {
    return this.normalBounds;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isFullScreen(): boolean {
    return this.fullScreen;
  }

  isMaximized(): boolean {
    return this.maximized;
  }

  isMinimized(): boolean {
    return this.minimized;
  }

  async loadURL(url: string): Promise<void> {
    this.loadedUrls.push(url);
    this.webContents.url = url;
  }

  maximize(): void {
    this.maximized = true;
  }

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
  ): void {
    const existing = this.listeners.get(eventName) ?? [];
    existing.push(listener);
    this.listeners.set(eventName, existing);
  }

  once(eventName: "ready-to-show", listener: () => void): void {
    if (eventName === "ready-to-show") {
      this.readyToShowListener = listener;
    }
  }

  minimize(): void {
    this.minimized = true;
  }

  restore(): void {
    this.minimized = false;
  }

  setFullScreen(isFullScreen: boolean): void {
    this.fullScreen = isFullScreen;
  }

  show(): void {
    this.shown = true;
  }

  showInactive(): void {
    this.shown = true;
  }
}

describe("desktop window factory", () => {
  it("creates distinct windows against the existing runtime URL", async () => {
    const tempDir = await createTempDir();
    const createdWindows: FakeDesktopWindow[] = [];
    const generatedStateKeys: WindowStateKey[] = ["window-second"];
    let runtimeSupervisorInvocations = 0;
    const browserWindowCreator: DesktopBrowserWindowCreator = {
      create(options) {
        const browserWindow = new FakeDesktopWindow({ options });
        createdWindows.push(browserWindow);
        return browserWindow;
      },
    };
    const factory = createDesktopWindowFactory({
      browserWindowCreator,
      createWindowStateKey() {
        return generatedStateKeys.shift() ?? "window-fallback";
      },
      displayWorkAreas: [
        {
          height: 900,
          width: 1440,
          x: 0,
          y: 0,
        },
      ],
      icon: undefined,
      isMac: true,
      isLinuxTransparent: false,
      isLinuxFrameless: false,
      isQuitting() {
        return false;
      },
      openExternalUrl() {},
      preloadPath: "/tmp/preload.cjs",
      userDataPath: tempDir.path,
    });

    runtimeSupervisorInvocations += 1;
    const firstWindow = await factory.createWindow({
      initialUrl: "http://127.0.0.1:38886",
      stateKey: null,
    });
    const secondWindow = await factory.createWindow({
      initialUrl: "http://127.0.0.1:38886",
      stateKey: null,
    });

    expect(firstWindow).not.toBe(secondWindow);
    expect(createdWindows).toHaveLength(2);
    expect(createdWindows[0]?.options.frame).toBe(false);
    expect(createdWindows[0]?.options.minHeight).toBe(MIN_WINDOW_HEIGHT);
    expect(createdWindows[0]?.options.minWidth).toBe(MIN_WINDOW_WIDTH);
    expect(createdWindows[0]?.options.titleBarStyle).toBe("hiddenInset");
    expect(createdWindows[0]?.options).not.toHaveProperty("autoHideMenuBar");
    expect(createdWindows[0]?.options.webPreferences?.spellcheck).toBe(true);
    expect(createdWindows[0]?.webContents.spellCheckerEnabledValues).toEqual(
      [],
    );
    expect(createdWindows[0]?.options.trafficLightPosition).toEqual({
      x: 18,
      y: 18,
    });
    expect(createdWindows[0]?.loadedUrls).toEqual(["http://127.0.0.1:38886"]);
    expect(createdWindows[1]?.loadedUrls).toEqual(["http://127.0.0.1:38886"]);
    expect(createdWindows[0]?.webContents.zoomFactor).toBe(1);
    expect(createdWindows[1]?.webContents.zoomFactor).toBe(1);
    expect(runtimeSupervisorInvocations).toBe(1);

    await factory.persistOpenWindows();
    await expect(
      readPersistedWindowStateEntries({ userDataPath: tempDir.path }),
    ).resolves.toEqual([
      {
        bounds: {
          height: 900,
          width: 1280,
          x: 80,
          y: 80,
        },
        isFullScreen: false,
        isMaximized: true,
        route: "/",
        stateKey: "main",
      },
      {
        bounds: {
          height: 900,
          width: 1280,
          x: 80,
          y: 80,
        },
        isFullScreen: false,
        isMaximized: true,
        route: "/",
        stateKey: "window-second",
      },
    ]);
  });

  it("keeps the user's zoom when reloading the app on a new port", async () => {
    const tempDir = await createTempDir();
    const factory = createDesktopWindowFactory({
      browserWindowCreator: { create: (options) => new FakeDesktopWindow({ options }) },
      createWindowStateKey: () => "second",
      displayWorkAreas: [{ height: 900, width: 1440, x: 0, y: 0 }],
      icon: undefined,
      isLinuxFrameless: false,
      isLinuxTransparent: false,
      isMac: false,
      isQuitting: () => false,
      openExternalUrl() {},
      preloadPath: "/tmp/preload.cjs",
      userDataPath: tempDir.path,
    });
    const window = (await factory.createWindow({
      initialUrl: "http://127.0.0.1:38886",
      stateKey: null,
    })) as FakeDesktopWindow;

    await factory.loadUrl({ url: "http://127.0.0.1:38887" });
    expect(window.webContents.zoomFactor).toBe(1);
    window.webContents.setZoomFactor(1.44);
    await factory.loadUrl({ url: "http://127.0.0.1:38888" });
    expect(window.webContents.zoomFactor).toBe(1.44);
  });

  it("allocates distinct state keys for concurrent implicit windows", async () => {
    const tempDir = await createTempDir();
    const createdWindows: FakeDesktopWindow[] = [];
    const generatedStateKeys: WindowStateKey[] = ["window-concurrent"];
    const browserWindowCreator: DesktopBrowserWindowCreator = {
      create(options) {
        const browserWindow = new FakeDesktopWindow({ options });
        createdWindows.push(browserWindow);
        return browserWindow;
      },
    };
    const factory = createDesktopWindowFactory({
      browserWindowCreator,
      createWindowStateKey() {
        return generatedStateKeys.shift() ?? "window-fallback";
      },
      displayWorkAreas: [
        {
          height: 900,
          width: 1440,
          x: 0,
          y: 0,
        },
      ],
      icon: undefined,
      isMac: true,
      isLinuxTransparent: false,
      isLinuxFrameless: false,
      isQuitting() {
        return false;
      },
      openExternalUrl() {},
      preloadPath: "/tmp/preload.cjs",
      userDataPath: tempDir.path,
    });

    const [firstWindow, secondWindow] = await Promise.all([
      factory.createWindow({
        initialUrl: "http://127.0.0.1:38886",
        stateKey: null,
      }),
      factory.createWindow({
        initialUrl: "http://127.0.0.1:38886",
        stateKey: null,
      }),
    ]);

    expect(firstWindow).not.toBe(secondWindow);
    expect(createdWindows).toHaveLength(2);

    await factory.persistOpenWindows();
    const persistedEntries = await readPersistedWindowStateEntries({
      userDataPath: tempDir.path,
    });
    const stateKeys = persistedEntries.map((entry) => entry.stateKey);

    expect(new Set(stateKeys)).toEqual(new Set(["main", "window-concurrent"]));
    expect(new Set(stateKeys).size).toBe(2);
  });

  it("opens renderer blank-target links externally and denies the popup", async () => {
    const tempDir = await createTempDir();
    const createdWindows: FakeDesktopWindow[] = [];
    const openedExternalUrls: string[] = [];
    const browserWindowCreator: DesktopBrowserWindowCreator = {
      create(options) {
        const browserWindow = new FakeDesktopWindow({ options });
        createdWindows.push(browserWindow);
        return browserWindow;
      },
    };
    const factory = createDesktopWindowFactory({
      browserWindowCreator,
      createWindowStateKey() {
        return "window-link-test";
      },
      displayWorkAreas: [
        {
          height: 900,
          width: 1440,
          x: 0,
          y: 0,
        },
      ],
      icon: undefined,
      isMac: true,
      isLinuxTransparent: false,
      isLinuxFrameless: false,
      isQuitting() {
        return false;
      },
      openExternalUrl({ url }) {
        openedExternalUrls.push(url);
      },
      preloadPath: "/tmp/preload.cjs",
      userDataPath: tempDir.path,
    });

    await factory.createWindow({
      initialUrl: "http://127.0.0.1:38886",
      stateKey: null,
    });
    const browserWindow = createdWindows[0];
    if (!browserWindow) {
      throw new Error("Expected desktop window");
    }
    const handler = browserWindow.webContents.windowOpenHandler;
    if (!handler) {
      throw new Error("Expected window open handler");
    }

    const result = handler({ url: "https://example.com/from-markdown" });

    expect(createdWindows).toHaveLength(1);
    expect(openedExternalUrls).toEqual(["https://example.com/from-markdown"]);
    expect(result).toEqual({ action: "deny" });
  });

  it("uses the native window frame on Linux", async () => {
    const tempDir = await createTempDir();
    const createdWindows: FakeDesktopWindow[] = [];
    const browserWindowCreator: DesktopBrowserWindowCreator = {
      create(options) {
        const browserWindow = new FakeDesktopWindow({ options });
        createdWindows.push(browserWindow);
        return browserWindow;
      },
    };
    const factory = createDesktopWindowFactory({
      browserWindowCreator,
      createWindowStateKey() {
        return "linux-window";
      },
      displayWorkAreas: [
        {
          height: 900,
          width: 1440,
          x: 0,
          y: 0,
        },
      ],
      icon: undefined,
      isMac: false,
      isLinuxTransparent: false,
      isLinuxFrameless: false,
      isQuitting() {
        return false;
      },
      openExternalUrl() {},
      preloadPath: "/tmp/preload.cjs",
      userDataPath: tempDir.path,
    });

    await factory.createWindow({ initialUrl: null, stateKey: null });

    expect(createdWindows[0]?.options).not.toHaveProperty("frame");
    expect(createdWindows[0]?.options).not.toHaveProperty("autoHideMenuBar");
    expect(createdWindows[0]?.options).not.toHaveProperty("titleBarStyle");
    expect(createdWindows[0]?.options).not.toHaveProperty(
      "trafficLightPosition",
    );
  });

  it("auto-hides the menu bar on Windows", async () => {
    const tempDir = await createTempDir();
    const createdWindows: FakeDesktopWindow[] = [];
    const factory = createDesktopWindowFactory({
      browserWindowCreator: {
        create(options) {
          const browserWindow = new FakeDesktopWindow({ options });
          createdWindows.push(browserWindow);
          return browserWindow;
        },
      },
      createWindowStateKey() {
        return "windows-window";
      },
      displayWorkAreas: [{ height: 900, width: 1440, x: 0, y: 0 }],
      icon: undefined,
      isMac: false,
      isWindows: true,
      isLinuxTransparent: false,
      isLinuxFrameless: false,
      isQuitting() {
        return false;
      },
      openExternalUrl() {},
      preloadPath: "/tmp/preload.cjs",
      userDataPath: tempDir.path,
    });

    await factory.createWindow({ initialUrl: null, stateKey: null });

    expect(createdWindows[0]?.options.autoHideMenuBar).toBe(true);
    expect(createdWindows[0]?.options).not.toHaveProperty("frame");
  });

  it("enables transparent Linux windows when requested", async () => {
    const tempDir = await createTempDir();
    const createdWindows: FakeDesktopWindow[] = [];
    const browserWindowCreator: DesktopBrowserWindowCreator = {
      create(options) {
        const browserWindow = new FakeDesktopWindow({ options });
        createdWindows.push(browserWindow);
        return browserWindow;
      },
    };
    const factory = createDesktopWindowFactory({
      browserWindowCreator,
      createWindowStateKey() {
        return "transparent-linux-window";
      },
      displayWorkAreas: [{ height: 900, width: 1440, x: 0, y: 0 }],
      backgroundColor: () => "#101010",
      icon: undefined,
      isLinuxTransparent: true,
      isMac: false,
      isLinuxFrameless: false,
      isQuitting() {
        return false;
      },
      openExternalUrl() {},
      preloadPath: "/tmp/preload.cjs",
      userDataPath: tempDir.path,
    });

    await factory.createWindow({ initialUrl: null, stateKey: null });

    expect(createdWindows[0]?.options.transparent).toBe(true);
    expect(createdWindows[0]?.options.backgroundColor).toBe("#00000000");
    expect(createdWindows[0]?.options).not.toHaveProperty("frame");
  });

  it("uses the configured theme backgroundColor when the window is not transparent", async () => {
    const tempDir = await createTempDir();
    const createdWindows: FakeDesktopWindow[] = [];
    let dark = true;
    const factory = createDesktopWindowFactory({
      backgroundColor: () => (dark ? "#101010" : "#f4f4f4"),
      browserWindowCreator: {
        create(options) {
          const browserWindow = new FakeDesktopWindow({ options });
          createdWindows.push(browserWindow);
          return browserWindow;
        },
      },
      createWindowStateKey: () => `themed-${createdWindows.length}`,
      displayWorkAreas: [{ height: 900, width: 1440, x: 0, y: 0 }],
      icon: undefined,
      isLinuxTransparent: false,
      isMac: true,
      isLinuxFrameless: false,
      isQuitting: () => false,
      openExternalUrl() {},
      preloadPath: "/tmp/preload.cjs",
      userDataPath: tempDir.path,
    });

    await factory.createWindow({ initialUrl: null, stateKey: null });
    dark = false;
    await factory.createWindow({ initialUrl: null, stateKey: null });

    expect(createdWindows[0]?.options.backgroundColor).toBe("#101010");
    expect(createdWindows[1]?.options.backgroundColor).toBe("#f4f4f4");
  });

  it("removes the native window frame when requested on Linux", async () => {
    const tempDir = await createTempDir();
    const createdWindows: FakeDesktopWindow[] = [];
    const browserWindowCreator: DesktopBrowserWindowCreator = {
      create(options) {
        const browserWindow = new FakeDesktopWindow({ options });
        createdWindows.push(browserWindow);
        return browserWindow;
      },
    };
    const factory = createDesktopWindowFactory({
      browserWindowCreator,
      createWindowStateKey() {
        return "frameless-linux-window";
      },
      displayWorkAreas: [
        {
          height: 900,
          width: 1440,
          x: 0,
          y: 0,
        },
      ],
      icon: undefined,
      isMac: false,
      isLinuxTransparent: false,
      isLinuxFrameless: true,
      isQuitting() {
        return false;
      },
      openExternalUrl() {},
      preloadPath: "/tmp/preload.cjs",
      userDataPath: tempDir.path,
    });

    await factory.createWindow({ initialUrl: null, stateKey: null });

    expect(createdWindows[0]?.options.frame).toBe(false);
    expect(createdWindows[0]?.options).not.toHaveProperty("titleBarStyle");
    expect(createdWindows[0]?.options).not.toHaveProperty(
      "trafficLightPosition",
    );
  });

  it("preserves last-window bounds across close, quit, relaunch, and Dock reopen", async () => {
    const tempDir = await createTempDir();
    let quitting = false;
    let nextKey = 1;
    const makeFactory = (created: FakeDesktopWindow[]) =>
      createDesktopWindowFactory({
        browserWindowCreator: {
          create(options) {
            const win = new FakeDesktopWindow({ options });
            created.push(win);
            return win;
          },
        },
        createWindowStateKey: () => `window-${++nextKey}`,
        displayWorkAreas: [{ height: 900, width: 1440, x: 0, y: 0 }],
        icon: undefined,
        isLinuxFrameless: false,
        isLinuxTransparent: false,
        isMac: false,
        isQuitting: () => quitting,
        openExternalUrl() {},
        preloadPath: "/tmp/preload.cjs",
        userDataPath: tempDir.path,
      });

    const created1: FakeDesktopWindow[] = [];
    const f1 = makeFactory(created1);
    const w1 = (await f1.createWindow({
      initialUrl: "http://127.0.0.1:38886/a",
      stateKey: null,
    })) as FakeDesktopWindow;
    const w2 = (await f1.createWindow({
      initialUrl: "http://127.0.0.1:38886/threads/thr_2",
      stateKey: null,
    })) as FakeDesktopWindow;
    w2.maximized = false;
    w2.bounds = { x: 230, y: 110, width: 980, height: 680 };
    w2.normalBounds = { x: 80, y: 80, width: 1280, height: 900 }; // stale Linux normalBounds

    // Close primary first, then close the remaining window (X button before app.quit).
    w1.emitCloseAndClosed();
    w2.emitCloseAndClosed();
    quitting = true;
    await f1.persistOpenWindows();

    // Relaunch restores the last window under "main" with live normal bounds + route.
    quitting = false;
    const created2: FakeDesktopWindow[] = [];
    const f2 = makeFactory(created2);
    const [reopened] = (await f2.restoreSavedWindows({
      initialUrl: "http://127.0.0.1:38886",
    })) as FakeDesktopWindow[];
    expect(reopened?.maximized).toBe(false);
    expect(reopened?.options).toMatchObject({
      x: 230,
      y: 110,
      width: 980,
      height: 680,
    });
    expect(reopened?.webContents.url).toBe(
      "http://127.0.0.1:38886/threads/thr_2",
    );

    // Closing last window and reopening via Dock (createWindow) reuses its bounds.
    reopened?.emitCloseAndClosed();
    const dockWin = (await f2.createWindow({
      initialUrl: "http://127.0.0.1:38886",
      stateKey: null,
    })) as FakeDesktopWindow;
    expect(dockWin.maximized).toBe(false);
    expect(dockWin.options).toMatchObject({
      x: 230,
      y: 110,
      width: 980,
      height: 680,
    });
  });

  it("debounces resize/navigation saves and retains last valid route across error pages", async () => {
    vi.useFakeTimers();
    const tempDir = await createTempDir();
    let quitting = false;
    const factory = createDesktopWindowFactory({
      browserWindowCreator: { create: (options) => new FakeDesktopWindow({ options }) },
      createWindowStateKey: () => "window-2",
      displayWorkAreas: [{ height: 900, width: 1440, x: 0, y: 0 }],
      icon: undefined,
      isLinuxFrameless: false,
      isLinuxTransparent: false,
      isMac: false,
      isQuitting: () => quitting,
      openExternalUrl() {},
      preloadPath: "/tmp/preload.cjs",
      userDataPath: tempDir.path,
    });

    const win = (await factory.createWindow({
      initialUrl: "http://127.0.0.1:38886",
      stateKey: null,
    })) as FakeDesktopWindow;
    win.maximized = false;
    win.bounds = { x: 200, y: 120, width: 960, height: 640 };
    win.emit("resize");
    win.webContents.emitNavigateInPage(
      "http://127.0.0.1:38886/threads/thr_nav",
      true,
    );
    win.webContents.emitNavigateInPage(
      "http://127.0.0.1:38886/subframe-ignored",
      false,
    );
    // Temporary data: error page before the debounced flush runs must not drop lastRoute.
    win.webContents.url = "data:text/html,error";
    await vi.advanceTimersByTimeAsync(450);
    // Drain the queued debounced write without taking a fresh snapshot.
    quitting = true;
    win.emitClosed();
    await factory.persistOpenWindows();

    const entries = await readPersistedWindowStateEntries({
      userDataPath: tempDir.path,
    });
    expect(entries).toEqual([
      {
        bounds: { x: 200, y: 120, width: 960, height: 640 },
        isFullScreen: false,
        isMaximized: false,
        route: "/threads/thr_nav",
        stateKey: "main",
      },
    ]);
  });

  it("uses rounded normalBounds when maximized or minimized", async () => {
    const tempDir = await createTempDir();
    const factory = createDesktopWindowFactory({
      browserWindowCreator: { create: (options) => new FakeDesktopWindow({ options }) },
      createWindowStateKey: () => "window-2",
      displayWorkAreas: [{ height: 900, width: 1440, x: 0, y: 0 }],
      icon: undefined,
      isLinuxFrameless: false,
      isLinuxTransparent: false,
      isMac: false,
      isQuitting: () => false,
      openExternalUrl() {},
      preloadPath: "/tmp/preload.cjs",
      userDataPath: tempDir.path,
    });

    const win = (await factory.createWindow({
      initialUrl: "http://127.0.0.1:38886",
      stateKey: null,
    })) as FakeDesktopWindow;
    win.maximized = true;
    win.minimized = true;
    win.bounds = { x: -32000, y: -32000, width: 160, height: 28 };
    win.normalBounds = { x: 250.4, y: 119.6, width: 1050.2, height: 720.8 };

    await factory.persistOpenWindows();
    const entries = await readPersistedWindowStateEntries({
      userDataPath: tempDir.path,
    });
    expect(entries[0]?.bounds).toEqual({
      x: 250,
      y: 120,
      width: 1050,
      height: 721,
    });
    expect(entries[0]?.isMaximized).toBe(true);
  });

  it("preserves all saved windows when quitting mid-restore and deduplicates quit saves", async () => {
    const tempDir = await createTempDir();
    const saved = [
      {
        bounds: { x: 40, y: 40, width: 900, height: 650 },
        isFullScreen: false,
        isMaximized: false,
        route: "/one",
        stateKey: "main",
      },
      {
        bounds: { x: 240, y: 120, width: 920, height: 660 },
        isFullScreen: false,
        isMaximized: false,
        route: "/two",
        stateKey: "window-2",
      },
    ];
    await writePersistedWindowStateEntries({
      entries: saved,
      userDataPath: tempDir.path,
    });

    // Part A: Quit interrupts restoreSavedWindows after window 1 — must keep both saved windows.
    let quitting = false;
    let firstWindowCreated = false;
    const f1 = createDesktopWindowFactory({
      browserWindowCreator: {
        create(options) {
          const win = new FakeDesktopWindow({ options });
          if (!firstWindowCreated) {
            firstWindowCreated = true;
            quitting = true;
          }
          return win;
        },
      },
      createWindowStateKey: () => "window-extra",
      displayWorkAreas: [{ height: 900, width: 1440, x: 0, y: 0 }],
      icon: undefined,
      isLinuxFrameless: false,
      isLinuxTransparent: false,
      isMac: false,
      isQuitting: () => quitting,
      openExternalUrl() {},
      preloadPath: "/tmp/preload.cjs",
      userDataPath: tempDir.path,
    });
    await f1.restoreSavedWindows({ initialUrl: "http://127.0.0.1:38886" });
    await f1.persistOpenWindows();
    expect(
      await readPersistedWindowStateEntries({ userDataPath: tempDir.path }),
    ).toEqual(saved);

    // Part B: After full restore, second persistOpenWindows() during quit reuses first snapshot.
    quitting = false;
    const f2 = createDesktopWindowFactory({
      browserWindowCreator: { create: (options) => new FakeDesktopWindow({ options }) },
      createWindowStateKey: () => "window-extra",
      displayWorkAreas: [{ height: 900, width: 1440, x: 0, y: 0 }],
      icon: undefined,
      isLinuxFrameless: false,
      isLinuxTransparent: false,
      isMac: false,
      isQuitting: () => quitting,
      openExternalUrl() {},
      preloadPath: "/tmp/preload.cjs",
      userDataPath: tempDir.path,
    });
    const [w1] = (await f2.restoreSavedWindows({
      initialUrl: "http://127.0.0.1:38886",
    })) as FakeDesktopWindow[];
    quitting = true;
    await f2.persistOpenWindows();
    w1?.emitCloseAndClosed(); // closes mid-shutdown before second call
    await f2.persistOpenWindows();
    expect(
      await readPersistedWindowStateEntries({ userDataPath: tempDir.path }),
    ).toEqual(saved);
  });
});
