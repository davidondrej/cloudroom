import { lazy, Suspense, useEffect, useMemo } from "react";
import { matchPath, Navigate, useLocation, useNavigate } from "react-router";
import "@cloudroom/shared-ui/icon-extended";
import {
  APP_ROOT_ROUTE_PATH,
  getRootComposeRoutePath,
  LEGACY_PROJECT_COMPOSE_ROUTE_PATH,
  PLUGIN_PANEL_ROUTE_PATH,
} from "@cloudroom/client-core";
import { useSetRootComposeProjectId } from "@/lib/composer/new-thread";
import type { PaneContent } from "@/lib/split/layout";
import { useRouteState } from "@/hooks/useRouteState";
import { useSplitWorkspaceActive } from "@/hooks/useSplitWorkspaceActive";
import { RouteLoadingSkeleton } from "@/components/ui/route-loading-skeleton";
import { ThreadDetailWorkerPoolProvider } from "./thread-detail/ThreadDetailWorkerPoolProvider";

const LazySplitThreadArea = lazy(() =>
  import("./thread-detail/SplitThreadArea").then((m) => ({
    default: m.SplitThreadArea,
  })),
);
const LazyRootComposeView = lazy(() =>
  import("./RootComposeView").then((m) => ({
    default: m.RootComposeView,
  })),
);
const LazyThreadDetailView = lazy(() =>
  import("./thread-detail/ThreadDetailView").then((m) => ({
    default: m.ThreadDetailView,
  })),
);

const ROOT_COMPOSE_CONTENT = { kind: "new-thread" } as const;

function LegacyProjectComposeRedirect({ projectId }: { projectId: string }) {
  const location = useLocation();
  const navigate = useNavigate();
  const setRootComposeProjectId = useSetRootComposeProjectId();

  useEffect(() => {
    setRootComposeProjectId(projectId);
    navigate(getRootComposeRoutePath(), {
      replace: true,
      state: location.state,
    });
  }, [location.state, navigate, projectId, setRootComposeProjectId]);

  return <RouteLoadingSkeleton isBoundedPane={false} />;
}

export default function SplitWorkspaceRoute() {
  const location = useLocation();
  const splitWorkspaceActive = useSplitWorkspaceActive();
  const { projectId, threadId, isThreadView } = useRouteState();
  const pluginMatch = matchPath(PLUGIN_PANEL_ROUTE_PATH, location.pathname);
  const legacyProjectMatch = matchPath(
    LEGACY_PROJECT_COMPOSE_ROUTE_PATH,
    location.pathname,
  );
  const pluginId = pluginMatch?.params.pluginId;
  const panelPath = pluginMatch?.params.panelPath;
  const pluginSubPath = pluginMatch?.params["*"] ?? "";

  const routeContent = useMemo<PaneContent | null>(() => {
    if (location.pathname === APP_ROOT_ROUTE_PATH) {
      return ROOT_COMPOSE_CONTENT;
    }
    if (isThreadView && projectId && threadId) {
      return { kind: "thread", projectId, threadId };
    }
    if (pluginId && panelPath) {
      return {
        kind: "plugin-panel",
        pluginId,
        panelPath,
        subPath: pluginSubPath,
      };
    }
    return null;
  }, [
    isThreadView,
    location.pathname,
    panelPath,
    pluginId,
    pluginSubPath,
    projectId,
    threadId,
  ]);

  const legacyProjectId = legacyProjectMatch?.params.projectId;
  if (legacyProjectId) {
    return <LegacyProjectComposeRedirect projectId={legacyProjectId} />;
  }
  if (routeContent === null) {
    return <Navigate to={APP_ROOT_ROUTE_PATH} replace />;
  }
  if (!splitWorkspaceActive && routeContent.kind === "new-thread") {
    return (
      <Suspense fallback={<RouteLoadingSkeleton isBoundedPane={false} />}>
        <LazyRootComposeView />
      </Suspense>
    );
  }
  if (!splitWorkspaceActive && routeContent.kind === "thread") {
    return (
      <Suspense fallback={<RouteLoadingSkeleton isBoundedPane={false} />}>
        <ThreadDetailWorkerPoolProvider>
          <LazyThreadDetailView surface="page" />
        </ThreadDetailWorkerPoolProvider>
      </Suspense>
    );
  }
  return (
    <Suspense fallback={<RouteLoadingSkeleton isBoundedPane={false} />}>
      <LazySplitThreadArea routeContent={routeContent} />
    </Suspense>
  );
}
