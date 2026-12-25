import { lazy, Suspense, useEffect, useLayoutEffect, useState } from "react";
import {
  matchPath,
  Navigate,
  Route,
  Routes,
  useLocation,
  useParams,
} from "react-router";
import { COMPACT_VIEWPORT_QUERY } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { OptionalLazy } from "./components/AppErrorBoundary";
import { AppLayout } from "./components/layout/AppLayout";
import { AuthCallbackView } from "./views/AuthCallbackView";
import { QuickCreateProjectProvider } from "./hooks/useQuickCreateProject";
import { RouteNavigationProvider } from "./components/ui/app-route-anchor";
import { RouteNavigationIndicator } from "./components/ui/route-navigation-indicator";
import { AppNavigationUrlHost } from "@/lib/links/open-url";
import { watchMacosDesktopZoom } from "./lib/room-desktop";
import { UiPreferencesSync } from "@/lib/settings/synced";
import { AppFileExternalNavigationHost } from "./components/plugin/AppFileExternalNavigationHost";
import { useAppTheme } from "./hooks/useAppTheme";
import { useFaviconColorSync } from "@/lib/theme/favicon";
import { useDesktopThemeSync } from "./hooks/useDesktopThemeSync";
import { usePluginFrontendBoot } from "./hooks/usePluginFrontendBoot";
import { useLiteMode } from "./hooks/useLiteMode";
import { useStreamerModeSync } from "./hooks/useStreamerModeSync";
import {
  markRouteContentPainted,
  whenRouteContentPainted,
} from "@/lib/shell/dom";
import { useRememberPluginNavPanelChrome } from "@/lib/plugins/nav-panels";
import { useWebSocket } from "./hooks/useWebSocket";
import { useUnsentVoiceRecovery } from "./hooks/useUnsentVoice";
import {
  APP_ROOT_ROUTE_PATH,
  PLUGIN_DETAIL_ROUTE_PATH,
  PLUGINS_ROUTE_PATH,
  REGISTRY_SKILL_DETAIL_ROUTE_PATH,
  REGISTRY_SKILLS_ROUTE_PATH,
  SETTINGS_PLUGIN_ROUTE_PATH,
  SETTINGS_PLUGINS_ROUTE_PATH,
  SETTINGS_MACHINE_ROUTE_PATH,
  SETTINGS_PROJECT_ROUTE_PATH,
  SETTINGS_ROUTE_PATH,
  SETTINGS_SECTION_ROUTE_PATH,
  SKILL_DETAIL_ROUTE_PATH,
  SKILLS_ROUTE_PATH,
} from "@cloudroom/client-core";
import {
  AUTH_CALLBACK_ROUTE_PATH,
  isToolsRoutePath,
  resolveMovedPage,
} from "@/lib/links/routes";
import { AppCommandProvider } from "./components/commands/AppCommandProvider";
import { RouteLoadingSkeleton } from "./components/ui/route-loading-skeleton";

const LazyAppOverlays = lazy(() =>
  import("./components/AppOverlays").then((m) => ({
    default: m.AppOverlays,
  })),
);

const SettingsView = lazy(() =>
  import("./views/SettingsView").then((m) => ({
    default: m.SettingsView,
  })),
);
const PluginsView = lazy(() =>
  import("./views/ToolsView").then((m) => ({
    default: m.PluginsView,
  })),
);
const SkillsView = lazy(() =>
  import("./views/ToolsView").then((m) => ({
    default: m.SkillsView,
  })),
);
const ProjectDetailSettingsView = lazy(() =>
  import("./views/ProjectDetailSettingsView").then((m) => ({
    default: m.ProjectDetailSettingsView,
  })),
);
const MachineSettingsView = lazy(() =>
  import("./views/MachineSettingsView").then((m) => ({
    default: m.MachineSettingsView,
  })),
);
let splitWorkspaceRouteModule: Promise<
  typeof import("./views/SplitWorkspaceRoute")
> | null = null;
const loadSplitWorkspaceRoute = () => {
  splitWorkspaceRouteModule ??= import("./views/SplitWorkspaceRoute");
  return splitWorkspaceRouteModule;
};
if (typeof window !== "undefined") {
  const { pathname } = window.location;
  const isCompact =
    typeof window.matchMedia === "function" &&
    window.matchMedia(COMPACT_VIEWPORT_QUERY).matches;
  if (!isCompact && pathname !== AUTH_CALLBACK_ROUTE_PATH) {
    if (pathname.startsWith("/settings")) {
      import("./components/settings/SettingsSidebar").catch(() => {});
    } else {
      import("./components/sidebar/AppSidebar").catch(() => {});
    }
  }
  const isNonWorkspace =
    pathname === AUTH_CALLBACK_ROUTE_PATH ||
    pathname.startsWith("/settings") ||
    isToolsRoutePath(pathname);
  if (!isNonWorkspace) {
    loadSplitWorkspaceRoute().catch(() => {});
    if (!isCompact) {
      import("./views/thread-detail/SplitThreadArea").catch(() => {});
    } else if (pathname === APP_ROOT_ROUTE_PATH) {
      import("./views/RootComposeView").catch(() => {});
    } else if (
      matchPath("/threads/:threadId", pathname) !== null ||
      matchPath("/projects/:projectId/threads/:threadId", pathname) !== null
    ) {
      import("./views/thread-detail/ThreadDetailView").catch(() => {});
    } else {
      import("./views/thread-detail/SplitThreadArea").catch(() => {});
    }
  }
}
const SplitWorkspaceRoute = lazy(loadSplitWorkspaceRoute);

function hashTargetId(hash: string): string | null {
  if (hash.length <= 1) return null;
  try {
    return decodeURIComponent(hash.slice(1));
  } catch {
    return hash.slice(1);
  }
}

const HASH_NAVIGATION_WAIT_MS = 2_000;

export function HashNavigationScroll() {
  const location = useLocation();

  useEffect(() => {
    const targetId = hashTargetId(location.hash);
    if (targetId === null) return;

    const scrollToTarget = (): boolean => {
      const target = document.getElementById(targetId);
      if (target === null) return false;
      if (target.tabIndex < 0 && !target.hasAttribute("tabindex")) {
        target.tabIndex = -1;
      }
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "start", inline: "nearest" });
      return true;
    };

    if (scrollToTarget()) return;

    let observer: MutationObserver | null = null;
    let timeoutId: number | null = null;
    const stopWaiting = () => {
      observer?.disconnect();
      observer = null;
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
        timeoutId = null;
      }
    };
    observer = new MutationObserver(() => {
      if (scrollToTarget()) stopWaiting();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    timeoutId = window.setTimeout(stopWaiting, HASH_NAVIGATION_WAIT_MS);
    return stopWaiting;
  }, [location.hash, location.key]);

  return null;
}

export function AppRoutes() {
  const movedTo = resolveMovedPage(useLocation());
  return (
    <AppLayout>
      <Suspense fallback={null}>
        {movedTo !== null ? (
          <Navigate to={movedTo} replace />
        ) : (
          <Routes>
            <Route path={SETTINGS_ROUTE_PATH} element={<SettingsView />} />
            <Route
              path={SETTINGS_SECTION_ROUTE_PATH}
              element={<SettingsView />}
            />
            <Route
              path={SETTINGS_PLUGINS_ROUTE_PATH}
              element={<SettingsView />}
            />
            <Route
              path={SETTINGS_PLUGIN_ROUTE_PATH}
              element={<SettingsView />}
            />
            <Route
              path={SETTINGS_MACHINE_ROUTE_PATH}
              element={<MachineSettingsView />}
            />
            <Route
              path={SETTINGS_PROJECT_ROUTE_PATH}
              element={<ProjectDetailSettingsView />}
            />
            <Route path={SKILLS_ROUTE_PATH} element={<SkillsView />} />
            <Route path={SKILL_DETAIL_ROUTE_PATH} element={<SkillsView />} />
            <Route path={REGISTRY_SKILLS_ROUTE_PATH} element={<SkillsView />} />
            <Route
              path={REGISTRY_SKILL_DETAIL_ROUTE_PATH}
              element={<SkillsView />}
            />
            <Route path={PLUGINS_ROUTE_PATH} element={<PluginsRoute />} />
            <Route path={PLUGIN_DETAIL_ROUTE_PATH} element={<PluginsRoute />} />
            <Route
              path="*"
              element={
                <Suspense
                  fallback={<RouteLoadingSkeleton isBoundedPane={false} />}
                >
                  <SplitWorkspaceRoute />
                </Suspense>
              }
            />
          </Routes>
        )}
        <RouteContentPaintSignal />
      </Suspense>
    </AppLayout>
  );
}

function RouteContentPaintSignal() {
  useEffect(() => {
    markRouteContentPainted();
  }, []);
  return null;
}

function PluginsRoute() {
  const { pluginId } = useParams<{ pluginId?: string }>();
  return <PluginsView pluginId={pluginId} />;
}

function DeferredAppOverlays() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void whenRouteContentPainted().then(() => {
      if (!cancelled) setMounted(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  if (!mounted) return null;
  return (
    <OptionalLazy>
      <LazyAppOverlays />
    </OptionalLazy>
  );
}

export function App() {
  useWebSocket();
  useUnsentVoiceRecovery();
  useDesktopThemeSync();
  useEffect(watchMacosDesktopZoom, []);
  useAppTheme();
  useFaviconColorSync();
  usePluginFrontendBoot();
  useStreamerModeSync();
  useRememberPluginNavPanelChrome();
  const liteMode = useLiteMode();
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute("data-lite", liteMode);
  }, [liteMode]);

  return (
    <QuickCreateProjectProvider>
      <AppCommandProvider>
        <RouteNavigationProvider>
          <RouteNavigationIndicator />
          <AppNavigationUrlHost>
            <AppFileExternalNavigationHost>
              <HashNavigationScroll />
              <UiPreferencesSync />
              <Routes>
                <Route
                  path={AUTH_CALLBACK_ROUTE_PATH}
                  element={<AuthCallbackView />}
                />
                <Route path="*" element={<AppRoutes />} />
              </Routes>
              <DeferredAppOverlays />
            </AppFileExternalNavigationHost>
          </AppNavigationUrlHost>
        </RouteNavigationProvider>
      </AppCommandProvider>
    </QuickCreateProjectProvider>
  );
}
