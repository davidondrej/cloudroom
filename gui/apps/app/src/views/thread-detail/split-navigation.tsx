import { matchPath } from "react-router";
import {
  APP_ROOT_ROUTE_PATH,
  getPluginPanelRoutePath,
  getRootComposeRoutePath,
  getThreadRoutePath,
  PLUGIN_PANEL_ROUTE_PATH,
  type ThreadRoutePathArgs,
} from "@cloudroom/client-core";
import type { ThreadPaneAction } from "@cloudroom/server-contract";
import {
  countPanes,
  findPane,
  findPaneByContent,
  findPaneByThread,
  replacePaneContent,
  setFocus,
  type PaneContent,
  type PaneNode,
  type SplitLayout,
} from "@/lib/split/layout";

export function getAdjacentPaneId(panes: readonly PaneNode[], focusedPaneId: string, offset: -1 | 1): string | null {
  if (panes.length < 2) return null;
  const idx = Math.max(0, panes.findIndex((p) => p.paneId === focusedPaneId));
  return panes[(idx + offset + panes.length) % panes.length]?.paneId ?? null;
}

const INITIAL_PANE_ID = "pane-1";
const THREAD_PATTERN = "/projects/:projectId/threads/:threadId";

export const threadPaneContent = (thread: ThreadRoutePathArgs): PaneContent => ({
  kind: "thread",
  projectId: thread.projectId,
  threadId: thread.threadId,
});

const singlePane = (content: PaneContent): SplitLayout => ({
  root: { type: "pane", paneId: INITIAL_PANE_ID, content },
  focusedPaneId: INITIAL_PANE_ID,
});

export const createSinglePaneLayout = (thread: ThreadRoutePathArgs): SplitLayout => singlePane(threadPaneContent(thread));

export function paneContentRoute(content: PaneContent): string {
  if (content.kind === "thread") return getThreadRoutePath(content);
  if (content.kind === "new-thread") return getRootComposeRoutePath();
  return getPluginPanelRoutePath({ pluginId: content.pluginId, path: content.panelPath, subPath: content.subPath });
}

export function paneContentForPathname(pathname: string): PaneContent | null {
  if (pathname === APP_ROOT_ROUTE_PATH) return { kind: "new-thread" };
  const threadHit = matchPath({ path: THREAD_PATTERN, end: false }, pathname);
  if (threadHit?.params.projectId && threadHit.params.threadId) {
    return { kind: "thread", projectId: threadHit.params.projectId, threadId: threadHit.params.threadId };
  }
  const panelHit = matchPath(PLUGIN_PANEL_ROUTE_PATH, pathname);
  if (panelHit?.params.pluginId && panelHit.params.panelPath) {
    return { kind: "plugin-panel", pluginId: panelHit.params.pluginId, panelPath: panelHit.params.panelPath, subPath: panelHit.params["*"] ?? "" };
  }
  return null;
}

export function reconcileLayoutForContent(layout: SplitLayout | null, content: PaneContent): SplitLayout {
  if (!layout) return singlePane(content);
  const match = findPaneByContent(layout.root, content);
  if (!match) return replacePaneContent(layout, layout.focusedPaneId, content);
  const needsSync =
    (match.content.kind === "plugin-panel" && content.kind === "plugin-panel" && match.content.subPath !== content.subPath) ||
    (match.content.kind === "thread" && content.kind === "thread" && match.content.projectId !== content.projectId);
  const synced = needsSync ? replacePaneContent(layout, match.paneId, content) : layout;
  return synced.focusedPaneId === match.paneId ? synced : setFocus(synced, match.paneId);
}

export function focusedPaneRoute(layout: SplitLayout): string | null {
  const pane = findPane(layout.root, layout.focusedPaneId);
  return pane ? paneContentRoute(pane.content) : null;
}

export function applyThreadPaneActionToLayout(
  layout: SplitLayout,
  maximizedPaneId: string | null,
  thread: ThreadRoutePathArgs,
  action: ThreadPaneAction,
): { layout: SplitLayout; maximizedPaneId: string | null; dimInactiveSplits: boolean | null } {
  const target = findPaneByThread(layout.root, thread.threadId);
  if (!target || countPanes(layout.root) < 2) return { layout, maximizedPaneId, dimInactiveSplits: null };
  const focused = layout.focusedPaneId === target.paneId ? layout : setFocus(layout, target.paneId);
  if (action === "spotlight" || action === "clear-spotlight") {
    return { layout: focused, maximizedPaneId, dimInactiveSplits: action === "spotlight" };
  }
  if (action === "restore") {
    return { layout, maximizedPaneId: maximizedPaneId === target.paneId ? null : maximizedPaneId, dimInactiveSplits: null };
  }
  if (action === "toggle" && maximizedPaneId === target.paneId) {
    return { layout, maximizedPaneId: null, dimInactiveSplits: null };
  }
  return { layout: focused, maximizedPaneId: target.paneId, dimInactiveSplits: null };
}
