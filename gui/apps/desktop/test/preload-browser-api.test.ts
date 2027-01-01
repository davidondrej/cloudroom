import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppCommandId, AppShortcutInput } from "@cloudroom/domain";
import type {
  RoomDesktopApi,
  RoomDesktopBrowserFindResult,
  RoomDesktopBrowserOpenTabRequest,
  RoomDesktopBrowserScopedOpenTabRequest,
  RoomDesktopBrowserSnapshot,
  RoomDesktopBrowserState,
  RoomDesktopInfo,
  RoomDesktopWindowState,
} from "@cloudroom/desktop-contract";
import {
  ROOM_DESKTOP_CHECK_FOR_UPDATES_CHANNEL,
  ROOM_DESKTOP_GET_INFO_CHANNEL,
  ROOM_DESKTOP_INFO_CHANGED_CHANNEL,
  ROOM_DESKTOP_INSTALL_UPDATE_CHANNEL,
  ROOM_DESKTOP_OPEN_EXTERNAL_URL_CHANNEL,
  ROOM_DESKTOP_SET_THEME_CHANNEL,
} from "../src/desktop-update-ipc.js";
import {
  ROOM_DESKTOP_BROWSER_ATTACH_CHANNEL,
  ROOM_DESKTOP_BROWSER_DETACH_CHANNEL,
  ROOM_DESKTOP_BROWSER_FOCUS_CHANNEL,
  ROOM_DESKTOP_BROWSER_FOCUSED_CHANNEL,
  ROOM_DESKTOP_BROWSER_FIND_IN_PAGE_CHANNEL,
  ROOM_DESKTOP_BROWSER_FIND_RESULT_CHANNEL,
  ROOM_DESKTOP_BROWSER_GO_BACK_CHANNEL,
  ROOM_DESKTOP_BROWSER_GO_FORWARD_CHANNEL,
  ROOM_DESKTOP_BROWSER_NAVIGATE_CHANNEL,
  ROOM_DESKTOP_BROWSER_OPEN_TAB_CHANNEL,
  ROOM_DESKTOP_BROWSER_RELOAD_CHANNEL,
  ROOM_DESKTOP_BROWSER_SCOPED_OPEN_TAB_CHANNEL,
  ROOM_DESKTOP_BROWSER_SET_BOUNDS_CHANNEL,
  ROOM_DESKTOP_BROWSER_SET_VISIBLE_CHANNEL,
  ROOM_DESKTOP_BROWSER_SET_VISIBLE_WITHOUT_FOCUS_CHANNEL,
  ROOM_DESKTOP_BROWSER_SNAPSHOT_CHANNEL,
  ROOM_DESKTOP_BROWSER_STATE_CHANNEL,
  ROOM_DESKTOP_BROWSER_STOP_CHANNEL,
  ROOM_DESKTOP_BROWSER_STOP_FIND_IN_PAGE_CHANNEL,
} from "../src/desktop-browser-ipc.js";
import {
  ROOM_DESKTOP_APP_COMMAND_CHANNEL,
  ROOM_DESKTOP_CLOSE_WINDOW_REQUEST_CHANNEL,
  ROOM_DESKTOP_CLOSE_WINDOW_RESPONSE_CHANNEL,
  ROOM_DESKTOP_GET_WINDOW_STATE_CHANNEL,
  ROOM_DESKTOP_OPEN_NEW_TAB_CHANNEL,
  ROOM_DESKTOP_OPEN_SERVER_DAEMON_LOGS_CHANNEL,
  ROOM_DESKTOP_WINDOW_STATE_CHANGED_CHANNEL,
} from "../src/desktop-window-command-ipc.js";
const electronMock = vi.hoisted(() => {
  interface IpcRendererEvent {}

  interface SendCall {
    channel: string;
    payload: unknown;
  }

  type IpcRendererListener = (
    event: IpcRendererEvent,
    payload: unknown,
  ) => void;

  const desktopInfo: RoomDesktopInfo = {
    lastCheckedAt: null,
    latestVersion: null,
    pendingVersion: null,
    platform: "macos",
    updateAvailable: false,
    updateDownloaded: false,
    version: "0.0.0-test",
  };
  const desktopWindowState: RoomDesktopWindowState = {
    isFullScreen: false,
  };
  const invokeCalls: string[] = [];
  const listeners = new Map<string, IpcRendererListener>();
  const sendCalls: SendCall[] = [];
  let exposedApi: RoomDesktopApi | null = null;
  let exposedName: string | null = null;
  let exposedLegacyApi: unknown = null;
  let zoomFactor = 1;

  return {
    get exposedApi() {
      return exposedApi;
    },
    get exposedName() {
      return exposedName;
    },
    get exposedLegacyApi() {
      return exposedLegacyApi;
    },
    invokeCalls,
    listeners,
    sendCalls,
    reset(): void {
      exposedApi = null;
      exposedName = null;
      exposedLegacyApi = null;
      invokeCalls.length = 0;
      listeners.clear();
      sendCalls.length = 0;
      zoomFactor = 1;
    },
    setZoomFactor(nextZoomFactor: number): void {
      zoomFactor = nextZoomFactor;
    },
    contextBridge: {
      exposeInMainWorld(name: string, api: unknown): void {
        if (name === "roomDesktop") {
          exposedName = name;
          exposedApi = api as RoomDesktopApi;
        } else if (name === "bbDesktop") {
          exposedLegacyApi = api;
        }
      },
    },
    ipcRenderer: {
      invoke(
        channel: string,
      ): Promise<RoomDesktopInfo | RoomDesktopWindowState | boolean> {
        invokeCalls.push(channel);
        if (channel === "room-desktop:get-window-state") {
          return Promise.resolve(desktopWindowState);
        }
        // Main's answer when the system browser didn't open (#4251).
        if (channel === "room-desktop:open-external-url") {
          return Promise.resolve(false);
        }
        return Promise.resolve(desktopInfo);
      },
      on(channel: string, listener: IpcRendererListener): void {
        listeners.set(channel, listener);
      },
      send(channel: string, payload: unknown): void {
        sendCalls.push({ channel, payload });
      },
    },
    webFrame: {
      getZoomFactor(): number {
        return zoomFactor;
      },
    },
  };
});

vi.mock("electron", () => ({
  contextBridge: electronMock.contextBridge,
  ipcRenderer: electronMock.ipcRenderer,
  webFrame: electronMock.webFrame,
}));

interface EmitIpcPayloadArgs {
  channel: string;
  payload: unknown;
}

async function loadPreload(): Promise<RoomDesktopApi> {
  electronMock.reset();
  vi.resetModules();
  process.env.ROOM_DESKTOP_VERSION = "0.0.0-test";
  await import("../src/preload.js");
  const api = electronMock.exposedApi;
  expect(electronMock.exposedName).toBe("roomDesktop");
  expect(electronMock.exposedLegacyApi).toBe(api);
  expect(api).not.toBeNull();
  if (api === null) {
    throw new Error("Expected preload to expose window.roomDesktop.");
  }
  return api;
}

function emitIpcPayload(args: EmitIpcPayloadArgs): void {
  const listener = electronMock.listeners.get(args.channel);
  expect(listener).toBeDefined();
  if (listener === undefined) {
    throw new Error(`Expected listener for ${args.channel}.`);
  }
  listener({}, args.payload);
}

describe("desktop preload browser API", () => {
  let api: RoomDesktopApi;

  beforeEach(async () => {
    api = await loadPreload();
  }, 30_000);

  it("exposes only the typed browser commands and forwards them over fixed channels", async () => {
    const attachRequest = {
      threadId: "thread-1",
      existingOnly: true as const,
      tabId: "browser:a",
      url: "http://localhost:5173/",
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
    };
    const navigateRequest = {
      tabId: "browser:a",
      url: "https://example.com/",
    };
    const boundsRequest = {
      tabId: "browser:a",
      bounds: { x: 10, y: 20, width: 300, height: 200 },
    };
    const visibleRequest = {
      tabId: "browser:a",
      visible: false,
    };
    const findRequest = {
      tabId: "browser:a",
      text: "needle",
      forward: true,
      newSession: true,
    };
    const stopFindRequest = {
      tabId: "browser:a",
      action: "clearSelection" as const,
    };

    const importKeys = [
      "importCookies",
      "listImportSources",
      "openFullDiskAccessSettings",
    ];
    expect(Object.keys(api.browser).sort()).toEqual([
      ...[
      "attach",
      "captureStill",
      "detach",
      "findInPage",
      "focus",
      "getControl",
      "getTarget",
      "goBack",
      "goForward",
      "importCookies",
      "listImportSources",
      "navigate",
      "onControl",
      "onFindResult",
      "onFocus",
      "onOpenTab",
      "onPageTools",
      "onReveal",
      "onScopedOpenTab",
      "onSnapshot",
      "onState",
      "openFullDiskAccessSettings",
      "refreshIfChanged",
      "releaseControl",
      "reload",
      "setBounds",
      "setPageTools",
      "setVisible",
      "setVisibleWithoutFocus",
      "stop",
      "stopFindInPage",
      ].filter(
        (key) => process.platform !== "win32" || !importKeys.includes(key),
      ),
    ]);
    expect(api.browser).not.toHaveProperty("send");
    expect(api.browser).not.toHaveProperty("invoke");

    api.browser.attach(attachRequest);
    api.browser.detach("browser:a");
    api.browser.navigate(navigateRequest);
    api.browser.goBack("browser:a");
    api.browser.goForward("browser:a");
    api.browser.reload("browser:a");
    api.browser.stop("browser:a");
    api.browser.focus?.("browser:a");
    api.browser.setBounds(boundsRequest);
    api.browser.setVisible(visibleRequest);
    api.browser.setVisibleWithoutFocus?.(visibleRequest);
    api.browser.findInPage?.(findRequest);
    api.browser.stopFindInPage?.(stopFindRequest);
    api.setTheme("dark");
    await api.checkForUpdates();
    await expect(api.getWindowState?.()).resolves.toEqual({
      isFullScreen: false,
    });
    await api.installUpdate();

    expect(electronMock.sendCalls).toEqual([
      { channel: ROOM_DESKTOP_BROWSER_ATTACH_CHANNEL, payload: attachRequest },
      {
        channel: ROOM_DESKTOP_BROWSER_DETACH_CHANNEL,
        payload: { tabId: "browser:a" },
      },
      {
        channel: ROOM_DESKTOP_BROWSER_NAVIGATE_CHANNEL,
        payload: navigateRequest,
      },
      {
        channel: ROOM_DESKTOP_BROWSER_GO_BACK_CHANNEL,
        payload: { tabId: "browser:a" },
      },
      {
        channel: ROOM_DESKTOP_BROWSER_GO_FORWARD_CHANNEL,
        payload: { tabId: "browser:a" },
      },
      {
        channel: ROOM_DESKTOP_BROWSER_RELOAD_CHANNEL,
        payload: { tabId: "browser:a" },
      },
      {
        channel: ROOM_DESKTOP_BROWSER_STOP_CHANNEL,
        payload: { tabId: "browser:a" },
      },
      {
        channel: ROOM_DESKTOP_BROWSER_FOCUS_CHANNEL,
        payload: { tabId: "browser:a" },
      },
      {
        channel: ROOM_DESKTOP_BROWSER_SET_BOUNDS_CHANNEL,
        payload: boundsRequest,
      },
      {
        channel: ROOM_DESKTOP_BROWSER_SET_VISIBLE_CHANNEL,
        payload: visibleRequest,
      },
      {
        channel: ROOM_DESKTOP_BROWSER_SET_VISIBLE_WITHOUT_FOCUS_CHANNEL,
        payload: visibleRequest,
      },
      {
        channel: ROOM_DESKTOP_BROWSER_FIND_IN_PAGE_CHANNEL,
        payload: findRequest,
      },
      {
        channel: ROOM_DESKTOP_BROWSER_STOP_FIND_IN_PAGE_CHANNEL,
        payload: stopFindRequest,
      },
      { channel: ROOM_DESKTOP_SET_THEME_CHANNEL, payload: "dark" },
    ]);
    expect(electronMock.invokeCalls).toContain(ROOM_DESKTOP_GET_INFO_CHANNEL);
    expect(electronMock.invokeCalls).toContain(
      ROOM_DESKTOP_CHECK_FOR_UPDATES_CHANNEL,
    );
    expect(electronMock.invokeCalls).toContain(
      ROOM_DESKTOP_GET_WINDOW_STATE_CHANNEL,
    );
    expect(electronMock.invokeCalls).toContain(
      ROOM_DESKTOP_INSTALL_UPDATE_CHANNEL,
    );
  }, 10_000);

  it.each([
    { platform: "win32" as const, offered: false },
    { platform: "darwin" as const, offered: true },
  ])(
    "offers browser cookie import only off Windows ($platform)",
    async ({ platform, offered }) => {
      const original = Object.getOwnPropertyDescriptor(process, "platform");
      Object.defineProperty(process, "platform", { value: platform });
      try {
        const loaded = await loadPreload();
        for (const key of [
          "importCookies",
          "listImportSources",
          "openFullDiskAccessSettings",
        ]) {
          expect(Object.hasOwn(loaded.browser, key)).toBe(offered);
        }
      } finally {
        if (original) Object.defineProperty(process, "platform", original);
      }
    },
  );

  it("converts zoomed renderer bounds to native window coordinates", () => {
    electronMock.setZoomFactor(1.25);

    api.browser.attach({
      threadId: "thread-1",
      tabId: "browser:zoomed",
      url: "https://example.com/",
      bounds: { x: 800, y: 40, width: 400, height: 600 },
      visible: false,
    });
    api.browser.setBounds({
      tabId: "browser:zoomed",
      bounds: { x: 801, y: 41, width: 399, height: 599 },
    });

    expect(electronMock.sendCalls).toEqual([
      {
        channel: ROOM_DESKTOP_BROWSER_ATTACH_CHANNEL,
        payload: {
          threadId: "thread-1",
          tabId: "browser:zoomed",
          url: "https://example.com/",
          bounds: { x: 1000, y: 50, width: 500, height: 750 },
          visible: false,
        },
      },
      {
        channel: ROOM_DESKTOP_BROWSER_SET_BOUNDS_CHANNEL,
        payload: {
          tabId: "browser:zoomed",
          bounds: { x: 1001, y: 51, width: 499, height: 749 },
        },
      },
    ]);
  });

  it("validates browser event payloads before notifying renderer listeners", () => {
    const states: RoomDesktopBrowserState[] = [];
    const openTabs: RoomDesktopBrowserOpenTabRequest[] = [];
    const scopedOpenTabs: RoomDesktopBrowserScopedOpenTabRequest[] = [];
    const focusedTabs: string[] = [];
    const snapshots: RoomDesktopBrowserSnapshot[] = [];
    const findResults: RoomDesktopBrowserFindResult[] = [];
    let closeWindowRequestCount = 0;
    let openNewTabCount = 0;
    const appCommands: (AppCommandId | AppShortcutInput)[] = [];
    const shortcut: AppShortcutInput = {
      altKey: false,
      code: "Digit1",
      ctrlKey: true,
      key: "1",
      metaKey: false,
      shiftKey: false,
    };
    const windowStates: RoomDesktopWindowState[] = [];
    const state: RoomDesktopBrowserState = {
      tabId: "browser:a",
      url: "https://example.com/",
      title: "Example",
      isLoading: false,
      canGoBack: false,
      canGoForward: true,
      errorText: null,
    };
    const openTab: RoomDesktopBrowserOpenTabRequest = {
      url: "https://example.com/popup",
    };
    const scopedOpenTab: RoomDesktopBrowserScopedOpenTabRequest = {
      tabId: "browser:a",
      url: "https://example.com/scoped-popup",
    };
    const snapshot: RoomDesktopBrowserSnapshot = {
      tabId: "browser:a",
      dataUrl: null,
    };
    const findResult: RoomDesktopBrowserFindResult = {
      tabId: "browser:a",
      requestId: 3,
      activeMatchOrdinal: 1,
      matches: 4,
      finalUpdate: true,
    };

    api.browser.onState((nextState) => {
      states.push(nextState);
    });
    api.browser.onOpenTab((request) => {
      openTabs.push(request);
    });
    api.browser.onScopedOpenTab?.((request) => {
      scopedOpenTabs.push(request);
    });
    api.browser.onFocus?.((tabId) => {
      focusedTabs.push(tabId);
    });
    api.browser.onSnapshot?.((nextSnapshot) => {
      snapshots.push(nextSnapshot);
    });
    api.browser.onFindResult?.((result) => {
      findResults.push(result);
    });
    api.onOpenNewTab?.(() => {
      openNewTabCount += 1;
    });
    api.onAppCommand?.((command) => {
      appCommands.push(command);
    });
    api.onCloseWindowRequest?.(() => {
      closeWindowRequestCount += 1;
      return true;
    });
    api.onWindowStateChange?.((windowState) => {
      windowStates.push(windowState);
    });

    emitIpcPayload({
      channel: ROOM_DESKTOP_BROWSER_STATE_CHANNEL,
      payload: { ...state, extra: true },
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_BROWSER_OPEN_TAB_CHANNEL,
      payload: { url: "" },
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_BROWSER_SCOPED_OPEN_TAB_CHANNEL,
      payload: { tabId: "", url: "https://example.com/scoped-popup" },
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_BROWSER_FOCUSED_CHANNEL,
      payload: { tabId: "", extra: true },
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_BROWSER_SNAPSHOT_CHANNEL,
      payload: { tabId: "browser:a", dataUrl: 42 },
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_BROWSER_FIND_RESULT_CHANNEL,
      payload: { ...findResult, matches: -1 },
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_BROWSER_FIND_RESULT_CHANNEL,
      payload: { ...findResult, selectionArea: {} },
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_WINDOW_STATE_CHANGED_CHANNEL,
      payload: { isFullScreen: false, extra: true },
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_BROWSER_STATE_CHANNEL,
      payload: state,
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_BROWSER_OPEN_TAB_CHANNEL,
      payload: openTab,
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_BROWSER_SCOPED_OPEN_TAB_CHANNEL,
      payload: scopedOpenTab,
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_BROWSER_FOCUSED_CHANNEL,
      payload: { tabId: "browser:a" },
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_BROWSER_SNAPSHOT_CHANNEL,
      payload: snapshot,
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_BROWSER_FIND_RESULT_CHANNEL,
      payload: findResult,
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_WINDOW_STATE_CHANGED_CHANNEL,
      payload: { isFullScreen: true },
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_OPEN_NEW_TAB_CHANNEL,
      payload: null,
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_APP_COMMAND_CHANNEL,
      payload: "not-a-command",
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_APP_COMMAND_CHANNEL,
      payload: "thread.new",
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_APP_COMMAND_CHANNEL,
      payload: { ...shortcut, extra: true },
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_APP_COMMAND_CHANNEL,
      payload: shortcut,
    });
    emitIpcPayload({
      channel: ROOM_DESKTOP_CLOSE_WINDOW_REQUEST_CHANNEL,
      payload: null,
    });

    expect(states).toEqual([state]);
    expect(openTabs).toEqual([openTab]);
    expect(scopedOpenTabs).toEqual([scopedOpenTab]);
    expect(focusedTabs).toEqual(["browser:a"]);
    expect(snapshots).toEqual([snapshot]);
    expect(findResults).toEqual([findResult]);
    expect(windowStates).toEqual([{ isFullScreen: true }]);
    expect(closeWindowRequestCount).toBe(1);
    expect(openNewTabCount).toBe(1);
    expect(appCommands).toEqual(["thread.new", shortcut]);
    expect(electronMock.sendCalls).toContainEqual({
      channel: ROOM_DESKTOP_CLOSE_WINDOW_RESPONSE_CHANNEL,
      payload: true,
    });
  });

  it("routes the log viewer request to main and mirrors its availability", async () => {
    await api.openServerDaemonLogs?.();
    expect(electronMock.invokeCalls).toContain(
      ROOM_DESKTOP_OPEN_SERVER_DAEMON_LOGS_CHANNEL,
    );

    expect(api.serverDaemonLogsAvailable).toBeUndefined();
    emitIpcPayload({
      channel: ROOM_DESKTOP_INFO_CHANGED_CHANNEL,
      payload: {
        lastCheckedAt: null,
        latestVersion: null,
        pendingVersion: null,
        platform: "macos",
        serverDaemonLogsAvailable: true,
        updateAvailable: false,
        updateDownloaded: false,
        version: "0.0.0-test",
      },
    });
    expect(api.serverDaemonLogsAvailable).toBe(true);
  });

  it("returns main's answer for external links, so sign-in learns the browser didn't open", async () => {
    await expect(
      api.openExternalUrl("https://www.cloudroom.dev/desktop"),
    ).resolves.toBe(false);
    expect(electronMock.invokeCalls).toContain(
      ROOM_DESKTOP_OPEN_EXTERNAL_URL_CHANNEL,
    );
  });

  it("answers unhandled close-window requests so main closes the window", () => {
    emitIpcPayload({
      channel: ROOM_DESKTOP_CLOSE_WINDOW_REQUEST_CHANNEL,
      payload: null,
    });

    expect(electronMock.sendCalls).toContainEqual({
      channel: ROOM_DESKTOP_CLOSE_WINDOW_RESPONSE_CHANNEL,
      payload: false,
    });
  });
});
