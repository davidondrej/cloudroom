import {
  Activity,
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SetStateAction,
} from "react";
import { useIsMutating } from "@tanstack/react-query";
import { useAtom, useAtomValue, useStore } from "jotai";
import { useNavigate } from "react-router";
import { PANE_FOCUS_APP_COMMAND_IDS } from "@cloudroom/domain";
import { getThreadRoutePath, type ThreadRoutePathArgs } from "@cloudroom/client-core";
import { Button } from "@cloudroom/shared-ui/button";
import { CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import { Icon } from "@cloudroom/shared-ui/icon";
import { disableGlobalCursorStyles } from "@cloudroom/shared-ui/lib/resizable-panels";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  useAppCommandContext,
  useAppCommandHandler,
  useIndexedAppCommandHandlers,
} from "@/components/commands/AppCommandProvider";
import { AppBreadcrumbs } from "@/components/layout/AppBreadcrumbs";
import { AppPageHeader, HEADER_ICON_BUTTON_CLASS, HEADER_PANE_ACTION_ICON_BUTTON_CLASS } from "@/components/layout/AppPageHeader";
import { resourceRouteLabelAtom } from "@/components/layout/resourceRouteLabelAtom";
import { PluginPanelHeaderActions, PluginPanelHeaderCenter } from "@/components/plugin/PluginPanelHeader";
import { SecondaryPanelHostLayoutContext } from "@/components/right-panel/shell/panel-tokens";
import { resolveAutomationBreadcrumbs } from "@/components/tools/tools-navigation";
import { CONTEXT_INACTIVE_TEXT_CLASS, CONTEXT_SELECTION_SURFACE_CLASS } from "@/components/ui/context-selection";
import { useThread } from "@/hooks/queries/thread-queries";
import { isLiteWindow } from "@/hooks/useLiteMode";
import { useRouteState } from "@/hooks/useRouteState";
import { useSplitWorkspaceActive } from "@/hooks/useSplitWorkspaceActive";
import { RoomHttpError } from "@/lib/net/sdk";
import { wsManager } from "@/lib/net/socket";
import { setPerfUiState, useSlowRenderSpan } from "@/lib/perf";
import { usePluginNavPanelChrome } from "@/lib/plugins/nav-panels";
import { usePluginSlots } from "@/lib/plugins/slots";
import { getRoomDesktopInfo, MACOS_WINDOW_NO_DRAG_CLASS, shouldUseMacosDesktopChrome } from "@/lib/room-desktop";
import { beginSplitDrag, decidePaneDrop, SPLIT_PANE_DATA_ATTR } from "@/lib/split/drag";
import {
  computePaneRects,
  countPanes,
  findPane,
  listPanes,
  movePane,
  removePane,
  replacePaneContent,
  resizeSplit,
  setFocus,
  swapPanes,
  type LayoutNode,
  type PaneContent,
  type PaneNode,
  type SplitLayout,
  type SplitPath,
  type SplitSide,
} from "@/lib/split/layout";
import { dimInactiveSplitsAtom, maximizedPaneIdAtom, splitLayoutAtom, warmDirectorThreadAtom } from "@/lib/split/state";
import { PluginPanelView } from "@/views/PluginPanelView";
import { RootComposeView } from "@/views/RootComposeView";
import {
  createPaneSecondaryPanelRegistry,
  PaneContext,
  useOptionalPaneContext,
  type PaneContextValue,
  type PaneSecondaryPanelRegistry,
  type PaneSecondaryPanelViewModel,
} from "./pane-context";
import { PaneMaximizeButton } from "./pane-maximize-button";
import {
  evictOverflowKeptThreads,
  KEEP_ALIVE_LIMIT,
  reconcileKeptThreads,
  useSplitScrollPreservation,
  type KeptThreadEntry,
} from "./split-keep-alive";
import { SplitDivider } from "./SplitDivider";
import {
  applyThreadPaneActionToLayout,
  createSinglePaneLayout,
  focusedPaneRoute,
  getAdjacentPaneId,
  paneContentRoute,
  reconcileLayoutForContent,
  threadPaneContent,
} from "./split-navigation";
import { SplitWorkspaceSecondaryPanelHost } from "./split-secondary-panel-host";
import { ThreadDetailView } from "./ThreadDetailView";
import { ThreadDetailWorkerPoolProvider } from "./worker-pool-provider";

disableGlobalCursorStyles();

const DRAG_THRESHOLD_PX = 7;
const PREWARM_COMPOSE_DELAY_MS = 2_500;
const NEW_THREAD_CONTENT: PaneContent = { kind: "new-thread" };
const ROOT_PATH: SplitPath = [];

const LazyPluginRightHost = lazy(() =>
  import("@/components/plugin/PluginPanelRightPanelHost").then(({ PluginPanelRightPanelHost }) => ({
    default: PluginPanelRightPanelHost,
  })),
);

function PluginRightHost({
  children,
  ...props
}: {
  children: ReactNode;
  flushPageInsets?: boolean;
  paneId?: string;
  panelPath: string;
  pluginId: string;
  subPath: string;
}) {
  return (
    <Suspense key={`${props.pluginId}/${props.panelPath}`} fallback={null}>
      <LazyPluginRightHost {...props}>{children}</LazyPluginRightHost>
    </Suspense>
  );
}

export function SplitThreadArea(props: { routeContent?: PaneContent } = {}) {
  useSlowRenderSpan("split_area");
  return (
    <ThreadDetailWorkerPoolProvider>
      <SplitWorkspaceInner routeContent={props.routeContent} />
    </ThreadDetailWorkerPoolProvider>
  );
}

function SplitWorkspaceInner({ routeContent }: { routeContent?: PaneContent }) {
  const { projectId, threadId } = useRouteState();
  const splitEnabled = useSplitWorkspaceActive();
  const navigate = useNavigate();
  const store = useStore();
  const [storedLayout, setLayout] = useAtom(splitLayoutAtom);
  const dimsInactive = useAtomValue(dimInactiveSplitsAtom);
  const [warmDirector, setWarmDirector] = useAtom(warmDirectorThreadAtom);
  const [maximizedAtom, setMaximizedAtom] = useAtom(maximizedPaneIdAtom);
  const registry = useMemo(() => createPaneSecondaryPanelRegistry(), []);

  const routeThread = useMemo<ThreadRoutePathArgs | null>(() => (projectId && threadId ? { projectId, threadId } : null), [projectId, threadId]);
  const targetContent = useMemo<PaneContent | null>(() => routeContent ?? (routeThread ? threadPaneContent(routeThread) : null), [routeContent, routeThread]);

  const [settledContent, setSettledContent] = useState<PaneContent | null>(null);
  useEffect(() => {
    if (!targetContent) return;
    setSettledContent(targetContent);
    setLayout((prev) => reconcileLayoutForContent(prev, targetContent));
  }, [setLayout, targetContent]);

  // Render target layout immediately before sync effect commits so route changes never flash.
  const layout = useMemo<SplitLayout | null>(() => {
    if (!targetContent) return storedLayout;
    if (!storedLayout) {
      return targetContent.kind === "thread" && routeThread
        ? createSinglePaneLayout(routeThread)
        : reconcileLayoutForContent(null, targetContent);
    }
    return targetContent === settledContent ? storedLayout : reconcileLayoutForContent(storedLayout, targetContent);
  }, [routeThread, settledContent, storedLayout, targetContent]);

  const panes = layout ? listPanes(layout.root) : [];
  const isSingle = splitEnabled && layout !== null && targetContent !== null && panes.length === 1;
  const isSingleCompose = isSingle && panes[0]?.content.kind === "new-thread";

  const [warmCompose, setWarmCompose] = useState(isSingleCompose);
  if (isSingleCompose && !warmCompose) setWarmCompose(true);
  else if (!isSingle && warmCompose) setWarmCompose(false);

  useEffect(() => {
    if (!isSingle || warmCompose) return;
    let idle: number | null = null;
    const timer = window.setTimeout(() => {
      if (isLiteWindow()) return;
      if (typeof window.requestIdleCallback === "function") idle = window.requestIdleCallback(() => setWarmCompose(true));
      else setWarmCompose(true);
    }, PREWARM_COMPOSE_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      if (idle !== null && typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(idle);
    };
  }, [isSingle, warmCompose]);

  const singleThread = isSingle && panes[0]?.content.kind === "thread" ? panes[0].content : null;
  const clearPool = !splitEnabled || panes.length > 1;
  const [pool, setPool] = useState<{ seq: number; entries: readonly KeptThreadEntry[] }>(() => ({
    seq: singleThread ? 1 : 0,
    entries: singleThread ? [{ projectId: singleThread.projectId, threadId: singleThread.threadId, content: singleThread, seq: 1 }] : [],
  }));

  const keptEntries = reconcileKeptThreads(pool.entries, singleThread, clearPool, pool.seq + 1, clearPool ? null : warmDirector);
  if (keptEntries !== pool.entries) setPool({ seq: pool.seq + 1, entries: keptEntries });

  const pinnedId = clearPool ? null : (warmDirector?.threadId ?? null);
  const activeId = singleThread?.threadId ?? null;
  const hasOverflow = keptEntries.filter((e) => e.threadId !== pinnedId).length > KEEP_ALIVE_LIMIT;
  // Evict LRU kept threads after paint so cold switches avoid synchronous unmount stalls.
  useEffect(() => {
    if (!hasOverflow) return;
    const run = () =>
      setPool((cur) => {
        const trimmed = evictOverflowKeptThreads(cur.entries, activeId, pinnedId);
        return trimmed === cur.entries ? cur : { ...cur, entries: trimmed };
      });
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(run, { timeout: 250 });
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(run, 0);
    return () => window.clearTimeout(id);
  }, [activeId, hasOverflow, pinnedId]);

  useEffect(() => {
    setPerfUiState({ panes: panes.length, kept: keptEntries.length });
  }, [keptEntries.length, panes.length]);

  const evictKept = useCallback(
    (staleId: string) => {
      setWarmDirector((cur) => (cur?.threadId === staleId ? null : cur));
      setPool((cur) => {
        const next = cur.entries.filter((e) => e.threadId !== staleId);
        return next.length === cur.entries.length ? cur : { ...cur, entries: next };
      });
    },
    [setWarmDirector],
  );

  const isSplit = splitEnabled && panes.length > 1;
  const maxPane = layout && maximizedAtom ? findPane(layout.root, maximizedAtom) : null;
  const effectiveMaxId = layout && countPanes(layout.root) > 1 && maxPane ? maximizedAtom : null;
  const { capture: captureScroll, workspaceRef } = useSplitScrollPreservation(effectiveMaxId);

  const setMaximized = useCallback(
    (next: SetStateAction<string | null>) => {
      captureScroll();
      setMaximizedAtom(next);
    },
    [captureScroll, setMaximizedAtom],
  );

  useEffect(
    () =>
      wsManager.onThreadPaneAction((signal) => {
        const cur = store.get(splitLayoutAtom);
        if (!cur) return;
        const prevMax = store.get(maximizedPaneIdAtom);
        const res = applyThreadPaneActionToLayout(cur, prevMax, { projectId: signal.projectId, threadId: signal.threadId }, signal.action);
        if (res.layout !== cur) {
          store.set(splitLayoutAtom, res.layout);
          const route = focusedPaneRoute(res.layout);
          if (route) navigate(route, { replace: true });
        }
        if (res.maximizedPaneId !== prevMax) setMaximized(res.maximizedPaneId);
        if (res.dimInactiveSplits !== null) store.set(dimInactiveSplitsAtom, res.dimInactiveSplits);
      }),
    [navigate, setMaximized, store],
  );

  useEffect(() => {
    if (!maximizedAtom) return;
    if (!layout || countPanes(layout.root) < 2 || !maxPane) setMaximized(null);
    else if (layout.focusedPaneId !== maximizedAtom) setMaximized(layout.focusedPaneId);
  }, [layout, maxPane, maximizedAtom, setMaximized]);

  const navigateInPane = useCallback(
    (paneId: string, thread: ThreadRoutePathArgs) => {
      setLayout((prev) => (prev ? replacePaneContent(prev, paneId, threadPaneContent(thread)) : prev));
      navigate(getThreadRoutePath(thread));
    },
    [navigate, setLayout],
  );

  const focusPane = useCallback(
    (paneId: string) => {
      if (!layout || layout.focusedPaneId === paneId) return;
      const pane = findPane(layout.root, paneId);
      setLayout(setFocus(layout, paneId));
      if (maximizedAtom) setMaximized(paneId);
      if (pane) navigate(paneContentRoute(pane.content), { replace: true });
    },
    [layout, maximizedAtom, navigate, setLayout, setMaximized],
  );

  const removePaneById = useCallback(
    (paneId: string, fromStore: boolean) => {
      const cur = fromStore ? store.get(splitLayoutAtom) : layout;
      if (!cur) return;
      const next = removePane(cur, paneId);
      if (next === cur) return;
      if (fromStore) store.set(splitLayoutAtom, next);
      else setLayout(next);
      if (maximizedAtom === paneId) setMaximized(null);
      if (next.focusedPaneId !== cur.focusedPaneId) {
        const route = focusedPaneRoute(next);
        if (route) navigate(route, { replace: true });
      }
    },
    [layout, maximizedAtom, navigate, setLayout, setMaximized, store],
  );

  const closePane = useCallback((paneId: string) => removePaneById(paneId, false), [removePaneById]);
  const pruneStalePane = useCallback((paneId: string) => removePaneById(paneId, true), [removePaneById]);

  const toggleMaximize = useCallback(
    (paneId: string) => {
      const cur = store.get(splitLayoutAtom);
      if (!cur || countPanes(cur.root) < 2 || !findPane(cur.root, paneId)) return;
      if (cur.focusedPaneId !== paneId) {
        const next = setFocus(cur, paneId);
        store.set(splitLayoutAtom, next);
        const route = focusedPaneRoute(next);
        if (route) navigate(route, { replace: true });
      }
      setMaximized((prev) => (prev === paneId ? null : paneId));
    },
    [navigate, setMaximized, store],
  );

  const moveToSide = useCallback(
    (paneId: string, side: SplitSide) => {
      const cur = store.get(splitLayoutAtom);
      if (!cur || countPanes(cur.root) < 2) return;
      const rects = computePaneRects(cur.root);
      const score = (id: string) => {
        const r = rects.get(id);
        if (!r) return 0;
        if (side === "left") return r.x;
        if (side === "right") return -(r.x + r.w);
        return side === "top" ? r.y : -(r.y + r.h);
      };
      const target = listPanes(cur.root)
        .filter((p) => p.paneId !== paneId)
        .sort((a, b) => score(a.paneId) - score(b.paneId))[0];
      if (!target) return;
      const next = movePane(cur, paneId, target.paneId, side);
      if (next === cur) return;
      store.set(splitLayoutAtom, next);
      const route = focusedPaneRoute(next);
      if (route) navigate(route, { replace: true });
    },
    [navigate, store],
  );

  const resize = useCallback(
    (path: SplitPath, idx: number, fraction: number) => setLayout((prev) => (prev ? resizeSplit(prev, path, idx, fraction) : prev)),
    [setLayout],
  );

  const beginDrag = useCallback(
    (paneId: string, event: ReactPointerEvent, label: string) => {
      const startLayout = store.get(splitLayoutAtom);
      if (!startLayout || countPanes(startLayout.root) < 2) return;
      const wasMax = store.get(maximizedPaneIdAtom) === paneId;
      const sourceEl = event.currentTarget instanceof Element ? event.currentTarget.closest<HTMLElement>(`[${SPLIT_PANE_DATA_ATTR}]`) : null;
      const { clientX: startX, clientY: startY } = event;
      beginSplitDrag({
        ghostLabel: label,
        sourceEl,
        shouldEngage: (x, y) => Math.hypot(x - startX, y - startY) > DRAG_THRESHOLD_PX,
        onEngage: wasMax ? () => setMaximized(null) : undefined,
        onEnd: wasMax
          ? () => {
              const cur = store.get(splitLayoutAtom);
              if (cur && findPane(cur.root, cur.focusedPaneId)) setMaximized(cur.focusedPaneId);
            }
          : undefined,
        decide: (targetId, zone) => decidePaneDrop({ zone, isSelf: targetId === paneId }),
        onDrop: (drop) => {
          const cur = store.get(splitLayoutAtom);
          if (!cur) return;
          const next = drop.zone === "center" ? swapPanes(cur, paneId, drop.paneId) : movePane(cur, paneId, drop.paneId, drop.zone);
          if (next === cur) return;
          store.set(splitLayoutAtom, next);
          const route = focusedPaneRoute(next);
          if (route) navigate(route, { replace: true });
        },
      });
    },
    [navigate, setMaximized, store],
  );

  if (!splitEnabled || !layout || !targetContent) {
    return targetContent ? <StandaloneContent content={targetContent} paneId={layout?.focusedPaneId} /> : null;
  }

  const commands = (
    <SplitCommands closePane={closePane} focusPane={focusPane} isSplit={isSplit} layout={layout} maxId={effectiveMaxId} panes={panes} toggleMaximize={toggleMaximize} />
  );

  if (panes.length === 1 && panes[0]) {
    const pane = panes[0];
    const activeThreadId = pane.content.kind === "thread" ? pane.content.threadId : null;
    const isCompose = pane.content.kind === "new-thread";
    const singleProps = { paneId: pane.paneId, isSplitPane: false, registry: null, reservesToggle: false, onClose: null, isMaximized: false, onToggleMax: null, isBounded: false, onNavigate: navigateInPane };
    return (
      <>
        {commands}
        {pane.content.kind === "plugin-panel" && (
          <PaneShell {...singleProps} content={pane.content} isFocused isHidden={false} isTopRow ownsTopLeft />
        )}
        {(warmCompose || isCompose) && (
          <Activity mode={isCompose ? "visible" : "hidden"}>
            <PaneShell {...singleProps} content={NEW_THREAD_CONTENT} isFocused={isCompose} isHidden={!isCompose} isTopRow={isCompose} ownsTopLeft={isCompose} />
          </Activity>
        )}
        {keptEntries.map((entry) => {
          const active = entry.threadId === activeThreadId;
          return (
            <Fragment key={entry.threadId}>
              {!active && <StaleThreadWatcher threadId={entry.threadId} onStale={() => evictKept(entry.threadId)} />}
              <Activity mode={active ? "visible" : "hidden"}>
                <PaneShell {...singleProps} content={entry.content} isFocused={active} isHidden={!active} isTopRow={active} ownsTopLeft={active} />
              </Activity>
            </Fragment>
          );
        })}
      </>
    );
  }

  return (
    <>
      {commands}
      <div ref={workspaceRef} className="relative -m-4 flex min-h-0 min-w-0 flex-1 overflow-hidden md:-m-5">
        <SplitWorkspaceSecondaryPanelHost focusedPaneId={effectiveMaxId ?? layout.focusedPaneId} isPaneMaximized={effectiveMaxId !== null} registry={registry}>
          <SplitNodeView
            node={layout.root}
            path={ROOT_PATH}
            isTopRow
            isLeftEdge
            isRightEdge
            dimsInactive={dimsInactive}
            focusedId={effectiveMaxId ?? layout.focusedPaneId}
            maxId={effectiveMaxId}
            registry={registry}
            onFocus={focusPane}
            onClose={closePane}
            onToggleMax={toggleMaximize}
            onMoveToSide={moveToSide}
            onResize={resize}
            onNavigate={navigateInPane}
            onBeginDrag={beginDrag}
            onPruneStale={pruneStalePane}
          />
        </SplitWorkspaceSecondaryPanelHost>
      </div>
    </>
  );
}

function SplitCommands({
  closePane,
  focusPane,
  isSplit,
  layout,
  maxId,
  panes,
  toggleMaximize,
}: {
  closePane: (id: string) => void;
  focusPane: (id: string) => void;
  isSplit: boolean;
  layout: SplitLayout;
  maxId: string | null;
  panes: readonly PaneNode[];
  toggleMaximize: (id: string) => void;
}) {
  useAppCommandContext("splitActive", isSplit);
  useAppCommandHandler("pane.focus.previous", () => {
    if (!isSplit) return false;
    const id = getAdjacentPaneId(panes, layout.focusedPaneId, -1);
    if (id) focusPane(id);
    return true;
  });
  useAppCommandHandler("pane.focus.next", () => {
    if (!isSplit) return false;
    const id = getAdjacentPaneId(panes, layout.focusedPaneId, 1);
    if (id) focusPane(id);
    return true;
  });
  useIndexedAppCommandHandlers(PANE_FOCUS_APP_COMMAND_IDS, (i) => {
    if (!isSplit) return false;
    const id = panes[i]?.paneId;
    if (id) focusPane(id);
    return true;
  });
  useAppCommandHandler("pane.close", () => {
    if (!isSplit) return false;
    closePane(layout.focusedPaneId);
    return true;
  });
  useAppCommandHandler("pane.maximize.toggle", () => {
    if (!isSplit) return false;
    toggleMaximize(maxId ?? layout.focusedPaneId);
    return true;
  });
  return null;
}

const nodeKey = (node: LayoutNode): string => (node.type === "pane" ? node.paneId : listPanes(node).map((p) => p.paneId).join("-"));

function SplitNodeView(props: {
  node: LayoutNode;
  path: SplitPath;
  dimsInactive: boolean;
  isTopRow: boolean;
  isLeftEdge: boolean;
  isRightEdge: boolean;
  focusedId: string;
  maxId: string | null;
  registry: PaneSecondaryPanelRegistry;
  onFocus: (id: string) => void;
  onClose: (id: string) => void;
  onToggleMax: (id: string) => void;
  onMoveToSide: (id: string, side: SplitSide) => void;
  onResize: (path: SplitPath, idx: number, fraction: number) => void;
  onNavigate: (id: string, thread: ThreadRoutePathArgs) => void;
  onBeginDrag: (id: string, e: ReactPointerEvent, label: string) => void;
  onPruneStale: (id: string) => void;
}) {
  const { node, path, isTopRow, isLeftEdge, isRightEdge, focusedId, maxId } = props;

  if (node.type === "pane") {
    const focused = node.paneId === focusedId;
    const maximized = node.paneId === maxId;
    const hiddenByMax = maxId !== null && !maximized;
    return (
      <div
        onPointerDown={() => props.onFocus(node.paneId)}
        aria-hidden={hiddenByMax || undefined}
        style={hiddenByMax ? { contentVisibility: "hidden" } : undefined}
        className={cn("relative flex min-h-0 min-w-0 flex-1 overflow-hidden", hiddenByMax && "invisible pointer-events-none", maximized && "absolute inset-0 z-30")}
        data-split-pane-id={node.paneId}
        data-focused={focused ? "true" : "false"}
        data-maximized={maximized ? "true" : undefined}
      >
        {node.content.kind === "thread" && <StaleThreadWatcher threadId={node.content.threadId} onStale={() => props.onPruneStale(node.paneId)} />}
        <PaneShell
          content={node.content}
          paneId={node.paneId}
          isFocused={focused}
          isHidden={hiddenByMax}
          isSplitPane
          registry={props.registry}
          reservesToggle={maximized || (isTopRow && isRightEdge)}
          onClose={() => props.onClose(node.paneId)}
          isMaximized={maximized}
          onToggleMax={() => props.onToggleMax(node.paneId)}
          onMoveToSide={(side) => props.onMoveToSide(node.paneId, side)}
          isBounded
          isTopRow={maximized || isTopRow}
          ownsTopLeft={maxId !== null ? maximized : isTopRow && isLeftEdge}
          onNavigate={props.onNavigate}
          onBeginDrag={props.onBeginDrag}
        />
        <div
          aria-hidden
          data-pane-focus-scrim=""
          className={cn("pointer-events-none absolute inset-0 z-20 transition-colors", focused || !props.dimsInactive ? "bg-transparent" : "bg-background/30")}
        />
      </div>
    );
  }

  return (
    <div data-split-resize-grid-root="" className={cn("flex min-h-0 min-w-0 flex-1", node.dir === "col" ? "flex-col" : "flex-row")}>
      {node.children.map((child, idx) => (
        <Fragment key={nodeKey(child)}>
          {idx > 0 && (
            <SplitDivider
              boundaryIndex={idx}
              childCount={node.children.length}
              dir={node.dir}
              hidden={maxId !== null}
              onResize={(fraction) => props.onResize(path, idx - 1, fraction)}
            />
          )}
          <div className="flex min-h-0 min-w-0" style={{ flex: `${node.sizes[idx] ?? 1} 1 0` }}>
            <SplitNodeView
              {...props}
              node={child}
              path={[...path, idx]}
              isTopRow={isTopRow && (node.dir === "row" || idx === 0)}
              isLeftEdge={isLeftEdge && (node.dir === "col" || idx === 0)}
              isRightEdge={isRightEdge && (node.dir === "col" || idx === node.children.length - 1)}
            />
          </div>
        </Fragment>
      ))}
    </div>
  );
}

function PaneShell({
  content,
  paneId,
  isFocused,
  isHidden,
  isSplitPane,
  registry,
  reservesToggle,
  onClose,
  isMaximized,
  onToggleMax,
  onMoveToSide,
  isBounded,
  isTopRow,
  ownsTopLeft,
  onNavigate,
  onBeginDrag,
}: {
  content: PaneContent;
  paneId: string;
  isFocused: boolean;
  isHidden: boolean;
  isSplitPane: boolean;
  registry: PaneSecondaryPanelRegistry | null;
  reservesToggle: boolean;
  onClose: (() => void) | null;
  isMaximized: boolean;
  onToggleMax: (() => void) | null;
  onMoveToSide?: (side: SplitSide) => void;
  isBounded: boolean;
  isTopRow: boolean;
  ownsTopLeft: boolean;
  onNavigate: (id: string, thread: ThreadRoutePathArgs) => void;
  onBeginDrag?: (id: string, e: ReactPointerEvent, label: string) => void;
}) {
  const navigateInPane = useCallback((thread: ThreadRoutePathArgs) => onNavigate(paneId, thread), [onNavigate, paneId]);
  const beginPaneDrag = useMemo(
    () => (onBeginDrag ? (e: ReactPointerEvent, label: string) => onBeginDrag(paneId, e, label) : undefined),
    [onBeginDrag, paneId],
  );
  const secondaryPanelHost = useMemo(
    () => (registry ? { publish: (model: PaneSecondaryPanelViewModel) => registry.publish(paneId, model), clear: () => registry.clear(paneId) } : null),
    [paneId, registry],
  );
  const ctx = useMemo<PaneContextValue>(
    () => ({
      paneId,
      isFocused,
      isHidden,
      isSplitPane,
      secondaryPanelHost,
      reservesWindowPanelToggle: reservesToggle,
      onRequestClose: onClose,
      isMaximized,
      onToggleMaximize: onToggleMax,
      onMoveToSide,
      isBoundedPane: isBounded,
      isTopRow,
      ownsWindowTopLeft: ownsTopLeft,
      navigateInPane,
      beginPaneDrag,
    }),
    [beginPaneDrag, isBounded, isFocused, isHidden, isMaximized, isSplitPane, isTopRow, navigateInPane, onClose, onMoveToSide, onToggleMax, ownsTopLeft, paneId, reservesToggle, secondaryPanelHost],
  );

  return (
    <PaneContext.Provider value={ctx}>
      {content.kind === "thread" ? (
        <ThreadDetailView surface="pane" projectId={content.projectId} threadId={content.threadId} />
      ) : (
        <NonThreadPane content={content} onClose={onClose} beginDrag={beginPaneDrag} isBounded={isBounded} isTopRow={isTopRow} ownsTopLeft={ownsTopLeft} />
      )}
    </PaneContext.Provider>
  );
}

function useProjectActionMeta(content: PaneContent) {
  const { projectActions } = usePluginSlots();
  if (content.kind !== "plugin-panel") return undefined;
  const hit = projectActions.find((a) => a.pluginId === content.pluginId && a.id === content.panelPath);
  return hit ? { pluginId: hit.pluginId, icon: hit.icon, title: hit.title } : undefined;
}

function StandaloneContent({ content, paneId }: { content: PaneContent; paneId?: string }) {
  const navPanels = usePluginNavPanelChrome();
  const actionMeta = useProjectActionMeta(content);
  if (content.kind === "thread") return <ThreadDetailView surface="page" />;
  if (content.kind === "new-thread") return <RootComposeView />;

  const entry = navPanels.find((c) => c.chrome.pluginId === content.pluginId && c.chrome.path === content.panelPath);
  const chrome = entry?.chrome ?? actionMeta;
  const body = <PluginPanelView pluginId={content.pluginId} panelPath={content.panelPath} subPath={content.subPath} />;

  return (
    <PluginRightHost flushPageInsets pluginId={content.pluginId} panelPath={content.panelPath} paneId={paneId} subPath={content.subPath}>
      {chrome ? (
        <div className="flex h-full min-h-0 flex-col">
          <AppPageHeader
            className="border-b-0"
            center={<PluginPanelHeaderCenter chrome={chrome} />}
            actions={entry?.panel ? <PluginPanelHeaderActions panel={entry.panel} paneId={paneId} subPath={content.subPath} /> : undefined}
          />
          <div className="flex min-h-0 flex-1 flex-col p-4 md:p-5">{body}</div>
        </div>
      ) : (
        body
      )}
    </PluginRightHost>
  );
}

function NonThreadPane({
  content,
  onClose,
  beginDrag,
  isBounded,
  isTopRow,
  ownsTopLeft,
}: {
  content: Exclude<PaneContent, { kind: "thread" }>;
  onClose: (() => void) | null;
  beginDrag?: (e: ReactPointerEvent, label: string) => void;
  isBounded: boolean;
  isTopRow: boolean;
  ownsTopLeft: boolean;
}) {
  const navPanels = usePluginNavPanelChrome();
  const actionMeta = useProjectActionMeta(content);
  const routeLabel = useAtomValue(resourceRouteLabelAtom);
  const dimsInactive = useAtomValue(dimInactiveSplitsAtom);
  const pane = useOptionalPaneContext() ?? { reservesWindowPanelToggle: false, isFocused: true };
  const pinsCorner = useContext(SecondaryPanelHostLayoutContext)?.pinsCornerToggle === true;
  const [desktopInfo] = useState(getRoomDesktopInfo);
  const macChrome = shouldUseMacosDesktopChrome(desktopInfo);

  const entry = content.kind === "plugin-panel" ? navPanels.find((c) => c.chrome.pluginId === content.pluginId && c.chrome.path === content.panelPath) : undefined;
  const chrome = entry?.chrome ?? actionMeta;
  const crumbs = content.kind === "plugin-panel" ? resolveAutomationBreadcrumbs(paneContentRoute(content), pane.isFocused ? routeLabel : null) : null;
  const label = chrome?.title ?? "New thread";

  const markup = (
    <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden", !isBounded && content.kind === "new-thread" && "-m-4 md:-m-5")}>
      {(isBounded || entry?.panel || actionMeta) && (
        <AppPageHeader
          isWindowDragRegion={isTopRow}
          ownsWindowTopLeft={ownsTopLeft}
          className={cn(isBounded && "z-[21]", content.kind === "plugin-panel" && "border-b-0")}
          center={
            <div
              data-pane-header-focus-tab={isBounded && pane.isFocused ? "" : undefined}
              className={cn(
                "relative flex min-w-0 flex-1 items-center",
                isBounded && "-my-1 -ml-2 rounded-md px-2 py-1",
                isBounded && pane.isFocused && CONTEXT_SELECTION_SURFACE_CLASS,
                beginDrag && cn("cursor-grab touch-none select-none", macChrome && MACOS_WINDOW_NO_DRAG_CLASS),
              )}
              onPointerDown={
                beginDrag
                  ? (e) => {
                      if (e.button === 0 && !(e.target instanceof Element && e.target.closest("a, button"))) beginDrag(e, label);
                    }
                  : undefined
              }
            >
              {crumbs ? (
                <AppBreadcrumbs breadcrumbs={crumbs} usesDesktopChrome={macChrome} />
              ) : chrome ? (
                <PluginPanelHeaderCenter chrome={chrome} />
              ) : (
                <p className={cn("relative truncate text-sm font-normal transition-colors", isBounded && !pane.isFocused && dimsInactive && CONTEXT_INACTIVE_TEXT_CLASS)}>
                  New thread
                </p>
              )}
            </div>
          }
          actions={
            <>
              {entry?.panel && <PluginPanelHeaderActions panel={entry.panel} subPath={content.kind === "plugin-panel" ? content.subPath : ""} />}
              <PaneMaximizeButton />
              {onClose && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Close pane"
                  onClick={onClose}
                  className={cn(HEADER_PANE_ACTION_ICON_BUTTON_CLASS, CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS)}
                >
                  <Icon name={content.kind === "new-thread" ? "CloseThreadPane" : "ClosePluginPane"} />
                </Button>
              )}
              {pane.reservesWindowPanelToggle && pinsCorner && <span aria-hidden className={HEADER_ICON_BUTTON_CLASS} />}
            </>
          }
        />
      )}
      <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col p-4 md:p-5", isBounded && content.kind === "plugin-panel" && "isolate")}>
        {content.kind === "new-thread" ? (
          <RootComposeView />
        ) : (
          <PluginPanelView pluginId={content.pluginId} panelPath={content.panelPath} subPath={content.subPath} />
        )}
      </div>
    </div>
  );

  return content.kind === "plugin-panel" ? (
    <PluginRightHost flushPageInsets={!isBounded} pluginId={content.pluginId} panelPath={content.panelPath} subPath={content.subPath}>
      {markup}
    </PluginRightHost>
  ) : (
    markup
  );
}

function StaleThreadWatcher({ threadId, onStale }: { threadId: string; onStale: () => void }) {
  const { data: thread, isSuccess, isError, error } = useThread(threadId);
  const archiving = useIsMutating({ predicate: (m) => m.options.meta?.lifecycleOperation === "archive_thread" });
  const stale =
    (isError && error instanceof RoomHttpError && error.status === 404) ||
    (isSuccess && thread !== undefined && (thread.deletedAt !== null || (thread.archivedAt !== null && archiving === 0)));

  const onStaleRef = useRef(onStale);
  useEffect(() => {
    onStaleRef.current = onStale;
  }, [onStale]);
  useEffect(() => {
    if (stale) onStaleRef.current();
  }, [stale]);
  return null;
}
