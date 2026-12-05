import {
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { atom, useAtom, useAtomValue, useStore } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { Link, matchPath, useLocation, useNavigate } from "react-router";
import type { ProjectResponse } from "@cloudroom/server-contract";
import { Icon } from "@cloudroom/shared-ui/icon";
import { TooltipProvider } from "@cloudroom/shared-ui/tooltip";
import { RESOURCE_ROUTE_LABEL_EVENT } from "@cloudroom/shared-ui/resource-route-label";
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
  useCloseMobileSidebar,
  useIsSidebarShowing,
} from "@/components/ui/sidebar.js";
import { SidebarHistoryNavigationControls } from "@/components/sidebar/SidebarHistoryNavigationControls";
import {
  ThreadTitleMentionResourcesProvider,
  useSidebarThreadTitleMentionResources,
} from "@/components/thread/ThreadTitleMentions";
import { AppCommandShortcutHint } from "@/components/commands/AppCommandShortcutHint";
import { CommandPalette } from "@/components/commands/CommandPalette";
import { NotificationCenter } from "@/components/notifications/NotificationCenter";
import {
  resolveAutomationBreadcrumbs,
  resolvePluginsWorkspaceHeaderMeta,
  resolveSkillsWorkspaceHeaderMeta,
  resolveToolsBreadcrumbs,
} from "@/components/tools/tools-navigation";
import { AppBreadcrumbs } from "./AppBreadcrumbs";
import {
  DesktopUpdateBanner,
  GitForWindowsBanner,
} from "./DesktopUpdateBanner";
import { LowDiskBanner } from "./LowDiskBanner";
import { CloudLoginBanner } from "./CloudLoginBanner";
import { ProviderLoginListener } from "@/components/settings/ProviderLoginButton";
import { runAppUpdateCheck } from "@/components/settings/app-update-check-store";
import { CloudPausedBanner } from "./CloudPausedBanner";
import { OtherMacStatus } from "./OtherMacStatus";
import { resourceRouteLabelAtom } from "./resourceRouteLabelAtom";
import { AppPageHeader, HEADER_ICON_BUTTON_CLASS } from "./AppPageHeader";
import { stripProjectThreads } from "@/hooks/queries/project-queries";
import { useSidebarNavigation } from "@/hooks/queries/sidebar-navigation-query";
import {
  didThreadDetailBootstrapRefreshAfterMount,
  getLatestPendingInteraction,
  useThread,
  useThreadDetailBootstrap,
  useThreadPendingInteractions,
} from "@/hooks/queries/thread-queries";
import { useRouteState } from "@/hooks/useRouteState";
import { getThreadDisplayTitle } from "@/lib/thread-title";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { APP_OVERLAY_LAYER } from "@/components/ui/app-overlay-layers";
import { ProjectPathDialog } from "@/components/dialogs/ProjectPathDialog";
import { ProjectActionsMenu } from "@/components/project/ProjectActionsMenu";
import { ProjectActionsProvider } from "@/components/project/ProjectActionsProvider";
import {
  PluginPanelHeaderActions,
  PluginPanelHeaderCenter,
} from "@/components/plugin/PluginPanelHeader";
import { PluginAppOverlays } from "@/components/plugin/PluginAppOverlays";
import { ThreadActionsProvider } from "@/components/thread/ThreadActionsProvider";
import {
  usePluginNavPanelChrome,
  type PluginNavPanelChrome,
} from "@/lib/plugin-nav-panel-chrome";
import type { PluginNavPanelSlot } from "@/lib/plugin-slots";
import {
  booleanLocalStorage,
  createLocalStorageSyncStorage,
} from "@/lib/browser-storage";
import {
  BROWSER_COLLAPSED_HEADER_RESERVE_CLASS,
  BROWSER_SIDEBAR_TRIGGER_INSET_CLASS,
  CHROME_ROW_CLASS,
  getRoomDesktopInfo,
  MACOS_APP_REGION_NO_DRAG_CLASS,
  MACOS_CHROME_CONTROL_AXIS_CLASS,
  MACOS_CHROME_CONTROL_NO_DRAG_CLASS,
  MACOS_COLLAPSED_TOP_LEFT_RESERVE_CLASS,
  MACOS_SIDEBAR_MIN_WIDTH,
  MACOS_UNZOOMED_CHROME_CLASS,
  MACOS_WINDOW_DRAG_CLASS,
  MACOS_WINDOW_NO_DRAG_CLASS,
  shouldReserveMacosTrafficLights,
  shouldUseMacosDesktopChrome,
} from "@/lib/room-desktop";
import { useDesktopWindowState } from "@/hooks/useDesktopWindowState";
import { useServerDaemonLogsCommand } from "@/hooks/useServerDaemonLogsCommand";
import { useServerUpdateReload } from "@/hooks/useServerUpdateReload";
import {
  getLegacyProjectComposeRoutePath,
  getSettingsProjectRoutePath,
  getRootComposeRoutePath,
  getThreadRoutePath,
  isProjectlessProjectId,
  PLUGIN_PANEL_ROUTE_PATH,
  SETTINGS_ROUTE_PATH,
} from "@/lib/route-paths";
import { useQuickCreateProjectController } from "@/hooks/useQuickCreateProject";
import { IframeDragGuardOverlay } from "@/lib/iframe-drag-guard";
import { dispatchBrowserViewBoundsSync } from "@/lib/browser-view-bounds-sync";
import { useFaviconBadge } from "@/lib/favicon-color-preference";
import {
  countAttentionThreads,
  shouldShowFaviconAttentionDot,
} from "./faviconAttentionDot";
import { AppLayoutSidebar } from "./AppLayoutSidebar";
import { revealedSelectedThreadKeyAtom } from "@/components/sidebar/sidebarCollapsedAtoms";
import { CloudroomVersionMark } from "./CloudroomVersionMark";
import {
  useAppCommandHandler,
  useAppCommandShortcut,
} from "@/components/commands/AppCommandProvider";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import {
  getMediaQuerySnapshot,
  REDUCED_MOTION_QUERY,
} from "@cloudroom/shared-ui/hooks/use-media-query";
import {
  isFirefoxAndroid,
  shouldRestoreIOSViewportOnKeyboardDismissal,
  useMobileVisualViewportHeight,
} from "./useMobileVisualViewportHeight";
import { wsManager } from "@/lib/ws";
import { isPhoneRelay } from "@/cloud/cloud-mode";
import { appToast } from "@/components/ui/app-toast";
import { splitLayoutAtom } from "@/lib/split-layout/atoms";
import { countPanes, findPaneByThread } from "@/lib/split-layout";
import { applyThreadOpenToLayout } from "@/views/thread-detail/splitThreadNavigation";
import { useAppSettingsRouteMemory } from "@/hooks/useAppSettingsRouteMemory";
import {
  useSetRootComposeIntent,
  useSetRootComposeProjectId,
} from "@/lib/root-compose-selection";
import { BackToAppCommandHandler } from "./BackToAppCommandHandler";

const SIDEBAR_WIDTH_KEY = "room.sidebar.width";
const SIDEBAR_OPEN_KEY = "room.sidebar.open";
const SIDEBAR_MIN_WIDTH = 200;
const SIDEBAR_MAX_WIDTH = 460;
const SIDEBAR_DEFAULT_WIDTH = 320;

function clampSidebarWidth(value: number) {
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, value));
}

const sidebarWidthStorage = createLocalStorageSyncStorage<number>({
  parse: (storedValue, initialValue) => {
    if (storedValue === null) {
      return initialValue;
    }
    const parsedValue = Number(storedValue);
    if (!Number.isFinite(parsedValue)) {
      return initialValue;
    }
    return clampSidebarWidth(parsedValue);
  },
  serialize: (value) => String(clampSidebarWidth(value)),
});
const sidebarWidthAtom = atomWithStorage<number>(
  SIDEBAR_WIDTH_KEY,
  SIDEBAR_DEFAULT_WIDTH,
  sidebarWidthStorage,
  { getOnInit: true },
);
const sidebarLiveWidthAtom = atom<number | null>(null);

const sidebarOpenAtom = atomWithStorage<boolean>(
  SIDEBAR_OPEN_KEY,
  true,
  booleanLocalStorage,
  { getOnInit: true },
);

interface SidebarStateBridgeProps {
  children: ReactNode;
  minWidth?: string;
  mainRef: RefObject<HTMLElement | null>;
}

type SidebarResizeMouseEvent = ReactMouseEvent<HTMLDivElement>;
type SidebarOpenChangeHandler = (open: boolean) => void;

// Opening or closing the sidebar re-centers the page in the free space. The
// layout snaps once (animating it re-wrapped every chat on every frame), then
// the page slides from its old center to the new one, in step with the card.
let sidebarSlide: Animation | undefined;

function slideWithSidebar(main: HTMLElement | null, change: () => void) {
  // Mid-slide this is where the page looks right now, so a quick second toggle starts from there.
  const before = main?.getBoundingClientRect();
  sidebarSlide?.cancel();
  change();
  if (!main || !before || getMediaQuerySnapshot(REDUCED_MOTION_QUERY)) return;
  const after = main.getBoundingClientRect();
  const dx = before.left + before.width / 2 - (after.left + after.width / 2);
  if (Math.abs(dx) < 1) return;
  sidebarSlide = main.animate(
    [{ translate: `${dx}px 0` }, { translate: "0 0" }],
    { duration: 220, easing: "cubic-bezier(0.32,0.72,0,1)" },
  );
  // The in-app browser is a native view placed from the page's on-screen spot: place it again where the page stops.
  sidebarSlide.onfinish = dispatchBrowserViewBoundsSync;
}

function SidebarStateBridge({
  children,
  minWidth,
  mainRef,
}: SidebarStateBridgeProps) {
  const [open, setOpen] = useAtom(sidebarOpenAtom);
  const sidebarWidth = useAtomValue(sidebarWidthAtom);
  const sidebarLiveWidth = useAtomValue(sidebarLiveWidthAtom);
  const handleOpenChange = useCallback<SidebarOpenChangeHandler>(
    (nextOpen) => {
      slideWithSidebar(mainRef.current, () =>
        flushSync(() => setOpen(nextOpen)),
      );
      window.requestAnimationFrame(dispatchBrowserViewBoundsSync);
    },
    [mainRef, setOpen],
  );
  useAppCommandHandler("sidebar.toggle", () => {
    handleOpenChange(!open);
    return true;
  });
  const width = `${sidebarLiveWidth ?? sidebarWidth}px`;
  return (
    <SidebarProvider
      width={minWidth ? `max(${width}, ${minWidth})` : width}
      data-testid="app-layout-root"
      open={open}
      onOpenChange={handleOpenChange}
    >
      {children}
    </SidebarProvider>
  );
}

// With no page header above them, top banners sit beside the window controls while the sidebar is closed: keep their text clear of them.
function TopBanners({
  children,
  ownsWindowTopLeft,
  reserveMacosTrafficLights,
}: {
  children: ReactNode;
  ownsWindowTopLeft: boolean;
  reserveMacosTrafficLights: boolean;
}) {
  const isSidebarShowing = useIsSidebarShowing();
  const isCompactViewport = useIsCompactViewport();
  const reserve =
    ownsWindowTopLeft && (isCompactViewport || !isSidebarShowing)
      ? reserveMacosTrafficLights
        ? MACOS_COLLAPSED_TOP_LEFT_RESERVE_CLASS
        : BROWSER_COLLAPSED_HEADER_RESERVE_CLASS
      : undefined;
  return <div className={cn("flex shrink-0 flex-col", reserve)}>{children}</div>;
}

// Plugins and Skills sit outside the main view, like Settings.
const ADDON_ROUTE_PATTERN = /^\/(plugins|skills)(?=[/?#]|$)/i;

// With the sidebar closed, Settings, Plugins, and Skills keep a one-click way back to the main view.
function BackToAppChip({ to, className }: { to: string; className: string }) {
  const shortcut = useAppCommandShortcut("app.back");
  return (
    <Link
      to={to}
      data-testid="back-to-app-chip"
      aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
      className={cn(
        "group inline-flex h-9 items-center gap-2 rounded-full bg-primary pr-4 pl-3 text-[13px] font-semibold whitespace-nowrap text-primary-foreground shadow-[0_6px_20px_rgba(0,0,0,0.45)] transition-[filter] select-none hover:brightness-110 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none",
        MACOS_APP_REGION_NO_DRAG_CLASS,
        className,
      )}
    >
      <Icon name="ArrowLeft" className="size-4" />
      <span>Back to app</span>
      {shortcut ? (
        <span
          aria-hidden="true"
          className="-ml-2 max-w-0 overflow-hidden opacity-0 transition-[max-width,margin,opacity] duration-[260ms] ease-[cubic-bezier(0.32,0.72,0,1)] group-hover:ml-0 group-hover:max-w-40 group-hover:opacity-100 group-focus-visible:ml-0 group-focus-visible:max-w-40 group-focus-visible:opacity-100 motion-reduce:transition-none"
        >
          <span className="block rounded-full bg-black/15 px-1.5 py-0.5 text-[10px] leading-none">
            {shortcut.label === "Escape" ? "Esc" : shortcut.label}
          </span>
        </span>
      ) : null}
    </Link>
  );
}

interface SidebarTriggerOverlayProps {
  backToAppRoutePath: string | null;
  chipInTopBar: boolean;
  reserveMacosTrafficLights: boolean;
  usesDesktopChrome: boolean;
}

function SidebarTriggerOverlay({
  backToAppRoutePath,
  chipInTopBar,
  reserveMacosTrafficLights,
  usesDesktopChrome,
}: SidebarTriggerOverlayProps) {
  const isCompactViewport = useIsCompactViewport();
  const isSidebarShowing = useIsSidebarShowing();
  const showBackChip =
    backToAppRoutePath !== null && !isSidebarShowing && !isCompactViewport;
  // In the top bar the chip sits right of the controls; otherwise it sits under them.
  const backChip = (gutterClass: string) =>
    showBackChip ? (
      <BackToAppChip
        to={backToAppRoutePath}
        className={chipInTopBar ? "absolute left-full ml-2" : gutterClass}
      />
    ) : null;
  const closeOnMobile = useCloseMobileSidebar();
  const shortcut = useAppCommandShortcut("sidebar.toggle");
  // While the floating card shows, the toggle rides its top row: move with the card's 8px inset.
  const onCardClass = cn(
    "transition-[translate] duration-[220ms] ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none",
    isSidebarShowing && !isCompactViewport && "translate-2",
  );
  const triggerProps = {
    "aria-label": shortcut
      ? `Toggle sidebar (${shortcut.label})`
      : "Toggle sidebar",
    "aria-keyshortcuts": shortcut?.ariaKeyshortcuts,
  };
  if (usesDesktopChrome && reserveMacosTrafficLights) {
    return (
      <div
        data-testid="app-desktop-sidebar-trigger"
        style={{ zIndex: APP_OVERLAY_LAYER.sidebarTrigger }}
        className={cn("fixed top-0 left-0", MACOS_UNZOOMED_CHROME_CLASS)}
      >
        <div
          data-testid="app-desktop-window-controls"
          className={cn(
            "absolute top-[7px] left-[7px] flex h-[36px] items-center rounded-full bg-foreground/[0.06] pr-[4px] pl-[80px] ring-1 ring-foreground/10 ring-inset",
            MACOS_WINDOW_DRAG_CLASS,
          )}
        >
          <div className="mr-[6px] h-[18px] w-px bg-foreground/15" />
          <div
            className={cn(
              "flex items-center gap-0.5 [&_button]:size-[30px] [&_button]:rounded-full [&_button_[data-icon-root]]:size-5",
              MACOS_WINDOW_NO_DRAG_CLASS,
            )}
          >
            <SidebarTrigger {...triggerProps} />
            <SidebarHistoryNavigationControls
              onNavigate={closeOnMobile}
              className="gap-0.5"
            />
          </div>
          {import.meta.env.DEV ? (
            <span className="ml-1.5 mr-2 select-none text-lg font-black tracking-wide text-blue-500">
              DEV
            </span>
          ) : null}
          <AppCommandShortcutHint
            shortcut={shortcut}
            className="absolute left-full ml-1"
          />
          {backChip("absolute top-full left-0 mt-[15px]")}
        </div>
      </div>
    );
  }
  if (usesDesktopChrome) {
    return (
      <div
        data-testid="app-desktop-sidebar-trigger"
        style={{ zIndex: APP_OVERLAY_LAYER.sidebarTrigger }}
        className={cn(
          "fixed top-0 left-0",
          CHROME_ROW_CLASS,
          BROWSER_SIDEBAR_TRIGGER_INSET_CLASS,
          MACOS_WINDOW_DRAG_CLASS,
          onCardClass,
        )}
      >
        <SidebarTrigger
          className={MACOS_CHROME_CONTROL_NO_DRAG_CLASS}
          {...triggerProps}
        />
        <AppCommandShortcutHint
          shortcut={shortcut}
          className={cn(
            "absolute left-full ml-1",
            MACOS_CHROME_CONTROL_AXIS_CLASS,
          )}
        />
        {backChip("absolute top-full left-[12px] mt-2.5")}
      </div>
    );
  }
  return (
    <div
      data-testid="app-sidebar-trigger-overlay"
      style={{
        zIndex: isCompactViewport
          ? APP_OVERLAY_LAYER.compactSidebarTrigger
          : APP_OVERLAY_LAYER.sidebarTrigger,
      }}
      className={cn(
        "fixed top-[env(safe-area-inset-top)] left-[env(safe-area-inset-left)]",
        CHROME_ROW_CLASS,
        BROWSER_SIDEBAR_TRIGGER_INSET_CLASS,
        onCardClass,
      )}
    >
      <SidebarTrigger {...triggerProps} />
      <AppCommandShortcutHint
        shortcut={shortcut}
        className="absolute left-full ml-1"
      />
      {backChip("absolute top-full left-[12px] mt-2.5")}
    </div>
  );
}

const routeTitles: Record<string, { title: string }> = {
  "/": { title: "Cloudroom" },
  "/settings": { title: "Settings" },
  "/automations": { title: "Loops" },
  "/skills": { title: "Skills" },
};

function resolveRouteTitle(pathname: string): { title: string } | undefined {
  if (matchPath(`${SETTINGS_ROUTE_PATH}/*`, pathname)) {
    return routeTitles[SETTINGS_ROUTE_PATH];
  }
  return routeTitles[pathname];
}

interface AppHeaderProps {
  usesProjectChromeStyle: boolean;
  usesDesktopChrome: boolean;
  projectId?: string;
  project?: ProjectResponse;
  pluginPanel?: PluginNavPanelSlot;
  pluginPanelChrome?: PluginNavPanelChrome;
  pluginPanelSubPath?: string;
  meta: {
    title: string;
    breadcrumbs?: Array<{ label: string; to?: string }>;
  };
}

function AppHeader({
  usesProjectChromeStyle,
  usesDesktopChrome,
  projectId,
  project,
  pluginPanel,
  pluginPanelChrome,
  pluginPanelSubPath,
  meta,
}: AppHeaderProps) {
  const headerBreadcrumbs = meta.breadcrumbs;
  const headerTitle =
    headerBreadcrumbs || usesProjectChromeStyle ? undefined : meta.title;

  const hasCenterContent = Boolean(headerBreadcrumbs) || Boolean(headerTitle);

  const center = headerBreadcrumbs ? (
    <div className="min-w-0 flex-1">
      <AppBreadcrumbs
        breadcrumbs={headerBreadcrumbs}
        usesDesktopChrome={usesDesktopChrome}
      />
    </div>
  ) : pluginPanelChrome ? (
    <PluginPanelHeaderCenter chrome={pluginPanelChrome} />
  ) : hasCenterContent ? (
    <div className="min-w-0 flex-1">
      {headerTitle ? (
        <p className="truncate text-sm font-semibold">{headerTitle}</p>
      ) : null}
    </div>
  ) : null;

  const actions = pluginPanel ? (
    <PluginPanelHeaderActions
      panel={pluginPanel}
      subPath={pluginPanelSubPath ?? ""}
    />
  ) : usesProjectChromeStyle &&
    projectId &&
    !isProjectlessProjectId(projectId) ? (
    <>
      <Link
        to={getSettingsProjectRoutePath(projectId)}
        className={cn(
          HEADER_ICON_BUTTON_CLASS,
          "inline-flex items-center justify-center transition-colors",
          "text-muted-foreground hover:bg-state-hover hover:text-foreground",
        )}
        aria-label="Project settings"
      >
        <Icon name="Settings" />
      </Link>
      {project ? (
        <ProjectActionsMenu
          project={project}
          triggerClassName={HEADER_ICON_BUTTON_CLASS}
        />
      ) : null}
    </>
  ) : null;

  return (
    <AppPageHeader
      center={center}
      actions={actions}
      className={pluginPanel ? "border-b-0" : undefined}
    />
  );
}

interface AppLayoutProps {
  children: ReactNode;
}

export function AppLayout({ children }: AppLayoutProps) {
  useServerUpdateReload();
  const quickCreateProject = useQuickCreateProjectController();
  const isCompactViewport = useIsCompactViewport();
  const store = useStore();
  const contentShellRef = useRef<HTMLDivElement>(null);
  const restoreIOSViewportOnKeyboardDismissal = useMemo(
    () => shouldRestoreIOSViewportOnKeyboardDismissal(navigator),
    [],
  );
  const firefoxAndroid = useMemo(() => isFirefoxAndroid(navigator), []);
  useMobileVisualViewportHeight(
    contentShellRef,
    isCompactViewport || firefoxAndroid,
    restoreIOSViewportOnKeyboardDismissal,
  );
  const location = useLocation();
  const { projectId, threadId, isThreadView, isArchivedView, isRootView } =
    useRouteState();
  const [resourceRouteLabel, setResourceRouteLabel] = useAtom(
    resourceRouteLabelAtom,
  );
  useEffect(() => {
    if (!threadId) store.set(revealedSelectedThreadKeyAtom, null);
  }, [store, threadId]);
  useEffect(() => {
    setResourceRouteLabel(null);
    function handleResourceRouteLabel(event: Event) {
      if (!(event instanceof CustomEvent)) return;
      const detail = event.detail;
      if (
        typeof detail !== "object" ||
        detail === null ||
        !("label" in detail) ||
        (typeof detail.label !== "string" && detail.label !== null)
      ) {
        return;
      }
      setResourceRouteLabel(detail.label);
    }
    window.addEventListener(
      RESOURCE_ROUTE_LABEL_EVENT,
      handleResourceRouteLabel,
    );
    return () => {
      window.removeEventListener(
        RESOURCE_ROUTE_LABEL_EVENT,
        handleResourceRouteLabel,
      );
    };
  }, [location.pathname, setResourceRouteLabel]);
  const navigate = useNavigate();
  const { appRoutePath, settingsRoutePath } = useAppSettingsRouteMemory();
  const setRootComposeProjectId = useSetRootComposeProjectId();
  const setRootComposeIntent = useSetRootComposeIntent();
  useEffect(
    () =>
      wsManager.onThreadOpen((signal) => {
        const route = getThreadRoutePath({
          projectId: signal.projectId,
          threadId: signal.threadId,
        });
        const current = store.get(splitLayoutAtom);
        const alreadyOpen =
          current !== null &&
          findPaneByThread(current.root, signal.threadId) !== null;
        const next = applyThreadOpenToLayout(
          current,
          { projectId: signal.projectId, threadId: signal.threadId },
          isCompactViewport ? "replace" : signal.split,
        );
        if (next !== current) {
          store.set(splitLayoutAtom, next);
        }
        void navigate(route, alreadyOpen ? { replace: true } : undefined);
      }),
    [isCompactViewport, navigate, store],
  );
  // Alert the local desktop when a new phone or other computer connects over Cloudroom Connect.
  useEffect(
    () =>
      wsManager.onPluginSignal((signal) => {
        if (
          signal.pluginId !== "connect" ||
          signal.channel !== "session-connected" ||
          isPhoneRelay()
        ) {
          return;
        }
        const payload = signal.payload as { label?: unknown } | null;
        const label =
          typeof payload?.label === "string" && payload.label.trim().length > 0
            ? payload.label.trim()
            : "A remote device";
        const body = `${label} connected via Cloudroom Connect. Review or sign out in Settings → Cloudroom Connect.`;
        appToast.message("New remote connection", { description: body });
        // Electron's main process delivers native OS alerts even with no local window open; only use web Notification in browser mode.
        if (
          getRoomDesktopInfo() === null &&
          typeof Notification !== "undefined" &&
          Notification.permission === "granted"
        ) {
          try {
            new Notification("New remote connection", { body });
          } catch {}
        }
      }),
    [],
  );
  useAppCommandHandler("thread.new", () => {
    if (projectId !== undefined) {
      setRootComposeProjectId(projectId);
    }
    setRootComposeIntent();
    void navigate(getRootComposeRoutePath());
    return true;
  });
  useAppCommandHandler("settings.open", () => {
    void navigate(settingsRoutePath);
    return true;
  });
  useAppCommandHandler("settings.openServers", () => {
    void navigate(`${SETTINGS_ROUTE_PATH}/servers`);
    return true;
  });
  const queryClient = useQueryClient();
  useAppCommandHandler("settings.checkForUpdates", () => {
    runAppUpdateCheck({
      desktopApi: getRoomDesktopInfo(),
      queryClient,
      notifyResult: true,
    });
    return true;
  });
  useServerDaemonLogsCommand();
  const archivedSectionId = isArchivedView
    ? new URLSearchParams(location.search).get("sectionId")
    : null;
  const navPanelChrome = usePluginNavPanelChrome();
  const isGlobalSettingsView =
    matchPath(`${SETTINGS_ROUTE_PATH}/*`, location.pathname) !== null;
  const pluginPanelMatch = matchPath(
    PLUGIN_PANEL_ROUTE_PATH,
    location.pathname,
  );
  // The last thread or home page, so "Back to app" never lands on a Plugin, Skills, or redirect page.
  const [lastMainRoutePath, setLastMainRoutePath] = useState(
    getRootComposeRoutePath,
  );
  if ((isRootView || isThreadView) && lastMainRoutePath !== appRoutePath) {
    setLastMainRoutePath(appRoutePath);
  }
  const splitLayout = useAtomValue(splitLayoutAtom);
  // A plugin pane inside a split is part of the main view.
  const isSplitPluginPane =
    pluginPanelMatch !== null &&
    splitLayout !== null &&
    countPanes(splitLayout.root) > 1;
  const isAddonPage =
    ADDON_ROUTE_PATTERN.test(location.pathname) && !isSplitPluginPane;
  const backToAppRoutePath =
    !isGlobalSettingsView && !isAddonPage
      ? null
      : isGlobalSettingsView && !ADDON_ROUTE_PATTERN.test(appRoutePath)
        ? appRoutePath
        : lastMainRoutePath;
  // Full-width plugin pages put the chip in the top bar, so it never covers page content.
  const backChipInTopBar =
    backToAppRoutePath !== null &&
    pluginPanelMatch !== null &&
    !isCompactViewport;
  const pluginPanelEntry = pluginPanelMatch
    ? navPanelChrome.find(
        (candidate) =>
          candidate.chrome.pluginId === pluginPanelMatch.params.pluginId &&
          candidate.chrome.path === pluginPanelMatch.params.panelPath,
      )
    : undefined;
  const pluginPanel = pluginPanelEntry?.panel ?? undefined;
  const pluginPanelChrome = pluginPanelEntry?.chrome;
  const pluginPanelSubPath = pluginPanelMatch?.params["*"] ?? "";
  const sidebarNavigationQuery = useSidebarNavigation();
  const projects = useMemo(
    () => sidebarNavigationQuery.data?.projects.map(stripProjectThreads),
    [sidebarNavigationQuery.data],
  );
  const sidebarThreads = useMemo(() => {
    const sidebarNavigation = sidebarNavigationQuery.data;
    if (!sidebarNavigation) {
      return [];
    }
    return [
      ...sidebarNavigation.projects.flatMap((project) => project.threads),
      ...sidebarNavigation.personalProject.threads,
    ];
  }, [sidebarNavigationQuery.data]);
  const titleMentionResources = useSidebarThreadTitleMentionResources(
    sidebarNavigationQuery.data,
  );
  const threadDetailBootstrapQuery = useThreadDetailBootstrap(threadId ?? "", {
    enabled: isThreadView && Boolean(threadId),
    timelinePrefetch: isThreadView && Boolean(threadId),
  });
  const hasThreadDetailBootstrapSettled =
    threadDetailBootstrapQuery.isSuccess || threadDetailBootstrapQuery.isError;
  const [isSidebarResizing, setIsSidebarResizing] = useState(false);
  const mainRef = useRef<HTMLElement>(null);
  const startXRef = useRef(0);
  const startWidthRef = useRef(0);
  const liveWidthRef = useRef(0);
  const animationFrameRef = useRef<number | null>(null);
  const showHeader = !isThreadView && !isRootView && pluginPanelMatch === null;
  const [desktopInfo] = useState(getRoomDesktopInfo);
  const desktopWindowState = useDesktopWindowState();
  const usesDesktopChrome = shouldUseMacosDesktopChrome(desktopInfo);
  const reserveMacosTrafficLights = shouldReserveMacosTrafficLights({
    desktopInfo,
    windowState: desktopWindowState,
  });
  const project = projectId
    ? projects?.find((candidate) => candidate.id === projectId)
    : undefined;
  const archivedSectionName = archivedSectionId
    ? (sidebarNavigationQuery.data?.sections.find(
        (section) => section.id === archivedSectionId,
      )?.name ?? archivedSectionId)
    : null;
  const projectName = projectId ? project?.name : undefined;
  const projectLabel = projectName ?? (projectId ? projectId : undefined);
  const {
    data: thread,
    isFetching: isThreadFetching,
    isPlaceholderData: isThreadPlaceholderData,
  } = useThread(threadId ?? "", {
    enabled:
      Boolean(threadId) && (!isThreadView || hasThreadDetailBootstrapSettled),
    refetchOnMount:
      isThreadView &&
      didThreadDetailBootstrapRefreshAfterMount(threadDetailBootstrapQuery)
        ? false
        : "always",
  });
  const resolvedThreadProjectId =
    hasThreadDetailBootstrapSettled && thread && !isThreadPlaceholderData
      ? thread.projectId
      : threadDetailBootstrapQuery.data?.projectId;
  const canonicalThreadRoutePath =
    isThreadView &&
    projectId !== undefined &&
    threadId !== undefined &&
    !isThreadFetching &&
    resolvedThreadProjectId !== undefined &&
    resolvedThreadProjectId !== projectId
      ? getThreadRoutePath({
          projectId: resolvedThreadProjectId,
          threadId,
        })
      : null;
  const threadDisplayTitle = thread
    ? getThreadDisplayTitle(thread)
    : threadId
      ? `Thread ${threadId.slice(0, 8)}`
      : "Thread";
  const toolsBreadcrumbs = resolveToolsBreadcrumbs(
    location.pathname,
    location.search,
    resourceRouteLabel,
  );
  const automationBreadcrumbs = resolveAutomationBreadcrumbs(
    location.pathname,
    resourceRouteLabel,
  );
  const documentTitleBreadcrumbs = toolsBreadcrumbs ?? automationBreadcrumbs;
  const resourceWorkspaceHeaderMeta =
    resolvePluginsWorkspaceHeaderMeta(location.pathname, location.search) ??
    resolveSkillsWorkspaceHeaderMeta(location.pathname);
  const meta =
    resourceWorkspaceHeaderMeta?.kind === "section-title"
      ? { title: resourceWorkspaceHeaderMeta.title }
      : resourceWorkspaceHeaderMeta?.kind === "breadcrumbs"
        ? {
            title: "",
            breadcrumbs: resourceWorkspaceHeaderMeta.breadcrumbs,
          }
        : automationBreadcrumbs !== null
          ? { title: "", breadcrumbs: automationBreadcrumbs }
          : isArchivedView && projectId
            ? isProjectlessProjectId(projectId)
              ? {
                  title: "",
                  breadcrumbs: [
                    { label: "Threads", to: getRootComposeRoutePath() },
                    ...(archivedSectionName
                      ? [{ label: archivedSectionName }]
                      : []),
                    { label: "Archived" },
                  ],
                }
              : {
                  title: "",
                  breadcrumbs: [
                    {
                      label: projectLabel ?? projectId,
                      to: getLegacyProjectComposeRoutePath(projectId),
                    },
                    { label: "Archived" },
                  ],
                }
            : projectId
              ? {
                  title: projectLabel ?? projectId,
                }
              : (resolveRouteTitle(location.pathname) ?? { title: "" });

  const documentTitle = (() => {
    if (isThreadView) {
      return threadDisplayTitle;
    }
    if (pluginPanel) {
      return pluginPanel.title;
    }
    if (documentTitleBreadcrumbs) {
      const sectionLabel = documentTitleBreadcrumbs[0]?.label ?? "Cloudroom";
      const pageLabel = documentTitleBreadcrumbs.at(-1)?.label ?? sectionLabel;
      return pageLabel === sectionLabel
        ? sectionLabel
        : `${pageLabel} · ${sectionLabel}`;
    }
    if (isArchivedView && projectId) {
      if (isProjectlessProjectId(projectId)) {
        return archivedSectionName
          ? `${archivedSectionName} · Archived`
          : "Threads · Archived";
      }
      return `${projectLabel ?? projectId} · Archived`;
    }
    if (projectId) {
      return projectLabel ?? projectId;
    }
    const routeTitle = resolveRouteTitle(location.pathname)?.title;
    return routeTitle && routeTitle.length > 0 ? routeTitle : "Cloudroom";
  })();
  const currentThreadPendingInteractionsQuery = useThreadPendingInteractions(
    threadId ?? "",
    { enabled: isThreadView && Boolean(threadId) },
  );
  const currentThreadHasPendingInteraction =
    getLatestPendingInteraction(currentThreadPendingInteractionsQuery.data) !==
    null;
  const faviconBadge = shouldShowFaviconAttentionDot({
    currentThreadHasPendingInteraction,
    currentThreadId: threadId,
    isThreadView,
    sidebarThreads,
    thread,
  })
    ? "unread"
    : "none";
  useFaviconBadge(faviconBadge);
  const attentionCount = countAttentionThreads(sidebarThreads);
  useEffect(() => {
    desktopInfo?.setBadgeCount?.(attentionCount);
  }, [attentionCount, desktopInfo]);

  const handleResizeMouseDown = useCallback(
    (event: SidebarResizeMouseEvent) => {
      event.preventDefault();
      setIsSidebarResizing(true);
      startXRef.current = event.clientX;
      startWidthRef.current = store.get(sidebarWidthAtom);
      liveWidthRef.current = startWidthRef.current;
    },
    [store],
  );

  const finishSidebarResize = useCallback(() => {
    if (animationFrameRef.current !== null) {
      window.cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
    }
    flushSync(() => {
      store.set(sidebarWidthAtom, liveWidthRef.current);
      store.set(sidebarLiveWidthAtom, null);
    });
    dispatchBrowserViewBoundsSync();
    setIsSidebarResizing(false);
  }, [store]);

  useEffect(() => {
    if (!isSidebarResizing) return;

    const applyLiveWidth = () => {
      animationFrameRef.current = null;
      flushSync(() => {
        store.set(sidebarLiveWidthAtom, liveWidthRef.current);
      });
      dispatchBrowserViewBoundsSync();
    };

    const handleMouseMove = (event: MouseEvent) => {
      const delta = event.clientX - startXRef.current;
      liveWidthRef.current = clampSidebarWidth(startWidthRef.current + delta);
      if (animationFrameRef.current === null) {
        animationFrameRef.current =
          window.requestAnimationFrame(applyLiveWidth);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        finishSidebarResize();
      }
    };

    window.addEventListener("mousemove", handleMouseMove);
    window.addEventListener("mouseup", finishSidebarResize);
    window.addEventListener("blur", finishSidebarResize);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", finishSidebarResize);
      window.removeEventListener("blur", finishSidebarResize);
      window.removeEventListener("keydown", handleKeyDown);
      if (animationFrameRef.current !== null) {
        window.cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }
      store.set(sidebarLiveWidthAtom, null);
    };
  }, [finishSidebarResize, isSidebarResizing, store]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    document.title = documentTitle;
  }, [documentTitle]);

  useEffect(() => {
    if (canonicalThreadRoutePath === null) return;
    void navigate(
      {
        pathname: canonicalThreadRoutePath,
        search: location.search,
        hash: location.hash,
      },
      { replace: true },
    );
  }, [canonicalThreadRoutePath, location.hash, location.search, navigate]);

  return (
    <TooltipProvider delayDuration={300} disableHoverableContent>
      <ProjectActionsProvider>
        <ThreadTitleMentionResourcesProvider {...titleMentionResources}>
          <ThreadActionsProvider>
            <SidebarStateBridge
              // The floating card is 14px narrower than its slot; keep the window capsule on it.
              minWidth={
                reserveMacosTrafficLights
                  ? `calc(${MACOS_SIDEBAR_MIN_WIDTH} + 14px)`
                  : undefined
              }
              mainRef={mainRef}
            >
              {backToAppRoutePath !== null && !isSidebarResizing ? (
                <BackToAppCommandHandler routePath={backToAppRoutePath} />
              ) : null}
              <AppLayoutSidebar
                mode={isGlobalSettingsView ? "settings" : "app"}
                onResizeMouseDown={handleResizeMouseDown}
                isResizing={isSidebarResizing}
                appRoutePath={backToAppRoutePath ?? appRoutePath}
                settingsRoutePath={settingsRoutePath}
              />
              <SidebarInset>
                <div
                  ref={contentShellRef}
                  data-testid="app-layout-content-shell"
                  className={cn(
                    "relative flex h-full min-h-0 min-w-0 w-full flex-col pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[var(--room-safe-area-bottom,env(safe-area-inset-bottom))] pl-[env(safe-area-inset-left)]",
                    // Page headers read this to leave room for the chip.
                    backChipInTopBar && "[--room-back-chip-w:136px]",
                  )}
                >
                  {showHeader ? (
                    <AppHeader
                      usesDesktopChrome={usesDesktopChrome}
                      usesProjectChromeStyle={isRootView || isArchivedView}
                      projectId={projectId}
                      project={project}
                      pluginPanel={pluginPanel}
                      pluginPanelChrome={pluginPanelChrome}
                      pluginPanelSubPath={pluginPanelSubPath}
                      meta={meta}
                    />
                  ) : null}
                  <OtherMacStatus />
                  <TopBanners
                    ownsWindowTopLeft={!showHeader}
                    reserveMacosTrafficLights={reserveMacosTrafficLights}
                  >
                    <GitForWindowsBanner />
                    <DesktopUpdateBanner />
                    <LowDiskBanner />
                    <CloudPausedBanner />
                    <CloudLoginBanner
                      threadId={threadId ?? null}
                      onLoops={
                        pluginPanelMatch?.params.pluginId === "automations"
                      }
                    />
                  </TopBanners>
                  <ProviderLoginListener />
                  <main
                    ref={mainRef}
                    className="flex min-h-0 flex-1 flex-col p-4 md:p-5"
                  >
                    {children}
                  </main>
                </div>
              </SidebarInset>
              <SidebarTriggerOverlay
                backToAppRoutePath={backToAppRoutePath}
                chipInTopBar={backChipInTopBar}
                reserveMacosTrafficLights={reserveMacosTrafficLights}
                usesDesktopChrome={usesDesktopChrome}
              />
            </SidebarStateBridge>
            <PluginAppOverlays />
            <IframeDragGuardOverlay
              active={isSidebarResizing}
              cursor="col-resize"
            />
            <CommandPalette
              threadId={threadId ?? null}
              projectId={projectId ?? null}
            />
            <NotificationCenter />
            <ProjectPathDialog
              target={quickCreateProject.projectPathDialog.target}
              pending={quickCreateProject.isCreating}
              platform={quickCreateProject.platform}
              hostId={quickCreateProject.hostId}
              hostName={quickCreateProject.hostName}
              hosts={quickCreateProject.hosts}
              onOpenChange={quickCreateProject.projectPathDialog.onOpenChange}
              onSubmit={quickCreateProject.submitProjectPath}
            />
          </ThreadActionsProvider>
        </ThreadTitleMentionResourcesProvider>
      </ProjectActionsProvider>
      <CloudroomVersionMark />
    </TooltipProvider>
  );
}
