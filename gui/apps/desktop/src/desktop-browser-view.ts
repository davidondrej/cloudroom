import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, renameSync, statSync } from "node:fs";
import { rm, utimes } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { captureDesktopBrowserPage } from "./desktop-browser-capture.js";
import {
  BaseWindow,
  BrowserWindow,
  Menu,
  WebContentsView,
  session,
  type BrowserWindowConstructorOptions,
  type Cookie,
  type FilesystemPermissionRequest,
  type NativeImage,
  type RestoreOptions,
  type Session,
  type WebContents,
  type WebPreferences,
} from "electron";
import {
  ROOM_DESKTOP_BROWSER_MAX_SNAPSHOT_DATA_URL_LENGTH,
  ROOM_DESKTOP_BROWSER_MAX_TITLE_LENGTH,
  ROOM_DESKTOP_BROWSER_MAX_URL_LENGTH,
  clampRoomDesktopBrowserViewBounds,
  roomDesktopPageToolsEventSchema,
  type RoomDesktopBrowserAttachRequest,
  type RoomDesktopBrowserFindInPageRequest,
  type RoomDesktopBrowserFindResult,
  type RoomDesktopBrowserNavigateRequest,
  type RoomDesktopBrowserOpenTabRequest,
  type RoomDesktopBrowserScopedOpenTabRequest,
  type RoomDesktopBrowserSetBoundsRequest,
  type RoomDesktopBrowserSetVisibleRequest,
  type RoomDesktopBrowserSnapshot,
  type RoomDesktopBrowserState,
  type RoomDesktopBrowserControlState,
  type RoomDesktopBrowserRevealRequest,
  type RoomDesktopBrowserTabRef,
  type RoomDesktopBrowserStopFindInPageRequest,
  type RoomDesktopBrowserViewportBounds,
  type RoomDesktopBrowserViewBounds,
  type RoomDesktopPageToolsMessage,
  type RoomDesktopPageToolsState,
  type RoomDesktopSetPageToolsRequest,
} from "@cloudroom/desktop-contract";
import type { AppShortcutInput } from "@cloudroom/domain";
import { SAVED_BROWSER_PROFILE_PREFIX } from "@cloudroom/host-daemon-contract";
import type { DesktopBrowserShortcut } from "./desktop-browser-shortcuts.js";
import {
  PAGE_TOOLS_EVENT_CHANNEL,
  PAGE_TOOLS_REFRESH_CHANNEL,
  PAGE_TOOLS_STATE_CHANNEL,
  ROOM_DESKTOP_BROWSER_FIND_RESULT_CHANNEL,
  ROOM_DESKTOP_BROWSER_OPEN_TAB_CHANNEL,
  ROOM_DESKTOP_BROWSER_PAGE_TOOLS_CHANNEL,
  ROOM_DESKTOP_BROWSER_FOCUSED_CHANNEL,
  ROOM_DESKTOP_BROWSER_SCOPED_OPEN_TAB_CHANNEL,
  ROOM_DESKTOP_BROWSER_SNAPSHOT_CHANNEL,
  ROOM_DESKTOP_BROWSER_STATE_CHANNEL,
} from "./desktop-browser-ipc.js";
import {
  evaluatePopupRate,
  isAllowedBrowserUrl,
  isLoopbackHostname,
} from "./desktop-browser-policy.js";

const POPUP_RATE_WINDOW_MS = 10_000;
const POPUP_RATE_MAX_IN_WINDOW = 3;
const POPUP_MAX_OPEN_PER_TAB = 3;
const POPUP_MAX_OPEN_GLOBAL = 8;
const POPUP_DEFAULT_WIDTH = 520;
const POPUP_DEFAULT_HEIGHT = 700;
const POPUP_MIN_WIDTH = 320;
const POPUP_MIN_HEIGHT = 240;
const POPUP_MAX_WIDTH = 960;
const POPUP_MAX_HEIGHT = 900;

const RESIZE_SNAPSHOT_HIDE_CAP_MS = 80;
const RESIZE_SNAPSHOT_JPEG_QUALITY = 70;
/** A card can stay open over its page for minutes, unlike a resize. Drawings go to the agent. */
const STILL_JPEG_QUALITY = 90;
const RENDERER_RECOVERY_DELAY_MS = 250;
const RENDERER_RECOVERY_MAX_ATTEMPTS = 2;
const UNLOAD_SWEEP_MS = 60_000;
const UNLOAD_AFTER_SWEEPS = 5;

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function clampPopupDimension(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}

function isAllowedPopupNavigationUrl(url: string): boolean {
  if (url === "about:blank") {
    return true;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname))
  );
}

function popupWindowTitle(url: string | null): string {
  if (url === null || url === "about:blank" || url.length === 0) {
    return "Cloudroom browser popup";
  }
  try {
    return `Cloudroom browser — ${new URL(url).origin}`;
  } catch {
    return "Cloudroom browser popup";
  }
}

type PopupCreateWindowOptions = BrowserWindowConstructorOptions & {
  webContents?: WebContents;
};

function guardMainFrameNavigation(
  webContents: WebContents,
  isAllowedUrl: (url: string) => boolean,
): void {
  webContents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame && !isAllowedUrl(event.url)) {
      event.preventDefault();
    }
  });
  webContents.on("will-redirect", (event, url, _isInPlace, isMainFrame) => {
    if (isMainFrame && !isAllowedUrl(url)) {
      event.preventDefault();
    }
  });
}

const ROOM_BROWSER_PARTITION = "persist:room-browser";
const LEGACY_BROWSER_PARTITION_DIR = "bb-browser";
const ROOM_BROWSER_PARTITION_DIR = "room-browser";
const AUTOMATION_PARTITION_PREFIX = "room-browser-auto-";
const LEGACY_AUTOMATION_PARTITION_PREFIX = "bb-browser-automation-";
/** One per project. Keeps its logins until nobody used it for 90 days. */
const SAVED_PARTITION_PREFIX = "room-agent-";
const SAVED_PARTITION_IDLE_MS = 90 * 86_400_000;
const SESSION_COOKIE_KEEP_S = 30 * 86_400;

const ERR_ABORTED = -3;

export type DesktopBrowserTabProfile =
  | { kind: "personal" }
  | { kind: "automation"; id: string };

export interface DesktopBrowserNativeTab extends RoomDesktopBrowserState {
  threadId: string;
  generation: string;
  profile: DesktopBrowserTabProfile;
  presentation: "hidden" | "reveal";
}

interface NativeTabScope {
  hostWebContentsId: number;
  threadId: string | null;
}

interface NativeTabRef extends NativeTabScope {
  threadId: string;
  tabId: string;
  generation: string;
}

interface BrowserViewEntry {
  webContents: WebContents;
  view: WebContentsView;
  hostWindow: DesktopBrowserHostWindow;
  threadId: string;
  generation: string;
  profile: DesktopBrowserTabProfile;
  partition: string;
  lastErrorText: string | null;
  desiredBounds: RoomDesktopBrowserViewBounds;
  popupTimestamps: number[];
  popupWindows: Set<BrowserWindow>;
  rendererRecoveryAttempts: number;
  rendererRecoveryState: "healthy" | "pending" | "blocked";
  rendererRecoveryTimer: ReturnType<typeof setTimeout> | null;
  suppressNextFocusNotification: boolean;
  visible: boolean;
  hiddenSweeps: number;
  activeFindRequestId: number | null;
  /** What the page bar shows, and the site it is for. */
  pageTools: { origin: string | null; state: RoomDesktopPageToolsState } | null;
}

export type DesktopBrowserHostWebContentsPayload =
  | RoomDesktopBrowserControlState
  | RoomDesktopBrowserRevealRequest
  | RoomDesktopBrowserState
  | RoomDesktopBrowserOpenTabRequest
  | RoomDesktopBrowserScopedOpenTabRequest
  | RoomDesktopBrowserSnapshot
  | RoomDesktopBrowserTabRef
  | RoomDesktopBrowserFindResult
  | RoomDesktopPageToolsMessage;

export interface DesktopBrowserHostContentBounds {
  height: number;
  width: number;
}

export interface DesktopBrowserHostContentView {
  addChildView(view: WebContentsView): void;
  removeChildView(view: WebContentsView): void;
}

export interface DesktopBrowserHostWebContents {
  id: number;
  isDestroyed(): boolean;
  send(channel: string, payload: DesktopBrowserHostWebContentsPayload): void;
}

export interface DesktopBrowserHostWindow {
  contentView: DesktopBrowserHostContentView;
  getContentBounds(): DesktopBrowserHostContentBounds;
  isDestroyed(): boolean;
  isFocused?(): boolean;
  isMinimized?(): boolean;
  webContents: DesktopBrowserHostWebContents;
}

export interface CreateDesktopBrowserViewManagerArgs {
  dispatchAppShortcut: (
    args: DesktopBrowserShortcut & { hostWebContentsId: number },
  ) => void;
  findShortcutCandidates: (
    input: AppShortcutInput,
  ) => DesktopBrowserShortcut | null;
  focusHostWebContents: (hostWebContentsId: number) => void;
  isLiteMode?: () => boolean;
  /** Draws the page bar. Without it, pages get none. */
  pageToolsPreloadPath?: string;
  partition?: string;
  /** Electron's sessionData path; when set, temporary automation partitions left by earlier runs are deleted. */
  sessionDataPath?: string;
}

interface HostScopedRequestArgs<TRequest> {
  hostWindow: DesktopBrowserHostWindow;
  request: TRequest;
}

interface HostScopedTabArgs {
  hostWindow: DesktopBrowserHostWindow;
  tabId: string;
}

interface CreateEntryArgs {
  desiredBounds: RoomDesktopBrowserViewBounds;
  hostWindow: DesktopBrowserHostWindow;
  tabId: string;
  threadId: string;
  profile: DesktopBrowserTabProfile;
}

/** What brings back a tab that Lite mode unloaded. */
interface UnloadedTab extends Pick<CreateEntryArgs, "desiredBounds"> {
  history: RestoreOptions;
  /** Still listed, or the server takes it for closed and deletes it. */
  listed: DesktopBrowserNativeTab;
}

interface HostWindowViewportBoundsArgs {
  hostWindow: DesktopBrowserHostWindow;
}

interface SetEntryDesiredBoundsArgs {
  bounds: RoomDesktopBrowserViewBounds;
  entry: BrowserViewEntry;
  hostWindow: DesktopBrowserHostWindow;
}

export interface DesktopBrowserViewManager {
  createTab(args: {
    hostWindow: DesktopBrowserHostWindow;
    tabId: string;
    threadId: string;
    url: string;
    profile: DesktopBrowserTabProfile;
    viewport: RoomDesktopBrowserViewportBounds;
  }): DesktopBrowserNativeTab;
  listTabs(args: NativeTabScope): DesktopBrowserNativeTab[];
  closeTab(args: NativeTabRef): void;
  captureTab(
    args: NativeTabRef & {
      maxWidth: number;
      maxHeight: number;
      quality: number;
    },
  ): Promise<{ data: Buffer; width: number; height: number }>;
  getAutomationTabs(args: {
    hostWebContentsId: number;
    threadId: string;
  }): Array<{ tabId: string; webContents: WebContents }>;
  subscribeAutomationTabs(listener: () => void): () => void;
  profileSession(profile: DesktopBrowserTabProfile): Session;
  attach(args: HostScopedRequestArgs<RoomDesktopBrowserAttachRequest>): void;
  detach(args: HostScopedTabArgs): void;
  focus(args: HostScopedTabArgs): void;
  navigate(args: HostScopedRequestArgs<RoomDesktopBrowserNavigateRequest>): void;
  goBack(args: HostScopedTabArgs): void;
  goForward(args: HostScopedTabArgs): void;
  reload(args: HostScopedTabArgs): void;
  refreshIfChanged(args: HostScopedTabArgs): void;
  stop(args: HostScopedTabArgs): void;
  setBounds(
    args: HostScopedRequestArgs<RoomDesktopBrowserSetBoundsRequest>,
  ): void;
  setVisible(
    args: HostScopedRequestArgs<RoomDesktopBrowserSetVisibleRequest>,
  ): void;
  setVisibleWithoutFocus(
    args: HostScopedRequestArgs<RoomDesktopBrowserSetVisibleRequest>,
  ): void;
  findInPage(
    args: HostScopedRequestArgs<RoomDesktopBrowserFindInPageRequest>,
  ): void;
  stopFindInPage(
    args: HostScopedRequestArgs<RoomDesktopBrowserStopFindInPageRequest>,
  ): void;
  setPageTools(args: HostScopedRequestArgs<RoomDesktopSetPageToolsRequest>): void;
  captureStill(args: HostScopedTabArgs): Promise<string | null>;
  beginWindowResize(hostWindow: DesktopBrowserHostWindow): void;
  endWindowResize(hostWindow: DesktopBrowserHostWindow): void;
  prepareWindowReload(hostWindow: DesktopBrowserHostWindow): void;
  releaseWindow(hostWebContentsId: number): void;
  /** Settles once every saved login is on disk. */
  destroyAll(): Promise<void>;
}

/**
 * Writes a profile's logins to disk. A cookie without an expiry ends with the app, so it gets 30 days.
 * A tab opened meanwhile could change a cookie between the read and the write, so its own close saves instead.
 */
async function saveLogins(
  browserSession: Session,
  inUse: () => boolean,
): Promise<void> {
  const cookies = await browserSession.cookies.get({});
  if (inUse()) return;
  // A cookie listed twice also belongs to a page embedded in another site, and Electron doesn't say which is which.
  // Writing either back could replace the real login.
  const id = ({ name, domain, path }: Cookie) => `${name};${domain};${path}`;
  const ids = cookies.map(id);
  await Promise.allSettled(
    cookies
      .filter(
        (cookie) =>
          cookie.session &&
          ids.indexOf(id(cookie)) === ids.lastIndexOf(id(cookie)),
      )
      .map(({ domain = "", hostOnly, ...cookie }) =>
        browserSession.cookies.set({
          ...cookie,
          ...(hostOnly ? {} : { domain }),
          url: `${cookie.secure ? "https" : "http"}://${domain.replace(/^\./u, "")}${cookie.path ?? "/"}`,
          expirationDate: Date.now() / 1000 + SESSION_COOKIE_KEEP_S,
        }),
      ),
  );
  browserSession.flushStorageData();
  await browserSession.cookies.flushStore();
  // Marks it as used, for the 90-day cleanup.
  const now = new Date();
  if (browserSession.storagePath)
    await utimes(browserSession.storagePath, now, now);
}

function jpegDataUrl(image: NativeImage, quality: number): string {
  return `data:image/jpeg;base64,${image.toJPEG(quality).toString("base64")}`;
}

function browserViewKey(
  hostWindow: DesktopBrowserHostWindow,
  tabId: string,
): string {
  return `${hostWindow.webContents.id}:${tabId}`;
}

function send(
  hostWindow: DesktopBrowserHostWindow,
  channel: string,
  payload: DesktopBrowserHostWebContentsPayload,
): void {
  if (hostWindow.isDestroyed() || hostWindow.webContents.isDestroyed()) {
    return;
  }
  hostWindow.webContents.send(channel, payload);
}

function hostWindowViewportBounds(
  args: HostWindowViewportBoundsArgs,
): RoomDesktopBrowserViewportBounds {
  const contentBounds = args.hostWindow.getContentBounds();
  return {
    width: contentBounds.width,
    height: contentBounds.height,
  };
}

function applyEntryDesiredBounds(
  entry: BrowserViewEntry,
  hostWindow: DesktopBrowserHostWindow,
): void {
  entry.view.setBounds(
    clampRoomDesktopBrowserViewBounds({
      bounds: entry.desiredBounds,
      viewport: hostWindowViewportBounds({ hostWindow }),
    }),
  );
}

function setEntryDesiredBounds(args: SetEntryDesiredBoundsArgs): void {
  args.entry.desiredBounds = args.bounds;
  applyEntryDesiredBounds(args.entry, args.hostWindow);
}

function buildBrowserState(
  tabId: string,
  entry: BrowserViewEntry,
): RoomDesktopBrowserState {
  const webContents = entry.webContents;
  const url = webContents.getURL();
  const rawTitle = webContents.getTitle();
  const title = rawTitle.length > 0 && rawTitle !== url ? rawTitle : null;
  return {
    tabId,
    url: truncate(url, ROOM_DESKTOP_BROWSER_MAX_URL_LENGTH),
    title:
      title === null
        ? null
        : truncate(title, ROOM_DESKTOP_BROWSER_MAX_TITLE_LENGTH),
    isLoading: webContents.isLoadingMainFrame(),
    canGoBack: webContents.navigationHistory.canGoBack(),
    canGoForward: webContents.navigationHistory.canGoForward(),
    errorText:
      entry.lastErrorText === null
        ? null
        : truncate(entry.lastErrorText, ROOM_DESKTOP_BROWSER_MAX_TITLE_LENGTH),
  };
}

export function isAllowedBrowserPermission(permission: string): boolean {
  return permission === "clipboard-sanitized-write";
}

function readableFilePath(
  permission: string,
  details: Partial<FilesystemPermissionRequest>,
): string | null {
  return permission === "fileSystem" &&
    details.fileAccessType === "readable" &&
    details.filePath
    ? details.filePath
    : null;
}

function webOrigin(url: string | undefined): string | null {
  if (url === undefined || !URL.canParse(url)) return null;
  const origin = new URL(url).origin;
  return origin === "null" ? null : origin;
}

/**
 * Permission handlers for one browser session (#2367). A page may read a folder, and anything
 * inside it, only if the user picked it in the native dialog during this app run, on that origin.
 * Saved handles (IndexedDB) from an earlier run and dropped folders stay denied until the user
 * picks the folder again. Writes are always denied.
 */
export function createBrowserPermissionHandlers() {
  // Electron 44 calls the request handler for a file handle only right after a picker pick.
  // Every later use, including a saved handle's, only asks the check handler.
  const pickedFolders = new Map<string, Set<string>>();
  return {
    request: (
      _webContents: unknown,
      permission: string,
      callback: (granted: boolean) => void,
      details: Partial<FilesystemPermissionRequest>,
    ): void => {
      const folder = readableFilePath(permission, details);
      const origin = folder === null ? null : webOrigin(details.requestingUrl);
      if (folder === null || origin === null) {
        callback(isAllowedBrowserPermission(permission));
        return;
      }
      pickedFolders.set(
        origin,
        (pickedFolders.get(origin) ?? new Set()).add(folder),
      );
      callback(true);
    },
    check: (
      _webContents: unknown,
      permission: string,
      requestingOrigin: string,
      details: Partial<FilesystemPermissionRequest>,
    ): boolean => {
      const path = readableFilePath(permission, details);
      if (path === null) return isAllowedBrowserPermission(permission);
      const folders = pickedFolders.get(webOrigin(requestingOrigin) ?? "");
      return [...(folders ?? [])].some((folder) => {
        const inside = relative(folder, path);
        return (
          inside === "" || !(inside.startsWith("..") || isAbsolute(inside))
        );
      });
    },
  };
}

export function createDesktopBrowserViewManager(
  args: CreateDesktopBrowserViewManagerArgs,
): DesktopBrowserViewManager {
  const partition = args.partition ?? ROOM_BROWSER_PARTITION;
  const { pageToolsPreloadPath } = args;
  const entries = new Map<string, BrowserViewEntry>();
  const unloadedTabs = new Map<string, UnloadedTab>();
  const automationTabListeners = new Set<() => void>();
  const popupWindows = new Set<BrowserWindow>();
  const resizingHostIds = new Set<number>();
  const hardenedSessions = new Map<string, Session>();
  let loginsSaved: Promise<void> = Promise.resolve();
  // A temporary automation profile's id is random and never stored, so its partition can't be
  // reopened once its last tab closes or the app restarts. Listed before this run makes any (#1672).
  if (args.sessionDataPath !== undefined) {
    const root = join(args.sessionDataPath, "Partitions");
    const legacyPartitionDir = join(root, LEGACY_BROWSER_PARTITION_DIR);
    const nextPartitionDir = join(root, ROOM_BROWSER_PARTITION_DIR);
    if (existsSync(legacyPartitionDir) && !existsSync(nextPartitionDir)) {
      try {
        renameSync(legacyPartitionDir, nextPartitionDir);
      } catch {}
    }
    let stale: string[] = [];
    try {
      stale = readdirSync(root).filter(
        (name) =>
          name.startsWith(AUTOMATION_PARTITION_PREFIX) ||
          name.startsWith(LEGACY_AUTOMATION_PARTITION_PREFIX) ||
          (name.startsWith(SAVED_PARTITION_PREFIX) &&
            Date.now() - statSync(join(root, name)).mtimeMs >
              SAVED_PARTITION_IDLE_MS),
      );
    } catch {}
    void (async () => {
      for (const name of stale) {
        await rm(join(root, name), { recursive: true, force: true }).catch(
          () => {},
        );
      }
    })();
  }

  function notifyAutomationTabs(): void {
    for (const listener of automationTabListeners) {
      listener();
    }
  }

  function isHostResizing(hostWindow: DesktopBrowserHostWindow): boolean {
    return resizingHostIds.has(hostWindow.webContents.id);
  }

  function applyEntryVisibility(
    entry: BrowserViewEntry,
    hostWindow: DesktopBrowserHostWindow,
  ): void {
    if (entry.webContents.isDestroyed()) {
      return;
    }
    entry.view.setVisible(
      entry.visible &&
        entry.rendererRecoveryState === "healthy" &&
        !isHostResizing(hostWindow),
    );
  }

  function clearEntryRendererRecoveryTimer(entry: BrowserViewEntry): void {
    if (entry.rendererRecoveryTimer !== null) {
      clearTimeout(entry.rendererRecoveryTimer);
      entry.rendererRecoveryTimer = null;
    }
  }

  function resetEntryRendererRecovery(entry: BrowserViewEntry): void {
    clearEntryRendererRecoveryTimer(entry);
    entry.rendererRecoveryAttempts = 0;
    entry.rendererRecoveryState = "healthy";
  }

  function scheduleEntryRendererRecovery(
    entry: BrowserViewEntry,
    hostWindow: DesktopBrowserHostWindow,
    tabId: string,
  ): void {
    if (
      entry.rendererRecoveryState !== "pending" ||
      !entry.visible ||
      entry.rendererRecoveryTimer !== null
    ) {
      return;
    }
    if (entry.rendererRecoveryAttempts >= RENDERER_RECOVERY_MAX_ATTEMPTS) {
      entry.rendererRecoveryState = "blocked";
      entry.lastErrorText = "The page renderer stopped repeatedly";
      pushState(hostWindow, tabId);
      return;
    }
    entry.rendererRecoveryTimer = setTimeout(() => {
      entry.rendererRecoveryTimer = null;
      const webContents = entry.webContents;
      if (
        webContents.isDestroyed() ||
        entry.rendererRecoveryState !== "pending" ||
        !entry.visible
      ) {
        return;
      }
      entry.rendererRecoveryAttempts += 1;
      entry.rendererRecoveryState = "healthy";
      entry.lastErrorText = null;
      webContents.reload();
      applyEntryVisibility(entry, hostWindow);
    }, RENDERER_RECOVERY_DELAY_MS);
  }

  function startResizeSnapshot(
    hostWindow: DesktopBrowserHostWindow,
    tabId: string,
    entry: BrowserViewEntry,
  ): void {
    const hideCap = setTimeout(() => {
      applyEntryVisibility(entry, hostWindow);
    }, RESIZE_SNAPSHOT_HIDE_CAP_MS);
    entry.webContents
      .capturePage()
      .then((image) => {
        if (!isHostResizing(hostWindow) || image.isEmpty()) {
          return;
        }
        send(hostWindow, ROOM_DESKTOP_BROWSER_SNAPSHOT_CHANNEL, {
          tabId,
          dataUrl: jpegDataUrl(image, RESIZE_SNAPSHOT_JPEG_QUALITY),
        });
      })
      .catch(() => {})
      .finally(() => {
        clearTimeout(hideCap);
        applyEntryVisibility(entry, hostWindow);
      });
  }

  function partitionForProfile(profile: DesktopBrowserTabProfile): string {
    if (profile.kind === "personal") return partition;
    const prefix = profile.id.startsWith(SAVED_BROWSER_PROFILE_PREFIX)
      ? SAVED_PARTITION_PREFIX
      : AUTOMATION_PARTITION_PREFIX;
    // 16 hex chars: Windows IndexedDB fails past 260-char paths, and long preview hostnames already use most of them (#1843).
    return `persist:${prefix}${createHash("sha256").update(profile.id).digest("hex").slice(0, 16)}`;
  }

  function ensureHardenedSession(tabPartition: string): Session {
    const existing = hardenedSessions.get(tabPartition);
    if (existing !== undefined) {
      return existing;
    }
    const browserSession = session.fromPartition(tabPartition);
    // Debugger navigations skip will-frame-navigate, so the session itself refuses file: for
    // every frame and initiator: an agent's CDP must not read files its sandbox hides (#2191).
    browserSession.protocol.handle("file", () => Response.error());
    const permissions = createBrowserPermissionHandlers();
    browserSession.setPermissionRequestHandler(permissions.request);
    browserSession.setPermissionCheckHandler(permissions.check);
    browserSession.on("will-download", (event) => {
      event.preventDefault();
    });
    // Chromium-blocked folders (Home, Downloads, ~/Library, %LOCALAPPDATA%) wait for this answer; without it the picker hangs.
    browserSession.on(
      "file-system-access-restricted",
      (_event, _details, callback) => {
        callback("deny");
      },
    );
    hardenedSessions.set(tabPartition, browserSession);
    return browserSession;
  }

  function pushState(
    hostWindow: DesktopBrowserHostWindow,
    tabId: string,
  ): void {
    const entry = entries.get(browserViewKey(hostWindow, tabId));
    if (!entry || entry.webContents.isDestroyed()) {
      return;
    }
    send(
      hostWindow,
      ROOM_DESKTOP_BROWSER_STATE_CHANNEL,
      buildBrowserState(tabId, entry),
    );
  }

  /** A tab that went to another site keeps the bar off it until the app says so. */
  function sendPageTools({
    pageTools,
    visible,
    webContents,
  }: BrowserViewEntry): void {
    const isItsSite = pageTools?.origin === webOrigin(webContents.getURL());
    webContents.send(
      PAGE_TOOLS_STATE_CHANNEL,
      pageTools && isItsSite ? pageTools.state : null,
      visible,
    );
  }

  function loadAgain({ webContents }: BrowserViewEntry): void {
    // A normal reload guesses how long a file stays fresh. While you build a site, that shows old CSS.
    if (isLoopbackHostname(URL.parse(webContents.getURL())?.hostname ?? ""))
      webContents.reloadIgnoringCache();
    else webContents.reload();
  }

  function wirePageTools(
    hostWindow: DesktopBrowserHostWindow,
    tabId: string,
    entry: BrowserViewEntry,
  ): void {
    const { webContents } = entry;
    webContents.on("dom-ready", () => {
      if (entry.pageTools !== null) sendPageTools(entry);
    });
    // Out of sight, an agent may be using it. The page checks again when the user is back.
    webContents.ipc.on(PAGE_TOOLS_REFRESH_CHANNEL, () => {
      if (entry.visible) loadAgain(entry);
    });
    webContents.ipc.handle(
      PAGE_TOOLS_EVENT_CHANNEL,
      async ({ senderFrame }, payload: unknown) => {
        const { data: event } =
          roomDesktopPageToolsEventSchema.safeParse(payload);
        if (
          event === undefined ||
          senderFrame === null ||
          senderFrame.parent !== null ||
          entry.pageTools === null ||
          !entry.visible
        ) {
          return;
        }
        let picture: string | null = null;
        if (event.type === "drawing" && !event.isEmpty) {
          const image = await webContents.capturePage();
          if (image.isEmpty()) return;
          picture = jpegDataUrl(image, STILL_JPEG_QUALITY);
          // A page full of photos on a 5K screen.
          if (picture.length > ROOM_DESKTOP_BROWSER_MAX_SNAPSHOT_DATA_URL_LENGTH)
            picture = jpegDataUrl(image, RESIZE_SNAPSHOT_JPEG_QUALITY);
        }
        send(hostWindow, ROOM_DESKTOP_BROWSER_PAGE_TOOLS_CHANNEL, {
          tabId,
          event,
          picture,
        });
        // What the user types next belongs in the message box.
        if (
          (event.type === "tag" || picture !== null) &&
          hostWindow.isFocused?.() === true
        ) {
          args.focusHostWebContents(hostWindow.webContents.id);
        }
      },
    );
  }

  function hardenedWebPreferences(tabPartition: string): WebPreferences {
    return {
      partition: tabPartition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    };
  }

  function createPopupWindow(
    options: PopupCreateWindowOptions,
    url: string,
    entry: BrowserViewEntry,
  ): WebContents {
    const popupOptions: PopupCreateWindowOptions = {
      center: true,
      frame: true,
      height: clampPopupDimension(
        options.height,
        POPUP_DEFAULT_HEIGHT,
        POPUP_MIN_HEIGHT,
        POPUP_MAX_HEIGHT,
      ),
      show: true,
      transparent: false,
      webContents: options.webContents,
      webPreferences: hardenedWebPreferences(entry.partition),
      width: clampPopupDimension(
        options.width,
        POPUP_DEFAULT_WIDTH,
        POPUP_MIN_WIDTH,
        POPUP_MAX_WIDTH,
      ),
    };
    const popupWindow = new BrowserWindow(popupOptions);
    popupWindows.add(popupWindow);
    entry.popupWindows.add(popupWindow);
    popupWindow.once("closed", () => {
      popupWindows.delete(popupWindow);
      entry.popupWindows.delete(popupWindow);
    });
    const popupContents = popupWindow.webContents;
    const updatePopupTitle = (currentUrl: string | null): void => {
      if (!popupWindow.isDestroyed()) {
        popupWindow.setTitle(popupWindowTitle(currentUrl));
      }
    };
    updatePopupTitle(popupContents.getURL());
    guardMainFrameNavigation(popupContents, isAllowedPopupNavigationUrl);
    popupContents.on("did-navigate", (_event, currentUrl) => {
      updatePopupTitle(currentUrl);
    });
    popupContents.on("page-title-updated", (event) => {
      event.preventDefault();
      updatePopupTitle(popupContents.getURL());
    });
    popupContents.setWindowOpenHandler(() => ({ action: "deny" }));
    if (options.webContents === undefined) {
      void popupWindow.loadURL(url);
    }
    return popupContents;
  }

  function wireWebContents(
    hostWindow: DesktopBrowserHostWindow,
    tabId: string,
    entry: BrowserViewEntry,
  ): void {
    const webContents = entry.webContents;
    const key = browserViewKey(hostWindow, tabId);

    webContents.on("destroyed", () => {
      if (entries.get(key) === entry) {
        destroyEntry(hostWindow, key);
      }
    });
    webContents.on("did-navigate", notifyAutomationTabs);
    webContents.on("did-navigate-in-page", notifyAutomationTabs);
    webContents.on("page-title-updated", notifyAutomationTabs);

    webContents.on("focus", () => {
      // macOS lets a hidden view become first responder, so the user's typing would land in
      // another thread's hidden page (#3466). Hand it back after the native focus change ends,
      // and only to a window that already has focus: never raise or activate one.
      if (!entry.visible) {
        setImmediate(() => {
          if (
            entries.get(key) === entry &&
            !entry.visible &&
            !hostWindow.isDestroyed() &&
            hostWindow.isFocused?.() === true
          ) {
            args.focusHostWebContents(hostWindow.webContents.id);
          }
        });
        return;
      }
      if (entry.suppressNextFocusNotification) {
        entry.suppressNextFocusNotification = false;
        return;
      }
      send(hostWindow, ROOM_DESKTOP_BROWSER_FOCUSED_CHANNEL, { tabId });
    });

    webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || input.isAutoRepeat || input.isComposing) {
        return;
      }
      const shortcut: AppShortcutInput = {
        altKey: input.alt,
        code: input.code,
        ctrlKey: input.control,
        key: input.key,
        metaKey: input.meta,
        shiftKey: input.shift,
      };
      const target = args.findShortcutCandidates(shortcut);
      if (target === null) return;
      event.preventDefault();
      // Reload keeps the page focused. Every other command acts on app UI,
      // which only gets the next keystrokes once the host window has focus.
      if (!("command" in target) || target.command !== "browser.reload") {
        args.focusHostWebContents(hostWindow.webContents.id);
      }
      args.dispatchAppShortcut({
        ...target,
        hostWebContentsId: hostWindow.webContents.id,
      });
    });

    guardMainFrameNavigation(webContents, isAllowedBrowserUrl);

    webContents.setWindowOpenHandler((details) => {
      // Automation tabs stay in their isolated profile: never bounce URLs into
      // the user's personal or external browser, or spawn untracked popups.
      if (entry.profile.kind === "automation") {
        return { action: "deny" };
      }
      const opensPopup = details.disposition === "new-window";
      const allowedUrl = opensPopup
        ? isAllowedPopupNavigationUrl(details.url)
        : isAllowedBrowserUrl(details.url);
      const popupCapReached =
        opensPopup &&
        (entry.popupWindows.size >= POPUP_MAX_OPEN_PER_TAB ||
          popupWindows.size >= POPUP_MAX_OPEN_GLOBAL);
      if (!allowedUrl || popupCapReached) {
        return { action: "deny" };
      }
      const decision = evaluatePopupRate({
        timestamps: entry.popupTimestamps,
        now: Date.now(),
        windowMs: POPUP_RATE_WINDOW_MS,
        maxInWindow: POPUP_RATE_MAX_IN_WINDOW,
      });
      entry.popupTimestamps = decision.timestamps;
      if (!decision.allowed) {
        return { action: "deny" };
      }
      if (opensPopup) {
        return {
          action: "allow",
          createWindow: (options) =>
            createPopupWindow(options, details.url, entry),
        };
      }
      send(hostWindow, ROOM_DESKTOP_BROWSER_OPEN_TAB_CHANNEL, {
        url: details.url,
      });
      send(hostWindow, ROOM_DESKTOP_BROWSER_SCOPED_OPEN_TAB_CHANNEL, {
        tabId,
        url: details.url,
      });
      return { action: "deny" };
    });

    webContents.on("context-menu", (_event, params) => {
      if (webContents.isDestroyed()) {
        return;
      }
      const { editFlags } = params;
      const menu = Menu.buildFromTemplate([
        {
          role: "cut",
          enabled: editFlags.canCut,
        },
        {
          role: "copy",
          enabled: editFlags.canCopy && params.selectionText.length > 0,
        },
        {
          role: "paste",
          enabled: editFlags.canPaste,
        },
        { type: "separator" },
        {
          role: "selectAll",
          enabled: editFlags.canSelectAll,
        },
      ]);
      menu.popup();
    });

    webContents.on("found-in-page", (_event, result) => {
      if (result.requestId !== entry.activeFindRequestId) {
        return;
      }
      send(hostWindow, ROOM_DESKTOP_BROWSER_FIND_RESULT_CHANNEL, {
        tabId,
        requestId: result.requestId,
        activeMatchOrdinal: result.activeMatchOrdinal,
        matches: result.matches,
        finalUpdate: result.finalUpdate,
      });
    });

    webContents.on("render-process-gone", (_event, details) => {
      if (webContents.isDestroyed() || webContents.getURL().length === 0) {
        return;
      }
      clearEntryRendererRecoveryTimer(entry);
      entry.rendererRecoveryState = "blocked";
      if (
        details.reason === "launch-failed" ||
        details.reason === "integrity-failure"
      ) {
        entry.lastErrorText = "The page renderer could not start";
        applyEntryVisibility(entry, hostWindow);
        pushState(hostWindow, tabId);
        return;
      }
      entry.rendererRecoveryState = "pending";
      entry.lastErrorText = null;
      applyEntryVisibility(entry, hostWindow);
      scheduleEntryRendererRecovery(entry, hostWindow, tabId);
    });

    const refresh = () => pushState(hostWindow, tabId);
    webContents.on("did-finish-load", () => {
      resetEntryRendererRecovery(entry);
      applyEntryVisibility(entry, hostWindow);
      refresh();
    });
    webContents.on("did-start-loading", refresh);
    webContents.on("did-stop-loading", refresh);
    webContents.on("did-navigate", () => {
      entry.lastErrorText = null;
      refresh();
    });
    webContents.on("did-navigate-in-page", () => {
      refresh();
    });
    webContents.on("did-start-navigation", () => {
      entry.lastErrorText = null;
      refresh();
    });
    webContents.on("page-title-updated", refresh);
    webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame || errorCode === ERR_ABORTED) {
          return;
        }
        entry.lastErrorText =
          errorDescription.length > 0
            ? errorDescription
            : "Failed to load page";
        refresh();
      },
    );
  }

  function createEntry(args: CreateEntryArgs): BrowserViewEntry {
    const tabPartition = partitionForProfile(args.profile);
    ensureHardenedSession(tabPartition);
    const view = new WebContentsView({
      webPreferences: {
        ...hardenedWebPreferences(tabPartition),
        ...(pageToolsPreloadPath ? { preload: pageToolsPreloadPath } : {}),
        backgroundThrottling: args.profile.kind === "personal",
        // A page that loads again by itself must not take the keyboard from the message box.
        focusOnNavigation: false,
      },
    });
    const entry: BrowserViewEntry = {
      view,
      webContents: view.webContents,
      hostWindow: args.hostWindow,
      threadId: args.threadId,
      generation: randomUUID(),
      profile: { ...args.profile },
      partition: tabPartition,
      lastErrorText: null,
      desiredBounds: args.desiredBounds,
      popupTimestamps: [],
      popupWindows: new Set(),
      rendererRecoveryAttempts: 0,
      rendererRecoveryState: "healthy",
      rendererRecoveryTimer: null,
      suppressNextFocusNotification: false,
      visible: false,
      hiddenSweeps: 0,
      activeFindRequestId: null,
      pageTools: null,
    };
    wireWebContents(args.hostWindow, args.tabId, entry);
    if (pageToolsPreloadPath) wirePageTools(args.hostWindow, args.tabId, entry);
    let stage: BaseWindow | null = null;
    if (process.platform === "win32" && args.hostWindow.isMinimized?.()) {
      // Windows never paints a view first added to a minimized window, so every screenshot
      // of it times out (#1771). Showing it once in a never-shown window fixes that for good.
      try {
        stage = new BaseWindow({ show: false });
        stage.contentView.addChildView(view);
        view.setBounds({
          x: 0,
          y: 0,
          width: Math.max(1, args.desiredBounds.width),
          height: Math.max(1, args.desiredBounds.height),
        });
        view.setVisible(true);
        view.setVisible(false);
      } catch {}
    }
    try {
      args.hostWindow.contentView.addChildView(view);
    } catch (error) {
      if (!view.webContents.isDestroyed()) view.webContents.close();
      throw error;
    } finally {
      stage?.destroy();
    }
    entries.set(browserViewKey(args.hostWindow, args.tabId), entry);
    return entry;
  }

  function loadIfNeeded(entry: BrowserViewEntry, url: string): void {
    if (url.length === 0) {
      return;
    }
    if (entry.webContents.getURL() === url) {
      return;
    }
    if (!isAllowedBrowserUrl(url)) {
      return;
    }
    entry.lastErrorText = null;
    entry.webContents.loadURL(url).catch(() => {});
  }

  function disposeEntry(key: string, entry: BrowserViewEntry): void {
    entries.delete(key);
    clearEntryRendererRecoveryTimer(entry);
    for (const popupWindow of [...entry.popupWindows]) {
      if (!popupWindow.isDestroyed()) popupWindow.destroy();
    }
    entry.popupWindows.clear();
    if (!entry.webContents.isDestroyed()) {
      entry.webContents.close();
    }
    const browserSession = hardenedSessions.get(entry.partition);
    const inUse = () =>
      [...entries.values()].some(
        (other) => other.partition === entry.partition,
      );
    if (
      entry.profile.kind === "automation" &&
      browserSession !== undefined &&
      !inUse()
    ) {
      // Its last tab is gone: free its disk now (#1672), but keep a project's logins.
      void browserSession.clearCache().catch(() => {});
      if (entry.partition.startsWith(`persist:${SAVED_PARTITION_PREFIX}`)) {
        const saved = saveLogins(browserSession, inUse).catch(() => {});
        loginsSaved = loginsSaved.then(() => saved);
      } else {
        void browserSession.clearStorageData().catch(() => {});
      }
    }
    notifyAutomationTabs();
  }

  function destroyEntry(
    hostWindow: DesktopBrowserHostWindow,
    key: string,
  ): void {
    const entry = entries.get(key);
    if (!entry) {
      return;
    }
    if (!hostWindow.isDestroyed()) {
      hostWindow.contentView.removeChildView(entry.view);
    }
    disposeEntry(key, entry);
  }

  /** Lite mode (docs/scopes/lite-mode.md): the user's own tabs give their memory back after five minutes out of sight. */
  function unloadHiddenTabs(): void {
    for (const [key, entry] of [...entries]) {
      const canUnload =
        args.isLiteMode?.() &&
        entry.profile.kind === "personal" &&
        !entry.visible &&
        entry.popupWindows.size === 0 &&
        !entry.webContents.isDestroyed() &&
        entry.webContents.getURL() !== "" &&
        entry.lastErrorText === null &&
        !entry.webContents.isCurrentlyAudible();
      entry.hiddenSweeps = canUnload ? entry.hiddenSweeps + 1 : 0;
      if (entry.hiddenSweeps < UNLOAD_AFTER_SWEEPS) continue;
      const { navigationHistory } = entry.webContents;
      unloadedTabs.set(key, {
        desiredBounds: entry.desiredBounds,
        listed: nativeTab(key.slice(key.indexOf(":") + 1), entry),
        history: {
          index: navigationHistory.getActiveIndex(),
          entries: navigationHistory.getAllEntries(),
        },
      });
      destroyEntry(entry.hostWindow, key);
    }
  }
  if (args.isLiteMode) setInterval(unloadHiddenTabs, UNLOAD_SWEEP_MS).unref();

  /** Until an unloaded tab is shown or used, it only remembers its new size. */
  function resizeUnloadedTab(
    hostWindow: DesktopBrowserHostWindow,
    { tabId, bounds }: RoomDesktopBrowserSetBoundsRequest,
  ): boolean {
    const tab = unloadedTabs.get(browserViewKey(hostWindow, tabId));
    if (tab) tab.desiredBounds = bounds;
    return tab !== undefined;
  }

  /** Reopens an unloaded tab with its page, history, scroll position and form text. */
  function reviveTab(hostWindow: DesktopBrowserHostWindow, tabId: string): void {
    const key = browserViewKey(hostWindow, tabId);
    const tab = unloadedTabs.get(key);
    if (tab === undefined) return;
    unloadedTabs.delete(key);
    const entry = createEntry({
      desiredBounds: tab.desiredBounds,
      hostWindow,
      tabId,
      threadId: tab.listed.threadId,
      profile: tab.listed.profile,
    });
    applyEntryDesiredBounds(entry, hostWindow);
    entry.webContents.navigationHistory.restore(tab.history).catch(() => {});
    notifyAutomationTabs();
  }

  function withEntry(
    args: HostScopedTabArgs,
    fn: (entry: BrowserViewEntry) => void,
  ): void {
    reviveTab(args.hostWindow, args.tabId);
    const entry = entries.get(browserViewKey(args.hostWindow, args.tabId));
    if (!entry || entry.webContents.isDestroyed()) {
      return;
    }
    fn(entry);
  }

  function requireNativeEntry(ref: NativeTabRef): BrowserViewEntry {
    const entry = entries.get(`${ref.hostWebContentsId}:${ref.tabId}`);
    if (
      entry === undefined ||
      entry.threadId !== ref.threadId ||
      entry.generation !== ref.generation ||
      entry.webContents.isDestroyed()
    ) {
      throw new Error("Native browser tab is unavailable or has been replaced");
    }
    return entry;
  }

  function nativeTab(
    tabId: string,
    entry: BrowserViewEntry,
  ): DesktopBrowserNativeTab {
    return {
      ...buildBrowserState(tabId, entry),
      threadId: entry.threadId,
      generation: entry.generation,
      profile: { ...entry.profile },
      presentation: entry.visible ? "reveal" : "hidden",
    };
  }

  function hasOtherVisibleEntry(
    hostWindow: DesktopBrowserHostWindow,
    tabId: string,
  ): boolean {
    const hostPrefix = `${hostWindow.webContents.id}:`;
    const currentKey = browserViewKey(hostWindow, tabId);
    for (const [key, entry] of entries) {
      if (key !== currentKey && key.startsWith(hostPrefix) && entry.visible) {
        return true;
      }
    }
    return false;
  }

  function focusEntryWithoutNotifying(entry: BrowserViewEntry): void {
    entry.suppressNextFocusNotification = true;
    entry.webContents.focus();
    setTimeout(() => {
      entry.suppressNextFocusNotification = false;
    }, 0);
  }

  /** The user goes somewhere: a stopped page gets a new try, and the page gets the keyboard. */
  function prepareUserLoad(
    entry: BrowserViewEntry,
    hostWindow: DesktopBrowserHostWindow,
  ): void {
    resetEntryRendererRecovery(entry);
    applyEntryVisibility(entry, hostWindow);
    if (entry.visible) focusEntryWithoutNotifying(entry);
  }

  function setEntryVisibility(
    {
      hostWindow,
      request,
    }: HostScopedRequestArgs<RoomDesktopBrowserSetVisibleRequest>,
    focusOnShow: boolean,
  ): void {
    const key = browserViewKey(hostWindow, request.tabId);
    if (!request.visible && unloadedTabs.has(key)) return;
    withEntry({ hostWindow, tabId: request.tabId }, (entry) => {
      const wasVisible = entry.visible;
      if (request.visible) entry.hiddenSweeps = 0;
      entry.visible = request.visible;
      if (entry.pageTools && wasVisible !== entry.visible) sendPageTools(entry);
      applyEntryVisibility(entry, hostWindow);
      scheduleEntryRendererRecovery(entry, hostWindow, request.tabId);
      if (
        focusOnShow &&
        request.visible &&
        !wasVisible &&
        !hasOtherVisibleEntry(hostWindow, request.tabId) &&
        !entry.webContents.isDestroyed()
      ) {
        focusEntryWithoutNotifying(entry);
      }
    });
  }

  return {
    createTab(request) {
      if (!isAllowedBrowserUrl(request.url))
        throw new Error("Unsupported browser URL");
      if (
        request.hostWindow.isDestroyed() ||
        request.hostWindow.webContents.isDestroyed()
      ) {
        throw new Error("Desktop window is unavailable");
      }
      const key = browserViewKey(request.hostWindow, request.tabId);
      if (entries.has(key))
        throw new Error("Native browser tab already exists");
      const entry = createEntry({
        ...request,
        desiredBounds: { x: 0, y: 0, ...request.viewport },
      });
      applyEntryDesiredBounds(entry, request.hostWindow);
      applyEntryVisibility(entry, request.hostWindow);
      loadIfNeeded(entry, request.url);
      notifyAutomationTabs();
      pushState(request.hostWindow, request.tabId);
      return nativeTab(request.tabId, entry);
    },
    listTabs({ hostWebContentsId, threadId }) {
      const prefix = `${hostWebContentsId}:`;
      const tabs: DesktopBrowserNativeTab[] = [];
      for (const [key, entry] of entries) {
        if (
          key.startsWith(prefix) &&
          (threadId === null || entry.threadId === threadId) &&
          !entry.webContents.isDestroyed()
        ) {
          tabs.push(nativeTab(key.slice(prefix.length), entry));
        }
      }
      for (const [key, { listed }] of unloadedTabs) {
        if (
          key.startsWith(prefix) &&
          (threadId === null || listed.threadId === threadId)
        ) {
          tabs.push(listed);
        }
      }
      return tabs;
    },
    closeTab(ref) {
      if (unloadedTabs.delete(`${ref.hostWebContentsId}:${ref.tabId}`)) {
        return notifyAutomationTabs();
      }
      const entry = requireNativeEntry(ref);
      destroyEntry(
        entry.hostWindow,
        browserViewKey(entry.hostWindow, ref.tabId),
      );
    },
    profileSession(profile) {
      return ensureHardenedSession(partitionForProfile(profile));
    },
    async captureTab(request) {
      const entry = requireNativeEntry(request);
      if (
        ![request.maxWidth, request.maxHeight].every(
          (size) => Number.isInteger(size) && size > 0 && size <= 4096,
        ) ||
        !Number.isInteger(request.quality) ||
        request.quality < 1 ||
        request.quality > 100
      ) {
        throw new Error("Invalid browser capture dimensions or quality");
      }
      const image = await captureDesktopBrowserPage(entry.webContents);
      requireNativeEntry(request);
      if (image.isEmpty()) throw new Error("Native browser capture is empty");
      const size = image.getSize();
      const scale = Math.min(
        1,
        request.maxWidth / size.width,
        request.maxHeight / size.height,
      );
      const resized =
        scale < 1
          ? image.resize({
              width: Math.max(1, Math.round(size.width * scale)),
              height: Math.max(1, Math.round(size.height * scale)),
            })
          : image;
      const data = resized.toJPEG(request.quality);
      if (data.byteLength > 8 * 1024 * 1024)
        throw new Error("Native browser capture exceeds the size limit");
      return { data, ...resized.getSize() };
    },
    getAutomationTabs({ hostWebContentsId, threadId }) {
      const prefix = `${hostWebContentsId}:`;
      const tabs: Array<{ tabId: string; webContents: WebContents }> = [];
      for (const [key, entry] of entries) {
        if (
          key.startsWith(prefix) &&
          entry.threadId === threadId &&
          !entry.webContents.isDestroyed()
        ) {
          tabs.push({
            tabId: key.slice(prefix.length),
            webContents: entry.webContents,
          });
        }
      }
      return tabs;
    },
    subscribeAutomationTabs(listener) {
      automationTabListeners.add(listener);
      return () => {
        automationTabListeners.delete(listener);
      };
    },
    attach({ hostWindow, request }) {
      if (!request.visible && resizeUnloadedTab(hostWindow, request)) return;
      reviveTab(hostWindow, request.tabId);
      const key = browserViewKey(hostWindow, request.tabId);
      const existing = entries.get(key) ?? null;
      if (existing === null && request.existingOnly === true) return;
      if (existing !== null && existing.threadId !== request.threadId) {
        return;
      }
      const wasVisible = existing?.visible ?? false;
      const entry =
        existing ??
        createEntry({
          desiredBounds: request.bounds,
          hostWindow,
          tabId: request.tabId,
          threadId: request.threadId,
          profile: { kind: "personal" },
        });
      setEntryDesiredBounds({ bounds: request.bounds, entry, hostWindow });
      entry.visible = request.visible;
      applyEntryVisibility(entry, hostWindow);
      if (
        request.visible &&
        !wasVisible &&
        !hasOtherVisibleEntry(hostWindow, request.tabId) &&
        !entry.webContents.isDestroyed()
      ) {
        focusEntryWithoutNotifying(entry);
      }
      if (existing === null) {
        loadIfNeeded(entry, request.url);
        notifyAutomationTabs();
      }
      pushState(hostWindow, request.tabId);
    },
    detach({ hostWindow, tabId }) {
      const key = browserViewKey(hostWindow, tabId);
      if (unloadedTabs.delete(key)) notifyAutomationTabs();
      destroyEntry(hostWindow, key);
    },
    focus({ hostWindow, tabId }) {
      withEntry({ hostWindow, tabId }, (entry) => {
        if (entry.visible) focusEntryWithoutNotifying(entry);
      });
    },
    navigate({ hostWindow, request }) {
      withEntry({ hostWindow, tabId: request.tabId }, (entry) => {
        prepareUserLoad(entry, hostWindow);
        loadIfNeeded(entry, request.url);
      });
    },
    goBack({ hostWindow, tabId }) {
      withEntry({ hostWindow, tabId }, (entry) => {
        if (entry.webContents.navigationHistory.canGoBack()) {
          prepareUserLoad(entry, hostWindow);
          entry.webContents.navigationHistory.goBack();
        }
      });
    },
    goForward({ hostWindow, tabId }) {
      withEntry({ hostWindow, tabId }, (entry) => {
        if (entry.webContents.navigationHistory.canGoForward()) {
          prepareUserLoad(entry, hostWindow);
          entry.webContents.navigationHistory.goForward();
        }
      });
    },
    reload({ hostWindow, tabId }) {
      withEntry({ hostWindow, tabId }, (entry) => {
        prepareUserLoad(entry, hostWindow);
        loadAgain(entry);
      });
    },
    refreshIfChanged({ hostWindow, tabId }) {
      const entry = entries.get(browserViewKey(hostWindow, tabId));
      if (!entry || entry.webContents.isDestroyed()) return;
      const { webContents, lastErrorText, rendererRecoveryState } = entry;
      if (lastErrorText === null) webContents.send(PAGE_TOOLS_REFRESH_CHANNEL);
      else if (rendererRecoveryState === "healthy") {
        // Nothing answered there. Once something does, it shows.
        webContents.session.fetch(webContents.getURL()).then(
          () => {
            if (!webContents.isDestroyed() && entry.lastErrorText !== null)
              loadAgain(entry);
          },
          () => undefined,
        );
      }
    },
    stop({ hostWindow, tabId }) {
      withEntry({ hostWindow, tabId }, (entry) => {
        entry.webContents.stop();
      });
    },
    setBounds({ hostWindow, request }) {
      if (resizeUnloadedTab(hostWindow, request)) return;
      withEntry({ hostWindow, tabId: request.tabId }, (entry) => {
        setEntryDesiredBounds({ bounds: request.bounds, entry, hostWindow });
      });
    },
    findInPage({ hostWindow, request }) {
      withEntry({ hostWindow, tabId: request.tabId }, (entry) => {
        entry.activeFindRequestId = entry.webContents.findInPage(
          request.text,
          {
            forward: request.forward,
            findNext: request.newSession,
          },
        );
      });
    },
    stopFindInPage({ hostWindow, request }) {
      withEntry({ hostWindow, tabId: request.tabId }, (entry) => {
        entry.activeFindRequestId = null;
        entry.webContents.stopFindInPage(request.action);
      });
    },
    setVisible({ hostWindow, request }) {
      setEntryVisibility({ hostWindow, request }, true);
    },
    setVisibleWithoutFocus({ hostWindow, request }) {
      setEntryVisibility({ hostWindow, request }, false);
    },
    setPageTools({ hostWindow, request }) {
      const entry = entries.get(browserViewKey(hostWindow, request.tabId));
      if (!entry || entry.webContents.isDestroyed()) return;
      entry.pageTools = request.state && {
        origin: webOrigin(entry.webContents.getURL()),
        state: request.state,
      };
      sendPageTools(entry);
    },
    async captureStill({ hostWindow, tabId }) {
      const entry = entries.get(browserViewKey(hostWindow, tabId));
      if (!entry?.visible || entry.webContents.isDestroyed()) {
        return null;
      }
      const image = await entry.webContents.capturePage();
      return image.isEmpty() ? null : jpegDataUrl(image, STILL_JPEG_QUALITY);
    },
    beginWindowResize(hostWindow) {
      if (isHostResizing(hostWindow)) {
        return;
      }
      resizingHostIds.add(hostWindow.webContents.id);
      const prefix = `${hostWindow.webContents.id}:`;
      for (const [key, entry] of entries.entries()) {
        if (!key.startsWith(prefix) || entry.webContents.isDestroyed()) {
          continue;
        }
        if (entry.visible) {
          startResizeSnapshot(hostWindow, key.slice(prefix.length), entry);
        }
      }
    },
    endWindowResize(hostWindow) {
      if (!isHostResizing(hostWindow)) {
        return;
      }
      resizingHostIds.delete(hostWindow.webContents.id);
      const prefix = `${hostWindow.webContents.id}:`;
      for (const [key, entry] of entries.entries()) {
        if (!key.startsWith(prefix) || entry.webContents.isDestroyed()) {
          continue;
        }
        if (entry.visible) {
          applyEntryDesiredBounds(entry, hostWindow);
        }
        applyEntryVisibility(entry, hostWindow);
        send(hostWindow, ROOM_DESKTOP_BROWSER_SNAPSHOT_CHANNEL, {
          tabId: key.slice(prefix.length),
          dataUrl: null,
        });
      }
    },
    prepareWindowReload(hostWindow) {
      resizingHostIds.delete(hostWindow.webContents.id);
      const prefix = `${hostWindow.webContents.id}:`;
      for (const [key, entry] of entries.entries()) {
        if (!key.startsWith(prefix) || entry.webContents.isDestroyed()) {
          continue;
        }
        entry.visible = false;
        applyEntryVisibility(entry, hostWindow);
      }
    },
    releaseWindow(hostWebContentsId) {
      resizingHostIds.delete(hostWebContentsId);
      const prefix = `${hostWebContentsId}:`;
      for (const [key, entry] of [...entries.entries()]) {
        if (!key.startsWith(prefix)) {
          continue;
        }
        disposeEntry(key, entry);
      }
      for (const key of unloadedTabs.keys()) {
        if (key.startsWith(prefix)) unloadedTabs.delete(key);
      }
    },
    destroyAll() {
      unloadedTabs.clear();
      resizingHostIds.clear();
      for (const popupWindow of [...popupWindows]) {
        if (!popupWindow.isDestroyed()) {
          popupWindow.destroy();
        }
      }
      popupWindows.clear();
      for (const [key, entry] of [...entries.entries()]) {
        disposeEntry(key, entry);
      }
      return loginsSaved;
    },
  };
}
