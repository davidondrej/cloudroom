import { lazy, Suspense, useEffect, useMemo } from "react";
import { matchPath, Navigate, useLocation, useNavigate } from "react-router";
import "@cloudroom/shared-ui/icon-extended";
import {
  APP_ROOT_ROUTE_PATH,
  LEGACY_PROJECT_COMPOSE_ROUTE_PATH,
  PLUGIN_PANEL_ROUTE_PATH,
  getRootComposeRoutePath,
} from "@cloudroom/client-core";
import { RouteLoadingSkeleton } from "@/components/ui/route-loading-skeleton";
import { useRouteState } from "@/hooks/useRouteState";
import { useSplitWorkspaceActive } from "@/hooks/useSplitWorkspaceActive";
import { useSetRootComposeProjectId } from "@/lib/composer/new-thread";
import type { PaneContent } from "@/lib/split/layout";
import { ThreadDetailWorkerPoolProvider } from "../thread-detail/ThreadDetailWorkerPoolProvider";

const SplitThreadAreaChunk = lazy(() => import("../thread-detail/SplitThreadArea").then((m) => ({ default: m.SplitThreadArea })));
const RootComposeChunk = lazy(() => import("../RootComposeView").then((m) => ({ default: m.RootComposeView })));
const ThreadDetailChunk = lazy(() => import("../thread-detail/ThreadDetailView").then((m) => ({ default: m.ThreadDetailView })));

const NEW_THREAD_PANE: PaneContent = { kind: "new-thread" };
const PAGE_FALLBACK = <RouteLoadingSkeleton isBoundedPane={false} />;

function LegacyComposeRedirect({ projectId }: { projectId: string }) {
  const { state } = useLocation();
  const navigate = useNavigate();
  const selectProject = useSetRootComposeProjectId();
  useEffect(() => {
    selectProject(projectId);
    navigate(getRootComposeRoutePath(), { replace: true, state });
  }, [navigate, projectId, selectProject, state]);
  return PAGE_FALLBACK;
}

export default function SplitWorkspaceRoute() {
  const { pathname } = useLocation();
  const splitActive = useSplitWorkspaceActive();
  const { isThreadView, projectId, threadId } = useRouteState();

  const legacyProjectId = matchPath(LEGACY_PROJECT_COMPOSE_ROUTE_PATH, pathname)?.params.projectId;
  const pluginMatch = matchPath(PLUGIN_PANEL_ROUTE_PATH, pathname);
  const pluginId = pluginMatch?.params.pluginId;
  const panelPath = pluginMatch?.params.panelPath;
  const subPath = pluginMatch?.params["*"] ?? "";

  const paneContent = useMemo<PaneContent | null>(() => {
    if (pathname === APP_ROOT_ROUTE_PATH) return NEW_THREAD_PANE;
    if (isThreadView && projectId && threadId) return { kind: "thread", projectId, threadId };
    if (pluginId && panelPath) return { kind: "plugin-panel", pluginId, panelPath, subPath };
    return null;
  }, [isThreadView, panelPath, pathname, pluginId, projectId, subPath, threadId]);

  if (legacyProjectId) return <LegacyComposeRedirect projectId={legacyProjectId} />;
  if (!paneContent) return <Navigate to={APP_ROOT_ROUTE_PATH} replace />;

  const view =
    !splitActive && paneContent.kind === "new-thread" ? (
      <RootComposeChunk />
    ) : !splitActive && paneContent.kind === "thread" ? (
      <ThreadDetailWorkerPoolProvider>
        <ThreadDetailChunk surface="page" />
      </ThreadDetailWorkerPoolProvider>
    ) : (
      <SplitThreadAreaChunk routeContent={paneContent} />
    );

  return <Suspense fallback={PAGE_FALLBACK}>{view}</Suspense>;
}
