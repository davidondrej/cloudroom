import { contextBridge, ipcRenderer, webFrame } from "electron";
import { appCommandIdSchema, appShortcutInputSchema } from "@cloudroom/domain";
import {
  desktopBrowserImportOutcomeSchema,
  desktopBrowserImportSourceSchema,
} from "@cloudroom/host-daemon-contract";
import { z } from "zod";
import {
  roomDesktopBrowserFindResultSchema,
  roomDesktopBrowserOpenTabRequestSchema,
  roomDesktopBrowserScopedOpenTabRequestSchema,
  roomDesktopBrowserTabRefSchema,
  roomDesktopBrowserSnapshotSchema,
  roomDesktopBrowserStateSchema,
  roomDesktopBrowserTargetSchema,
  roomDesktopBrowserControlStateSchema,
  roomDesktopBrowserRevealRequestSchema,
  roomDesktopPageToolsMessageSchema,
  type RoomDesktopBrowserControlState,
  type RoomDesktopBrowserRevealRequest,
  roomDesktopInfoSchema,
  roomDesktopWindowStateSchema,
  roomDesktopTalkBarActionSchema,
  type RoomDesktopTalkBarAction,
  type RoomDesktopApi,
  type RoomDesktopAppCommandHandler,
  type RoomDesktopBrowserApi,
  type RoomDesktopBrowserFindResultHandler,
  type RoomDesktopBrowserOpenTabHandler,
  type RoomDesktopBrowserScopedOpenTabHandler,
  type RoomDesktopBrowserFocusHandler,
  type RoomDesktopBrowserSnapshotHandler,
  type RoomDesktopBrowserStateHandler,
  type RoomDesktopBrowserUnsubscribe,
  type RoomDesktopBrowserViewBounds,
  type RoomDesktopCloseWindowRequestHandler,
  type RoomDesktopInfo,
  type RoomDesktopInfoChangeHandler,
  type RoomDesktopInfoUnsubscribe,
  type RoomDesktopOpenLinkHandler,
  type RoomDesktopOpenNewTabHandler,
  type RoomDesktopPageToolsMessage,
  type RoomDesktopTheme,
  type RoomDesktopWindowState,
  type RoomDesktopWindowStateChangeHandler,
} from "@cloudroom/desktop-contract";
import {
  ROOM_DESKTOP_CHECK_FOR_UPDATES_CHANNEL,
  ROOM_DESKTOP_GET_INFO_CHANNEL,
  ROOM_DESKTOP_INFO_CHANGED_CHANNEL,
  ROOM_DESKTOP_INSTALL_UPDATE_CHANNEL,
  ROOM_DESKTOP_MOVE_TO_APPLICATIONS_CHANNEL,
  ROOM_DESKTOP_OPEN_EXTERNAL_URL_CHANNEL,
  ROOM_DESKTOP_SET_OPEN_AT_LOGIN_CHANNEL,
  ROOM_DESKTOP_SET_THEME_CHANNEL,
  ROOM_DESKTOP_FOCUS_WINDOW_CHANNEL,
  ROOM_DESKTOP_SET_BADGE_COUNT_CHANNEL,
} from "./desktop-update-ipc.js";
import {
  ROOM_DESKTOP_BROWSER_ATTACH_CHANNEL,
  ROOM_DESKTOP_BROWSER_TARGET_CHANNEL,
  ROOM_DESKTOP_BROWSER_GET_CONTROL_CHANNEL,
  ROOM_DESKTOP_BROWSER_CONTROL_CHANNEL,
  ROOM_DESKTOP_BROWSER_RELEASE_CONTROL_CHANNEL,
  ROOM_DESKTOP_BROWSER_REVEAL_CHANNEL,
  ROOM_DESKTOP_BROWSER_DETACH_CHANNEL,
  ROOM_DESKTOP_BROWSER_FOCUS_CHANNEL,
  ROOM_DESKTOP_BROWSER_FOCUSED_CHANNEL,
  ROOM_DESKTOP_BROWSER_FIND_IN_PAGE_CHANNEL,
  ROOM_DESKTOP_BROWSER_FIND_RESULT_CHANNEL,
  ROOM_DESKTOP_BROWSER_GO_BACK_CHANNEL,
  ROOM_DESKTOP_BROWSER_GO_FORWARD_CHANNEL,
  ROOM_DESKTOP_BROWSER_NAVIGATE_CHANNEL,
  ROOM_DESKTOP_BROWSER_OPEN_TAB_CHANNEL,
  ROOM_DESKTOP_BROWSER_REFRESH_IF_CHANGED_CHANNEL,
  ROOM_DESKTOP_BROWSER_RELOAD_CHANNEL,
  ROOM_DESKTOP_BROWSER_SCOPED_OPEN_TAB_CHANNEL,
  ROOM_DESKTOP_BROWSER_PAGE_TOOLS_CHANNEL,
  ROOM_DESKTOP_BROWSER_SET_BOUNDS_CHANNEL,
  ROOM_DESKTOP_BROWSER_SET_PAGE_TOOLS_CHANNEL,
  ROOM_DESKTOP_BROWSER_SET_VISIBLE_CHANNEL,
  ROOM_DESKTOP_BROWSER_SET_VISIBLE_WITHOUT_FOCUS_CHANNEL,
  ROOM_DESKTOP_BROWSER_SNAPSHOT_CHANNEL,
  ROOM_DESKTOP_BROWSER_STATE_CHANNEL,
  ROOM_DESKTOP_BROWSER_STILL_CHANNEL,
  ROOM_DESKTOP_BROWSER_STOP_CHANNEL,
  ROOM_DESKTOP_BROWSER_STOP_FIND_IN_PAGE_CHANNEL,
  ROOM_DESKTOP_BROWSER_LIST_IMPORT_SOURCES_CHANNEL,
  ROOM_DESKTOP_BROWSER_IMPORT_COOKIES_CHANNEL,
  ROOM_DESKTOP_BROWSER_OPEN_FULL_DISK_ACCESS_SETTINGS_CHANNEL,
} from "./desktop-browser-ipc.js";
import {
  ROOM_DESKTOP_ADD_IMAGE_TO_CHAT_CHANNEL,
  ROOM_DESKTOP_APP_COMMAND_CHANNEL,
  ROOM_DESKTOP_CLOSE_WINDOW_REQUEST_CHANNEL,
  ROOM_DESKTOP_CLOSE_WINDOW_RESPONSE_CHANNEL,
  ROOM_DESKTOP_AUTO_RELOAD_CHECK_CHANNEL,
  ROOM_DESKTOP_AUTO_RELOAD_RESPONSE_CHANNEL,
  ROOM_DESKTOP_REPORT_FREEZES_CHANNEL,
  ROOM_DESKTOP_SET_RECORDING_DETECT_CHANNEL,
  ROOM_DESKTOP_VOICE_ACTIVE_CHANNEL,
  ROOM_DESKTOP_GET_WINDOW_STATE_CHANNEL,
  ROOM_DESKTOP_OPEN_LINK_CHANNEL,
  ROOM_DESKTOP_TOP_RIGHT_DRAG_CHANNEL,
  ROOM_DESKTOP_OPEN_NEW_TAB_CHANNEL,
  ROOM_DESKTOP_OPEN_COMPUTER_CHANNEL,
  ROOM_DESKTOP_SHOW_THIS_COMPUTER_CHANNEL,
  ROOM_DESKTOP_REFRESH_COMPUTERS_CHANNEL,
  ROOM_DESKTOP_OPEN_SERVER_DAEMON_LOGS_CHANNEL,
  ROOM_DESKTOP_WINDOW_STATE_CHANGED_CHANNEL,
} from "./desktop-window-command-ipc.js";
import {
  getDesktopVersion,
  resolveRoomDesktopPlatform,
} from "./desktop-platform.js";
import { STARTUP_RETRY_CHANNEL } from "./local-view.js";
import {
  TALK_BAR_ACTION_CHANNEL,
  TALK_BAR_LEVEL_CHANNEL,
  TALK_BAR_STATE_CHANNEL,
} from "./talk-bar-ipc.js";

function createInitialDesktopInfo(): RoomDesktopInfo {
  return {
    downloadState: "idle",
    lastCheckedAt: null,
    latestVersion: null,
    pendingVersion: null,
    platform: resolveRoomDesktopPlatform(process.platform),
    updateAvailable: false,
    updateDownloaded: false,
    version: getDesktopVersion(process.env.ROOM_DESKTOP_VERSION),
  };
}

function createInitialDesktopWindowState(): RoomDesktopWindowState {
  return {
    isFullScreen: false,
  };
}

const listeners = new Set<RoomDesktopInfoChangeHandler>();
const appCommandListeners = new Set<RoomDesktopAppCommandHandler>();
const windowStateListeners = new Set<RoomDesktopWindowStateChangeHandler>();
let currentInfo = createInitialDesktopInfo();
let currentWindowState = createInitialDesktopWindowState();
// Bumped by every snapshot request and state event, so a snapshot reply that
// arrives after a newer event can't overwrite it with an older focus state.
let windowStateRevision = 0;

function notifyListeners(): void {
  for (const listener of listeners) {
    listener(currentInfo);
  }
}

function notifyWindowStateListeners(): void {
  for (const listener of windowStateListeners) {
    listener(currentWindowState);
  }
}

function applyDesktopInfoPayload(payload: unknown): RoomDesktopInfo | null {
  const parsed = roomDesktopInfoSchema.safeParse(payload);
  if (!parsed.success) {
    return null;
  }
  currentInfo = parsed.data;
  notifyListeners();
  return currentInfo;
}

function applyDesktopWindowStatePayload(
  payload: unknown,
): RoomDesktopWindowState | null {
  const parsed = roomDesktopWindowStateSchema.safeParse(payload);
  if (!parsed.success) {
    return null;
  }
  currentWindowState = parsed.data;
  notifyWindowStateListeners();
  return currentWindowState;
}

async function invokeDesktopInfo(channel: string): Promise<RoomDesktopInfo> {
  try {
    const payload: unknown = await ipcRenderer.invoke(channel);
    return applyDesktopInfoPayload(payload) ?? currentInfo;
  } catch {
    return currentInfo;
  }
}

async function invokeDesktopWindowState(): Promise<RoomDesktopWindowState> {
  const revision = ++windowStateRevision;
  try {
    const payload: unknown = await ipcRenderer.invoke(
      ROOM_DESKTOP_GET_WINDOW_STATE_CHANNEL,
    );
    if (revision !== windowStateRevision) return currentWindowState;
    return applyDesktopWindowStatePayload(payload) ?? currentWindowState;
  } catch {
    return currentWindowState;
  }
}

async function invokeInstallUpdate(): Promise<void> {
  try {
    await ipcRenderer.invoke(ROOM_DESKTOP_INSTALL_UPDATE_CHANNEL);
  } catch {
    return;
  }
}

const browserStateListeners = new Set<RoomDesktopBrowserStateHandler>();
const browserControlListeners = new Set<
  (state: RoomDesktopBrowserControlState) => void
>();
const browserRevealListeners = new Set<
  (request: RoomDesktopBrowserRevealRequest) => void
>();
const browserOpenTabListeners = new Set<RoomDesktopBrowserOpenTabHandler>();
const browserScopedOpenTabListeners =
  new Set<RoomDesktopBrowserScopedOpenTabHandler>();
const browserFocusListeners = new Set<RoomDesktopBrowserFocusHandler>();
const browserSnapshotListeners = new Set<RoomDesktopBrowserSnapshotHandler>();
const browserPageToolsListeners = new Set<
  (message: RoomDesktopPageToolsMessage) => void
>();
const browserFindResultListeners = new Set<RoomDesktopBrowserFindResultHandler>();
const closeWindowRequestListeners =
  new Set<RoomDesktopCloseWindowRequestHandler>();
const autoReloadCheckListeners = new Set<() => boolean>();
const openNewTabListeners = new Set<RoomDesktopOpenNewTabHandler>();
const addImageToChatListeners = new Set<(imageUrl: string) => void>();
const openLinkListeners = new Set<RoomDesktopOpenLinkHandler>();
const pendingOpenLinks: string[] = [];

function addListener<T>(listeners: Set<T>, listener: T): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function forwardParsed<T>(
  channel: string,
  schema: z.ZodType<T>,
  listeners: Set<(value: T) => void>,
): void {
  ipcRenderer.on(channel, (_event, payload: unknown) => {
    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      return;
    }
    for (const listener of listeners) {
      listener(parsed.data);
    }
  });
}

function browserViewBoundsAtWindowScale(
  bounds: RoomDesktopBrowserViewBounds,
): RoomDesktopBrowserViewBounds {
  const zoomFactor = webFrame.getZoomFactor();
  if (zoomFactor === 1) {
    return bounds;
  }
  const x = Math.round(bounds.x * zoomFactor);
  const y = Math.round(bounds.y * zoomFactor);
  return {
    x,
    y,
    width: Math.max(0, Math.round((bounds.x + bounds.width) * zoomFactor) - x),
    height: Math.max(
      0,
      Math.round((bounds.y + bounds.height) * zoomFactor) - y,
    ),
  };
}

const roomBrowserApi: RoomDesktopBrowserApi = {
  async getTarget() {
    return roomDesktopBrowserTargetSchema
      .nullable()
      .parse(await ipcRenderer.invoke(ROOM_DESKTOP_BROWSER_TARGET_CHANNEL));
  },
  async getControl(tabId) {
    return roomDesktopBrowserControlStateSchema.nullable().parse(
      await ipcRenderer.invoke(ROOM_DESKTOP_BROWSER_GET_CONTROL_CHANNEL, {
        tabId,
      }),
    );
  },
  releaseControl(tabId) {
    ipcRenderer.send(ROOM_DESKTOP_BROWSER_RELEASE_CONTROL_CHANNEL, { tabId });
  },
  onControl(listener) {
    return addListener(browserControlListeners, listener);
  },
  onReveal(listener) {
    return addListener(browserRevealListeners, listener);
  },
  attach(request): void {
    ipcRenderer.send(ROOM_DESKTOP_BROWSER_ATTACH_CHANNEL, {
      ...request,
      bounds: browserViewBoundsAtWindowScale(request.bounds),
    });
  },
  detach(tabId): void {
    ipcRenderer.send(ROOM_DESKTOP_BROWSER_DETACH_CHANNEL, { tabId });
  },
  navigate(request): void {
    ipcRenderer.send(ROOM_DESKTOP_BROWSER_NAVIGATE_CHANNEL, request);
  },
  goBack(tabId): void {
    ipcRenderer.send(ROOM_DESKTOP_BROWSER_GO_BACK_CHANNEL, { tabId });
  },
  goForward(tabId): void {
    ipcRenderer.send(ROOM_DESKTOP_BROWSER_GO_FORWARD_CHANNEL, { tabId });
  },
  reload(tabId): void {
    ipcRenderer.send(ROOM_DESKTOP_BROWSER_RELOAD_CHANNEL, { tabId });
  },
  refreshIfChanged(tabId): void {
    ipcRenderer.send(ROOM_DESKTOP_BROWSER_REFRESH_IF_CHANGED_CHANNEL, { tabId });
  },
  stop(tabId): void {
    ipcRenderer.send(ROOM_DESKTOP_BROWSER_STOP_CHANNEL, { tabId });
  },
  focus(tabId): void {
    ipcRenderer.send(ROOM_DESKTOP_BROWSER_FOCUS_CHANNEL, { tabId });
  },
  setBounds(request): void {
    ipcRenderer.send(ROOM_DESKTOP_BROWSER_SET_BOUNDS_CHANNEL, {
      ...request,
      bounds: browserViewBoundsAtWindowScale(request.bounds),
    });
  },
  setVisible(request): void {
    ipcRenderer.send(ROOM_DESKTOP_BROWSER_SET_VISIBLE_CHANNEL, request);
  },
  setVisibleWithoutFocus(request): void {
    ipcRenderer.send(
      ROOM_DESKTOP_BROWSER_SET_VISIBLE_WITHOUT_FOCUS_CHANNEL,
      request,
    );
  },
  onState(listener): RoomDesktopBrowserUnsubscribe {
    return addListener(browserStateListeners, listener);
  },
  onOpenTab(listener): RoomDesktopBrowserUnsubscribe {
    return addListener(browserOpenTabListeners, listener);
  },
  onScopedOpenTab(listener): RoomDesktopBrowserUnsubscribe {
    return addListener(browserScopedOpenTabListeners, listener);
  },
  onFocus(listener): RoomDesktopBrowserUnsubscribe {
    return addListener(browserFocusListeners, listener);
  },
  onSnapshot(listener): RoomDesktopBrowserUnsubscribe {
    return addListener(browserSnapshotListeners, listener);
  },
  async captureStill(tabId) {
    return z.string().nullable().parse(await ipcRenderer.invoke(ROOM_DESKTOP_BROWSER_STILL_CHANNEL, { tabId }));
  },
  setPageTools(request): void {
    ipcRenderer.send(ROOM_DESKTOP_BROWSER_SET_PAGE_TOOLS_CHANNEL, request);
  },
  onPageTools(listener): RoomDesktopBrowserUnsubscribe {
    return addListener(browserPageToolsListeners, listener);
  },
  findInPage(request): void {
    ipcRenderer.send(ROOM_DESKTOP_BROWSER_FIND_IN_PAGE_CHANNEL, request);
  },
  stopFindInPage(request): void {
    ipcRenderer.send(ROOM_DESKTOP_BROWSER_STOP_FIND_IN_PAGE_CHANNEL, request);
  },
  onFindResult(listener): RoomDesktopBrowserUnsubscribe {
    return addListener(browserFindResultListeners, listener);
  },
  ...(process.platform === "win32" ? {} : browserImportApi()),
};

function browserImportApi(): Pick<
  RoomDesktopBrowserApi,
  "listImportSources" | "importCookies" | "openFullDiskAccessSettings"
> {
  return {
    async listImportSources() {
      const payload: unknown = await ipcRenderer.invoke(
        ROOM_DESKTOP_BROWSER_LIST_IMPORT_SOURCES_CHANNEL,
      );
      return z
        .object({ sources: z.array(desktopBrowserImportSourceSchema) })
        .parse(payload);
    },
    async importCookies(request) {
      const payload: unknown = await ipcRenderer.invoke(
        ROOM_DESKTOP_BROWSER_IMPORT_COOKIES_CHANNEL,
        request,
      );
      return desktopBrowserImportOutcomeSchema.parse(payload);
    },
    openFullDiskAccessSettings() {
      ipcRenderer.send(
        ROOM_DESKTOP_BROWSER_OPEN_FULL_DISK_ACCESS_SETTINGS_CHANNEL,
      );
    },
  };
}

const talkBarListeners = new Set<(action: RoomDesktopTalkBarAction) => void>();
/** What came before the app was there to listen, for the newest opening. */
let earlyTalkBarActions: RoomDesktopTalkBarAction[] = [];
ipcRenderer.on(TALK_BAR_ACTION_CHANNEL, (_event, payload: unknown) => {
  const action = roomDesktopTalkBarActionSchema.safeParse(payload);
  if (!action.success) return;
  if (talkBarListeners.size === 0) {
    if (action.data.type === "open") earlyTalkBarActions = [];
    earlyTalkBarActions.push(action.data);
    if (action.data.type === "cancel") earlyTalkBarActions = [];
  }
  for (const listener of talkBarListeners) listener(action.data);
});

const roomDesktopApi: RoomDesktopApi = {
  browser: roomBrowserApi,
  talkBar: {
    onAction(listener) {
      const stop = addListener(talkBarListeners, listener);
      for (const action of earlyTalkBarActions.splice(0)) listener(action);
      return stop;
    },
    update: (state) => ipcRenderer.send(TALK_BAR_STATE_CHANNEL, state),
    level: (level) => ipcRenderer.send(TALK_BAR_LEVEL_CHANNEL, level),
  },
  get lastCheckedAt() {
    return currentInfo.lastCheckedAt;
  },
  get latestVersion() {
    return currentInfo.latestVersion;
  },
  get openAtLogin() {
    return currentInfo.openAtLogin;
  },
  get pendingVersion() {
    return currentInfo.pendingVersion;
  },
  platform: resolveRoomDesktopPlatform(process.platform),
  get recordingApp() {
    return currentInfo.recordingApp;
  },
  get serverDaemonLogsAvailable() {
    return currentInfo.serverDaemonLogsAvailable;
  },
  get updateAvailable() {
    return currentInfo.updateAvailable;
  },
  get updateDownloaded() {
    return currentInfo.updateDownloaded;
  },
  version: currentInfo.version,
  checkForUpdates() {
    return invokeDesktopInfo(ROOM_DESKTOP_CHECK_FOR_UPDATES_CHANNEL);
  },
  getInfo() {
    return invokeDesktopInfo(ROOM_DESKTOP_GET_INFO_CHANNEL);
  },
  getWindowState() {
    return invokeDesktopWindowState();
  },
  getZoomFactor() {
    return webFrame.getZoomFactor();
  },
  installUpdate() {
    return invokeInstallUpdate();
  },
  moveToApplications() {
    return ipcRenderer
      .invoke(ROOM_DESKTOP_MOVE_TO_APPLICATIONS_CHANNEL)
      .then((moved: unknown) => moved === true, () => false);
  },
  setOpenAtLogin(enabled: boolean) {
    return ipcRenderer
      .invoke(ROOM_DESKTOP_SET_OPEN_AT_LOGIN_CHANNEL, enabled)
      .then((result: unknown) =>
        typeof result === "boolean" ? result : (currentInfo.openAtLogin ?? false),
      );
  },
  onChange(listener: RoomDesktopInfoChangeHandler): RoomDesktopInfoUnsubscribe {
    return addListener(listeners, listener);
  },
  onWindowStateChange(
    listener: RoomDesktopWindowStateChangeHandler,
  ): RoomDesktopInfoUnsubscribe {
    return addListener(windowStateListeners, listener);
  },
  onOpenNewTab(listener): RoomDesktopInfoUnsubscribe {
    return addListener(openNewTabListeners, listener);
  },
  onOpenLink(listener): RoomDesktopInfoUnsubscribe {
    const unsubscribe = addListener(openLinkListeners, listener);
    for (const url of pendingOpenLinks.splice(0)) listener(url);
    return unsubscribe;
  },
  onTopRightWindowDrag(listener): RoomDesktopInfoUnsubscribe {
    const handler = (_event: unknown, position: unknown) => {
      if (typeof position === "string") listener(position);
    };
    ipcRenderer.on(ROOM_DESKTOP_TOP_RIGHT_DRAG_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(ROOM_DESKTOP_TOP_RIGHT_DRAG_CHANNEL, handler);
    };
  },
  onAppCommand(listener): RoomDesktopInfoUnsubscribe {
    return addListener(appCommandListeners, listener);
  },
  onAddImageToChat(listener): RoomDesktopInfoUnsubscribe {
    return addListener(addImageToChatListeners, listener);
  },
  onCloseWindowRequest(listener): RoomDesktopInfoUnsubscribe {
    return addListener(closeWindowRequestListeners, listener);
  },
  onAutoReloadCheck(listener): RoomDesktopInfoUnsubscribe {
    return addListener(autoReloadCheckListeners, listener);
  },
  reportRendererFreezes(freezeCount: number): void {
    ipcRenderer.send(ROOM_DESKTOP_REPORT_FREEZES_CHANNEL, freezeCount);
  },
  setRecordingDetect(enabled: boolean): void {
    ipcRenderer.send(ROOM_DESKTOP_SET_RECORDING_DETECT_CHANNEL, enabled);
  },
  setVoiceActive(active: boolean): void {
    ipcRenderer.send(ROOM_DESKTOP_VOICE_ACTIVE_CHANNEL, active);
  },
  openExternalUrl(url: string): Promise<boolean> {
    return ipcRenderer.invoke(ROOM_DESKTOP_OPEN_EXTERNAL_URL_CHANNEL, url);
  },
  async openComputer(handle: string | null): Promise<void> {
    await ipcRenderer.invoke(ROOM_DESKTOP_OPEN_COMPUTER_CHANNEL, handle);
  },
  async showThisComputer(): Promise<void> {
    await ipcRenderer.invoke(ROOM_DESKTOP_SHOW_THIS_COMPUTER_CHANNEL);
  },
  refreshComputers(): void {
    ipcRenderer.send(ROOM_DESKTOP_REFRESH_COMPUTERS_CHANNEL);
  },
  async openServerDaemonLogs(): Promise<void> {
    await ipcRenderer.invoke(ROOM_DESKTOP_OPEN_SERVER_DAEMON_LOGS_CHANNEL);
  },
  setTheme(theme: RoomDesktopTheme): void {
    ipcRenderer.send(ROOM_DESKTOP_SET_THEME_CHANNEL, theme);
  },
  setBadgeCount(count: number): void {
    ipcRenderer.send(ROOM_DESKTOP_SET_BADGE_COUNT_CHANNEL, count);
  },
  focusWindow(): void {
    ipcRenderer.send(ROOM_DESKTOP_FOCUS_WINDOW_CHANNEL);
  },
};

ipcRenderer.on(ROOM_DESKTOP_INFO_CHANGED_CHANNEL, (_event, payload: unknown) => {
  applyDesktopInfoPayload(payload);
});

ipcRenderer.on(
  ROOM_DESKTOP_WINDOW_STATE_CHANGED_CHANNEL,
  (_event, payload: unknown) => {
    windowStateRevision += 1;
    applyDesktopWindowStatePayload(payload);
  },
);

ipcRenderer.on(ROOM_DESKTOP_OPEN_LINK_CHANNEL, (_event, payload: unknown) => {
  if (typeof payload !== "string") return;
  if (openLinkListeners.size === 0) pendingOpenLinks.push(payload);
  for (const listener of openLinkListeners) listener(payload);
});

ipcRenderer.on(ROOM_DESKTOP_OPEN_NEW_TAB_CHANNEL, () => {
  for (const listener of openNewTabListeners) {
    listener();
  }
});

forwardParsed(
  ROOM_DESKTOP_APP_COMMAND_CHANNEL,
  z.union([appCommandIdSchema, appShortcutInputSchema]),
  appCommandListeners,
);

forwardParsed(
  ROOM_DESKTOP_ADD_IMAGE_TO_CHAT_CHANNEL,
  z.string().min(1),
  addImageToChatListeners,
);

ipcRenderer.on(ROOM_DESKTOP_CLOSE_WINDOW_REQUEST_CHANNEL, () => {
  let handled = false;
  for (const listener of closeWindowRequestListeners) {
    handled = listener() || handled;
  }
  ipcRenderer.send(ROOM_DESKTOP_CLOSE_WINDOW_RESPONSE_CHANNEL, handled);
});

ipcRenderer.on(ROOM_DESKTOP_AUTO_RELOAD_CHECK_CHANNEL, () => {
  let allowed = autoReloadCheckListeners.size > 0;
  for (const listener of autoReloadCheckListeners) {
    try {
      if (!listener()) allowed = false;
    } catch {
      allowed = false;
    }
  }
  ipcRenderer.send(ROOM_DESKTOP_AUTO_RELOAD_RESPONSE_CHANNEL, allowed);
});

forwardParsed(
  ROOM_DESKTOP_BROWSER_STATE_CHANNEL,
  roomDesktopBrowserStateSchema,
  browserStateListeners,
);

forwardParsed(
  ROOM_DESKTOP_BROWSER_CONTROL_CHANNEL,
  roomDesktopBrowserControlStateSchema,
  browserControlListeners,
);

forwardParsed(
  ROOM_DESKTOP_BROWSER_REVEAL_CHANNEL,
  roomDesktopBrowserRevealRequestSchema,
  browserRevealListeners,
);

ipcRenderer.on(
  ROOM_DESKTOP_BROWSER_FOCUSED_CHANNEL,
  (_event, payload: unknown) => {
    const parsed = roomDesktopBrowserTabRefSchema.safeParse(payload);
    if (!parsed.success) {
      return;
    }
    for (const listener of browserFocusListeners) {
      listener(parsed.data.tabId);
    }
  },
);

forwardParsed(
  ROOM_DESKTOP_BROWSER_OPEN_TAB_CHANNEL,
  roomDesktopBrowserOpenTabRequestSchema,
  browserOpenTabListeners,
);

forwardParsed(
  ROOM_DESKTOP_BROWSER_SCOPED_OPEN_TAB_CHANNEL,
  roomDesktopBrowserScopedOpenTabRequestSchema,
  browserScopedOpenTabListeners,
);

forwardParsed(
  ROOM_DESKTOP_BROWSER_SNAPSHOT_CHANNEL,
  roomDesktopBrowserSnapshotSchema,
  browserSnapshotListeners,
);

forwardParsed(
  ROOM_DESKTOP_BROWSER_PAGE_TOOLS_CHANNEL,
  roomDesktopPageToolsMessageSchema,
  browserPageToolsListeners,
);

forwardParsed(
  ROOM_DESKTOP_BROWSER_FIND_RESULT_CHANNEL,
  roomDesktopBrowserFindResultSchema,
  browserFindResultListeners,
);

if (typeof window !== "undefined" && typeof document !== "undefined") {
  window.addEventListener("DOMContentLoaded", () => {
    document
      .querySelector('[data-testid="room-startup-retry"]')
      ?.addEventListener("click", () => {
        ipcRenderer.send(STARTUP_RETRY_CHANNEL);
      });
  });
}

void invokeDesktopInfo(ROOM_DESKTOP_GET_INFO_CHANNEL);
void invokeDesktopWindowState();

contextBridge.exposeInMainWorld("roomDesktop", roomDesktopApi);
// Compat: keep window.bbDesktop for remote servers running older frontends.
contextBridge.exposeInMainWorld("bbDesktop", roomDesktopApi);
