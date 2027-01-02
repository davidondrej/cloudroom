import {
  CALLER_TOKEN_HEADER,
  callerTokenFor,
  renewCallerToken,
} from "@cloudroom/config/caller-proof";
import {
  createLocalCallerAuth,
  createLocalServerGate,
  localServerFetch,
  serverProofFetch,
} from "./local-caller-auth.js";
import { randomUUID } from "node:crypto";
import { accessSync, appendFileSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { arch, homedir, release, type as osType } from "node:os";
import { dirname, join } from "node:path";
import {
  app,
  autoUpdater as squirrelUpdater,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  Notification,
  powerMonitor,
  safeStorage,
  screen,
  session,
  shell,
  Tray,
  type Event,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type PermissionRequest,
  type WebContents,
} from "electron";
import { autoUpdater } from "electron-updater";
import { promises as originalFs } from "original-fs";
import {
  APP_SURFACE_DESKTOP,
  APP_SURFACE_ENV_NAME,
  APP_SURFACE_HEADER_NAME,
} from "@cloudroom/config/app-surface";
import { isLoopbackHostname } from "@cloudroom/config/loopback";
import {
  createHumanClickSigner,
  HUMAN_CLICK_PUBLIC_KEY_ENV,
} from "@cloudroom/config/human-click";
import { applyPackagedDesktopRuntimeEnv } from "@cloudroom/config/runtime";
import type { ConnectCredential } from "@cloudroom/connect-client";
import { COMPUTER, type AppKeybindings } from "@cloudroom/domain";
import {
  roomDesktopBrowserImportCookiesRequestSchema,
  roomDesktopThemeSchema,
  type RoomDesktopInfo,
  type RoomDesktopVitals,
  type RoomDesktopWindowState,
} from "@cloudroom/desktop-contract";
import { stopManagedLlamaServer } from "@cloudroom/process-utils/local-models";
import { installWindowsProgramSearchGuard } from "@cloudroom/process-utils/windows";
import {
  installSocketTypeOfServiceGuard,
  raiseAutoSelectFamilyAttemptTimeout,
} from "@cloudroom/process-utils/socket-type-of-service";
import {
  pluginSignalSchema,
  serverMessageLenientSchema,
  type ClientMessage,
} from "@cloudroom/server-contract";
import { z } from "zod";
import {
  appDataDir,
  assertPathExists,
  resolveCorePath,
  resolveDataDirFromEnv,
  resolveDesktopBridgePath,
  resolveDesktopIconPath,
  type DesktopPathContext,
} from "./app-paths.js";
import {
  ensureRoomCliShim,
  ensureWindowsRoomCliShims,
  resolveBundledRoomCliPath,
} from "./room-cli-shim.js";
import {
  ensureLinuxDesktopEntry,
  setLinuxAutostartEntry,
} from "./linux-desktop-entry.js";
import {
  resolveRoomAppProcessRuntime,
  type RoomAppProcess,
  type RoomAppProcessExit,
  startRoomAppProcess,
} from "./app-process.js";
import { openExistingServerDialog } from "./existing-server-dialog.js";
import {
  readForeignRuntimeDetails,
  stopForeignRuntime,
} from "./foreign-runtime.js";
import {
  decideAppWindowNavigation,
  isAllowedAppPermission,
  isAppWindowMainFrame,
  isHttpOrigin,
  isSensitiveAppSender,
  WINDOWS_OCCLUSION_FEATURE,
  withDisabledFeature,
} from "./desktop-app-window-policy.js";
import { createLocalViewUrl, STARTUP_RETRY_CHANNEL } from "./local-view.js";
import { installApplicationMenu } from "./menu.js";
import { noteQuit, startDesktopVitals } from "./desktop-vitals.js";
import {
  createRecordingAppDetector,
  type RecordingAppDetector,
} from "./recording-apps.js";
import {
  DEFAULT_APPLICATION_MENU_ACCELERATORS,
  resolveApplicationMenuAccelerators,
} from "./desktop-menu-shortcuts.js";
import { createTalkBar, type TalkBar } from "./talk-bar.js";
import {
  clearOwnedRuntimePidFile,
  reapStaleOwnedRuntime,
  writeOwnedRuntimePidFile,
} from "./owned-runtime-supervisor.js";
import {
  probeLocalServer,
  waitForCompatibleServer,
  type CompatibleServerProbeResult,
  type ServerProbeResult,
} from "./server-probe.js";
import { loadRemoteServerPage } from "./remote-server-load.js";
import {
  BUILTIN_SERVER_NAME,
  createServerTargetStore,
  SERVER_TARGET_FILE_NAME,
  type ConnectServerRef,
  type ServerTargetStore,
} from "./server-target.js";
import { openServerUrlDialog } from "./server-url-dialog.js";
import {
  computerName,
  BACK_CHECK_MS,
  createComputersSync,
  createReturnWatch,
  fetchRelayCredential,
  hasSessionRevokedHeader,
  isRelayUrl,
  listComputers,
  createRelaySessionKeeper,
  openComputer,
  openWithRetries,
  relayCookieOrigins,
  RELAY_CREDENTIAL_FILE_NAME,
  type ComputerList,
  type OpenedComputer,
  type ComputersFailure,
  type ComputersResult,
  type ComputersSync,
  type RelaySessionKeeper,
} from "./computers.js";
import { createOtherMacRequestLog } from "./other-mac-log.js";
import {
  createConnectCredentialCache,
  type ConnectCredentialCache,
} from "./connect-credential-cache.js";
import {
  createDesktopShutdownState,
  registerDesktopShutdownSignalHandlers,
} from "./desktop-shutdown.js";
import {
  applyRoute,
  createDesktopWindowFactory,
  routeFromUrl,
  type DesktopBrowserWindow,
  type DesktopBrowserWindowCreator,
  type DesktopWindowFactory,
} from "./desktop-window-factory.js";
import {
  hasLinuxWindowArgument,
  LINUX_FRAMELESS_WINDOW_ARGUMENT,
  LINUX_TRANSPARENT_WINDOW_ARGUMENT,
} from "./desktop-linux-window-options.js";
import {
  createDesktopAboutDialogOptions,
  createDesktopAboutPanelOptions,
  type DesktopAboutFacts,
} from "./desktop-about-panel.js";
import { registerDesktopContextMenu } from "./desktop-context-menu.js";
import { buildBackendCrashLogs, captureBackendLogStart, detectDesktopGraphicsEnv, isSessionEnding, saveCrash, startCrashReports, startProcessMetricsLog, watchWindowCrashes } from "./desktop-crash-report.js";
import {
  getDesktopVersion,
  resolveRoomDesktopPlatform,
} from "./desktop-platform.js";
import { createDesktopUpdateService } from "./desktop-update-check.js";
import {
  createDesktopUpdateFeedUrl,
  DESKTOP_RELEASE_CHANNEL,
  DESKTOP_RELEASE_INFO,
  resolveDesktopUpdateSupport,
} from "./desktop-update-provider.js";
import type { DesktopUpdateService } from "./desktop-update-scheduler.js";
import {
  createDesktopAutoUpdateService,
  createElectronAutoUpdaterAdapter,
  shouldEnableDesktopAutoUpdate,
  type DesktopAutoUpdateLogger,
  type DesktopAutoUpdateService,
} from "./desktop-auto-update.js";
import { mergeDesktopUpdateInfo } from "./desktop-update-info.js";
import {
  reportDesktopUpdate,
  resumeThreadsAfterUpdate,
  runningLocalThreadIds,
  hasLocalBackgroundWork,
  hasWork,
  noteUpdateAttempt,
  readUpdateAttempt,
  saveUpdateAttempt,
  saveWindowsUpdateMarker,
  stopThreadsForUpdate,
  takeFailedWindowsUpdate,
} from "./desktop-update-resume.js";
import {
  appOnOtherVolume,
  appOnReadOnlyVolume,
  createWindowsUpdateStager,
  installNeedsPassword,
  listShipItStaging,
  macAppLocation,
  removeShipItStaging,
  reopenAfterExit,
  shipItGaveUp,
  shipItRunning,
  startIdleInstall,
  takeAppOwnership,
} from "./desktop-update-install.js";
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
import { allowQuitWithoutAsking, canQuitNow } from "./desktop-quit-prompt.js";
import {
  ROOM_DESKTOP_APP_COMMAND_CHANNEL,
  ROOM_DESKTOP_AUTO_RELOAD_CHECK_CHANNEL,
  ROOM_DESKTOP_AUTO_RELOAD_RESPONSE_CHANNEL,
  ROOM_DESKTOP_CLOSE_WINDOW_REQUEST_CHANNEL,
  ROOM_DESKTOP_CLOSE_WINDOW_RESPONSE_CHANNEL,
  ROOM_DESKTOP_REPORT_FREEZES_CHANNEL,
  ROOM_DESKTOP_SET_RECORDING_DETECT_CHANNEL,
  ROOM_DESKTOP_VOICE_ACTIVE_CHANNEL,
  ROOM_DESKTOP_GET_WINDOW_STATE_CHANNEL,
  ROOM_DESKTOP_OPEN_LINK_CHANNEL,
  ROOM_DESKTOP_OPEN_NEW_TAB_CHANNEL,
  ROOM_DESKTOP_OPEN_COMPUTER_CHANNEL,
  ROOM_DESKTOP_OPEN_SERVER_DAEMON_LOGS_CHANNEL,
  ROOM_DESKTOP_SHOW_THIS_COMPUTER_CHANNEL,
  ROOM_DESKTOP_REFRESH_COMPUTERS_CHANNEL,
  ROOM_DESKTOP_TOP_RIGHT_DRAG_CHANNEL,
  ROOM_DESKTOP_WINDOW_STATE_CHANGED_CHANNEL,
  CLOSE_WINDOW_REQUEST_TIMEOUT_MS,
} from "./desktop-window-command-ipc.js";
import {
  createDesktopBrowserViewManager,
  type DesktopBrowserViewManager,
} from "./desktop-browser-view.js";
import { findDesktopBrowserShortcutCandidates } from "./desktop-browser-shortcuts.js";
import { registerDesktopBrowserIpc } from "./desktop-browser-main-ipc.js";
import { createBrowserImportService } from "./browser-import/browser-import.js";
import { readMacAppIcon } from "./browser-import/mac-app-icon.js";
import {
  createDesktopBrowserBroker,
  type DesktopBrowserBroker,
} from "./desktop-browser-broker.js";
import { createDesktopBrowserBrokerClient } from "./desktop-browser-broker-client.js";
import { roomDesktopBrowserTabRefSchema } from "@cloudroom/desktop-contract";
import {
  ROOM_DESKTOP_BROWSER_TARGET_CHANNEL,
  ROOM_DESKTOP_BROWSER_GET_CONTROL_CHANNEL,
  ROOM_DESKTOP_BROWSER_RELEASE_CONTROL_CHANNEL,
  ROOM_DESKTOP_BROWSER_STILL_CHANNEL,
  ROOM_DESKTOP_BROWSER_LIST_IMPORT_SOURCES_CHANNEL,
  ROOM_DESKTOP_BROWSER_IMPORT_COOKIES_CHANNEL,
  ROOM_DESKTOP_BROWSER_OPEN_FULL_DISK_ACCESS_SETTINGS_CHANNEL,
} from "./desktop-browser-ipc.js";
import { parseDesktopSystemConfig } from "./desktop-system-config.js";
import {
  dropOwnAppImageMountPaths,
  dropStaleAppImageMountPaths,
  ensurePackagedUserShellPath,
} from "./desktop-shell-path.js";
import {
  guardLocalWindowLoad,
  reloadWhenRendererGone,
  resolveDesktopReloadShortcut,
  type LocalLoadGuardHandle,
} from "./desktop-reload-shortcut.js";
import {
  createRendererAutoRefresh,
  type RendererAutoRefreshController,
} from "./desktop-renderer-refresh.js";
import { registerAltChordMenuGuard } from "./desktop-alt-chord-menu-guard.js";
import {
  createLogTailer,
  createLogLineBuffer,
  createLogViewerViewUrl,
  LOG_VIEWER_IPC_BATCH_INTERVAL_MS,
  LOG_VIEWER_IPC_BATCH_LINE_LIMIT,
  type LogLineBuffer,
  type LogTailer,
} from "./log-viewer.js";
import {
  LOG_VIEWER_APPEND_CHANNEL,
  LOG_VIEWER_COPY_CHANNEL,
  LOG_VIEWER_OPEN_LOGS_FOLDER_CHANNEL,
  LOG_VIEWER_SNAPSHOT_CHANNEL,
  LOG_VIEWER_VISIBLE_LINE_LIMIT,
  type LogViewerLine,
  type LogViewerCopyRequest,
  type LogViewerOpenLogsFolderResult,
} from "./log-viewer-contract.js";
import {
  ATTACH_PROBE_TIMEOUT_MS,
  DEFAULT_ROOM_SERVER_URL,
  PROCESS_LOG_LINE_LIMIT,
  STARTUP_POLL_INTERVAL_MS,
  STARTUP_TIMEOUT_MS,
  type RuntimeOwnership,
  type WindowStateKey,
} from "./types.js";

installWindowsProgramSearchGuard();
installSocketTypeOfServiceGuard();
raiseAutoSelectFamilyAttemptTimeout();

const OWNED_RUNTIME_STOP_TIMEOUT_MS = 6_000;
const OWNED_RUNTIME_KILL_TIMEOUT_MS = 1_000;
const UPDATE_QUIT_TIMEOUT_MS = 60_000;
const FOREIGN_RUNTIME_STOP_TIMEOUT_MS = 15_000;
const FOREIGN_RUNTIME_KILL_TIMEOUT_MS = 3_000;
const REMOTE_SYSTEM_CONFIG_POLL_INTERVAL_MS = 5 * 60 * 1000;

interface DesktopRuntime {
  roomProcess: RoomAppProcess | null;
  ownership: RuntimeOwnership;
  serverUrl: string;
  userDataPath: string | null;
}

interface LoadStartupErrorArgs {
  details: string;
  logs: string;
  retryable: boolean;
  title: string;
}

interface LoadWindowUrlArgs {
  url: string;
}

interface CreateApplicationWindowArgs {
  initialUrl: string | null;
  stateKey: WindowStateKey | null;
}

interface StartOwnedRuntimeArgs {
  attempt?: number;
  bridgePath: string;
  serverUrl: string;
  userDataPath: string;
}

// The backend can exit by itself and work on the next start: the last run still held its port or lock, the computer was
// slow, or files were missing right after a Windows update. So it gets 3 starts in a row before the app shows an error.
// Never start it at once: whatever ended it, like an installer or Task Manager, may be closing the whole app.
const BACKEND_RETRY_DELAYS_MS = [5_000, 15_000];
// A backend that ran this long was fine, so its exit starts a new count.
const BACKEND_STABLE_MS = 10 * 60_000;

interface SendLogViewerSnapshotArgs {
  browserWindow: BrowserWindow;
  lines: LogViewerLine[];
  logDir: string;
}

interface LoadLogViewerWindowArgs {
  logDir: string;
  preloadPath: string;
}

type StartupRaceResult =
  | ProcessExitedStartupRaceResult
  | ServerProbeStartupRaceResult;

interface ProcessExitedStartupRaceResult {
  exit: RoomAppProcessExit;
  kind: "process-exited";
}

interface ServerProbeStartupRaceResult {
  kind: "server-probe";
  result: ServerProbeResult;
}

interface ResolveDesktopServerUrlArgs {
  env: NodeJS.ProcessEnv;
}

interface ResolveDesktopWindowUrlArgs {
  env: NodeJS.ProcessEnv;
  serverUrl: string;
}

interface ResolveDesktopUpdateFeedUrlArgs {
  env: NodeJS.ProcessEnv;
  platform: RoomDesktopInfo["platform"];
}

interface SystemConfigRequestArgs {
  fetchImpl: typeof fetch;
  serverUrl: string;
}

interface SystemConfigSync {
  stop(): void;
}

const logViewerCopyRequestSchema = z
  .object({
    text: z.string(),
  })
  .strict();

let desktopWindowFactory: DesktopWindowFactory | null = null;
// Windows only. Kept here so it is never garbage collected, which would remove the icon.
let tray: Tray | null = null;
let desktopBrowserViewManager: DesktopBrowserViewManager | null = null;
let desktopBrowserBroker: DesktopBrowserBroker | null = null;
let desktopBrowserBrokerClient: ReturnType<
  typeof createDesktopBrowserBrokerClient
> | null = null;
let currentAppKeybindings: AppKeybindings = [];
let talkBar: TalkBar | null = null;
/** The app window the user was in last. */
let lastApplicationWindow: BrowserWindow | null = null;
let currentLiteMode = false;
let currentApplicationMenuAccelerators = DEFAULT_APPLICATION_MENU_ACCELERATORS;
let desktopUpdateService: DesktopUpdateService | null = null;
let desktopAutoUpdateService: DesktopAutoUpdateService | null = null;
let openAtLoginState: boolean | undefined;
let idleInstall: ReturnType<typeof startIdleInstall> | null = null;
let desktopVitals: RoomDesktopVitals | undefined;
let detectedRecordingApp: string | null = null;
let recordingAppDetector: RecordingAppDetector | null = null;
let currentRuntime: DesktopRuntime | null = null;
let shellPathReady: Promise<void> = Promise.resolve();

const RENDERER_CACHE_VERSION_FILE = "renderer-cache-version";

function prependPackagedMacGitBin(): void {
  if (!app.isPackaged || process.platform !== "darwin") {
    return;
  }
  const gitBin = join(process.resourcesPath, "git", "bin");
  const current = process.env.PATH ?? "/usr/bin:/bin";
  if (current === gitBin || current.startsWith(`${gitBin}:`)) {
    return;
  }
  process.env.PATH = `${gitBin}:${current}`;
}

// `versionChanged` on this version's first launch here; the marker's mtime is when that was. Clearing takes about 0.6 s on
// a Mac, so the backend starts meanwhile: only loading a page has to wait for `cleared`.
async function clearRendererCacheOnVersionChange(
  userDataPath: string,
  desktopVersion: string,
): Promise<{ versionChanged: boolean; cleared: Promise<void> }> {
  const markerPath = join(userDataPath, RENDERER_CACHE_VERSION_FILE);
  const previous = await readFile(markerPath, "utf8").then(
    (text) => text.trim(),
    () => null,
  );
  if (previous === desktopVersion) {
    return { versionChanged: false, cleared: Promise.resolve() };
  }
  // A failed clear must not stop the app from opening: the page itself is never reused without asking the server.
  const cleared = session.defaultSession.clearCache().then(
    () => writeFile(markerPath, desktopVersion, "utf8").catch(() => undefined),
    (error: unknown) => desktopLogger.warn(`Clearing the page cache failed; the next start tries again: ${String(error)}`),
  );
  return { versionChanged: true, cleared };
}
let currentWindowUrl: string | null = null;
let logViewerLineBuffer: LogLineBuffer | null = null;
let logViewerPreloadPath: string | null = null;
let logViewerTailer: LogTailer | null = null;
let logViewerWindow: BrowserWindow | null = null;
let systemConfigSync: SystemConfigSync | null = null;
let systemConfigRefreshToken = 0;
let refreshRemoteSystemConfig: (() => void) | null = null;
const applicationWindowWebContentsIds = new Set<number>();
const activeVoiceWebContentsIds = new Set<number>();
// Made fresh at each launch and kept in memory: only this app can make a human click.
const humanClickSigner = createHumanClickSigner();
const localCallerAuth = createLocalCallerAuth({
  isAppWebContents: (id) => applicationWindowWebContentsIds.has(id),
  signHumanClick: humanClickSigner.sign,
  localServerUrl: () => currentRuntime?.serverUrl ?? builtinServerUrl,
  reloadAppWindows: () => reloadApplicationWindows(),
});
// The app session's check that each reply from this computer's server, and its host daemon, proves it is this user's Cloudroom.
const localServerGate = createLocalServerGate({
  daemonOrigins: () => localCallerAuth.daemonOrigins(),
  dataDir: appDataDir,
  serverUrl: () => builtinServerUrl,
});
let roomAppLoaded = false;
let startupRetryUrl: string | null = null;
let startupRetryPending = false;
const windowLoadGuards = new WeakMap<BrowserWindow, LocalLoadGuardHandle>();
const windowLoadRetries = new WeakMap<
  WebContents,
  { errorUrl: string; retryUrl: string }
>();
let stoppingForQuit = false;
let quitting = false;
// Set once an update install starts, until it fails without exiting.
let updateInstallStarted = false;
let windowsUpdateStager: ReturnType<typeof createWindowsUpdateStager> | null = null;
// Opened from the disk image, translocated from Downloads, or on an external disk: Restart to update can't work
// there, or can delete the app, so the app doesn't update itself and the banner asks to move it to Applications.
const updateNeedsMove =
  process.platform === "darwin" &&
  app.isPackaged &&
  (appOnReadOnlyVolume(process.execPath) || appOnOtherVolume(process.execPath));
let serverTargetStore: ServerTargetStore | null = null;
let computersSync: ComputersSync | null = null;
let relaySessionKeeper: RelaySessionKeeper | null = null;
let serverTargetGeneration = 0;
let computerList: ComputerList | null = null;
let computersSkipReason: ComputersFailure | null = null;
let relayCredentialCache: ConnectCredentialCache | null = null;
let relayCredential: ConnectCredential | null = null;
let rendererAutoRefresh: RendererAutoRefreshController | null = null;
// Set while this Mac stands in for the chosen Mac: it didn't answer, or the user picked "Use this Mac" (`chosen`).
// Once that Mac is online again, the app goes back to it by itself (ADR 20261113-210101). After "Use this Mac",
// `back` turns true instead, so the app only offers to switch.
let computerFallback: { handle: string; name: string; back: boolean; chosen: boolean } | null = null;
let thisComputerName = BUILTIN_SERVER_NAME;
let builtinServerUrl: string = DEFAULT_ROOM_SERVER_URL;
let desktopBridgePath: string | null = null;
let desktopUserDataPath: string | null = null;
let serverUrlDialogPreloadPath: string | null = null;
let existingServerDialogPreloadPath: string | null = null;

function resolveDesktopServerUrl(args: ResolveDesktopServerUrlArgs): string {
  const rawPort = args.env.ROOM_SERVER_PORT?.trim();
  if (rawPort === undefined || rawPort.length === 0) {
    return DEFAULT_ROOM_SERVER_URL;
  }

  const port = Number(rawPort);
  if (Number.isInteger(port) && port >= 1 && port <= 65_535) {
    return `http://127.0.0.1:${port}`;
  }

  throw new Error("ROOM_SERVER_PORT must be a valid TCP port");
}

function resolveDesktopWindowUrl(args: ResolveDesktopWindowUrlArgs): string {
  const rawAppUrl = args.env.ROOM_DESKTOP_APP_URL?.trim();
  if (rawAppUrl === undefined || rawAppUrl.length === 0) {
    return args.serverUrl;
  }
  let parsedAppUrl: URL;
  try {
    parsedAppUrl = new URL(rawAppUrl);
  } catch {
    throw new Error("ROOM_DESKTOP_APP_URL must be a valid URL");
  }
  if (parsedAppUrl.protocol !== "http:" && parsedAppUrl.protocol !== "https:") {
    throw new Error("ROOM_DESKTOP_APP_URL must be an http(s) URL");
  }
  return rawAppUrl;
}

function canReplaceAppImage(appImagePath: string): boolean {
  try {
    accessSync(
      dirname(appImagePath),
      // oxlint-disable-next-line no-bitwise
      fsConstants.W_OK | fsConstants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}

function resolveDesktopUpdateFeedUrl(
  args: ResolveDesktopUpdateFeedUrlArgs,
): string {
  const rawFeedUrl = args.env.ROOM_DESKTOP_VERSION_FEED_URL?.trim();
  if (rawFeedUrl === undefined || rawFeedUrl.length === 0) {
    return createDesktopUpdateFeedUrl(args.platform);
  }
  return rawFeedUrl;
}

function readDesktopAboutFacts(applicationName: string): DesktopAboutFacts {
  return {
    applicationName,
    buildDate: process.env.ROOM_DESKTOP_BUILD_DATE ?? "",
    channel: DESKTOP_RELEASE_CHANNEL,
    commit: process.env.ROOM_DESKTOP_COMMIT ?? "",
    electronVersion: process.versions.electron,
    osArch: arch(),
    osRelease: release(),
    osType: osType(),
    platform: process.platform,
    pluginSdkVersion: process.env.ROOM_DESKTOP_PLUGIN_SDK_VERSION ?? "",
    version: getDesktopVersion(process.env.ROOM_DESKTOP_VERSION),
  };
}

function installAboutPanel(applicationName: string): void {
  app.setAboutPanelOptions(
    createDesktopAboutPanelOptions(readDesktopAboutFacts(applicationName)),
  );
}

async function showAboutDialog(): Promise<void> {
  const { copyButtonId, ...messageBoxOptions } =
    createDesktopAboutDialogOptions(
      readDesktopAboutFacts(app.getName()),
      Date.now(),
    );
  const parentWindow = getFocusedApplicationWindow();
  const result =
    parentWindow === null
      ? await dialog.showMessageBox(messageBoxOptions)
      : await dialog.showMessageBox(parentWindow, messageBoxOptions);
  if (result.response === copyButtonId) {
    await clipboard.writeText(messageBoxOptions.detail);
  }
}

function getCurrentDesktopInfo(): RoomDesktopInfo | null {
  const info = mergeDesktopUpdateInfo({
    autoInfo: desktopAutoUpdateService?.getInfo() ?? null,
    feedInfo: desktopUpdateService?.getInfo() ?? null,
  });
  if (info === null) {
    return null;
  }
  return {
    ...info,
    computers: describeComputers(),
    ...(updateNeedsMove ? { installNeedsMove: true } : {}),
    ...(openAtLoginState !== undefined ? { openAtLogin: openAtLoginState } : {}),
    recordingApp: detectedRecordingApp,
    serverDaemonLogsAvailable: shouldEnableServerDaemonLogsMenu(),
    ...(desktopVitals ? { vitals: desktopVitals } : {}),
  };
}

function describeComputers(): RoomDesktopInfo["computers"] {
  const target = serverTargetStore?.getTarget();
  const viewing =
    computerFallback === null && target?.kind === "connect" && isRelayUrl(target.server.url)
      ? target.server.handle
      : null;
  // Until the relay's list arrives, the picked Mac still has its name, so the chip and Settings can say which Mac this is.
  const picked = target?.kind === "connect" ? target.server : null;
  const list =
    computerList?.computers.map((computer) => ({
      handle: computer.handle,
      name: computer.name,
      online: computer.live,
      self: computer.handle === computerList?.selfHandle,
    })) ?? (picked ? [{ handle: picked.handle, name: picked.name, online: viewing !== null, self: false }] : []);
  return {
    list,
    viewing,
    fallback: computerFallback && { ...computerFallback },
  };
}

function resolveApplicationWindow(
  webContents: WebContents,
): BrowserWindow | null {
  return BrowserWindow.fromWebContents(webContents);
}

function sendToApplicationRenderer(
  browserWindow: BrowserWindow,
  channel: string,
  payload: unknown,
): void {
  if (!browserWindow.webContents.isDestroyed()) {
    browserWindow.webContents.send(channel, payload);
  }
}

function registerApplicationRendererReloadShortcut(
  webContents: WebContents,
): void {
  webContents.on("before-input-event", (event, input) => {
    const shortcut = resolveDesktopReloadShortcut(input);
    if (shortcut === null) {
      return;
    }
    event.preventDefault();
    const browserWindow = resolveApplicationWindow(webContents);
    if (browserWindow !== null) {
      desktopBrowserViewManager?.prepareWindowReload(browserWindow);
    }
    if (shortcut === "force-reload") {
      webContents.reloadIgnoringCache();
    } else {
      webContents.reload();
    }
  });
}

function reloadApplicationWindows(): void {
  for (const browserWindow of BrowserWindow.getAllWindows()) {
    if (!applicationWindowWebContentsIds.has(browserWindow.webContents.id)) continue;
    desktopBrowserViewManager?.prepareWindowReload(browserWindow);
    browserWindow.webContents.reload();
  }
}

function sendDesktopInfoChanged(): void {
  const info = getCurrentDesktopInfo();
  if (info === null) {
    return;
  }
  for (const browserWindow of BrowserWindow.getAllWindows()) {
    if (applicationWindowWebContentsIds.has(browserWindow.webContents.id)) {
      sendToApplicationRenderer(
        browserWindow,
        ROOM_DESKTOP_INFO_CHANGED_CHANNEL,
        info,
      );
    } else {
      browserWindow.webContents.send(ROOM_DESKTOP_INFO_CHANGED_CHANNEL, info);
    }
  }
}

function getDesktopWindowState(
  browserWindow: Pick<
    BrowserWindow,
    "isFullScreen" | "isFocused" | "isMinimized" | "isVisible"
  > | null,
): RoomDesktopWindowState {
  return {
    isFullScreen: browserWindow?.isFullScreen() ?? false,
    isFocused: browserWindow?.isFocused() ?? true,
    isHidden:
      browserWindow !== null &&
      (browserWindow.isMinimized() || !browserWindow.isVisible()),
  };
}

function getSenderDesktopWindowState(
  event: IpcMainInvokeEvent,
): RoomDesktopWindowState {
  return getDesktopWindowState(resolveApplicationWindow(event.sender));
}

function sendDesktopWindowStateChanged(
  browserWindow: DesktopBrowserWindow,
): void {
  sendToApplicationRenderer(
    browserWindow as BrowserWindow,
    ROOM_DESKTOP_WINDOW_STATE_CHANGED_CHANNEL,
    getDesktopWindowState(browserWindow as BrowserWindow),
  );
}

const hideWindowsForTests = process.env.ROOM_DESKTOP_HIDE_WINDOWS === "1";

// Linux launchers can exit and close the pipe behind stdout/stderr. The next
// log write then fails (EPIPE) and Electron shows a crash dialog. Logs are
// best-effort, so drop them instead.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", () => {});
}

const DESKTOP_LOG_MAX_BYTES = 1_000_000;
let desktopLogFile: string | undefined;

/** The packaged app's stderr goes nowhere, so each line is also kept in logs/desktop.log, with one older file. */
function writeDesktopLog(message: string): void {
  process.stderr.write(`${message}\n`);
  try {
    if (desktopLogFile === undefined) {
      const directory = formatLogDirectory();
      mkdirSync(directory, { recursive: true });
      const file = join(directory, "desktop.log");
      if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > DESKTOP_LOG_MAX_BYTES) renameSync(file, `${file}.1`);
      desktopLogFile = file;
    }
    appendFileSync(desktopLogFile, `${new Date().toISOString()} ${message}\n`);
  } catch {}
}

const desktopLogger: DesktopAutoUpdateLogger = {
  error: writeDesktopLog,
  info: writeDesktopLog,
  warn: writeDesktopLog,
};
const otherMacRequestLog = createOtherMacRequestLog({
  viewing() {
    const target = serverTargetStore?.getTarget();
    return computerFallback === null && target?.kind === "connect" && isRelayUrl(target.server.url) ? target.server.url : null;
  },
  log: writeDesktopLog,
});

function formatLogDirectory(): string {
  return join(
    resolveDataDirFromEnv({
      env: process.env,
      homeDir: homedir(),
    }),
    "logs",
  );
}

function couldNotConnectError(): LoadStartupErrorArgs {
  return {
    details:
      `Could not connect to the local Cloudroom server on this ${COMPUTER}. Check that the port is free or that a compatible Cloudroom server is running. ` +
      `Port ${new URL(builtinServerUrl).port || 80} is in use; if an older Cloudroom is still closing, Try again in a moment.`,
    logs: "",
    retryable: true,
    title: "Could not connect",
  };
}

// A program holds this computer's server port but could not prove it is this user's Cloudroom: it is never opened.
function unverifiedServerError(serverUrl: string): LoadStartupErrorArgs {
  return {
    details:
      `A program on port ${new URL(serverUrl).port || "80"} answers, but it could not prove it is your Cloudroom on this ${COMPUTER}, so Cloudroom did not open it. ` +
      "If an older Cloudroom is still running, quit it. If you started Cloudroom's server in a terminal, stop it and start it again with this version and the same data folder. " +
      "Otherwise stop the program that uses this port. Then click Try again.",
    logs: "",
    retryable: true,
    title: "Could not verify Cloudroom",
  };
}

function formatExitResult(result: RoomAppProcessExit): string {
  if (result.code !== null) {
    return `exit code ${result.code}`;
  }
  return result.signal === null
    ? "without an exit code"
    : `signal ${result.signal}`;
}

function createDesktopPathContext(): DesktopPathContext {
  return {
    appPath: app.getAppPath(),
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
  };
}

function shouldEnableServerDaemonLogsMenu(): boolean {
  return (
    (process.platform === "darwin" ||
      process.platform === "linux" ||
      process.platform === "win32") &&
    currentRuntime?.ownership === "spawned"
  );
}

const pendingCloseWindowRequests = new Map<number, NodeJS.Timeout>();

function requestRendererWindowClose(browserWindow: BrowserWindow): void {
  const webContentsId = browserWindow.webContents.id;
  const pending = pendingCloseWindowRequests.get(webContentsId);
  if (pending !== undefined) {
    clearTimeout(pending);
  }
  pendingCloseWindowRequests.set(
    webContentsId,
    setTimeout(() => {
      pendingCloseWindowRequests.delete(webContentsId);
      if (!browserWindow.isDestroyed()) {
        browserWindow.close();
      }
    }, CLOSE_WINDOW_REQUEST_TIMEOUT_MS),
  );
  sendToApplicationRenderer(
    browserWindow,
    ROOM_DESKTOP_CLOSE_WINDOW_REQUEST_CHANNEL,
    null,
  );
}

function closeFocusedDetachedDevTools(): void {
  for (const browserWindow of BrowserWindow.getAllWindows()) {
    if (browserWindow.webContents.isDevToolsFocused()) {
      browserWindow.webContents.closeDevTools();
      return;
    }
  }
}

function getFocusedApplicationWindow(): BrowserWindow | null {
  const focused = BrowserWindow.getFocusedWindow();
  if (
    focused !== null &&
    !focused.isDestroyed() &&
    applicationWindowWebContentsIds.has(focused.webContents.id)
  ) {
    return focused;
  }
  for (const browserWindow of BrowserWindow.getAllWindows()) {
    if (
      !browserWindow.isDestroyed() &&
      applicationWindowWebContentsIds.has(browserWindow.webContents.id)
    ) {
      return browserWindow;
    }
  }
  return null;
}

function formatCustomServerName(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host.length > 0 ? parsed.host : url;
  } catch {
    return url;
  }
}

function connectServerMenuId(handle: string): string {
  return `connect:${handle}`;
}

function listMenuConnectServers(): ConnectServerRef[] {
  const servers: ConnectServerRef[] = (computerList?.computers ?? [])
    // Offline Macs can't be opened, and old installs of a Mac pile up offline on the relay.
    .filter((computer) => computer.live && computer.handle !== computerList?.selfHandle)
    .map(({ handle, name, url }) => ({ handle, name, url }));
  const selected = serverTargetStore?.getConnectServer() ?? null;
  if (
    selected !== null &&
    !servers.some((server) => server.handle === selected.handle)
  ) {
    servers.push(selected);
  }
  return servers;
}

function buildMenuServerItems(connectServers: ConnectServerRef[]): Array<{
  checked: boolean;
  id: string;
  name: string;
}> {
  const target = serverTargetStore?.getTarget() ?? { kind: "builtin" as const };
  const items = [
    {
      checked: target.kind === "builtin",
      id: "builtin",
      name: BUILTIN_SERVER_NAME,
    },
  ];
  for (const server of connectServers) {
    items.push({
      checked:
        target.kind === "connect" && target.server.handle === server.handle,
      id: connectServerMenuId(server.handle),
      name: server.name,
    });
  }
  const customUrl = serverTargetStore?.getCustomServerUrl() ?? null;
  if (customUrl !== null) {
    items.push({
      checked: target.kind === "custom",
      id: "custom",
      name: formatCustomServerName(customUrl),
    });
  }
  return items;
}

// The app's Settings → General route (About / updates); loading views (data: URLs) stay as they are.
function settingsWindowUrl(): string | null {
  return currentWindowUrl !== null && routeFromUrl(currentWindowUrl) !== null
    ? applyRoute(currentWindowUrl, "/settings")
    : currentWindowUrl;
}

function refreshApplicationMenu(): void {
  const connectServers = listMenuConnectServers();
  installApplicationMenu({
    accelerators: currentApplicationMenuAccelerators,
    connectServersSkipReason:
      connectServers.length === 0 ? computersSkipReason : null,
    isLinux: process.platform === "linux",
    isMac: process.platform === "darwin",
    createNewWindow() {
      void createApplicationWindow({
        initialUrl: currentWindowUrl,
        stateKey: null,
      });
    },
    checkForUpdates() {
      // Once an install or quit has started, a new window or check can cancel the update or delete its staged installer.
      if (updateInstallStarted || quitting || stoppingForQuit) return;
      // Check here too: a loading window, the server error page, or an older server's app can't take the command.
      checkForDesktopUpdates().catch((error: unknown) => {
        desktopLogger.error(`Check for Updates… failed: ${String(error)}`);
      });
      const browserWindow = getFocusedApplicationWindow();
      if (browserWindow === null) {
        // Mac keeps running with every window closed. Open Settings so the user sees the update status.
        void createApplicationWindow({
          initialUrl: settingsWindowUrl(),
          stateKey: null,
        });
        return;
      }
      if (browserWindow.isMinimized()) browserWindow.restore();
      browserWindow.focus();
      sendToApplicationRenderer(
        browserWindow,
        ROOM_DESKTOP_APP_COMMAND_CHANNEL,
        "settings.checkForUpdates",
      );
    },
    openAbout() {
      void showAboutDialog();
    },
    openNewTab() {
      const browserWindow = getFocusedApplicationWindow();
      if (browserWindow !== null) {
        sendToApplicationRenderer(
          browserWindow,
          ROOM_DESKTOP_OPEN_NEW_TAB_CHANNEL,
          null,
        );
        sendToApplicationRenderer(
          browserWindow,
          ROOM_DESKTOP_APP_COMMAND_CHANNEL,
          "panel.newTab",
        );
      }
    },
    openNewThread() {
      const browserWindow = getFocusedApplicationWindow();
      if (browserWindow !== null) {
        sendToApplicationRenderer(
          browserWindow,
          ROOM_DESKTOP_APP_COMMAND_CHANNEL,
          "thread.new",
        );
      }
    },
    archiveThread() {
      const browserWindow = getFocusedApplicationWindow();
      if (browserWindow !== null) {
        sendToApplicationRenderer(
          browserWindow,
          ROOM_DESKTOP_APP_COMMAND_CHANNEL,
          "thread.archive",
        );
      }
    },
    reopenClosedTab() {
      const browserWindow = getFocusedApplicationWindow();
      if (browserWindow !== null) {
        sendToApplicationRenderer(
          browserWindow,
          ROOM_DESKTOP_APP_COMMAND_CHANNEL,
          "panel.reopenClosedTab",
        );
      }
    },
    openSettings() {
      const browserWindow = getFocusedApplicationWindow();
      if (browserWindow !== null) {
        sendToApplicationRenderer(
          browserWindow,
          ROOM_DESKTOP_APP_COMMAND_CHANNEL,
          "settings.open",
        );
      }
    },
    reloadWindow(browserWindow, ignoreCache) {
      if (!(browserWindow instanceof BrowserWindow)) {
        return;
      }
      desktopBrowserViewManager?.prepareWindowReload(browserWindow);
      if (ignoreCache) {
        browserWindow.webContents.reloadIgnoringCache();
      } else {
        browserWindow.webContents.reload();
      }
    },
    closeWindowOrSideTab(browserWindow) {
      if (browserWindow === undefined) {
        closeFocusedDetachedDevTools();
        return;
      }
      if (
        !(browserWindow instanceof BrowserWindow) ||
        browserWindow === logViewerWindow
      ) {
        browserWindow.close();
        return;
      }
      requestRendererWindowClose(browserWindow);
    },
    openServerDaemonLogs() {
      void openServerDaemonLogs();
    },
    selectServer(serverId) {
      void setActiveServerTarget(serverId);
    },
    setServerUrl() {
      void openSetServerUrlDialog();
    },
    onServerMenuWillShow() {
      computersSync?.onListRequested();
    },
    serverDaemonLogsMenuEnabled: shouldEnableServerDaemonLogsMenu(),
    servers: buildMenuServerItems(connectServers),
  });
}

function setCurrentRuntime(runtime: DesktopRuntime | null): void {
  currentRuntime = runtime;
  if (runtime === null) {
    stopSystemConfigSync();
    stopLocalAlertSync();
  } else {
    startLocalAlertSync(runtime.serverUrl);
    computersSync?.onRuntimeReady();
  }
  refreshApplicationMenu();
  if (runtime?.ownership !== "spawned") {
    closeServerDaemonLogsWindow();
  }
  sendDesktopInfoChanged();
}

function formatApiUrl(serverUrl: string): string {
  const url = new URL(serverUrl);
  url.pathname = "/api/v1/system/config";
  url.search = "";
  url.hash = "";
  return url.toString();
}

function formatRealtimeUrl(serverUrl: string): string {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/ws";
  url.search = "";
  url.hash = "";
  return url.toString();
}

async function fetchSystemConfig(args: SystemConfigRequestArgs) {
  const response = await args.fetchImpl(formatApiUrl(args.serverUrl));
  if (!response.ok) {
    throw new Error(
      `System config request failed with HTTP ${response.status}`,
    );
  }
  const payload: unknown = await response.json();
  return parseDesktopSystemConfig(payload);
}

function createSystemConfigSync(serverUrl: string): SystemConfigSync {
  const realtimeUrl = formatRealtimeUrl(serverUrl);
  const subscribeMessage: ClientMessage = {
    type: "subscribe",
    target: { kind: "system" },
  };
  let reconnectTimer: NodeJS.Timeout | null = null;
  let socket: WebSocket | null = null;
  let stopped = false;

  function clearReconnectTimer(): void {
    if (reconnectTimer === null) {
      return;
    }
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  function scheduleReconnect(): void {
    if (stopped || reconnectTimer !== null) {
      return;
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, 1_000);
  }

  function handleMessage(event: MessageEvent): void {
    if (typeof event.data !== "string") {
      return;
    }
    try {
      const parsed = serverMessageLenientSchema.safeParse(
        JSON.parse(event.data),
      );
      if (!parsed.success) {
        return;
      }
      if (
        parsed.data.entity === "system" &&
        parsed.data.changes.includes("config-changed")
      ) {
        void refreshSystemConfig({ fetchImpl: localServerFetch, serverUrl });
      }
    } catch {
      return;
    }
  }

  async function connect(): Promise<void> {
    if (stopped) {
      return;
    }
    const token = await callerTokenFor(serverUrl, { fetch: serverProofFetch });
    if (stopped) {
      return;
    }
    let opened = false;
    const HeaderWebSocket = WebSocket as unknown as new (
      url: string,
      init: { headers: Record<string, string> },
    ) => WebSocket;
    socket = new HeaderWebSocket(realtimeUrl, {
      headers: token === null ? {} : { [CALLER_TOKEN_HEADER]: token },
    });
    socket.addEventListener("open", () => {
      opened = true;
      socket?.send(JSON.stringify(subscribeMessage));
      void refreshSystemConfig({ fetchImpl: localServerFetch, serverUrl });
    });
    socket.addEventListener("message", handleMessage);
    socket.addEventListener("close", () => {
      if (!opened) {
        void renewCallerToken(serverUrl, token, undefined, serverProofFetch);
      }
      scheduleReconnect();
    });
    socket.addEventListener("error", () => {
      socket?.close();
    });
  }

  void connect();

  return {
    stop(): void {
      stopped = true;
      clearReconnectTimer();
      socket?.close();
      socket = null;
    },
  };
}

async function refreshSystemConfig(
  args: SystemConfigRequestArgs,
): Promise<void> {
  const token = systemConfigRefreshToken + 1;
  systemConfigRefreshToken = token;
  try {
    const config = await fetchSystemConfig(args);
    void localCallerAuth.refreshDaemons();
    if (token !== systemConfigRefreshToken) {
      return;
    }
    currentAppKeybindings = config.keybindings;
    currentLiteMode = config.liteMode;
    currentApplicationMenuAccelerators = resolveApplicationMenuAccelerators(
      currentAppKeybindings,
    );
    refreshApplicationMenu();
    talkBar?.setShortcut(
      currentAppKeybindings.find(({ command }) => command === "talkBar.open")
        ?.shortcut ?? null,
    );
  } catch (error) {
    if (token !== systemConfigRefreshToken) {
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Could not refresh system config: ${message}\n`);
  }
}

function createRemoteSystemConfigSync(serverUrl: string): SystemConfigSync {
  function refresh(): void {
    void refreshSystemConfig({
      fetchImpl: (input, init) =>
        net.fetch(input as string | Request, {
          ...init,
          credentials: "include",
        }),
      serverUrl,
    });
  }

  const timer = setInterval(refresh, REMOTE_SYSTEM_CONFIG_POLL_INTERVAL_MS);
  timer.unref();
  refreshRemoteSystemConfig = refresh;
  refresh();

  return {
    stop(): void {
      clearInterval(timer);
      refreshRemoteSystemConfig = null;
    },
  };
}

function stopSystemConfigSync(): void {
  systemConfigSync?.stop();
  systemConfigSync = null;
}

let localAlertSync: SystemConfigSync | null = null;
let localAlertServerUrl: string | null = null;

/** Keeps a local-server WS open so native OS alerts fire even with zero windows open or while viewing another Mac. */
function createLocalAlertSync(serverUrl: string): SystemConfigSync {
  const realtimeUrl = formatRealtimeUrl(serverUrl);
  let reconnectTimer: NodeJS.Timeout | null = null;
  let socket: WebSocket | null = null;
  let stopped = false;

  function scheduleReconnect(): void {
    if (stopped || reconnectTimer !== null) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, 2_000);
    reconnectTimer.unref();
  }

  function handleMessage(event: MessageEvent): void {
    if (typeof event.data !== "string") return;
    try {
      const parsed = pluginSignalSchema.safeParse(JSON.parse(event.data));
      if (
        !parsed.success ||
        parsed.data.pluginId !== "connect" ||
        parsed.data.channel !== "session-connected" ||
        !Notification.isSupported()
      ) {
        return;
      }
      const payload = parsed.data.payload as { label?: unknown } | null;
      const label =
        typeof payload?.label === "string" && payload.label.trim().length > 0
          ? payload.label.trim()
          : "A remote device";
      new Notification({
        title: "New remote connection",
        body: `${label} connected via Cloudroom Connect. Review or sign out in Settings → Cloudroom Connect.`,
      }).show();
    } catch {
      return;
    }
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    const token = await callerTokenFor(serverUrl, { fetch: serverProofFetch });
    if (stopped) return;
    let opened = false;
    const HeaderWebSocket = WebSocket as unknown as new (
      url: string,
      init: { headers: Record<string, string> },
    ) => WebSocket;
    socket = new HeaderWebSocket(realtimeUrl, {
      headers: token === null ? {} : { [CALLER_TOKEN_HEADER]: token },
    });
    socket.addEventListener("open", () => {
      opened = true;
    });
    socket.addEventListener("message", handleMessage);
    socket.addEventListener("close", () => {
      if (!opened) {
        void renewCallerToken(serverUrl, token, undefined, serverProofFetch);
      }
      scheduleReconnect();
    });
    socket.addEventListener("error", () => {
      socket?.close();
    });
  }

  void connect();

  return {
    stop(): void {
      stopped = true;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      socket?.close();
      socket = null;
    },
  };
}

function startLocalAlertSync(serverUrl: string): void {
  if (localAlertSync !== null && localAlertServerUrl === serverUrl) return;
  localAlertSync?.stop();
  localAlertServerUrl = serverUrl;
  localAlertSync = createLocalAlertSync(serverUrl);
}

function stopLocalAlertSync(): void {
  localAlertSync?.stop();
  localAlertSync = null;
  localAlertServerUrl = null;
}

function startSystemConfigSync(serverUrl: string): void {
  systemConfigSync?.stop();
  systemConfigSync = createSystemConfigSync(serverUrl);
  void refreshSystemConfig({ fetchImpl: localServerFetch, serverUrl });
}

function startRemoteSystemConfigSync(serverUrl: string): void {
  systemConfigSync?.stop();
  systemConfigSync = createRemoteSystemConfigSync(serverUrl);
}

const pendingOpenLinks: string[] = [];

function deliverArgvShareLink(argv: readonly string[]): void {
  if (process.platform === "darwin") return;
  const url = argv.find((arg) => arg.startsWith("cloudroom://share/"));
  if (url !== undefined) deliverOpenLink(url);
}

function deliverOpenLink(url: string): void {
  const browserWindow = getFocusedApplicationWindow();
  if (browserWindow === null || browserWindow.webContents.isLoading()) {
    pendingOpenLinks.push(url);
    return;
  }
  sendToApplicationRenderer(browserWindow, ROOM_DESKTOP_OPEN_LINK_CHANNEL, url);
}

function registerApplicationWindow(browserWindow: DesktopBrowserWindow): void {
  const webContentsId = browserWindow.webContents.id;
  (browserWindow as BrowserWindow).webContents.on("did-navigate", (_event, url) => {
    activeVoiceWebContentsIds.delete(webContentsId);
    if (windowLoadRetries.get(browserWindow.webContents as WebContents)?.errorUrl !== url) {
      windowLoadRetries.delete(browserWindow.webContents as WebContents);
    }
  });
  (browserWindow as BrowserWindow).webContents.on("render-process-gone", () => {
    activeVoiceWebContentsIds.delete(webContentsId);
  });
  (browserWindow as BrowserWindow).webContents.on("did-finish-load", () => {
    for (const url of pendingOpenLinks.splice(0)) {
      sendToApplicationRenderer(browserWindow as BrowserWindow, ROOM_DESKTOP_OPEN_LINK_CHANNEL, url);
    }
  });
  applicationWindowWebContentsIds.add(webContentsId);
  const nativeWindow = BrowserWindow.fromId(browserWindow.id);
  if (nativeWindow !== null) desktopBrowserBroker?.registerWindow(nativeWindow);
  registerApplicationRendererReloadShortcut(
    (browserWindow as BrowserWindow).webContents,
  );
  if (process.platform === "win32") {
    registerAltChordMenuGuard((browserWindow as BrowserWindow).webContents);
  }
  registerDesktopContextMenu({ webContents: browserWindow.webContents });
  browserWindow.on("enter-full-screen", () => {
    sendDesktopWindowStateChanged(browserWindow);
  });
  browserWindow.on("leave-full-screen", () => {
    sendDesktopWindowStateChanged(browserWindow);
  });
  (browserWindow as BrowserWindow).on("focus", () => {
    lastApplicationWindow = browserWindow as BrowserWindow;
    sendDesktopWindowStateChanged(browserWindow);
  });
  (browserWindow as BrowserWindow).on("blur", () => {
    sendDesktopWindowStateChanged(browserWindow);
  });
  for (const change of ["minimize", "hide"] as const)
    (browserWindow as BrowserWindow).on(change as "hide", () =>
      sendDesktopWindowStateChanged(browserWindow),
    );
  (browserWindow as BrowserWindow).on("will-move", () => {
    const bounds = browserWindow.getBounds();
    const cursor = screen.getCursorScreenPoint();
    const x = cursor.x - bounds.x;
    const y = cursor.y - bounds.y;
    if (y < 60 && bounds.width - x < 140) {
      sendToApplicationRenderer(
        browserWindow as BrowserWindow,
        ROOM_DESKTOP_TOP_RIGHT_DRAG_CHANNEL,
        `${x},${y}`,
      );
    }
  });
  browserWindow.on("closed", () => {
    desktopBrowserBroker?.releaseWindow(webContentsId);
    applicationWindowWebContentsIds.delete(webContentsId);
    activeVoiceWebContentsIds.delete(webContentsId);
    if (lastApplicationWindow === browserWindow) lastApplicationWindow = null;
    if (applicationWindowWebContentsIds.size === 0) talkBar?.rest();
  });
  talkBar?.warm();
}

const TALK_BAR_WINDOW_MS = 15_000;
/** The app window that records and sends for the talk bar, loaded and ready to hear from it. */
async function getTalkBarWindow(): Promise<BrowserWindow | null> {
  const appWindow =
    lastApplicationWindow ??
    getFocusedApplicationWindow() ??
    // Returns once its page has loaded, which can hang. The next press finds the window.
    (await new Promise<BrowserWindow | null>((resolve, reject) => {
      const timer = setTimeout(resolve, TALK_BAR_WINDOW_MS, null);
      createApplicationWindow({ initialUrl: currentWindowUrl, stateKey: null })
        .then((created) => resolve(created as BrowserWindow | null), reject)
        .finally(() => clearTimeout(timer));
    }));
  if (appWindow?.webContents.isLoadingMainFrame()) {
    const { webContents } = appWindow;
    const isReady = await new Promise<boolean>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        webContents.off("did-stop-loading", done);
        if (!appWindow.isDestroyed()) appWindow.off("closed", done);
        resolve(!appWindow.isDestroyed() && !webContents.isLoadingMainFrame());
      };
      const timer = setTimeout(done, TALK_BAR_WINDOW_MS);
      webContents.once("did-stop-loading", done);
      appWindow.once("closed", done);
    });
    if (!isReady) return null;
  }
  return appWindow;
}

/** "unverified": a program on this computer's port could not prove it is this user's Cloudroom, so it was not attached. */
async function ensureBuiltinRuntimeAttached(attempt = 1): Promise<"attached" | "failed" | "unverified"> {
  if (currentRuntime !== null) {
    return "attached";
  }
  if (desktopBridgePath === null || desktopUserDataPath === null) {
    return "failed";
  }

  const existingProbe = await probeLocalServer({
    dataDir: appDataDir(),
    serverUrl: builtinServerUrl,
    timeoutMs: ATTACH_PROBE_TIMEOUT_MS,
  });

  if (existingProbe.kind === "compatible") {
    setCurrentRuntime({
      roomProcess: null,
      ownership: "attached",
      serverUrl: existingProbe.serverUrl,
      userDataPath: null,
    });
    return "attached";
  }

  if (existingProbe.kind === "unverified") {
    desktopLogger.warn(
      `[desktop] ${builtinServerUrl} answers, but ${existingProbe.reason}; not attached`,
    );
    return "unverified";
  }

  // Never start a second server onto a held port, and stop nothing: showThisMac offers Try again (#2806).
  if (existingProbe.kind === "busy") {
    desktopLogger.warn(
      `[desktop] ${builtinServerUrl} is in use but does not answer (${existingProbe.reason}); no server started`,
    );
    return "failed";
  }

  if (existingProbe.kind === "incompatible") {
    return "failed";
  }

  const runtime = await startOwnedRuntime({
    attempt,
    bridgePath: desktopBridgePath,
    serverUrl: builtinServerUrl,
    userDataPath: desktopUserDataPath,
  });
  return runtime !== null ? "attached" : "failed";
}

async function retryStartup(): Promise<void> {
  if (startupRetryUrl === null || startupRetryPending) {
    return;
  }
  startupRetryPending = true;
  startupRetryUrl = null;
  try {
    await loadLoadingView();
    await applyServerTarget();
  } catch (error) {
    await loadStartupError({
      details: error instanceof Error ? error.message : String(error),
      logs: "",
      retryable: false,
      title: "Could not open Cloudroom",
    });
  } finally {
    startupRetryPending = false;
  }
}

/** `useThisMac`: the chosen Mac can't be reached and the user picked "Use this Mac", so show this Mac without trying it. */
async function applyServerTarget({
  useThisMac = false,
  preopened,
}: {
  useThisMac?: boolean;
  preopened?: { handle: string; opened: OpenedComputer };
} = {}): Promise<void> {
  startupRetryUrl = null;
  desktopBrowserBrokerClient?.reconnect();
  if (serverTargetStore === null) {
    return;
  }
  let target = serverTargetStore.getTarget();
  serverTargetGeneration += 1;
  const generation = serverTargetGeneration;
  const isCurrent = (): boolean => serverTargetGeneration === generation;
  setComputerFallback(null);
  relaySessionKeeper?.clear();

  if (target.kind === "custom" && new URL(target.url).hostname.endsWith(".getbb.app")) {
    desktopLogger.info(
      `[desktop] ${target.url} was a getbb.app address, which no longer works — opening ${BUILTIN_SERVER_NAME}`,
    );
    await serverTargetStore.setCustomServerUrl(null);
    target = serverTargetStore.getTarget();
  }

  // Your other Mac on cloudroom.run. If it doesn't answer, show this Mac and offer to switch once it is back.
  if (target.kind === "connect") {
    if (!isRelayUrl(target.server.url)) {
      desktopLogger.info(
        `[desktop] ${target.server.name} was a getbb.app address, which no longer works — opening ${BUILTIN_SERVER_NAME}`,
      );
      await serverTargetStore.setTarget("builtin");
    } else if (
      !useThisMac &&
      (preopened?.handle === target.server.handle
        ? await loadOtherMac(target.server.handle, preopened.opened, isCurrent)
        : await openOtherMac(target.server.handle, isCurrent))
    ) {
      refreshApplicationMenu();
      return;
    } else {
      if (!isCurrent()) {
        return;
      }
      desktopLogger.info(
        useThisMac
          ? `[desktop] leaving ${target.server.name} for ${BUILTIN_SERVER_NAME} (the user asked)`
          : `[desktop] ${target.server.name} did not answer — opening ${BUILTIN_SERVER_NAME}`,
      );
      setComputerFallback({ handle: target.server.handle, name: target.server.name, back: false, chosen: useThisMac });
    }
  }

  if (target.kind !== "custom") {
    if (!(await showThisMac(isCurrent))) {
      if (isCurrent()) refreshApplicationMenu();
      return;
    }
  } else {
    await loadRemoteServerTarget(target.url, isCurrent);
    if (!isCurrent()) {
      return;
    }
  }
  refreshApplicationMenu();
}

/** Loads this Mac's own app, which also restores its local sign-in. False when its server can't start. */
async function showThisMac(isCurrent: () => boolean): Promise<boolean> {
  const attached = await ensureBuiltinRuntimeAttached();
  if (!isCurrent()) return false;
  if (attached !== "attached") {
    // A failed start already shows its own error, with logs and Try again; keep it.
    if (startupRetryUrl === null) {
      await loadStartupError(
        attached === "unverified"
          ? unverifiedServerError(builtinServerUrl)
          : couldNotConnectError(),
      );
    }
    return false;
  }
  const localServerUrl = currentRuntime?.serverUrl ?? builtinServerUrl;
  startSystemConfigSync(localServerUrl);
  await loadRoomApp(
    resolveDesktopWindowUrl({
      env: process.env,
      serverUrl: localServerUrl,
    }),
  );
  return true;
}

function setComputerFallback(fallback: typeof computerFallback): void {
  if (fallback === null && computerFallback === null) return;
  const switched = (fallback === null) !== (computerFallback === null);
  computerFallback = fallback;
  returnWatch.reset();
  if (switched) {
    computersSync?.setFallback(fallback !== null);
    desktopBrowserBrokerClient?.reconnect();
  }
  sendDesktopInfoChanged();
}

async function getRelayCredential(startLocal: boolean): Promise<ConnectCredential | null> {
  if (relayCredential === null && currentRuntime === null && startLocal) await ensureBuiltinRuntimeAttached();
  // The Connect plugin owns the key. The saved copy only opens another Mac fast at launch; once the plugin answers, it wins.
  if (currentRuntime !== null) {
    const current = await fetchRelayCredential(currentRuntime.serverUrl);
    if (current !== undefined) await setRelayCredential(current);
  }
  return relayCredential;
}

/** Signed out (no key) or signed in again (a new address): sign this app out of the other Macs. */
async function setRelayCredential(next: ConnectCredential | null): Promise<void> {
  const previous = relayCredential;
  relayCredential = next;
  if (next === null) await relayCredentialCache?.clear();
  else if (next.credential !== previous?.credential) await relayCredentialCache?.write(next);
  if (next === null || (previous !== null && previous.handle !== next.handle)) await signOutOfOtherMacs();
}

/**
 * Drops the other Macs from the menus, signs this app out of them, and deletes their saved data. The picked Mac stays
 * the pick (ADR 20261113-210101): after the next sign-in the app goes back to it, and a Mac list without it forgets it.
 */
async function signOutOfOtherMacs(): Promise<void> {
  const origins = new Set(await relayCookieOrigins(session.defaultSession.cookies));
  for (const computer of computerList?.computers ?? []) origins.add(new URL(computer.url).origin);
  if (origins.size === 0 && computerList === null) return;
  const remembered = serverTargetStore?.getConnectServer();
  if (remembered) origins.add(new URL(remembered.url).origin);
  computerList = null;
  relaySessionKeeper?.clear();
  if (computerFallback?.back) computerFallback = { ...computerFallback, back: false };
  await Promise.all([...origins].map((origin) => session.defaultSession.clearStorageData({ origin }).catch(() => {})));
  // Signed out, the window can't show that Mac: this Mac stands in until it can.
  if (serverTargetStore?.getTarget().kind === "connect" && computerFallback === null) void applyServerTarget();
  refreshApplicationMenu();
  sendDesktopInfoChanged();
}

const returnWatch = createReturnWatch();
let returningToPickedMac = false;

/** A Mac list while this Mac stands in for the picked Mac: go back to it once it has stayed online (ADR 20261113-210101). */
function watchPickedMac(fallback: NonNullable<typeof computerFallback>, live: boolean): void {
  if (fallback.back || returningToPickedMac) return;
  if (fallback.chosen) {
    // After "Use this Mac" or a failed try, only offer to switch.
    if (live) computerFallback = { ...fallback, back: true };
    return;
  }
  const step = returnWatch.next(live);
  if (step === "check-again") setTimeout(() => void computersSync?.syncNow(), BACK_CHECK_MS + 1_000).unref();
  if (step === "return") void returnToPickedMac(fallback.handle);
}

/** Shows the picked Mac again. A try that fails leaves this Mac on screen and stops trying by itself. */
async function returnToPickedMac(handle: string): Promise<void> {
  returningToPickedMac = true;
  try {
    // Open it on the relay first, so a Mac that went offline again never reloads this Mac's page.
    const opened = await openOnRelay(handle);
    if (!opened.ok || computerFallback?.handle !== handle || computerFallback.chosen) return;
    desktopLogger.info(`[desktop] ${computerFallback.name} is back — showing it again`);
    await applyServerTarget({ preopened: { handle, opened: opened.value } });
    // Back on this Mac: the page didn't load. The Switch toast takes over, so this Mac reloads at most once.
    if (computerFallback !== null) computerFallback = { ...computerFallback, chosen: true };
  } finally {
    returnWatch.reset();
    returningToPickedMac = false;
  }
}

/** The pick is now this Mac. While this Mac already stands in, its page stays on screen: no reload. */
async function settleOnThisMac(): Promise<void> {
  if (computerFallback === null) return applyServerTarget();
  setComputerFallback(null);
  refreshApplicationMenu();
}

async function clearRelayCredential(): Promise<void> {
  relayCredential = null;
  await relayCredentialCache?.clear();
}

/** One try to open another Mac on the relay: its signed-in address, or why not. */
async function openOnRelay(handle: string): Promise<ComputersResult<OpenedComputer>> {
  let opened: ComputersResult<OpenedComputer> = { ok: false, reason: "no-credential" };
  for (let tries = 0; tries < 2; tries += 1) {
    const credential = await getRelayCredential(true);
    if (credential === null) return { ok: false, reason: "no-credential" };
    opened = await openComputer(credential, handle, session.defaultSession.cookies);
    if (opened.ok) return opened;
    desktopLogger.info(`[desktop] could not open Mac ${handle} (${opened.reason})`);
    // One more try covers a key the Connect plugin replaced since this app saved it.
    if (opened.reason !== "unauthorized") return opened;
    await clearRelayCredential();
  }
  return opened;
}

/** Loads another Mac's page in the window. False when it didn't load in time, or the window shows something else. */
async function loadOtherMac(handle: string, opened: OpenedComputer, isCurrent: () => boolean): Promise<boolean> {
  if (!(await loadRemoteServerTarget(opened.url, isCurrent, true))) return false;
  // A canceled load also counts as loaded. Believing it left this Mac's page on screen without its local sign-in.
  const origin = new URL(opened.url).origin;
  const shown = BrowserWindow.getAllWindows()
    .filter((browserWindow) => applicationWindowWebContentsIds.has(browserWindow.webContents.id))
    .map((browserWindow) => browserWindow.webContents.getURL());
  if (shown.some((url) => !url.startsWith(`${origin}/`))) {
    desktopLogger.warn(`[desktop] Mac ${handle} did not end up on screen (the window shows ${shown.join(", ")})`);
    return false;
  }
  relaySessionKeeper?.track(handle, opened);
  desktopLogger.info(`[desktop] showing Mac ${handle} through the relay (Cloudroom ${app.getVersion()} here)`);
  return true;
}

async function openOtherMac(handle: string, isCurrent: () => boolean): Promise<boolean> {
  const opened = await openWithRetries({ current: isCurrent, open: () => openOnRelay(handle) });
  return opened !== null && loadOtherMac(handle, opened, isCurrent);
}

/** Opens one of your Macs in this window; null or this Mac's handle means this Mac. */
async function openComputerTarget(handle: string | null): Promise<void> {
  if (serverTargetStore === null) return;
  if (handle === null || handle === computerList?.selfHandle) {
    await serverTargetStore.setTarget("builtin");
    return settleOnThisMac();
  }
  const computer = listMenuConnectServers().find((candidate) => candidate.handle === handle);
  if (computer === undefined) return;
  await serverTargetStore.setConnectServer(computer);
  await applyServerTarget();
}

// Another Mac can answer the relay and then never finish loading. Give up and open this Mac instead.
const OTHER_MAC_LOAD_TIMEOUT_MS = 20_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  promise.catch(() => {}); // Loading this Mac later aborts the stuck page; nobody needs that error.
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(`no answer after ${ms / 1000} s`)), ms).unref();
    }),
  ]);
}

/** `otherMac`: one of your Macs on the relay. It gets a time limit and no error page, because the caller falls back to this Mac. */
async function loadRemoteServerTarget(
  serverUrl: string,
  isCurrent: () => boolean,
  otherMac = false,
): Promise<boolean> {
  localCallerAuth.clear();
  const loaded = await loadRemoteServerPage({
    isCurrent,
    loadStartupError: otherMac ? async () => {} : loadStartupError,
    loadUrl: otherMac
      ? (args) => withTimeout(loadWindowUrl(args), OTHER_MAC_LOAD_TIMEOUT_MS)
      : loadWindowUrl,
    logWarning: (message) => {
      desktopLogger.warn(message);
    },
    serverUrl,
  });
  if (!loaded || !isCurrent()) {
    return loaded;
  }
  roomAppLoaded = true;
  startRemoteSystemConfigSync(serverUrl);
  return true;
}

async function setActiveServerTarget(serverId: string): Promise<void> {
  if (serverTargetStore === null) {
    return;
  }
  if (serverId.startsWith("connect:")) {
    const handle = serverId.slice("connect:".length);
    const server = listMenuConnectServers().find(
      (candidate) => candidate.handle === handle,
    );
    if (server === undefined) {
      refreshApplicationMenu();
      return;
    }
    await serverTargetStore.setConnectServer(server);
    await applyServerTarget();
    return;
  }
  if (serverId !== "builtin" && serverId !== "custom") {
    return;
  }
  const switched = await serverTargetStore.setTarget(serverId);
  if (!switched) {
    refreshApplicationMenu();
    return;
  }
  await applyServerTarget();
}

async function openSetServerUrlDialog(): Promise<void> {
  if (serverTargetStore === null || serverUrlDialogPreloadPath === null) {
    return;
  }
  const result = await openServerUrlDialog({
    initialUrl: serverTargetStore.getCustomServerUrl(),
    parentWindow: getFocusedApplicationWindow(),
    preloadPath: serverUrlDialogPreloadPath,
  });
  if (result.kind === "cancelled") {
    return;
  }
  if (
    result.kind === "clear" &&
    serverTargetStore.getCustomServerUrl() === null
  ) {
    return;
  }
  await serverTargetStore.setCustomServerUrl(
    result.kind === "set" ? result.url : null,
  );
  await applyServerTarget();
}

function sendLogViewerSnapshot(args: SendLogViewerSnapshotArgs): void {
  if (args.browserWindow.isDestroyed()) {
    return;
  }
  args.browserWindow.webContents.send(LOG_VIEWER_SNAPSHOT_CHANNEL, {
    lines: args.lines,
    logDir: args.logDir,
  });
}

function closeServerDaemonLogsWindow(): void {
  logViewerTailer?.stop();
  logViewerTailer = null;
  logViewerLineBuffer?.stop();
  logViewerLineBuffer = null;

  const browserWindow = logViewerWindow;
  logViewerWindow = null;
  if (browserWindow !== null && !browserWindow.isDestroyed()) {
    browserWindow.close();
  }
}

async function handleOpenLogsFolder(): Promise<LogViewerOpenLogsFolderResult> {
  if (!shouldEnableServerDaemonLogsMenu()) {
    throw new Error(
      "Server and daemon logs are only available for owned runtimes",
    );
  }

  const logDir = formatLogDirectory();
  const errorMessage = await shell.openPath(logDir);
  if (errorMessage.length > 0) {
    throw new Error(errorMessage);
  }
  return { path: logDir };
}

function installLogViewerIpcHandlers(): void {
  ipcMain.handle(
    LOG_VIEWER_COPY_CHANNEL,
    (_event, request: LogViewerCopyRequest) => {
      return clipboard.writeText(
        logViewerCopyRequestSchema.parse(request).text,
      );
    },
  );
  ipcMain.handle(LOG_VIEWER_OPEN_LOGS_FOLDER_CHANNEL, () =>
    handleOpenLogsFolder(),
  );
}

async function loadLogViewerWindow(
  args: LoadLogViewerWindowArgs,
): Promise<void> {
  const browserWindow = new BrowserWindow({
    height: 720,
    minHeight: 520,
    minWidth: 840,
    show: false,
    title: "Cloudroom - Server & Daemon Logs",
    titleBarStyle: "default",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: args.preloadPath,
      sandbox: true,
    },
    width: 1180,
  });
  const tailer = createLogTailer({
    logDir: args.logDir,
    onLines(lines) {
      logViewerLineBuffer?.append(lines);
    },
  });
  const lineBuffer = createLogLineBuffer({
    flushIntervalMs: LOG_VIEWER_IPC_BATCH_INTERVAL_MS,
    flushLineCount: LOG_VIEWER_IPC_BATCH_LINE_LIMIT,
    maxLines: LOG_VIEWER_VISIBLE_LINE_LIMIT,
    onFlush(lines) {
      if (logViewerWindow === null || logViewerWindow.isDestroyed()) {
        return;
      }
      logViewerWindow.webContents.send(LOG_VIEWER_APPEND_CHANNEL, {
        lines,
      });
    },
  });

  logViewerLineBuffer = lineBuffer;
  logViewerTailer = tailer;
  logViewerWindow = browserWindow;

  browserWindow.once("ready-to-show", () => {
    browserWindow.show();
  });
  browserWindow.on("closed", () => {
    if (logViewerTailer === tailer) {
      logViewerTailer = null;
      tailer.stop();
    }
    if (logViewerWindow === browserWindow) {
      logViewerWindow = null;
    }
    if (logViewerLineBuffer === lineBuffer) {
      logViewerLineBuffer = null;
    }
    lineBuffer.stop();
  });

  await browserWindow.loadURL(createLogViewerViewUrl({ logDir: args.logDir }));
  sendLogViewerSnapshot({
    browserWindow,
    lines: lineBuffer.lines(),
    logDir: args.logDir,
  });
  await tailer.start();
}

async function openServerDaemonLogs(): Promise<void> {
  if (!shouldEnableServerDaemonLogsMenu() || logViewerPreloadPath === null) {
    return;
  }

  if (logViewerWindow !== null && !logViewerWindow.isDestroyed()) {
    logViewerWindow.focus();
    return;
  }

  await loadLogViewerWindow({
    logDir: formatLogDirectory(),
    preloadPath: logViewerPreloadPath,
  });
}

async function loadWindowUrl(args: LoadWindowUrlArgs): Promise<void> {
  startupRetryUrl = null;
  currentWindowUrl = args.url;
  for (const browserWindow of BrowserWindow.getAllWindows()) {
    if (!browserWindow.isDestroyed()) {
      windowLoadRetries.delete(browserWindow.webContents);
    }
  }
  if (desktopWindowFactory === null) {
    return;
  }

  await desktopWindowFactory.loadUrl({ url: args.url });
}

// The app window may only be navigated by the main process (loadURL, which does not fire these
// events) or reloaded; its authorized loads may still redirect. Any other renderer-initiated
// navigation is blocked, so an untrusted page can never inherit this window's preload, IPC, or
// permissions. Web links are handed to the system browser instead. Installed at window creation,
// before the first load, so no window is ever unguarded.
function installAppWindowNavigationGuard(webContents: WebContents): void {
  const guard = (
    event: Event,
    targetUrl: string,
    isMainFrame: boolean,
    kind: "navigate" | "redirect",
  ): void => {
    const decision = decideAppWindowNavigation({
      kind,
      isMainFrame,
      targetUrl,
      committedUrl: webContents.getURL(),
    });
    if (decision.allow) {
      return;
    }
    event.preventDefault();
    if (decision.openExternally) {
      void shell.openExternal(targetUrl);
    }
  };
  webContents.on("will-frame-navigate", (event) => {
    guard(event, event.url, event.isMainFrame, "navigate");
  });
  webContents.on("will-redirect", (event) => {
    guard(event, event.url, event.isMainFrame, "redirect");
  });
}

let showingServerProofError = false;
let recheckingLocalServer: Promise<boolean> | null = null;
let lastUnprovenReplyLogAt = 0;

function showUnverifiedServer(): void {
  if (quitting || showingServerProofError) return;
  showingServerProofError = true;
  // The server this app attached to is gone, so Try again probes the port afresh instead of reusing it.
  if (currentRuntime?.ownership === "attached") setCurrentRuntime(null);
  void loadStartupError(unverifiedServerError(builtinServerUrl)).finally(() => {
    showingServerProofError = false;
  });
}

// One check of this computer's server at a time. Only a reply with its server proof unblocks the port.
function recheckLocalServer(): Promise<boolean> {
  recheckingLocalServer ??= serverProofFetch(new URL("/health", builtinServerUrl), {
    signal: AbortSignal.timeout(5_000),
  })
    .then(
      (response) => {
        void response.body?.cancel();
        localServerGate.unblock();
        return true;
      },
      () => false,
    )
    .finally(() => {
      recheckingLocalServer = null;
    });
  return recheckingLocalServer;
}

// A reply from this computer's server port without its server proof was refused, and the gate now cancels every
// request to the port (createLocalServerGate). In an app window that means another program may hold the port: a
// refused page shows why at once. After any other refused reply, one check decides, and a timeout or an error keeps
// the port blocked and shows the same error.
function onUnprovenLocalReply(details: { resourceType: string; url: string; webContentsId?: number }): void {
  if (Date.now() - lastUnprovenReplyLogAt > 10_000) {
    lastUnprovenReplyLogAt = Date.now();
    desktopLogger.warn(`[desktop] refused ${details.url}: its server could not prove it is Cloudroom; nothing more goes to it until it does`);
  }
  const inAppWindow =
    details.webContentsId !== undefined && applicationWindowWebContentsIds.has(details.webContentsId);
  if (inAppWindow && details.resourceType === "mainFrame") {
    showUnverifiedServer();
    return;
  }
  void recheckLocalServer().then((passed) => {
    if (!passed && inAppWindow) showUnverifiedServer();
  });
}

function permissionRequestIsAudioOnly(details: {
  mediaTypes?: Array<"video" | "audio">;
}): boolean {
  const types = details.mediaTypes;
  return (
    types !== undefined &&
    types.length > 0 &&
    types.every((type) => type === "audio")
  );
}

// The app window uses the default session. Deny every sensitive web permission by default, and
// allow only the few the app itself needs, and only from an app window's own main frame on a real
// http(s) origin (never a sub-frame such as a sandboxed preview). The embedded browser uses its
// own partitions with their own handlers, so it is unaffected.
function installDefaultSessionPermissionHandlers(): void {
  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      callback(
        isAllowedAppPermission({
          permission,
          isAppWindowMainFrame:
            applicationWindowWebContentsIds.has(webContents.id) &&
            (details as PermissionRequest).isMainFrame,
          originIsHttp: isHttpOrigin(webContents.mainFrame.origin),
          mediaAudioOnly:
            permission === "media" &&
            permissionRequestIsAudioOnly(
              details as { mediaTypes?: Array<"video" | "audio"> },
            ),
        }),
      );
    },
  );
  session.defaultSession.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin, details) =>
      webContents !== null &&
      isAllowedAppPermission({
        permission,
        isAppWindowMainFrame:
          applicationWindowWebContentsIds.has(webContents.id) &&
          details.isMainFrame,
        originIsHttp: isHttpOrigin(requestingOrigin),
        mediaAudioOnly: permission === "media" && details.mediaType === "audio",
      }),
  );
}

// Privileged IPC must come from an app window's own main frame on a real http(s) origin, never a
// navigated-away page or an embedded (sandboxed) preview sub-frame that shares the webContents id.
function isPrivilegedAppSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  return isSensitiveAppSender({
    isAppWindow: applicationWindowWebContentsIds.has(event.sender.id),
    isMainFrame: event.senderFrame === event.sender.mainFrame,
    senderOrigin: event.senderFrame?.origin ?? null,
  });
}

// The startup loading/error views (a data: URL, opaque origin) legitimately read non-sensitive
// desktop info and answer close-window requests, so these channels require only an app-window
// main frame.
function isAppWindowMainFrameSender(
  event: IpcMainEvent | IpcMainInvokeEvent,
): boolean {
  return isAppWindowMainFrame({
    isAppWindow: applicationWindowWebContentsIds.has(event.sender.id),
    isMainFrame: event.senderFrame === event.sender.mainFrame,
  });
}

let loadingLogoSrc: string | null = null;

function getLoadingLogoSrc(): string {
  loadingLogoSrc ??= `data:image/png;base64,${readFileSync(
    join(app.getAppPath(), "assets", "loading-logo.png"),
  ).toString("base64")}`;
  return loadingLogoSrc;
}

function createLoadingViewUrl(): string {
  return createLocalViewUrl({
    viewModel: {
      kind: "loading",
      logoSrc: getLoadingLogoSrc(),
      title: "Opening Cloudroom",
    },
  });
}

async function loadLoadingView(): Promise<void> {
  roomAppLoaded = false;
  await loadWindowUrl({
    url: createLoadingViewUrl(),
  });
}

async function loadStartupError(args: LoadStartupErrorArgs): Promise<void> {
  roomAppLoaded = false;
  const url = createLocalViewUrl({
    viewModel: {
      details: `${args.details} Logs are under ${formatLogDirectory()}/.`,
      kind: "error",
      logText: args.logs,
      retryable: args.retryable,
      title: args.title,
    },
  });
  const loading = loadWindowUrl({ url });
  startupRetryUrl = args.retryable ? url : null;
  await loading;
}

function isLocalAppWindowUrl(url: string): boolean {
  const target = serverTargetStore?.getTarget();
  if (target?.kind === "custom") return false;
  if (target?.kind === "connect" && computerFallback === null) return false;
  try {
    const expected = new URL(
      resolveDesktopWindowUrl({
        env: process.env,
        serverUrl: currentRuntime?.serverUrl ?? builtinServerUrl,
      }),
    );
    const candidate = new URL(url);
    return (
      (candidate.protocol === "http:" || candidate.protocol === "https:") &&
      candidate.origin === expected.origin
    );
  } catch {
    return false;
  }
}

async function showWindowLoadError(
  browserWindow: BrowserWindow,
  args: { details: string; retryUrl: string },
): Promise<void> {
  if (browserWindow.isDestroyed() || quitting) return;
  const url = createLocalViewUrl({
    viewModel: {
      details: `${args.details} Logs are under ${formatLogDirectory()}/.`,
      kind: "error",
      logText: "",
      retryable: true,
      title: "Could not load Cloudroom",
    },
  });
  windowLoadRetries.set(browserWindow.webContents, {
    errorUrl: url,
    retryUrl: args.retryUrl,
  });
  await browserWindow.loadURL(url).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (
      !message.includes("ERR_ABORTED") &&
      !message.includes("ERR_BLOCKED_BY_CLIENT")
    ) {
      desktopLogger.warn(`[desktop] could not show load error view: ${message}`);
    }
  });
}

async function loadRoomApp(serverUrl: string): Promise<void> {
  // After a reply failed its server proof, the app loads nothing from the port until a check passes.
  if (localServerGate.blocked && !(await recheckLocalServer())) {
    showUnverifiedServer();
    return;
  }
  roomAppLoaded = true;
  await localCallerAuth.prepare(
    currentRuntime?.serverUrl ?? builtinServerUrl,
    serverUrl,
  );
  try {
    await loadWindowUrl({ url: serverUrl });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    desktopLogger.warn(`[desktop] local app load failed: ${message}`);
    const anyRecovering = BrowserWindow.getAllWindows().some(
      (win) =>
        !win.isDestroyed() && windowLoadGuards.get(win)?.isRecovering() === true,
    );
    if (!anyRecovering && !localServerGate.blocked && !quitting) {
      await loadStartupError({
        details: `Cloudroom could not load its interface (${message}). Click Try again to reload.`,
        logs: "",
        retryable: true,
        title: "Could not load Cloudroom",
      });
    }
    return;
  }
  if (shouldOpenDevTools()) {
    desktopWindowFactory?.openDevTools();
  }
}

function shouldOpenDevTools(): boolean {
  return process.env.ROOM_DESKTOP_OPEN_DEVTOOLS === "1";
}

async function createApplicationWindow(
  args: CreateApplicationWindowArgs,
): Promise<DesktopBrowserWindow | null> {
  if (desktopWindowFactory === null) {
    return null;
  }

  const browserWindow = await desktopWindowFactory.createWindow({
    initialUrl: args.initialUrl,
    stateKey: args.stateKey,
  });
  if (roomAppLoaded && shouldOpenDevTools()) {
    browserWindow.webContents.openDevTools({ mode: "detach" });
  }
  return browserWindow;
}

async function stopOwnedRuntime(): Promise<void> {
  const runtime = currentRuntime;
  if (runtime === null || runtime.ownership !== "spawned") {
    setCurrentRuntime(null);
    return;
  }

  setCurrentRuntime(null);
  try {
    await runtime.roomProcess?.stop({
      killSignal: "SIGKILL",
      killTimeoutMs: OWNED_RUNTIME_KILL_TIMEOUT_MS,
      signal: "SIGTERM",
      timeoutMs: OWNED_RUNTIME_STOP_TIMEOUT_MS,
    });
  } finally {
    if (runtime.userDataPath !== null) {
      await clearOwnedRuntimePidFile({ userDataPath: runtime.userDataPath });
    }
    // On Windows SIGTERM is TerminateProcess, so the server never stops the llama-server it started.
    await stopManagedLlamaServer().catch(() => undefined);
  }
}

/** Windows: with the tray icon up and a server running, closing the window leaves Cloudroom running, as on a Mac. */
function staysInTray(): boolean {
  return tray !== null && currentRuntime !== null && !isSessionEnding();
}

/** Hides the last app window instead of closing it: its page sends the finish notifications. */
function closeToTray(event: Event, browserWindow: BrowserWindow): void {
  const { id } = browserWindow.webContents;
  const lastAppWindow = applicationWindowWebContentsIds.size === 1 && applicationWindowWebContentsIds.has(id);
  // With the mic on, really close it, so nothing listens out of sight.
  if (!lastAppWindow || activeVoiceWebContentsIds.has(id)) return;
  event.preventDefault();
  browserWindow.hide();
  if (currentRuntime === null || !desktopAutoUpdateService?.getInfo().updateDownloaded) return;
  // A waiting update installs when the app quits, so with nothing running, still quit.
  void hasWork(currentRuntime.serverUrl).then(
    (working) => {
      if (!working && !browserWindow.isDestroyed() && !browserWindow.isVisible()) app.quit();
    },
    () => undefined,
  );
}

function handleBeforeQuit(event: Event): void {
  // The update install sets `quitting` first, so it never asks.
  const runtimeUrl = currentRuntime?.serverUrl ?? null;
  if (!quitting && !canQuitNow(runtimeUrl, () => app.quit())) {
    event.preventDefault();
    return;
  }
  quitting = true;
  if (stoppingForQuit) {
    return;
  }

  event.preventDefault();
  stoppingForQuit = true;
  void finishQuit().finally(() => {
    app.quit();
  });
}

async function finishQuit(): Promise<void> {
  try {
    talkBar?.setShortcut(null);
    desktopBrowserBrokerClient?.stop();
    desktopBrowserBroker?.dispose();
    stopSystemConfigSync();
    stopLocalAlertSync();
    desktopUpdateService?.stop();
    desktopAutoUpdateService?.stop();
    idleInstall?.stop();
    // Agents' saved logins reach the disk first: usually 0.1 s, 0.6 s on a busy Windows PC. Never waits more than 5 s.
    await Promise.race([
      desktopBrowserViewManager?.destroyAll(),
      new Promise((resolve) => setTimeout(resolve, 5_000)),
    ]);
    await desktopWindowFactory?.persistOpenWindows().catch((error: unknown) => {
      desktopLogger.warn(
        `Could not save window state during quit: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    // The next launch tells these threads how long the quit stopped them. Never holds the quit up for more than 2 s.
    if (process.platform === "darwin" && currentRuntime?.ownership === "spawned") {
      const working = runningLocalThreadIds(currentRuntime.serverUrl).then((threads) => noteQuit(quitFile(), threads));
      await Promise.race([working, new Promise((resolve) => setTimeout(resolve, 2_000))]).catch(() => undefined);
    }
  } finally {
    await stopOwnedRuntime();
  }
}

const quitFile = () => join(app.getPath("userData"), "quit-with-agents.json");

// electron-updater's "96.0.0" as Cloudroom's "v96".
function displayVersion(version: string): string {
  return `v${version.replace(/\.0\.0$/u, "")}`;
}

function appUpdateNeedsPassword(): boolean {
  return (
    process.platform === "darwin" &&
    app.isPackaged &&
    installNeedsPassword(process.execPath)
  );
}

/** `unattended`: nobody at this computer clicked, so Windows' installer must not show a window. */
async function installDownloadedUpdate(unattended = false): Promise<void> {
  if (desktopAutoUpdateService === null) {
    return;
  }
  if (!desktopAutoUpdateService.getInfo().updateDownloaded) {
    desktopAutoUpdateService.installUpdate();
    return;
  }
  // Before anything stops: a newer download may have deleted the staged installer.
  if (!desktopAutoUpdateService.installerReady()) {
    // The top bar stays hidden until the update is ready again, so download it now, not at the next check.
    void desktopAutoUpdateService.checkForUpdates();
    return;
  }
  const appImagePath = process.env.APPIMAGE?.trim() ?? "";
  if (
    process.platform === "linux" &&
    (appImagePath.length === 0 || !canReplaceAppImage(appImagePath))
  ) {
    desktopLogger.error(
      `Desktop update install skipped: ${appImagePath || "this build"} cannot be replaced in place. The runtime stays up; download the new AppImage instead.`,
    );
    return;
  }
  if (appUpdateNeedsPassword()) {
    const ownership = await takeAppOwnership(process.execPath);
    desktopLogger.info(`Taking ownership of the Cloudroom app before updating: ${ownership}.`);
    if (ownership === "canceled" || ownership === "timed-out") {
      throw new Error(
        `The password prompt ${ownership === "canceled" ? "was canceled" : "timed out"}, so the update wasn't installed.`,
      );
    }
  }
  // A window left frozen while the app quits gets reopened, and macOS then
  // cancels the install ("App Still Running"), so hide it right away.
  if (process.platform === "darwin") {
    for (const window of BrowserWindow.getAllWindows()) window.hide();
  }
  // Windows: no check or download may replace the staged installer while the backend stops.
  if (!desktopAutoUpdateService.beginInstall()) {
    return;
  }
  // Windows: the installer runs one copy at a time, so a stage still unpacking must end first (#2525).
  if (windowsUpdateStager !== null && !(await windowsUpdateStager.stop())) {
    desktopAutoUpdateService.endInstall();
    throw new Error("The update is still being prepared. Try Restart to update again in a minute.");
  }
  updateInstallStarted = true;
  const reopens =
    process.platform === "darwin" &&
    app.isPackaged &&
    reopenAfterExit(process.execPath, process.pid);
  let handedOff = false;
  const attemptDir = resolveDataDirFromEnv({ env: process.env, homeDir: homedir() });
  try {
    const pendingVersion = desktopAutoUpdateService.getInfo().pendingVersion;
    if (process.platform === "win32" && pendingVersion) {
      await saveWindowsUpdateMarker(
        app.getPath("userData"),
        getDesktopVersion(process.env.ROOM_DESKTOP_VERSION),
        pendingVersion,
      ).catch((error: unknown) => {
        desktopLogger.error(`Saving the update marker failed: ${String(error)}`);
      });
    }
    if (process.platform === "darwin" && pendingVersion) {
      // Where the app runs and whether this user can replace it are the usual
      // reasons Squirrel.Mac never installs, so the failure report carries them.
      await saveUpdateAttempt(
        attemptDir,
        getDesktopVersion(process.env.ROOM_DESKTOP_VERSION),
        displayVersion(pendingVersion),
        { location: macAppLocation(process.execPath), needs_password: installNeedsPassword(process.execPath) },
      ).catch((error: unknown) => {
        desktopLogger.error(`Saving the update attempt failed: ${String(error)}`);
      });
      autoUpdater.once("error", (error: Error) => {
        void noteUpdateAttempt(attemptDir, { updater_error: String(error?.message ?? error).slice(0, 300) }).catch(() => {});
      });
    }
    if (currentRuntime?.ownership === "spawned") {
      await stopThreadsForUpdate({
        logger: desktopLogger,
        serverUrl: currentRuntime.serverUrl,
        userDataPath: app.getPath("userData"),
      }).catch((error: unknown) => {
        desktopLogger.error(`Stopping threads for the update failed: ${String(error)}`);
      });
    }
    quitting = true;
    stoppingForQuit = true;
    await finishQuit();
    if (process.platform === "linux") {
      autoUpdater.once("error", (error: Error) => {
        desktopLogger.error(`The update didn't install; reopening Cloudroom: ${String(error?.message ?? error)}`);
        autoUpdater.autoInstallOnAppQuit = false;
        app.relaunch({ execPath: appImagePath });
        app.exit(0);
      });
    }
    if (process.platform === "win32") {
      // electron-updater quits as soon as it asks Windows to start the NSIS installer,
      // so a failed start would leave Cloudroom closed (BB #5528). Reopen this version.
      autoUpdater.once("error", (error: Error) => {
        desktopLogger.error(`The update installer didn't start; reopening Cloudroom: ${String(error?.message ?? error)}`);
        autoUpdater.autoInstallOnAppQuit = false;
        app.relaunch();
        app.exit(0);
      });
      session.defaultSession.flushStorageData();
      app.once("before-quit", (event) => event.preventDefault());
      setTimeout(() => app.exit(0), UPDATE_QUIT_TIMEOUT_MS);
    }
    handedOff = desktopAutoUpdateService.installUpdate(unattended);
  } finally {
    if (!handedOff && !reopens) updateInstallStarted = false;
    // Windows: the backend may already be stopped, so an install that didn't hand off reopens this version.
    if (process.platform === "win32" && !handedOff) {
      desktopAutoUpdateService.endInstall();
      if (stoppingForQuit) {
        desktopLogger.error("The update didn't start after Cloudroom stopped; reopening Cloudroom.");
        autoUpdater.autoInstallOnAppQuit = false;
        app.relaunch();
        app.exit(0);
      }
    }
    // The server is already stopped, so never stay hidden if Squirrel.Mac
    // hangs: exit, and reopenAfterExit brings Cloudroom back.
    if (reopens) {
      setTimeout(() => {
        desktopLogger.error("The update didn't quit Cloudroom in time; exiting so it reopens.");
        void noteUpdateAttempt(attemptDir, { quit_timeout: true }).catch(() => {}).finally(() => app.exit(0));
      }, UPDATE_QUIT_TIMEOUT_MS);
    }
  }
  if (process.platform === "win32" && handedOff) await new Promise<never>(() => {});
}

// Opened from the disk image, Downloads or another disk: copy Cloudroom into Applications and reopen it from there.
// Local agents stop first and resume after the relaunch, like Restart to update.
async function moveToApplications(): Promise<boolean> {
  if (!updateNeedsMove || quitting || stoppingForQuit) return false;
  // Electron skips the move, and never reopens, for an app in any "Applications" folder, e.g. on an external disk.
  if (app.isInApplicationsFolder()) return false;
  const runtime = currentRuntime?.ownership === "spawned" ? currentRuntime : null;
  const resumeArgs = runtime && {
    logger: desktopLogger,
    serverUrl: runtime.serverUrl,
    userDataPath: app.getPath("userData"),
  };
  if (resumeArgs) {
    await stopThreadsForUpdate(resumeArgs).catch((error: unknown) => {
      desktopLogger.error(`Stopping threads before the move failed: ${String(error)}`);
    });
  }
  // The relaunch quits this copy, so never ask about running agents.
  quitting = true;
  let moved = false;
  try {
    moved = app.moveToApplicationsFolder();
  } catch (error: unknown) {
    desktopLogger.error(`Moving Cloudroom to Applications failed: ${String(error)}`);
  }
  desktopLogger.info(`Move to Applications: ${moved ? "moved, reopening from Applications" : "not moved"}.`);
  if (!moved) {
    quitting = false;
    if (resumeArgs) {
      void resumeThreadsAfterUpdate(resumeArgs).catch((error: unknown) => {
        desktopLogger.error(`Resuming threads after a failed move failed: ${String(error)}`);
      });
    }
  }
  return moved;
}

const isMacOrWin = process.platform === "darwin" || process.platform === "win32";
const openAtLoginFile = (userDataPath: string) => join(userDataPath, "open-at-login");

async function applyOpenAtLoginToOs(enabled: boolean, appImagePath: string): Promise<void> {
  if (isMacOrWin) {
    if (!updateNeedsMove) app.setLoginItemSettings({ openAtLogin: enabled });
    return;
  }
  await setLinuxAutostartEntry({
    appImagePath,
    applicationName: DESKTOP_RELEASE_INFO.applicationName,
    configHome: process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"),
    dataHome: process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share"),
    desktopName: process.env.CHROME_DESKTOP,
    enabled,
  });
}

async function initOpenAtLogin(userDataPath: string, appImagePath: string): Promise<void> {
  if (!app.isPackaged || DESKTOP_RELEASE_INFO.channel !== "latest" || (!isMacOrWin && appImagePath.length === 0)) return;
  const saved = await readFile(openAtLoginFile(userDataPath), "utf8").then((t) => t.trim(), () => null);
  try {
    if (saved === null) {
      await applyOpenAtLoginToOs(true, appImagePath);
      if (!updateNeedsMove) await writeFile(openAtLoginFile(userDataPath), "1", "utf8");
      openAtLoginState = true;
    } else if (isMacOrWin) {
      openAtLoginState = updateNeedsMove ? saved === "1" : app.getLoginItemSettings().openAtLogin;
    } else {
      if (saved === "1") await applyOpenAtLoginToOs(true, appImagePath);
      openAtLoginState = saved === "1";
    }
  } catch (error) {
    desktopLogger.warn(`[desktop] Open at login init failed: ${error instanceof Error ? error.message : String(error)}`);
    openAtLoginState = saved === "1";
  }
}

async function setOpenAtLogin(enabled: boolean): Promise<boolean> {
  if (openAtLoginState === undefined || desktopUserDataPath === null) return false;
  const file = openAtLoginFile(desktopUserDataPath);
  try {
    await applyOpenAtLoginToOs(enabled, process.env.APPIMAGE?.trim() ?? "");
    // On macOS before Move to Applications, clearing the file on re-enable lets the first run from /Applications register it.
    if (updateNeedsMove && enabled) await rm(file, { force: true });
    else await writeFile(file, enabled ? "1" : "0", "utf8");
    openAtLoginState = enabled;
  } catch (error) {
    desktopLogger.warn(`[desktop] Open at login update failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  sendDesktopInfoChanged();
  return openAtLoginState;
}

// Shares a check that is still running, so the Updates page's own check joins it if it starts before this one ends.
async function checkForDesktopUpdates(): Promise<void> {
  await Promise.all([
    desktopUpdateService?.checkForUpdates() ?? Promise.resolve(null),
    desktopAutoUpdateService?.checkForUpdates() ?? Promise.resolve(null),
  ]);
}

function registerDesktopUpdateIpc(): void {
  ipcMain.handle(ROOM_DESKTOP_GET_INFO_CHANNEL, (event) => {
    if (!isAppWindowMainFrameSender(event)) return null;
    return getCurrentDesktopInfo();
  });
  ipcMain.handle(ROOM_DESKTOP_GET_WINDOW_STATE_CHANNEL, (event) => {
    if (!isAppWindowMainFrameSender(event)) return null;
    return getSenderDesktopWindowState(event);
  });
  ipcMain.handle(ROOM_DESKTOP_OPEN_SERVER_DAEMON_LOGS_CHANNEL, async (event) => {
    if (!isPrivilegedAppSender(event)) return;
    await openServerDaemonLogs();
  });
  ipcMain.handle(ROOM_DESKTOP_OPEN_COMPUTER_CHANNEL, async (event, handle: unknown) => {
    if (!isPrivilegedAppSender(event)) return;
    await openComputerTarget(typeof handle === "string" ? handle : null);
  });
  // "Use this Mac" under "Reconnecting…": only while the window shows another Mac, which stays the user's pick.
  ipcMain.handle(ROOM_DESKTOP_SHOW_THIS_COMPUTER_CHANNEL, async (event) => {
    if (!isPrivilegedAppSender(event)) return;
    if (serverTargetStore?.getTarget().kind !== "connect" || computerFallback !== null) return;
    await applyServerTarget({ useThisMac: true });
  });
  // Settings → Machines opened: refresh which Macs are online (at most once a minute, like Window → Server).
  ipcMain.on(ROOM_DESKTOP_REFRESH_COMPUTERS_CHANNEL, (event) => {
    if (!isPrivilegedAppSender(event)) return;
    computersSync?.onListRequested();
  });
  ipcMain.handle(ROOM_DESKTOP_CHECK_FOR_UPDATES_CHANNEL, async (event) => {
    if (!isPrivilegedAppSender(event)) return null;
    await checkForDesktopUpdates();
    return getCurrentDesktopInfo();
  });
  ipcMain.handle(ROOM_DESKTOP_INSTALL_UPDATE_CHANNEL, (event) => {
    if (!isPrivilegedAppSender(event)) return;
    return installDownloadedUpdate();
  });
  ipcMain.handle(ROOM_DESKTOP_MOVE_TO_APPLICATIONS_CHANNEL, (event) => {
    if (!isPrivilegedAppSender(event)) return false;
    return moveToApplications();
  });
  ipcMain.handle(
    ROOM_DESKTOP_SET_OPEN_AT_LOGIN_CHANNEL,
    async (event, payload: unknown) => {
      if (!isPrivilegedAppSender(event) || typeof payload !== "boolean") {
        return openAtLoginState ?? false;
      }
      return setOpenAtLogin(payload);
    },
  );
  ipcMain.on(ROOM_DESKTOP_SET_THEME_CHANNEL, (event, payload: unknown) => {
    if (!isPrivilegedAppSender(event)) return;
    const parsed = roomDesktopThemeSchema.safeParse(payload);
    if (!parsed.success) {
      return;
    }
    nativeTheme.themeSource = parsed.data;
  });
  ipcMain.on(ROOM_DESKTOP_SET_BADGE_COUNT_CHANNEL, (event, payload: unknown) => {
    if (!isPrivilegedAppSender(event)) return;
    const parsed = z.number().int().nonnegative().safeParse(payload);
    if (parsed.success) app.setBadgeCount(parsed.data);
  });
  ipcMain.on(ROOM_DESKTOP_FOCUS_WINDOW_CHANNEL, (event) => {
    if (!isPrivilegedAppSender(event)) return;
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) return;
    if (window.isMinimized()) window.restore();
    if (tray !== null) window.show(); // Closing it only hid it.
    // Sign-in finishes in the browser, so the app must take focus from it.
    app.focus({ steal: true });
    window.focus();
  });
  ipcMain.on(STARTUP_RETRY_CHANNEL, (event, ...payload: unknown[]) => {
    if (
      payload.length !== 0 ||
      !applicationWindowWebContentsIds.has(event.sender.id) ||
      event.senderFrame !== event.sender.mainFrame
    ) {
      return;
    }
    const windowRetry = windowLoadRetries.get(event.sender);
    if (
      windowRetry !== undefined &&
      event.senderFrame?.url === windowRetry.errorUrl
    ) {
      windowLoadRetries.delete(event.sender);
      const browserWindow = resolveApplicationWindow(event.sender);
      if (browserWindow === null || browserWindow.isDestroyed()) return;
      if (currentRuntime === null) {
        startupRetryUrl = windowRetry.errorUrl;
        void retryStartup();
        return;
      }
      desktopBrowserViewManager?.prepareWindowReload(browserWindow);
      windowLoadGuards.get(browserWindow)?.reset();
      void browserWindow.loadURL(windowRetry.retryUrl).catch(() => undefined);
      return;
    }
    if (
      startupRetryUrl === null ||
      event.senderFrame?.url !== startupRetryUrl
    ) {
      return;
    }
    void retryStartup();
  });

  ipcMain.on(ROOM_DESKTOP_CLOSE_WINDOW_RESPONSE_CHANNEL, (event, payload) => {
    if (!isAppWindowMainFrameSender(event)) return;
    const pending = pendingCloseWindowRequests.get(event.sender.id);
    if (pending !== undefined) {
      clearTimeout(pending);
      pendingCloseWindowRequests.delete(event.sender.id);
    }
    if (payload === false) {
      resolveApplicationWindow(event.sender)?.close();
    }
  });
  ipcMain.on(ROOM_DESKTOP_AUTO_RELOAD_RESPONSE_CHANNEL, (event, payload) => {
    if (!isAppWindowMainFrameSender(event) || typeof payload !== "boolean") return;
    rendererAutoRefresh?.handleCheckResponse(event.sender.id, payload);
  });
  ipcMain.on(ROOM_DESKTOP_REPORT_FREEZES_CHANNEL, (event, payload) => {
    if (!isAppWindowMainFrameSender(event) || typeof payload !== "number" || !Number.isFinite(payload)) return;
    rendererAutoRefresh?.reportFreezes(event.sender.id, payload);
  });
  ipcMain.on(ROOM_DESKTOP_SET_RECORDING_DETECT_CHANNEL, (event, payload) => {
    if (!isAppWindowMainFrameSender(event) || typeof payload !== "boolean") return;
    recordingAppDetector?.setEnabled(payload);
  });
  ipcMain.on(ROOM_DESKTOP_VOICE_ACTIVE_CHANNEL, (event, payload) => {
    if (!isAppWindowMainFrameSender(event) || typeof payload !== "boolean") return;
    if (payload) activeVoiceWebContentsIds.add(event.sender.id);
    else activeVoiceWebContentsIds.delete(event.sender.id);
  });
  // Answers whether the system browser opened, so sign-in can offer the link to copy (#4251).
  ipcMain.handle(
    ROOM_DESKTOP_OPEN_EXTERNAL_URL_CHANNEL,
    async (event, payload: unknown) => {
      if (!isPrivilegedAppSender(event)) return false;
      if (typeof payload !== "string") {
        return false;
      }
      let parsed: URL;
      try {
        parsed = new URL(payload);
      } catch {
        return false;
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return false;
      }
      // Windows rejects when the default https browser was uninstalled.
      return shell.openExternal(parsed.toString()).then(
        () => true,
        (error: unknown) => {
          writeDesktopLog(
            `[desktop] could not open ${parsed.origin} in the system browser: ${error instanceof Error ? error.message : String(error)}`,
          );
          return false;
        },
      );
    },
  );
}

interface DesktopBrowserWindowLifecycleArgs {
  browserWindow: BrowserWindow;
  manager: DesktopBrowserViewManager;
}

const WINDOW_RESIZE_SETTLE_MS = 200;

function registerDesktopBrowserWindowLifecycle({
  browserWindow,
  manager,
}: DesktopBrowserWindowLifecycleArgs): void {
  const hostWebContentsId = browserWindow.webContents.id;
  let resizeSettleTimer: NodeJS.Timeout | null = null;
  const endWindowResize = () => {
    if (resizeSettleTimer !== null) {
      clearTimeout(resizeSettleTimer);
      resizeSettleTimer = null;
    }
    if (!browserWindow.isDestroyed()) {
      manager.endWindowResize(browserWindow);
    }
  };
  browserWindow.on("resize", () => {
    manager.beginWindowResize(browserWindow);
    if (resizeSettleTimer !== null) {
      clearTimeout(resizeSettleTimer);
    }
    resizeSettleTimer = setTimeout(endWindowResize, WINDOW_RESIZE_SETTLE_MS);
  });
  browserWindow.on("resized", endWindowResize);
  browserWindow.once("closed", () => {
    if (resizeSettleTimer !== null) {
      clearTimeout(resizeSettleTimer);
      resizeSettleTimer = null;
    }
    manager.releaseWindow(hostWebContentsId);
  });
}

/** Starts the backend again after it exited by itself. False: show the crash screen instead. */
async function restartBackend(attempt: number): Promise<boolean> {
  const delayMs = BACKEND_RETRY_DELAYS_MS[attempt - 1];
  if (delayMs === undefined) return false;
  desktopLogger.warn(`The Cloudroom backend stopped; starting it again in ${delayMs / 1000} s.`);
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  if (quitting || isSessionEnding()) return true;
  // On macOS and Linux its server can outlive it. Then this only attaches to that server, and agents never stop.
  if ((await ensureBuiltinRuntimeAttached(attempt + 1)) === "attached") {
    await applyServerTarget();
    return true;
  }
  // A start that failed already shows its own error.
  return startupRetryUrl !== null;
}

async function startOwnedRuntime(
  args: StartOwnedRuntimeArgs & { windowsReady?: Promise<unknown> },
): Promise<DesktopRuntime | null> {
  if (process.argv.includes("--attach-only")) {
    await args.windowsReady;
    await loadStartupError({
      details: `Start the shared backend at ${args.serverUrl}, then reopen Cloudroom Dev. No backend was started and no history was changed.`,
      logs: "",
      retryable: false,
      title: "Shared backend unavailable",
    });
    return null;
  }
  await shellPathReady;
  const bundledPiCandidate = app.isPackaged
    ? join(process.resourcesPath, "app.asar.unpacked", "node_modules", "room-runtime", "server", "dist", "assets", "pi", "dist", "bundle", "cli.js")
    : join(app.getAppPath(), ".bundled-runtimes", "pi", "dist", "bundle", "cli.js");
  const bundledPiCli = existsSync(bundledPiCandidate) ? bundledPiCandidate : undefined;
  const backendLogOffsets = captureBackendLogStart();
  const roomProcess = startRoomAppProcess({
    bridgePath: args.bridgePath,
    cwd: homedir(),
    env: {
      ...process.env,
      [APP_SURFACE_ENV_NAME]: APP_SURFACE_DESKTOP,
      // Only the public half: the server it starts trusts this app's clicks (ADR 0260).
      [HUMAN_CLICK_PUBLIC_KEY_ENV]: humanClickSigner.publicKey,
      ROOM_DESKTOP_VERSION: process.env.ROOM_DESKTOP_VERSION,
      ROOM_DESKTOP_UPDATE_NEEDS_PASSWORD: appUpdateNeedsPassword() ? "1" : undefined,
      ...(bundledPiCli ? { ROOM_BUNDLED_PI_CLI: bundledPiCli } : {}),
    },
    logLineLimit: PROCESS_LOG_LINE_LIMIT,
    runtime: resolveRoomAppProcessRuntime({
      env: process.env,
      isPackaged: app.isPackaged,
      platform: process.platform,
      processExecPath: process.execPath,
    }),
  });
  const runtime: DesktopRuntime = {
    roomProcess,
    ownership: "spawned",
    serverUrl: args.serverUrl,
    userDataPath: args.userDataPath,
  };
  await writeOwnedRuntimePidFile({
    bridgePath: args.bridgePath,
    pid: roomProcess.pid,
    serverUrl: args.serverUrl,
    userDataPath: args.userDataPath,
  });
  // Owned from now on, so a crash or quit stops it. Its background clients start once its server proves itself.
  currentRuntime = runtime;
  refreshApplicationMenu();
  sendDesktopInfoChanged();
  const attempt = args.attempt ?? 1;
  const startedAt = Date.now();
  let ready = false;

  void roomProcess.exit.then((exit) => {
    void clearOwnedRuntimePidFile({ userDataPath: args.userDataPath });
    if (quitting || currentRuntime !== runtime) {
      return;
    }
    setCurrentRuntime(null);
    // Clean exits and Windows session-end termination (0x40010004) are not crashes.
    if (exit.code !== 0 && exit.code !== 1073807364) {
      saveCrash({ what: "backend", reason: formatExitResult(exit), exit_code: exit.code, logs: buildBackendCrashLogs(roomProcess.logs.text(), { offsets: backendLogOffsets }), attempt });
    }
    // Before it was ready, the start below shows the error or tries again.
    if (!ready) return;
    void restartBackend(Date.now() - startedAt > BACKEND_STABLE_MS ? 1 : attempt)
      .catch((error: unknown) => {
        desktopLogger.error(`Starting the Cloudroom backend again failed: ${String(error)}`);
        return false;
      })
      .then(async (handled) => {
        if (handled) return;
        // A crash while windows still restore shows once they exist.
        await Promise.resolve(args.windowsReady).catch(() => undefined);
        await loadStartupError({
          details: `The Cloudroom backend stopped with ${formatExitResult(
            exit,
          )}.`,
          logs: roomProcess.logs.text(),
          retryable: true,
          title: "Cloudroom stopped",
        });
      });
  });

  const raceResult = await Promise.race<StartupRaceResult>([
    waitForCompatibleServer({
      dataDir: appDataDir(),
      intervalMs: STARTUP_POLL_INTERVAL_MS,
      serverUrl: args.serverUrl,
      timeoutMs: STARTUP_TIMEOUT_MS,
    }).then((result) => ({
      kind: "server-probe",
      result,
    })),
    roomProcess.exit.then((exit) => ({
      exit,
      kind: "process-exited",
    })),
  ]);

  if (raceResult.kind === "process-exited") {
    const retryDelayMs = BACKEND_RETRY_DELAYS_MS[attempt - 1];
    if (retryDelayMs !== undefined) {
      desktopLogger.warn(`The Cloudroom backend exited before it was ready; starting it again in ${retryDelayMs / 1000} s.`);
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      // Switching computers in the menu can start it meanwhile.
      return quitting || currentRuntime !== null ? currentRuntime : startOwnedRuntime({ ...args, attempt: attempt + 1 });
    }
    await args.windowsReady;
    await loadStartupError({
      details: `The Cloudroom backend exited before it was ready with ${formatExitResult(
        raceResult.exit,
      )}.`,
      logs: roomProcess.logs.text(),
      retryable: true,
      title: "Could not start Cloudroom",
    });
    setCurrentRuntime(null);
    return null;
  }

  if (raceResult.result.kind === "compatible") {
    ready = true;
    setCurrentRuntime(runtime);
    void resumeThreadsAfterUpdate({
      logger: desktopLogger,
      serverUrl: runtime.serverUrl,
      userDataPath: args.userDataPath,
    }).catch((error: unknown) => {
      desktopLogger.error(`Resuming threads after the update failed: ${String(error)}`);
    });
    return runtime;
  }

  await args.windowsReady;
  const logs = roomProcess.logs.text();
  const failure = raceResult.result;
  // Another program answered instead of the server this launch started.
  if (failure.kind === "unverified") {
    desktopLogger.warn(`[desktop] ${args.serverUrl} answers, but ${failure.reason}; not opened`);
  }
  // Stop the backend before offering Try again, so a retry never meets the old one still shutting down.
  try {
    await stopOwnedRuntime();
  } finally {
    await loadStartupError(
      failure.kind === "unverified"
        ? { ...unverifiedServerError(args.serverUrl), logs }
        : {
            details:
              failure.kind === "incompatible"
                ? `Port ${args.serverUrl} is responding, but it does not look like Cloudroom: ${failure.reason}.`
                : `Timed out waiting for Cloudroom at ${args.serverUrl}: ${failure.reason}.`,
            logs,
            retryable: true,
            title: "Could not start Cloudroom",
          },
    );
  }
  return null;
}

interface InitializeRuntimeArgs {
  bridgePath: string;
  serverUrl: string;
  userDataPath: string;
  windowsReady?: Promise<unknown>;
}

function shouldAskBeforeAttaching(): boolean {
  if (
    process.argv.includes("--attach-only") ||
    !app.isPackaged ||
    existingServerDialogPreloadPath === null
  ) {
    return false;
  }
  if (process.env.ROOM_DESKTOP_ATTACH_WITHOUT_PROMPT === "1") {
    return false;
  }
  return (process.env.ROOM_DESKTOP_APP_URL ?? "").trim().length === 0;
}

async function waitForServerToStop(serverUrl: string): Promise<boolean> {
  const deadline = Date.now() + FOREIGN_RUNTIME_STOP_TIMEOUT_MS;
  while (Date.now() <= deadline) {
    const probe = await probeLocalServer({
      dataDir: appDataDir(),
      serverUrl,
      timeoutMs: ATTACH_PROBE_TIMEOUT_MS,
    });
    if (probe.kind === "unavailable") {
      return true;
    }
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, STARTUP_POLL_INTERVAL_MS);
    });
  }
  return false;
}

type ExistingServerDecision = "attach" | "quit" | "start-fresh";

async function decideOnExistingServer(
  probe: CompatibleServerProbeResult,
): Promise<ExistingServerDecision> {
  if (!shouldAskBeforeAttaching()) {
    return "attach";
  }

  const preloadPath = existingServerDialogPreloadPath;
  if (preloadPath === null) {
    return "attach";
  }

  // This app's own record, never a folder the server names.
  const details = await readForeignRuntimeDetails({
    dataDir: appDataDir(),
    serverUrl: probe.serverUrl,
  });
  const choice = await openExistingServerDialog({
    details,
    parentWindow: getFocusedApplicationWindow(),
    preloadPath,
    serverUrl: probe.serverUrl,
  });

  if (choice === "quit") {
    return "quit";
  }
  if (choice === "connect" || details === null) {
    return "attach";
  }

  const stopResult = await stopForeignRuntime({
    details,
    killTimeoutMs: FOREIGN_RUNTIME_KILL_TIMEOUT_MS,
    timeoutMs: FOREIGN_RUNTIME_STOP_TIMEOUT_MS,
  });
  if (stopResult.kind === "unverified") {
    await loadStartupError({
      details:
        `The Cloudroom at ${probe.serverUrl} records process ${String(stopResult.pid)}, but that ` +
        "process no longer matches the record. Cloudroom did not stop it. Stop it yourself, then open Cloudroom again.",
      logs: "",
      retryable: false,
      title: "Could not stop the running Cloudroom",
    });
    return "quit";
  }
  if (stopResult.kind === "still-running") {
    await loadStartupError({
      details: `Cloudroom could not stop process ${String(stopResult.pid)}, even after SIGKILL.`,
      logs: "",
      retryable: false,
      title: "Could not stop the running Cloudroom",
    });
    return "quit";
  }
  if (stopResult.kind === "replaced") {
    await loadStartupError({
      details:
        `Another Cloudroom started at ${probe.serverUrl} while the question was open, so Cloudroom stopped nothing. ` +
        "Open Cloudroom again to see the copy that runs now.",
      logs: "",
      retryable: false,
      title: "Could not stop the running Cloudroom",
    });
    return "quit";
  }
  if (!(await waitForServerToStop(probe.serverUrl))) {
    await loadStartupError({
      details: `The Cloudroom at ${probe.serverUrl} stopped, but the address is still in use.`,
      logs: "",
      retryable: false,
      title: "Could not stop the running Cloudroom",
    });
    return "quit";
  }
  return "start-fresh";
}

async function initializeRuntime(args: InitializeRuntimeArgs): Promise<void> {
  const existingProbe = await probeLocalServer({
    dataDir: appDataDir(),
    serverUrl: args.serverUrl,
    timeoutMs: ATTACH_PROBE_TIMEOUT_MS,
  });

  // Never the "already running" question: Connect would open a program that could not prove it is Cloudroom.
  if (existingProbe.kind === "unverified") {
    await args.windowsReady;
    desktopLogger.warn(`[desktop] ${args.serverUrl} answers, but ${existingProbe.reason}; not attached`);
    await loadStartupError(unverifiedServerError(args.serverUrl));
    return;
  }

  if (existingProbe.kind === "compatible") {
    await args.windowsReady;
    const decision = await decideOnExistingServer(existingProbe);
    if (decision === "quit") {
      app.quit();
      return;
    }
    if (decision === "start-fresh") {
      await loadLoadingView();
      const freshRuntime = await startOwnedRuntime({
        bridgePath: args.bridgePath,
        serverUrl: args.serverUrl,
        userDataPath: args.userDataPath,
      });
      if (freshRuntime !== null) {
        await loadRoomApp(freshRuntime.serverUrl);
        startSystemConfigSync(freshRuntime.serverUrl);
        refreshApplicationMenu();
      }
      return;
    }

    setCurrentRuntime({
      roomProcess: null,
      ownership: "attached",
      serverUrl: existingProbe.serverUrl,
      userDataPath: null,
    });
    await loadRoomApp(
      resolveDesktopWindowUrl({
        env: process.env,
        serverUrl: existingProbe.serverUrl,
      }),
    );
    startSystemConfigSync(existingProbe.serverUrl);
    refreshApplicationMenu();
    return;
  }

  if (existingProbe.kind === "incompatible") {
    await args.windowsReady;
    await loadStartupError({
      details: `Port ${args.serverUrl} is already in use, but it is not a compatible Cloudroom server: ${existingProbe.reason}.`,
      logs: "",
      retryable: false,
      title: "Port conflict",
    });
    return;
  }

  // The normal flow checks once more and shows Could not connect with Try again; a server picked meanwhile wins.
  if (existingProbe.kind === "busy") {
    await args.windowsReady;
    await applyServerTarget();
    return;
  }

  const runtime = await startOwnedRuntime({
    bridgePath: args.bridgePath,
    serverUrl: args.serverUrl,
    userDataPath: args.userDataPath,
    windowsReady: args.windowsReady,
  });
  await args.windowsReady;
  // A server picked while windows restored wins, on every restored window.
  if (serverTargetStore !== null && serverTargetStore.getTarget().kind !== "builtin") {
    await applyServerTarget();
    return;
  }
  // A backend that crashed while windows restored is no longer current, and its crash screen stays up.
  if (runtime !== null && currentRuntime === runtime) {
    await loadRoomApp(runtime.serverUrl);
    startSystemConfigSync(runtime.serverUrl);
    refreshApplicationMenu();
  }
}

async function runDesktopApp(): Promise<void> {
  // Never add Chromium's `ignore-connections-limit` switch for 127.0.0.1: on macOS it overflows the
  // 128-slot listen backlog during startup and strands windows blank (see docs/incidents/2026-12-31-v229-macos-blank-white-startup-window.md).
  // Must run before the first await: Electron reads feature switches once the main script's
  // synchronous part has finished.
  if (process.platform === "win32") {
    app.commandLine.appendSwitch(
      "disable-features",
      withDisabledFeature(
        app.commandLine.getSwitchValue("disable-features"),
        WINDOWS_OCCLUSION_FEATURE,
      ),
    );
  }
  if (app.isPackaged) {
    if (process.platform === "linux") {
      dropStaleAppImageMountPaths(process.env);
      // Runs before electron-updater's own install-on-quit handler, added once an update downloads.
      app.once("quit", () => dropOwnAppImageMountPaths(process.env));
    }
    applyPackagedDesktopRuntimeEnv({ env: process.env, homeDir: homedir() });
    // The dev UI address is for `pnpm dev` only: a packaged app always loads its own server's page.
    delete process.env.ROOM_DESKTOP_APP_URL;
  }
  if (process.platform === "darwin") {
    process.env.CURL_SSL_BACKEND ??= "secure-transport";
  }
  // The probe spawns its shell synchronously, before bundled Git joins this process's PATH below, so the user's
  // PATH it reads (saved as CLOUDROOM_SHELL_PATH for Mac jobs) never contains it. An AppImage's shell inherits its
  // mount, so the saved copy drops AppImage folders (#5638).
  shellPathReady = ensurePackagedUserShellPath({
    env: process.env,
    isPackaged: app.isPackaged,
    logger: desktopLogger,
    platform: process.platform,
  })
    .then(() => {
      prependPackagedMacGitBin();
    })
    .catch((error: unknown) => {
      desktopLogger.warn(
        `Could not load the user shell PATH for the packaged desktop app: ${error instanceof Error ? error.message : String(error)}. Continuing with the inherited PATH.`,
      );
    });
  prependPackagedMacGitBin();

  const applicationName = app.isPackaged
    ? DESKTOP_RELEASE_INFO.applicationName
    : "Cloudroom Dev";
  app.setName(applicationName);
  installAboutPanel(applicationName);

  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  const showWindow = () => {
    if (
      desktopWindowFactory === null ||
      updateInstallStarted ||
      quitting ||
      stoppingForQuit
    ) {
      return;
    }
    if (desktopWindowFactory.focusFirstWindow()) {
      if (process.platform === "darwin" && !hideWindowsForTests) {
        app.focus({ steal: true });
      }
      return;
    }
    // A window is already restoring or being created; avoid opening a duplicate.
    if (desktopWindowFactory.hasOpenWindows()) {
      return;
    }
    void createApplicationWindow({
      initialUrl: currentWindowUrl,
      stateKey: null,
    });
  };
  app.on("second-instance", (_event, argv) => {
    deliverArgvShareLink(argv);
    showWindow();
  });
  // cloudroom:// links bring the app forward. Share links also go to the app, which copies the shared thread.
  app.on("open-url", (event, url) => {
    event.preventDefault();
    if (url.startsWith("cloudroom://share/")) deliverOpenLink(url);
    if (updateInstallStarted || quitting || stoppingForQuit) {
      return;
    }
    if (
      desktopWindowFactory?.focusFirstWindow() === true &&
      process.platform === "darwin" &&
      !hideWindowsForTests
    ) {
      app.focus({ steal: true });
    }
  });
  if (
    app.isPackaged &&
    process.platform === "win32" &&
    DESKTOP_RELEASE_INFO.channel === "latest"
  ) {
    app.setAsDefaultProtocolClient("cloudroom");
  }
  deliverArgvShareLink(process.argv);
  // Mac: still on the version a Restart to update left means it didn't install. Read before the server reports and deletes it.
  const attemptDir = resolveDataDirFromEnv({
    env: process.env,
    homeDir: homedir(),
  });
  const updateAttempt =
    process.platform === "darwin" && app.isPackaged
      ? await readUpdateAttempt(attemptDir)
      : null;
  const restartFailed =
    updateAttempt !== null &&
    updateAttempt.from === getDesktopVersion(process.env.ROOM_DESKTOP_VERSION);
  // Squirrel.Mac cancels the install if this old version opens before it's done ("App Still Running"),
  // e.g. from the Dock right after Restart to update. Quit once and let it finish; the helper reopens whichever version is installed.
  if (
    restartFailed &&
    updateAttempt.yielded !== true &&
    Date.now() - updateAttempt.at < 60_000 &&
    (await shipItRunning(process.execPath))
  ) {
    const noted = await noteUpdateAttempt(attemptDir, { yielded: true }).then(
      () => true,
      () => false,
    );
    if (noted && reopenAfterExit(process.execPath, process.pid)) {
      desktopLogger.info(
        "The update is still installing; quitting so it can finish.",
      );
      app.exit(0);
      return;
    }
  }
  app.on("before-quit", handleBeforeQuit);
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" && !staysInTray()) {
      app.quit();
    }
  });
  app.on("activate", () => {
    if (
      !updateInstallStarted &&
      !quitting &&
      !stoppingForQuit &&
      desktopWindowFactory?.hasOpenWindows() === false
    ) {
      void createApplicationWindow({
        initialUrl: currentWindowUrl,
        stateKey: null,
      });
    }
  });
  app.on("did-become-active", () => {
    void desktopUpdateService?.checkAfterActive();
    void desktopAutoUpdateService?.checkAfterActive();
    refreshRemoteSystemConfig?.();
    if (
      openAtLoginState !== undefined &&
      !updateNeedsMove &&
      (process.platform === "darwin" || process.platform === "win32")
    ) {
      const current = app.getLoginItemSettings().openAtLogin;
      if (current !== openAtLoginState) {
        openAtLoginState = current;
        sendDesktopInfoChanged();
      }
    }
  });
  app.on("browser-window-created", (_event, browserWindow) => {
    // Tests run on developers' Macs. Hide any window that shows anyway; preload-build.test.ts fails on this log line.
    if (hideWindowsForTests) {
      browserWindow.on("show", () => {
        desktopLogger.error("[desktop] TEST_WINDOW_SHOWN: a window showed during a test");
        browserWindow.hide();
      });
    }
    // Linux, and Windows with no tray or server, quit when the last window closes, so ask while it is still open.
    if (process.platform !== "darwin") {
      browserWindow.on("close", (event) => {
        if (!quitting && staysInTray()) {
          closeToTray(event, browserWindow);
          return;
        }
        const lastWindow = BrowserWindow.getAllWindows().every(
          (other) =>
            other === browserWindow || other.isDestroyed() || talkBar?.owns(other) === true,
        );
        if (quitting || !lastWindow) return;
        const retry = () => {
          if (!browserWindow.isDestroyed()) browserWindow.close();
        };
        const runtimeUrl = currentRuntime?.serverUrl ?? null;
        if (!canQuitNow(runtimeUrl, retry)) event.preventDefault();
      });
      browserWindow.on("query-session-end", () => {
        void desktopWindowFactory?.persistOpenWindows().catch(() => undefined);
      });
      browserWindow.on("session-end", allowQuitWithoutAsking);
    }
    if (desktopBrowserViewManager === null) {
      return;
    }
    registerDesktopBrowserWindowLifecycle({
      browserWindow,
      manager: desktopBrowserViewManager,
    });
  });
  registerDesktopShutdownSignalHandlers({
    exitProcess(code) {
      process.exitCode = code;
    },
    processEvents: process,
    quitApplication() {
      app.quit();
    },
    state: createDesktopShutdownState(),
    async stopOwnedRuntime() {
      quitting = true;
      await desktopWindowFactory?.persistOpenWindows().catch(() => undefined);
      await stopOwnedRuntime();
    },
  });

  await app.whenReady();
  powerMonitor.on("shutdown", allowQuitWithoutAsking);
  installDefaultSessionPermissionHandlers();

  const paths = createDesktopPathContext();
  const appImagePath = process.env.APPIMAGE?.trim() ?? "";
  if (paths.isPackaged) {
    const cliPath = resolveBundledRoomCliPath(paths.appPath);
    void (
      process.platform === "win32"
        ? ensureWindowsRoomCliShims({
            cliPath,
            homeDir: homedir(),
            path: process.env.PATH,
          })
        : ensureRoomCliShim({
            appImagePath:
              process.platform === "linux" ? appImagePath : undefined,
            cliPath,
            dataDir: appDataDir(),
            homeDir: homedir(),
          }).then((result) => [result])
    )
      .then((results) => {
        for (const result of results) {
          if (result.kind === "unchanged") continue;
          desktopLogger.info(
            `[desktop] ${result.shimPath}: ${result.kind === "skipped" ? `left alone (${result.reason})` : result.kind}`,
          );
        }
      })
      .catch((error: unknown) => {
        desktopLogger.warn(
          `[desktop] Could not update the room-cli shim: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }
  const iconPath = resolveDesktopIconPath({
    packagedIconFileName: DESKTOP_RELEASE_INFO.iconFileName,
    paths,
  });
  const bridgePath = resolveDesktopBridgePath({ paths });
  const resolvedLogViewerPreloadPath = join(
    paths.appPath,
    "dist",
    "log-viewer-preload.cjs",
  );
  const preloadPath = join(paths.appPath, "dist", "preload.cjs");
  const resolvedExistingServerDialogPreloadPath = join(
    paths.appPath,
    "dist",
    "existing-server-dialog-preload.cjs",
  );
  const resolvedServerUrlDialogPreloadPath = join(
    paths.appPath,
    "dist",
    "server-url-dialog-preload.cjs",
  );
  const serverUrl = resolveDesktopServerUrl({ env: process.env });
  builtinServerUrl = serverUrl;
  desktopBridgePath = bridgePath;
  const desktopVersion = getDesktopVersion(process.env.ROOM_DESKTOP_VERSION);
  const desktopPlatform = resolveRoomDesktopPlatform(process.platform);
  const desktopUpdateFeedUrl = resolveDesktopUpdateFeedUrl({
    env: process.env,
    platform: desktopPlatform,
  });
  const userDataPath = app.getPath("userData");
  desktopUserDataPath = userDataPath;
  const { versionChanged, cleared: rendererCacheCleared } = app.isPackaged
    ? await clearRendererCacheOnVersionChange(userDataPath, desktopVersion)
    : { versionChanged: false, cleared: Promise.resolve() };

  assertPathExists({ label: "room-runtime bridge", path: bridgePath });
  assertPathExists({
    label: "existing server dialog preload script",
    path: resolvedExistingServerDialogPreloadPath,
  });
  assertPathExists({
    label: "log viewer preload script",
    path: resolvedLogViewerPreloadPath,
  });
  assertPathExists({ label: "preload script", path: preloadPath });
  assertPathExists({
    label: "server URL dialog preload script",
    path: resolvedServerUrlDialogPreloadPath,
  });
  assertPathExists({ label: "app icon", path: iconPath });
  if (paths.isPackaged) {
    const cacheRoot =
      process.platform === "darwin"
        ? join(homedir(), "Library", "Caches")
        : process.env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache");
    void rm(join(cacheRoot, "@bbdesktop-updater"), { force: true, recursive: true }).catch(
      () => undefined,
    );
  }
  if (paths.isPackaged && process.platform === "linux" && appImagePath.length > 0) {
    void ensureLinuxDesktopEntry({
      appImagePath,
      applicationName: DESKTOP_RELEASE_INFO.applicationName,
      dataHome: process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share"),
      desktopName: process.env.CHROME_DESKTOP ?? "",
      iconPath,
    })
      .then((result) => {
        if (result.kind !== "unchanged") {
          desktopLogger.info(`[desktop] Linux launcher entry: ${JSON.stringify(result)}`);
        }
      })
      .catch((error: unknown) => {
        desktopLogger.warn(
          `[desktop] Could not install the Linux launcher entry: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  await initOpenAtLogin(userDataPath, appImagePath);

  if (process.platform === "win32" && !hideWindowsForTests) {
    // The file is 1024 px and the tray draws it at 16 to 32.
    tray = new Tray(nativeImage.createFromPath(iconPath).resize({ width: 32 }));
    tray.setToolTip(applicationName);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { click: showWindow, label: "Open" },
        { click: () => app.quit(), label: "Quit" },
      ]),
    );
    tray.on("click", showWindow);
  }
  if (hideWindowsForTests) {
    app.dock?.hide();
  } else if (
    process.platform === "darwin" &&
    app.dock !== undefined &&
    !paths.isPackaged
  ) {
    app.dock.setIcon(iconPath);
  }
  const cleanup = await reapStaleOwnedRuntime({
    signal: "SIGTERM",
    timeoutMs: 5_000,
    userDataPath,
  });
  // Kind and PID only: a process that reused the saved PID can have secrets in its command line.
  desktopLogger.info(
    `[desktop] Stale backend cleanup: ${"pid" in cleanup ? `${cleanup.kind} (pid ${cleanup.pid})` : cleanup.kind}`,
  );

  serverTargetStore = createServerTargetStore({
    storagePath: join(userDataPath, SERVER_TARGET_FILE_NAME),
  });
  await serverTargetStore.load();
  await createConnectCredentialCache({
    encryption: safeStorage,
    fileName: "connect-credential.bin",
    userDataPath,
  }).clear();
  relayCredentialCache = createConnectCredentialCache({
    encryption: safeStorage,
    fileName: RELAY_CREDENTIAL_FILE_NAME,
    userDataPath,
  });
  relayCredential = await relayCredentialCache.read();
  const computerNameReady = computerName()
    .then((name) => {
      thisComputerName = name;
    })
    .catch(() => undefined);
  relaySessionKeeper = createRelaySessionKeeper({
    async renew(handle) {
      const credential = await getRelayCredential(false);
      if (credential === null) return { ok: false, reason: "no-credential" };
      return openComputer(credential, handle, session.defaultSession.cookies);
    },
    onRecovered() {
      desktopLogger.info("[desktop] signed in to the other Mac again — reloading");
      reloadApplicationWindows();
    },
    onLost() {
      desktopLogger.info("[desktop] could not sign in to the other Mac again — reopening it");
      void applyServerTarget();
    },
    onRevoked() {
      desktopLogger.info("[desktop] remote session was signed out — returning to this computer");
      void serverTargetStore?.setTarget("builtin").then(() => applyServerTarget());
    },
  });
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    otherMacRequestLog.started(details);
    // While the port is blocked, nothing goes to it, not even a request whose caller token was on its way.
    if (localServerGate.blocks(details.url)) {
      callback({ cancel: true });
      return;
    }
    localServerGate.beforeSendHeaders(details);
    localCallerAuth.beforeSendHeaders(details, (response) =>
      callback(localServerGate.blocks(details.url) ? { cancel: true } : response),
    );
  });
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (localServerGate.headersReceived(details)) {
      callback({});
      return;
    }
    callback({ cancel: true });
    // A helper port's refused reply is only dropped (createLocalServerGate).
    if (localServerGate.blocks(details.url)) onUnprovenLocalReply(details);
  });
  session.defaultSession.webRequest.onResponseStarted((details) => otherMacRequestLog.answered(details));
  session.defaultSession.webRequest.onErrorOccurred((details) => {
    localServerGate.finished(details.id);
    otherMacRequestLog.errored(details);
  });
  setInterval(() => otherMacRequestLog.tick(), otherMacRequestLog.tickMs).unref();
  // "Sign in required" from the Mac on screen: its sign-in expired or "Sign out all phones" ended it.
  session.defaultSession.webRequest.onCompleted((details) => {
    localServerGate.finished(details.id);
    otherMacRequestLog.completed(details);
    if (details.statusCode === 401 && isRelayUrl(details.url)) {
      void relaySessionKeeper?.onSignInRequired(
        details.url,
        details.resourceType === "mainFrame",
        hasSessionRevokedHeader(details.responseHeaders),
      );
    }
    // A Mac that drops off the relay stays on screen: its page shows "Reconnecting…" and recovers by itself.
    localCallerAuth.completed(details);
  });
  computersSync = createComputersSync({
    async fetchList() {
      const credential = await getRelayCredential(false);
      if (credential === null) return { ok: false, reason: "no-credential" };
      await computerNameReady;
      const result = await listComputers(credential, thisComputerName);
      if (!result.ok && result.reason === "unauthorized") await clearRelayCredential();
      return result;
    },
    onResult(result) {
      computersSkipReason = result.ok ? null : result.reason;
      if (result.ok) {
        computerList = result.value;
        const selected = serverTargetStore?.getConnectServer() ?? null;
        const synced = result.value.computers.find(
          (computer) => computer.handle === selected?.handle,
        );
        if (synced !== undefined) {
          void serverTargetStore?.refreshConnectServer({
            handle: synced.handle,
            name: synced.name,
            url: synced.url,
          });
        } else if (selected !== null) {
          // This account has no such Mac: it belonged to another account, or was removed (ADR 20261113-210101).
          desktopLogger.info(`[desktop] ${selected.name} is not on this account — forgetting it`);
          void serverTargetStore?.forgetConnectServer().then((shown) => {
            if (shown) void settleOnThisMac();
          });
        }
        const fallback = computerFallback;
        if (fallback !== null) watchPickedMac(fallback, synced?.handle === fallback.handle && synced.live);
      }
      refreshApplicationMenu();
      sendDesktopInfoChanged();
    },
  });
  const desktopUpdateSupport = resolveDesktopUpdateSupport({
    canReplaceAppImage,
    env: process.env,
    platform: desktopPlatform,
  });
  desktopUpdateService = createDesktopUpdateService({
    channel: DESKTOP_RELEASE_CHANNEL,
    currentVersion: desktopVersion,
    enabled: false,
    feedUrl: desktopUpdateFeedUrl,
    logger: desktopLogger,
    platform: desktopPlatform,
  });
  const updateNeedsPassword = appUpdateNeedsPassword();
  // Squirrel.Mac's own folder: ShipIt's log, ShipItState.plist, and the folder each download is unpacked into (#4305).
  const macPackaged = process.platform === "darwin" && app.isPackaged;
  const shipItDir = join(
    homedir(),
    "Library",
    "Caches",
    `${DESKTOP_RELEASE_INFO.appId}.ShipIt`,
  );
  // After an update (or a new install), the earlier downloads' folders are stale. Listed before the updater can stage.
  const staleStaging =
    macPackaged && versionChanged
      ? await listShipItStaging(shipItDir, originalFs)
      : [];
  // ShipIt gave up on an install since this version first ran here, so it is still installed. Its log only grows,
  // so it is read only when written since then.
  const shipItLog = join(shipItDir, "ShipIt_stderr.log");
  const since =
    macPackaged && !versionChanged && !restartFailed
      ? await stat(join(userDataPath, RENDERER_CACHE_VERSION_FILE)).then(
          (info) => info.mtimeMs,
          () => null,
        )
      : null;
  const shipItFailed =
    since !== null &&
    (await stat(shipItLog).then(
      (info) => info.mtimeMs >= since,
      () => false,
    )) &&
    shipItGaveUp(await readFile(shipItLog, "utf8").catch(() => ""), since);
  if (updateNeedsMove) {
    desktopLogger.warn(
      "Cloudroom runs from the disk image, Downloads or another disk, so it can't update itself until it's moved to Applications.",
    );
  } else if (updateNeedsPassword) {
    desktopLogger.warn(
      "This user can't write the Cloudroom app, so the next Restart to update asks for a password once.",
    );
  }
  desktopAutoUpdateService = createDesktopAutoUpdateService({
    currentVersion: desktopVersion,
    enabled:
      !updateNeedsMove &&
      desktopUpdateSupport.autoUpdate &&
      shouldEnableDesktopAutoUpdate({
        env: process.env,
        isPackaged: app.isPackaged,
      }),
    forceDevUpdateConfig:
      !app.isPackaged && process.env.ROOM_DESKTOP_AUTO_UPDATE === "1",
    installNeedsPassword: updateNeedsPassword,
    logger: desktopLogger,
    platform: desktopPlatform,
    updater: createElectronAutoUpdaterAdapter(autoUpdater, squirrelUpdater),
  });
  desktopUpdateService.subscribe(() => {
    sendDesktopInfoChanged();
  });
  if (process.platform === "win32" && app.isPackaged) {
    const stager = createWindowsUpdateStager(desktopLogger, originalFs);
    windowsUpdateStager = stager;
    // Only installers that know --cloudroom-stage may run now: an older one (a rollback) would ignore the flag and
    // install silently over the running app. The release marks them in latest.yml (release-gui.yml).
    autoUpdater.on("update-downloaded", (event) => {
      if ((event as { cloudroomStage?: unknown }).cloudroomStage === true) stager.stage(event.downloadedFile, event.version);
    });
    // Quit: electron-updater installs from its own quit handler, which can't wait for a stage still holding the
    // installer's lock. Skip that install this once; the downloaded update installs on the next restart or quit.
    // handleBeforeQuit runs first: a quit canceled at its "agents are running" prompt leaves `quitting` false.
    app.on("before-quit", () => {
      if (quitting && stager.close()) autoUpdater.autoInstallOnAppQuit = false;
    });
  }
  if (restartFailed) {
    desktopLogger.error(
      `Restart to update didn't install ${updateAttempt.to}; offering it again.`,
    );
    desktopAutoUpdateService.markInstallFailed(updateAttempt.to);
  } else if (shipItFailed) {
    desktopLogger.error(
      "Squirrel.Mac gave up installing the update after Cloudroom quit; offering it again.",
    );
    desktopAutoUpdateService.markInstallFailed();
  }
  if (staleStaging.length > 0) {
    void removeShipItStaging(
      shipItDir,
      staleStaging,
      process.execPath,
      originalFs,
    ).then(
      (removed) =>
        desktopLogger.info(
          `Removed ${removed} of ${staleStaging.length} old Squirrel.Mac staging folders.`,
        ),
      (error: unknown) =>
        desktopLogger.warn(
          `Removing old Squirrel.Mac staging folders failed: ${String(error)}`,
        ),
    );
  }
  const failedWindowsUpdate =
    process.platform === "win32" ? await takeFailedWindowsUpdate(userDataPath, desktopVersion).catch(() => null) : null;
  if (failedWindowsUpdate !== null) {
    desktopLogger.error(`Restart to update didn't install ${failedWindowsUpdate}; offering the download again.`);
    desktopAutoUpdateService.markInstallFailed(failedWindowsUpdate);
  }
  desktopAutoUpdateService.subscribe(() => {
    sendDesktopInfoChanged();
  });
  // Nothing may pop up unattended. A password prompt would, so skip idle and remote-window installs then. On Windows they
  // wait for a staged version: the installer swaps it in silently, or reopens the old one (build/installer.nsh).
  if (!updateNeedsPassword) {
    idleInstall = startIdleInstall({
      // After a failed install only a click (here, a browser, or a phone) tries again, never an idle computer.
      autoInstall: !restartFailed && !shipItFailed && failedWindowsUpdate === null,
      isUpdateDownloaded: () =>
        desktopAutoUpdateService?.getInfo().updateDownloaded === true && windowsUpdateStager?.ready() !== false,
      systemIdleSeconds: () => powerMonitor.getSystemIdleTime(),
      isBusyNow: () => activeVoiceWebContentsIds.size > 0,
      hasRunningThreads: async () =>
        currentRuntime?.ownership === "spawned" &&
        (await runningLocalThreadIds(currentRuntime.serverUrl)).length > 0,
      hasBackgroundWork: async () =>
        currentRuntime?.ownership === "spawned" && (await hasLocalBackgroundWork(currentRuntime.serverUrl)),
      report: async (installAt) => {
        const version = desktopAutoUpdateService?.getInfo().pendingVersion;
        if (currentRuntime?.ownership !== "spawned" || !version) return false;
        return reportDesktopUpdate(currentRuntime.serverUrl, displayVersion(version), installAt);
      },
      install: async () => {
        desktopLogger.info("Installing the downloaded update: this computer was idle, or a window asked to restart.");
        // "restart now" in a window here was clicked at most 15 s ago: then Cloudroom reopens in front, as usual.
        await installDownloadedUpdate(powerMonitor.getSystemIdleTime() >= 60);
      },
    });
  }
  recordingAppDetector = createRecordingAppDetector((name) => {
    detectedRecordingApp = name;
    sendDesktopInfoChanged();
  });
  app.once("will-quit", () => recordingAppDetector?.stop());
  registerDesktopUpdateIpc();
  talkBar = createTalkBar({
    preloadPath: join(paths.appPath, "dist", "talk-bar-preload.cjs"),
    helperPath: () => resolveCorePath({ paths }),
    getAppWindow: getTalkBarWindow,
    isRecordingElsewhere: ({ webContents }) =>
      [...activeVoiceWebContentsIds].some((id) => id !== webContents.id),
    isAppSender: isPrivilegedAppSender,
    log: writeDesktopLog,
  });
  startDesktopVitals((vitals) => {
    desktopVitals = vitals;
    sendDesktopInfoChanged();
  }, { working: async () => (currentRuntime ? runningLocalThreadIds(currentRuntime.serverUrl) : []), quitFile: quitFile() });
  desktopBrowserViewManager = createDesktopBrowserViewManager({
    pageToolsPreloadPath: join(
      paths.appPath,
      "dist",
      "page-tools-preload.cjs",
    ),
    sessionDataPath: app.getPath("sessionData"),
    isLiteMode: () => currentLiteMode,
    dispatchAppShortcut(target) {
      const browserWindow = BrowserWindow.getAllWindows().find(
        (candidate) => candidate.webContents.id === target.hostWebContentsId,
      );
      if (browserWindow === undefined) {
        return;
      }
      sendToApplicationRenderer(
        browserWindow,
        ROOM_DESKTOP_APP_COMMAND_CHANNEL,
        "command" in target ? target.command : target.input,
      );
    },
    findShortcutCandidates(input) {
      return findDesktopBrowserShortcutCandidates({
        input,
        isMac: process.platform === "darwin",
        keybindings: currentAppKeybindings,
      });
    },
    focusHostWebContents(hostWebContentsId) {
      const browserWindow = BrowserWindow.getAllWindows().find(
        (candidate) => candidate.webContents.id === hostWebContentsId,
      );
      if (browserWindow !== undefined) {
        browserWindow.webContents.focus();
      }
    },
  });
  registerDesktopBrowserIpc(desktopBrowserViewManager, isPrivilegedAppSender);
  const browserImportService =
    process.platform === "win32"
      ? undefined
      : createBrowserImportService({
          context: { platform: process.platform, home: homedir() },
          dataDir: app.getPath("userData"),
          resolveIcon: (appPath) => readMacAppIcon(appPath),
          log(message, details) {
            desktopLogger.info(
              `[desktop] ${message}${details ? ` ${JSON.stringify(details)}` : ""}`,
            );
          },
        });
  desktopBrowserBroker = createDesktopBrowserBroker({
    manager: desktopBrowserViewManager,
    product: `Chrome/${process.versions.chrome}`,
    browserImport: browserImportService,
  });
  ipcMain.handle(
    ROOM_DESKTOP_BROWSER_LIST_IMPORT_SOURCES_CHANNEL,
    async (event) => {
      if (!browserImportService || !isPrivilegedAppSender(event)) return null;
      return { sources: await browserImportService.listSources() };
    },
  );
  ipcMain.handle(
    ROOM_DESKTOP_BROWSER_IMPORT_COOKIES_CHANNEL,
    async (event, payload: unknown) => {
      const parsed =
        roomDesktopBrowserImportCookiesRequestSchema.safeParse(payload);
      if (
        !browserImportService ||
        !parsed.success ||
        !isPrivilegedAppSender(event)
      )
        return null;
      const manager = desktopBrowserViewManager;
      if (!manager) return null;
      return browserImportService.importCookies(
        {
          sourceId: parsed.data.sourceId,
          sourceProfileDirectory: parsed.data.sourceProfileDirectory,
        },
        manager.profileSession(parsed.data.profile),
      );
    },
  );
  ipcMain.on(
    ROOM_DESKTOP_BROWSER_OPEN_FULL_DISK_ACCESS_SETTINGS_CHANNEL,
    (event) => {
      if (!isPrivilegedAppSender(event) || process.platform !== "darwin")
        return;
      void shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
      );
    },
  );
  ipcMain.handle(ROOM_DESKTOP_BROWSER_TARGET_CHANNEL, (event) => {
    return isPrivilegedAppSender(event)
      ? (desktopBrowserBroker?.getTarget(event.sender.id) ?? null)
      : null;
  });
  ipcMain.handle(
    ROOM_DESKTOP_BROWSER_GET_CONTROL_CHANNEL,
    (event, payload: unknown) => {
      const parsed = roomDesktopBrowserTabRefSchema.safeParse(payload);
      return parsed.success && isPrivilegedAppSender(event)
        ? (desktopBrowserBroker?.getControl(
            event.sender.id,
            parsed.data.tabId,
          ) ?? null)
        : null;
    },
  );
  ipcMain.handle(
    ROOM_DESKTOP_BROWSER_STILL_CHANNEL,
    (event, payload: unknown) => {
      const parsed = roomDesktopBrowserTabRefSchema.safeParse(payload);
      const hostWindow = BrowserWindow.fromWebContents(event.sender);
      return parsed.success && hostWindow && isPrivilegedAppSender(event)
        ? (desktopBrowserViewManager?.captureStill({
            hostWindow,
            tabId: parsed.data.tabId,
          }) ?? null)
        : null;
    },
  );
  ipcMain.on(
    ROOM_DESKTOP_BROWSER_RELEASE_CONTROL_CHANNEL,
    (event, payload: unknown) => {
      const parsed = roomDesktopBrowserTabRefSchema.safeParse(payload);
      if (parsed.success && isPrivilegedAppSender(event))
        desktopBrowserBroker?.takeOver(event.sender.id, parsed.data.tabId);
    },
  );
  desktopBrowserBrokerClient = createDesktopBrowserBrokerClient({
    broker: desktopBrowserBroker,
    dataDir: resolveDataDirFromEnv({ env: process.env, homeDir: homedir() }),
    homeDir: homedir(),
    getServerUrl() {
      const target = serverTargetStore?.getTarget();
      if (target?.kind === "connect" && computerFallback === null) return target.server.url;
      if (target?.kind === "custom") return target.url;
      return currentRuntime?.serverUrl ?? builtinServerUrl;
    },
  });
  if (desktopUpdateSupport.versionCheck) {
    desktopUpdateService.start();
  }
  if (desktopUpdateSupport.autoUpdate) {
    desktopAutoUpdateService.start();
  } else {
    desktopLogger.info(
      "Desktop auto-install is disabled: only the Linux AppImage build can replace itself. Version checks still report new releases.",
    );
  }

  startCrashReports(
    resolveDataDirFromEnv({ env: process.env, homeDir: homedir() }),
    getDesktopVersion(process.env.ROOM_DESKTOP_VERSION),
    () => quitting,
  );
  if (!hideWindowsForTests && process.env.ROOM_DISABLE_AUTO_REFRESH !== "1") {
    rendererAutoRefresh = createRendererAutoRefresh({
      beforeReload: (win) => desktopBrowserViewManager?.prepareWindowReload(win),
      isQuitting: () => quitting || isSessionEnding(),
      log: writeDesktopLog,
      sendCheck: (win) =>
        sendToApplicationRenderer(win, ROOM_DESKTOP_AUTO_RELOAD_CHECK_CHANNEL, null),
      systemIdleSeconds: () => powerMonitor.getSystemIdleTime(),
    });
    powerMonitor.on("lock-screen", () => rendererAutoRefresh?.onPowerEvent("lock-screen"));
    powerMonitor.on("resume", () => rendererAutoRefresh?.onPowerEvent("resume"));
  }
  startProcessMetricsLog(writeDesktopLog, (metrics, elapsedMs) => {
    rendererAutoRefresh?.onMetrics(metrics);
    // Skip gaps after sleep. Only the local backend aggregates Electron's share of total CPU.
    if (!currentRuntime || !metrics.length || elapsedMs <= 0 || elapsedMs > 45_000) return;
    const url = new URL("/api/v1/perf", currentRuntime.serverUrl);
    if (!isLoopbackHostname(url.hostname)) return;
    const cpu = metrics.reduce((sum, m) => sum + m.cpu.percentCPUUsage, 0);
    if (!Number.isFinite(cpu) || cpu < 0) return;
    let graphicsEnv = {};
    try {
      graphicsEnv = detectDesktopGraphicsEnv(app.getGPUFeatureStatus());
    } catch {}
    void localServerFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", [APP_SURFACE_HEADER_NAME]: APP_SURFACE_DESKTOP },
      body: JSON.stringify({ desktopCpuPct: Math.min(cpu, 100), elapsedMs, ...graphicsEnv }),
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {});
  });
  const browserWindowCreator: DesktopBrowserWindowCreator = {
    create(options) {
      const window = new BrowserWindow(options);
      // Install before the factory loads the first URL, so no window is ever unguarded.
      installAppWindowNavigationGuard(window.webContents);
      watchWindowCrashes(window, writeDesktopLog);
      reloadWhenRendererGone(window, {
        // Windows shutdown and sign-out skip before-quit.
        isQuitting: () => quitting || isSessionEnding(),
        beforeReload: () =>
          desktopBrowserViewManager?.prepareWindowReload(window),
      });
      windowLoadGuards.set(
        window,
        guardLocalWindowLoad(window, {
          beforeReload: () =>
            desktopBrowserViewManager?.prepareWindowReload(window),
          checkBlank: app.isPackaged,
          isBackendReady: () =>
            currentRuntime !== null && !localServerGate.blocked,
          isLocalUrl: isLocalAppWindowUrl,
          isQuitting: () => quitting || isSessionEnding(),
          log: writeDesktopLog,
          showError: (args) => showWindowLoadError(window, args),
        }),
      );
      rendererAutoRefresh?.watch(window);
      return window;
    },
  };
  logViewerPreloadPath = resolvedLogViewerPreloadPath;
  serverUrlDialogPreloadPath = resolvedServerUrlDialogPreloadPath;
  existingServerDialogPreloadPath = resolvedExistingServerDialogPreloadPath;
  desktopWindowFactory = createDesktopWindowFactory({
    backgroundColor: () =>
      nativeTheme.shouldUseDarkColors ? "#101010" : "#f4f4f4",
    browserWindowCreator,
    createWindowStateKey() {
      return `window-${randomUUID()}`;
    },
    displayWorkAreas: null,
    hideWindows: hideWindowsForTests,
    // Set by the Windows installer after an idle update (build/installer.nsh).
    startMinimized: process.argv.includes("--cloudroom-minimized"),
    icon: nativeImage.createFromPath(iconPath),
    isLinuxTransparent: hasLinuxWindowArgument({
      argument: LINUX_TRANSPARENT_WINDOW_ARGUMENT,
      argv: process.argv,
      platform: process.platform,
    }),
    isMac: process.platform === "darwin",
    isWindows: process.platform === "win32",
    isLinuxFrameless: hasLinuxWindowArgument({
      argument: LINUX_FRAMELESS_WINDOW_ARGUMENT,
      argv: process.argv,
      platform: process.platform,
    }),
    isQuitting() {
      return quitting || isSessionEnding();
    },
    // Only web and mail links. A cloudroom:// link clicked in the app would come straight back to it.
    openExternalUrl(openArgs) {
      if (/^(https?|mailto):/i.test(openArgs.url)) void shell.openExternal(openArgs.url);
    },
    registerWindow: registerApplicationWindow,
    preloadPath,
    userDataPath,
  });
  installLogViewerIpcHandlers();

  refreshApplicationMenu();
  roomAppLoaded = false;
  startupRetryUrl = null;
  currentWindowUrl = createLoadingViewUrl();
  const windowsReady = Promise.all([
    desktopWindowFactory.restoreSavedWindows({ initialUrl: currentWindowUrl }),
    rendererCacheCleared,
  ]);
  // Marks a failed restore handled while the server starts; the awaits below still throw it.
  void windowsReady.catch(() => undefined);
  if (serverTargetStore.getTarget().kind === "builtin") {
    try {
      await initializeRuntime({ bridgePath, serverUrl, userDataPath, windowsReady });
    } finally {
      await windowsReady.catch(() => undefined);
    }
  } else {
    await windowsReady;
    await applyServerTarget();
    computersSync.syncNow().catch(() => {});
  }
}

void runDesktopApp().catch((error) => {
  const message =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`${message}\n`);
  void loadStartupError({
    details: message,
    logs: "",
    retryable: false,
    title: "Could not open Cloudroom",
  });
});
