import { cn } from "@cloudroom/shared-ui/lib/utils";
import { disableGlobalCursorStyles } from "@cloudroom/shared-ui/lib/resizable-panels";
import { PANE_FOCUS_APP_COMMAND_IDS } from "@cloudroom/domain";

disableGlobalCursorStyles();
import { useAtom, useAtomValue, useStore } from "jotai";
import {
  Activity,
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SetStateAction,
} from "react";
import { useNavigate } from "react-router";
import { useRouteState } from "@/hooks/useRouteState";
import {
  getThreadRoutePath,
  type ThreadRoutePathArgs,
} from "@cloudroom/client-core";
import { useIsMutating } from "@tanstack/react-query";
import { RoomHttpError } from "@/lib/net/sdk";
import { useThread } from "@/hooks/queries/thread-queries";
import { isLiteWindow } from "@/hooks/useLiteMode";
import { useSplitWorkspaceActive } from "@/hooks/useSplitWorkspaceActive";
import {
  dimInactiveSplitsAtom,
  maximizedPaneIdAtom,
  splitLayoutAtom,
  warmDirectorThreadAtom,
} from "@/lib/split/state";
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
} from "@/lib/split/layout";
import {
  createSplitResizeFlexPair,
  createSplitResizeSnapSession,
} from "@/lib/split/resize";
import type {
  LayoutNode,
  PaneContent,
  PaneNode,
  SplitLayout,
  SplitPath,
  SplitSide,
} from "@/lib/split/layout";
import {
  beginSplitDrag,
  decidePaneDrop,
  SPLIT_PANE_DATA_ATTR,
} from "@/lib/split/drag";
import {
  useAppCommandContext,
  useAppCommandHandler,
  useIndexedAppCommandHandlers,
} from "@/components/commands/AppCommandProvider";
import {
  PaneContext,
  createPaneSecondaryPanelRegistry,
  useOptionalPaneContext,
  type PaneContextValue,
  type PaneSecondaryPanelRegistration,
  type PaneSecondaryPanelRegistry,
} from "./PaneContext";
import { ThreadDetailView } from "./ThreadDetailView";
import { RootComposeView } from "@/views/RootComposeView";
import { PluginPanelView } from "@/views/PluginPanelView";
import {
  AppPageHeader,
  HEADER_ICON_BUTTON_CLASS,
  HEADER_PANE_ACTION_ICON_BUTTON_CLASS,
} from "@/components/layout/AppPageHeader";
import { AppBreadcrumbs } from "@/components/layout/AppBreadcrumbs";
import { resourceRouteLabelAtom } from "@/components/layout/resourceRouteLabelAtom";
import { resolveAutomationBreadcrumbs } from "@/components/tools/tools-navigation";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import { usePluginNavPanelChrome } from "@/lib/plugins/nav-panels";
import { usePluginSlots } from "@/lib/plugins/slots";
import {
  PluginPanelHeaderActions,
  PluginPanelHeaderCenter,
} from "@/components/plugin/PluginPanelHeader";
import { getAdjacentPaneId } from "./splitPaneCommands";
import {
  applyThreadPaneActionToLayout,
  createSinglePaneLayout,
  focusedPaneRoute,
  paneContentRoute,
  reconcileLayoutForContent,
  threadPaneContent,
} from "./splitThreadNavigation";
import { ThreadDetailWorkerPoolProvider } from "./ThreadDetailWorkerPoolProvider";
import {
  getRoomDesktopInfo,
  MACOS_WINDOW_NO_DRAG_CLASS,
  shouldUseMacosDesktopChrome,
} from "@/lib/room-desktop";
import { SplitWorkspaceSecondaryPanelHost } from "./SplitWorkspaceSecondaryPanelHost";
import { SecondaryPanelHostLayoutContext } from "@/components/right-panel/shell/panel-tokens";
import {
  CONTEXT_INACTIVE_TEXT_CLASS,
  CONTEXT_SELECTION_SURFACE_CLASS,
} from "@/components/ui/context-selection";
import { PaneMaximizeButton } from "./PaneMaximizeButton";
import { wsManager } from "@/lib/net/socket";
import { setPerfUiState, useSlowRenderSpan } from "@/lib/perf";

const LazyPluginPanelRightPanelHost = lazy(() =>
  import("@/components/plugin/PluginPanelRightPanelHost").then(
    ({ PluginPanelRightPanelHost }) => ({ default: PluginPanelRightPanelHost }),
  ),
);

function PluginPagePanelHost({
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
    // The key gives each plugin page a fresh panel host.
    <Suspense key={`${props.pluginId}/${props.panelPath}`} fallback={null}>
      <LazyPluginPanelRightPanelHost {...props}>
        {children}
      </LazyPluginPanelRightPanelHost>
    </Suspense>
  );
}

const PANE_DRAG_ENGAGE_DISTANCE_PX = 7;

type BeginPaneDrag = (
  paneId: string,
  event: ReactPointerEvent,
  label: string,
) => void;

const EMPTY_PATH: SplitPath = [];

type NavigateInPane = (paneId: string, thread: ThreadRoutePathArgs) => void;

interface SplitThreadAreaProps {
  routeContent?: PaneContent;
}

interface PreservedScrollPosition {
  left: number;
  top: number;
}

function usePreservedSplitScrollPositions(maximizedPaneId: string | null) {
  const workspaceRef = useRef<HTMLDivElement>(null);
  const positionsRef = useRef(new Map<HTMLElement, PreservedScrollPosition>());
  const previousMaximizedPaneIdRef = useRef(maximizedPaneId);

  const captureVisibleScrollPositions = useCallback(() => {
    const workspace = workspaceRef.current;
    if (workspace === null) {
      return;
    }
    for (const pane of workspace.querySelectorAll<HTMLElement>(
      `[${SPLIT_PANE_DATA_ATTR}]:not([aria-hidden="true"])`,
    )) {
      for (const element of pane.querySelectorAll<HTMLElement>("*")) {
        if (element.scrollLeft === 0 && element.scrollTop === 0) {
          positionsRef.current.delete(element);
          continue;
        }
        positionsRef.current.set(element, {
          left: element.scrollLeft,
          top: element.scrollTop,
        });
      }
    }
  }, []);

  useLayoutEffect(() => {
    if (previousMaximizedPaneIdRef.current === maximizedPaneId) {
      return;
    }
    previousMaximizedPaneIdRef.current = maximizedPaneId;

    const restore = (): boolean => {
      const workspace = workspaceRef.current;
      let corrected = false;
      for (const [element, position] of positionsRef.current) {
        if (workspace === null || !workspace.contains(element)) {
          positionsRef.current.delete(element);
          continue;
        }
        if (
          element.scrollLeft === position.left &&
          element.scrollTop === position.top
        ) {
          continue;
        }
        element.scrollLeft = position.left;
        element.scrollTop = position.top;
        corrected = true;
      }
      return corrected;
    };

    restore();
    let frame: number | null = null;
    let framesRemaining = 5;
    const restoreUntilSettled = () => {
      const corrected = restore();
      framesRemaining -= 1;
      frame =
        corrected && framesRemaining > 0
          ? window.requestAnimationFrame(restoreUntilSettled)
          : null;
    };
    frame = window.requestAnimationFrame(restoreUntilSettled);
    return () => {
      if (frame !== null) {
        window.cancelAnimationFrame(frame);
      }
    };
  }, [maximizedPaneId]);

  return { captureVisibleScrollPositions, workspaceRef };
}

const SINGLE_PANE_KEEP_ALIVE_LIMIT = 2;
const SINGLE_PANE_NEW_THREAD_CONTENT: PaneContent = { kind: "new-thread" };
const NEW_THREAD_PREWARM_DELAY_MS = 2_500;

interface KeptSinglePaneThread {
  projectId: string;
  threadId: string;
  content: Extract<PaneContent, { kind: "thread" }>;
  lastUsedSeq: number;
}

interface KeptThreadPoolState {
  seq: number;
  entries: readonly KeptSinglePaneThread[];
}

function makeKeptEntry(
  thread: { projectId: string; threadId: string },
  lastUsedSeq: number,
): KeptSinglePaneThread {
  return {
    projectId: thread.projectId,
    threadId: thread.threadId,
    content: {
      kind: "thread",
      projectId: thread.projectId,
      threadId: thread.threadId,
    },
    lastUsedSeq,
  };
}

function trimKeptSinglePaneThreads(
  list: readonly KeptSinglePaneThread[],
  activeThreadId: string | null,
  pinnedId: string | null,
): readonly KeptSinglePaneThread[] {
  let result = list;
  for (;;) {
    let lruCount = 0;
    let evictIndex = -1;
    for (let i = 0; i < result.length; i += 1) {
      const entry = result[i]!;
      if (entry.threadId === pinnedId) continue;
      lruCount += 1;
      if (
        entry.threadId !== activeThreadId &&
        (evictIndex === -1 ||
          entry.lastUsedSeq < result[evictIndex]!.lastUsedSeq)
      ) {
        evictIndex = i;
      }
    }
    if (lruCount <= SINGLE_PANE_KEEP_ALIVE_LIMIT || evictIndex === -1) {
      return result;
    }
    result = result.filter((_, i) => i !== evictIndex);
  }
}

function updateKeptSinglePaneThreads(
  current: readonly KeptSinglePaneThread[],
  activeThread: { projectId: string; threadId: string } | null,
  clearAll: boolean,
  nextSeq: number,
  pinnedThread: { projectId: string; threadId: string } | null = null,
): readonly KeptSinglePaneThread[] {
  if (clearAll) return current.length === 0 ? current : [];
  const pinnedId = pinnedThread?.threadId ?? null;
  let next: readonly KeptSinglePaneThread[] = current.filter(
    (e) =>
      e.lastUsedSeq !== 0 ||
      e.threadId === pinnedId ||
      e.threadId === activeThread?.threadId,
  );
  if (next.length === current.length) next = current;
  if (pinnedThread) {
    const pinIndex = next.findIndex((e) => e.threadId === pinnedId);
    if (pinIndex === -1) {
      next = [...next, makeKeptEntry(pinnedThread, 0)];
    } else if (
      next[pinIndex]!.lastUsedSeq !== 0 ||
      next[pinIndex]!.projectId !== pinnedThread.projectId
    ) {
      const updated = [...next];
      updated[pinIndex] = makeKeptEntry(pinnedThread, 0);
      next = updated;
    }
  }
  if (activeThread === null) return next;
  const existingIndex = next.findIndex((e) => e.threadId === activeThread.threadId);
  if (existingIndex !== -1) {
    const existing = next[existingIndex]!;
    const isPinned = existing.threadId === pinnedId;
    if (
      existing.projectId === activeThread.projectId &&
      (isPinned || next.every((e) => e.lastUsedSeq <= existing.lastUsedSeq))
    ) {
      return next;
    }
    const updated = [...next];
    updated[existingIndex] =
      existing.projectId === activeThread.projectId
        ? { ...existing, lastUsedSeq: isPinned ? 0 : nextSeq }
        : makeKeptEntry(activeThread, isPinned ? 0 : nextSeq);
    return updated;
  }
  const inserted = makeKeptEntry(
    activeThread,
    activeThread.threadId === pinnedId ? 0 : nextSeq,
  );
  return [...next, inserted];
}

export function SplitThreadArea(props: SplitThreadAreaProps = {}) {
  useSlowRenderSpan("split_area");
  return (
    <ThreadDetailWorkerPoolProvider>
      <SplitThreadAreaContent {...props} />
    </ThreadDetailWorkerPoolProvider>
  );
}

function SplitThreadAreaContent({ routeContent }: SplitThreadAreaProps) {
  const { projectId, threadId } = useRouteState();
  const splitWorkspaceActive = useSplitWorkspaceActive();
  const navigate = useNavigate();
  const store = useStore();
  const [storedLayout, setLayout] = useAtom(splitLayoutAtom);
  const dimsInactiveSplits = useAtomValue(dimInactiveSplitsAtom);
  const [warmDirectorThread, setWarmDirectorThread] = useAtom(
    warmDirectorThreadAtom,
  );
  const [maximizedPaneId, setMaximizedPaneIdAtom] =
    useAtom(maximizedPaneIdAtom);
  const secondaryPanelRegistry = useMemo(
    () => createPaneSecondaryPanelRegistry(),
    [],
  );

  const routeThread = useMemo<ThreadRoutePathArgs | null>(
    () => (projectId && threadId ? { projectId, threadId } : null),
    [projectId, threadId],
  );
  const currentContent = useMemo<PaneContent | null>(
    () => routeContent ?? (routeThread ? threadPaneContent(routeThread) : null),
    [routeContent, routeThread],
  );

  const [reconciledContent, setReconciledContent] =
    useState<PaneContent | null>(null);
  useEffect(() => {
    if (currentContent === null) {
      return;
    }
    setReconciledContent(currentContent);
    setLayout((previous) =>
      reconcileLayoutForContent(previous, currentContent),
    );
  }, [currentContent, setLayout]);

  // The effect above runs after paint. Until it does, render the layout it
  // will store, so a route change never flashes the previous pane's chat.
  // Once reconciled, trust the stored layout: layout ops update it before
  // their route transition lands.
  const layout = useMemo<SplitLayout | null>(() => {
    if (currentContent === null) return storedLayout;
    if (storedLayout === null) {
      return currentContent.kind === "thread" && routeThread
        ? createSinglePaneLayout(routeThread)
        : reconcileLayoutForContent(null, currentContent);
    }
    return currentContent === reconciledContent
      ? storedLayout
      : reconcileLayoutForContent(storedLayout, currentContent);
  }, [currentContent, reconciledContent, routeThread, storedLayout]);
  const panes = layout === null ? [] : listPanes(layout.root);
  const isSinglePane =
    splitWorkspaceActive &&
    layout !== null &&
    currentContent !== null &&
    panes.length === 1;
  const isSinglePaneNewThread =
    isSinglePane && panes[0]?.content.kind === "new-thread";
  const [warmNewThread, setWarmNewThread] = useState(isSinglePaneNewThread);
  if (isSinglePaneNewThread && !warmNewThread) {
    setWarmNewThread(true);
  } else if (!isSinglePane && warmNewThread) {
    setWarmNewThread(false);
  }
  useEffect(() => {
    if (!isSinglePane || warmNewThread) return;
    let idleId: number | null = null;
    const timerId = window.setTimeout(() => {
      if (isLiteWindow()) return;
      if (typeof window.requestIdleCallback === "function") {
        idleId = window.requestIdleCallback(() => setWarmNewThread(true));
      } else {
        setWarmNewThread(true);
      }
    }, NEW_THREAD_PREWARM_DELAY_MS);
    return () => {
      window.clearTimeout(timerId);
      if (idleId !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
    };
  }, [isSinglePane, warmNewThread]);
  const singlePaneActiveThread =
    isSinglePane && panes[0]?.content.kind === "thread"
      ? panes[0].content
      : null;
  const clearKeptPool = !splitWorkspaceActive || panes.length > 1;
  const [keptPool, setKeptPool] = useState<KeptThreadPoolState>(() => ({
    seq: singlePaneActiveThread ? 1 : 0,
    entries: singlePaneActiveThread
      ? [makeKeptEntry(singlePaneActiveThread, 1)]
      : [],
  }));
  const nextKeptEntries = updateKeptSinglePaneThreads(
    keptPool.entries,
    singlePaneActiveThread,
    clearKeptPool,
    keptPool.seq + 1,
    clearKeptPool ? null : warmDirectorThread,
  );
  if (nextKeptEntries !== keptPool.entries) {
    setKeptPool({ seq: keptPool.seq + 1, entries: nextKeptEntries });
  }
  // Evict overflow LRU threads after paint so cold switches never unmount ~1,000 DOM nodes during the click.
  const pinnedKeptThreadId = clearKeptPool
    ? null
    : (warmDirectorThread?.threadId ?? null);
  const activeKeptThreadId = singlePaneActiveThread?.threadId ?? null;
  const hasOverflowKeptEntries =
    nextKeptEntries.filter((e) => e.threadId !== pinnedKeptThreadId).length >
    SINGLE_PANE_KEEP_ALIVE_LIMIT;
  useEffect(() => {
    if (!hasOverflowKeptEntries) return;
    const evict = () => {
      setKeptPool((current) => {
        const trimmed = trimKeptSinglePaneThreads(
          current.entries,
          activeKeptThreadId,
          pinnedKeptThreadId,
        );
        return trimmed === current.entries
          ? current
          : { ...current, entries: trimmed };
      });
    };
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(evict, { timeout: 250 });
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(evict, 0);
    return () => window.clearTimeout(id);
  }, [activeKeptThreadId, hasOverflowKeptEntries, pinnedKeptThreadId]);
  useEffect(() => {
    setPerfUiState({ panes: panes.length, kept: nextKeptEntries.length });
  }, [panes.length, nextKeptEntries.length]);
  const evictKeptThread = useCallback(
    (staleThreadId: string) => {
      setWarmDirectorThread((current) =>
        current?.threadId === staleThreadId ? null : current,
      );
      setKeptPool((current) => {
        const filtered = current.entries.filter(
          (entry) => entry.threadId !== staleThreadId,
        );
        return filtered.length === current.entries.length
          ? current
          : { ...current, entries: filtered };
      });
    },
    [setWarmDirectorThread],
  );
  const isSplitActive = splitWorkspaceActive && panes.length > 1;
  const maximizedPane =
    layout !== null && maximizedPaneId !== null
      ? findPane(layout.root, maximizedPaneId)
      : null;
  const effectiveMaximizedPaneId =
    layout !== null &&
    countPanes(layout.root) > 1 &&
    maximizedPaneId !== null &&
    maximizedPane !== null
      ? maximizedPaneId
      : null;
  const {
    captureVisibleScrollPositions,
    workspaceRef: preservedScrollWorkspaceRef,
  } = usePreservedSplitScrollPositions(effectiveMaximizedPaneId);
  const setMaximizedPaneId = useCallback(
    (next: SetStateAction<string | null>) => {
      captureVisibleScrollPositions();
      setMaximizedPaneIdAtom(next);
    },
    [captureVisibleScrollPositions, setMaximizedPaneIdAtom],
  );

  useEffect(
    () =>
      wsManager.onThreadPaneAction((signal) => {
        const current = store.get(splitLayoutAtom);
        if (current === null) {
          return;
        }
        const previousMaximizedPaneId = store.get(maximizedPaneIdAtom);
        const next = applyThreadPaneActionToLayout(
          current,
          previousMaximizedPaneId,
          { projectId: signal.projectId, threadId: signal.threadId },
          signal.action,
        );
        if (next.layout !== current) {
          store.set(splitLayoutAtom, next.layout);
          const route = focusedPaneRoute(next.layout);
          if (route !== null) {
            navigate(route, { replace: true });
          }
        }
        if (next.maximizedPaneId !== previousMaximizedPaneId) {
          setMaximizedPaneId(next.maximizedPaneId);
        }
        if (next.dimInactiveSplits !== null) {
          store.set(dimInactiveSplitsAtom, next.dimInactiveSplits);
        }
      }),
    [navigate, setMaximizedPaneId, store],
  );

  useEffect(() => {
    if (maximizedPaneId === null) return;
    if (
      layout === null ||
      countPanes(layout.root) < 2 ||
      maximizedPane === null
    ) {
      setMaximizedPaneId(null);
      return;
    }
    if (layout.focusedPaneId !== maximizedPaneId) {
      setMaximizedPaneId(layout.focusedPaneId);
    }
  }, [layout, maximizedPane, maximizedPaneId, setMaximizedPaneId]);

  const navigateInPane = useCallback<NavigateInPane>(
    (paneId, thread) => {
      setLayout((previous) =>
        previous === null
          ? previous
          : replacePaneContent(previous, paneId, threadPaneContent(thread)),
      );
      navigate(getThreadRoutePath(thread));
    },
    [navigate, setLayout],
  );

  const focusPane = useCallback(
    (paneId: string) => {
      if (layout === null || layout.focusedPaneId === paneId) {
        return;
      }
      const pane = findPane(layout.root, paneId);
      setLayout(setFocus(layout, paneId));
      if (maximizedPaneId !== null) {
        setMaximizedPaneId(paneId);
      }
      if (pane !== null) {
        navigate(paneContentRoute(pane.content), { replace: true });
      }
    },
    [layout, maximizedPaneId, navigate, setLayout, setMaximizedPaneId],
  );

  const closePane = useCallback(
    (paneId: string) => {
      if (layout === null) {
        return;
      }
      const next = removePane(layout, paneId);
      if (next === layout) {
        return;
      }
      setLayout(next);
      if (maximizedPaneId === paneId) {
        setMaximizedPaneId(null);
      }
      if (next.focusedPaneId !== layout.focusedPaneId) {
        const route = focusedPaneRoute(next);
        if (route !== null) {
          navigate(route, { replace: true });
        }
      }
    },
    [layout, maximizedPaneId, navigate, setLayout, setMaximizedPaneId],
  );

  const toggleMaximizePane = useCallback(
    (paneId: string) => {
      const current = store.get(splitLayoutAtom);
      const pane = current === null ? null : findPane(current.root, paneId);
      if (current === null || countPanes(current.root) < 2 || pane === null) {
        return;
      }
      if (current.focusedPaneId !== paneId) {
        const next = setFocus(current, paneId);
        store.set(splitLayoutAtom, next);
        const route = focusedPaneRoute(next);
        if (route !== null) navigate(route, { replace: true });
      }
      setMaximizedPaneId((previous) => (previous === paneId ? null : paneId));
    },
    [navigate, setMaximizedPaneId, store],
  );

  const movePaneToSide = useCallback(
    (paneId: string, side: SplitSide) => {
      const current = store.get(splitLayoutAtom);
      if (current === null || countPanes(current.root) < 2) return;

      const rects = computePaneRects(current.root);
      const candidates = listPanes(current.root).filter(
        (pane) => pane.paneId !== paneId,
      );
      const edgePosition = (candidateId: string) => {
        const rect = rects.get(candidateId);
        if (rect === undefined) return 0;
        switch (side) {
          case "left":
            return rect.x;
          case "right":
            return -(rect.x + rect.w);
          case "top":
            return rect.y;
          case "bottom":
            return -(rect.y + rect.h);
        }
      };
      const target = candidates.sort(
        (first, second) =>
          edgePosition(first.paneId) - edgePosition(second.paneId),
      )[0];
      if (target === undefined) return;

      const next = movePane(current, paneId, target.paneId, side);
      if (next === current) return;
      store.set(splitLayoutAtom, next);
      const route = focusedPaneRoute(next);
      if (route !== null) navigate(route, { replace: true });
    },
    [navigate, store],
  );

  const resize = useCallback(
    (splitPath: SplitPath, childIndex: number, fraction: number) => {
      setLayout((previous) =>
        previous === null
          ? previous
          : resizeSplit(previous, splitPath, childIndex, fraction),
      );
    },
    [setLayout],
  );

  const pruneStalePane = useCallback(
    (paneId: string) => {
      const current = store.get(splitLayoutAtom);
      if (current === null) {
        return;
      }
      const next = removePane(current, paneId);
      if (next === current) {
        return;
      }
      store.set(splitLayoutAtom, next);
      if (maximizedPaneId === paneId) {
        setMaximizedPaneId(null);
      }
      if (next.focusedPaneId !== current.focusedPaneId) {
        const route = focusedPaneRoute(next);
        if (route !== null) {
          navigate(route, { replace: true });
        }
      }
    },
    [maximizedPaneId, navigate, setMaximizedPaneId, store],
  );

  const beginPaneDrag = useCallback<BeginPaneDrag>(
    (paneId, event, label) => {
      const startLayout = store.get(splitLayoutAtom);
      if (startLayout === null || countPanes(startLayout.root) < 2) {
        return;
      }
      const restoreMaximizeAfterDrag =
        store.get(maximizedPaneIdAtom) === paneId;
      const sourceEl =
        event.currentTarget instanceof Element
          ? event.currentTarget.closest<HTMLElement>(
              `[${SPLIT_PANE_DATA_ATTR}]`,
            )
          : null;
      const startX = event.clientX;
      const startY = event.clientY;
      beginSplitDrag({
        ghostLabel: label,
        sourceEl,
        shouldEngage: (x, y) =>
          Math.hypot(x - startX, y - startY) > PANE_DRAG_ENGAGE_DISTANCE_PX,
        onEngage: restoreMaximizeAfterDrag
          ? () => setMaximizedPaneId(null)
          : undefined,
        onEnd: restoreMaximizeAfterDrag
          ? () => {
              const current = store.get(splitLayoutAtom);
              if (
                current !== null &&
                findPane(current.root, current.focusedPaneId) !== null
              ) {
                setMaximizedPaneId(current.focusedPaneId);
              }
            }
          : undefined,
        decide: (targetPaneId, zone) =>
          decidePaneDrop({ zone, isSelf: targetPaneId === paneId }),
        onDrop: (target) => {
          const current = store.get(splitLayoutAtom);
          if (current === null) {
            return;
          }
          const next =
            target.zone === "center"
              ? swapPanes(current, paneId, target.paneId)
              : movePane(current, paneId, target.paneId, target.zone);
          if (next === current) {
            return;
          }
          store.set(splitLayoutAtom, next);
          const route = focusedPaneRoute(next);
          if (route !== null) {
            navigate(route, { replace: true });
          }
        },
      });
    },
    [navigate, setMaximizedPaneId, store],
  );

  if (!splitWorkspaceActive || layout === null || currentContent === null) {
    return currentContent ? (
      <StandalonePaneContent
        content={currentContent}
        paneId={layout?.focusedPaneId}
      />
    ) : null;
  }

  const commandHandlers = (
    <SplitPaneCommandHandlers
      closePane={closePane}
      focusPane={focusPane}
      isSplitActive={isSplitActive}
      layout={layout}
      maximizedPaneId={effectiveMaximizedPaneId}
      panes={panes}
      toggleMaximizePane={toggleMaximizePane}
    />
  );

  const firstPane = panes[0];
  if (panes.length === 1 && firstPane !== undefined) {
    const activeThreadId =
      firstPane.content.kind === "thread" ? firstPane.content.threadId : null;
    const isNewThreadActive = firstPane.content.kind === "new-thread";
    return (
      <>
        {commandHandlers}
        {firstPane.content.kind === "plugin-panel" ? (
          <WorkspacePaneContent
            content={firstPane.content}
            paneId={firstPane.paneId}
            isFocused
            isHidden={false}
            isSplitPane={false}
            secondaryPanelRegistry={null}
            reservesWindowPanelToggle={false}
            onRequestClose={null}
            isMaximized={false}
            onToggleMaximize={null}
            isBoundedPane={false}
            isTopRow
            ownsWindowTopLeft
            onNavigateInPane={navigateInPane}
          />
        ) : null}
        {warmNewThread || isNewThreadActive ? (
          <Activity mode={isNewThreadActive ? "visible" : "hidden"}>
            <WorkspacePaneContent
              content={SINGLE_PANE_NEW_THREAD_CONTENT}
              paneId={firstPane.paneId}
              isFocused={isNewThreadActive}
              isHidden={!isNewThreadActive}
              isSplitPane={false}
              secondaryPanelRegistry={null}
              reservesWindowPanelToggle={false}
              onRequestClose={null}
              isMaximized={false}
              onToggleMaximize={null}
              isBoundedPane={false}
              isTopRow={isNewThreadActive}
              ownsWindowTopLeft={isNewThreadActive}
              onNavigateInPane={navigateInPane}
            />
          </Activity>
        ) : null}
        {nextKeptEntries.map((entry) => {
          const isActive = entry.threadId === activeThreadId;
          return (
            <Fragment key={entry.threadId}>
              {isActive ? null : (
                <PaneStaleWatcher
                  threadId={entry.threadId}
                  onStale={() => evictKeptThread(entry.threadId)}
                />
              )}
              <Activity mode={isActive ? "visible" : "hidden"}>
                <WorkspacePaneContent
                  content={entry.content}
                  paneId={firstPane.paneId}
                  isFocused={isActive}
                  isHidden={!isActive}
                  isSplitPane={false}
                  secondaryPanelRegistry={null}
                  reservesWindowPanelToggle={false}
                  onRequestClose={null}
                  isMaximized={false}
                  onToggleMaximize={null}
                  isBoundedPane={false}
                  isTopRow={isActive}
                  ownsWindowTopLeft={isActive}
                  onNavigateInPane={navigateInPane}
                />
              </Activity>
            </Fragment>
          );
        })}
      </>
    );
  }

  return (
    <>
      {commandHandlers}
      <div
        ref={preservedScrollWorkspaceRef}
        className="relative -m-4 flex min-h-0 min-w-0 flex-1 overflow-hidden md:-m-5"
      >
        <SplitWorkspaceSecondaryPanelHost
          focusedPaneId={effectiveMaximizedPaneId ?? layout.focusedPaneId}
          isPaneMaximized={effectiveMaximizedPaneId !== null}
          registry={secondaryPanelRegistry}
        >
          <SplitTree
            node={layout.root}
            path={EMPTY_PATH}
            isTopRow
            isLeftEdge
            isRightEdge
            dimsInactiveSplits={dimsInactiveSplits}
            focusedPaneId={effectiveMaximizedPaneId ?? layout.focusedPaneId}
            maximizedPaneId={effectiveMaximizedPaneId}
            secondaryPanelRegistry={secondaryPanelRegistry}
            onFocusPane={focusPane}
            onClosePane={closePane}
            onToggleMaximizePane={toggleMaximizePane}
            onMovePaneToSide={movePaneToSide}
            onResize={resize}
            onNavigateInPane={navigateInPane}
            onBeginPaneDrag={beginPaneDrag}
            onPruneStalePane={pruneStalePane}
          />
        </SplitWorkspaceSecondaryPanelHost>
      </div>
    </>
  );
}

interface SplitPaneCommandHandlersProps {
  closePane: (paneId: string) => void;
  focusPane: (paneId: string) => void;
  isSplitActive: boolean;
  layout: SplitLayout;
  maximizedPaneId: string | null;
  panes: readonly PaneNode[];
  toggleMaximizePane: (paneId: string) => void;
}

function SplitPaneCommandHandlers({
  closePane,
  focusPane,
  isSplitActive,
  layout,
  maximizedPaneId,
  panes,
  toggleMaximizePane,
}: SplitPaneCommandHandlersProps) {
  useAppCommandContext("splitActive", isSplitActive);
  useAppCommandHandler("pane.focus.previous", () => {
    if (!isSplitActive) return false;
    const paneId = getAdjacentPaneId(panes, layout.focusedPaneId, -1);
    if (paneId !== null) focusPane(paneId);
    return true;
  });
  useAppCommandHandler("pane.focus.next", () => {
    if (!isSplitActive) return false;
    const paneId = getAdjacentPaneId(panes, layout.focusedPaneId, 1);
    if (paneId !== null) focusPane(paneId);
    return true;
  });
  useIndexedAppCommandHandlers(PANE_FOCUS_APP_COMMAND_IDS, (index) => {
    if (!isSplitActive) return false;
    const paneId = panes[index]?.paneId ?? null;
    if (paneId !== null) focusPane(paneId);
    return true;
  });
  useAppCommandHandler("pane.close", () => {
    if (!isSplitActive) return false;
    closePane(layout.focusedPaneId);
    return true;
  });
  useAppCommandHandler("pane.maximize.toggle", () => {
    if (!isSplitActive) return false;
    toggleMaximizePane(maximizedPaneId ?? layout.focusedPaneId);
    return true;
  });
  return null;
}

interface SplitTreeProps {
  node: LayoutNode;
  path: SplitPath;
  dimsInactiveSplits: boolean;
  isTopRow: boolean;
  isLeftEdge: boolean;
  isRightEdge: boolean;
  focusedPaneId: string;
  maximizedPaneId: string | null;
  secondaryPanelRegistry: PaneSecondaryPanelRegistry;
  onFocusPane: (paneId: string) => void;
  onClosePane: (paneId: string) => void;
  onToggleMaximizePane: (paneId: string) => void;
  onMovePaneToSide: (paneId: string, side: SplitSide) => void;
  onResize: (
    splitPath: SplitPath,
    childIndex: number,
    fraction: number,
  ) => void;
  onNavigateInPane: NavigateInPane;
  onBeginPaneDrag: BeginPaneDrag;
  onPruneStalePane: (paneId: string) => void;
}

function SplitTree(props: SplitTreeProps) {
  const { node, path, isTopRow, isLeftEdge, isRightEdge, focusedPaneId } =
    props;

  if (node.type === "pane") {
    const isFocused = node.paneId === focusedPaneId;
    const isMaximized = node.paneId === props.maximizedPaneId;
    const isHiddenByMaximize = props.maximizedPaneId !== null && !isMaximized;
    return (
      <div
        onPointerDown={() => props.onFocusPane(node.paneId)}
        aria-hidden={isHiddenByMaximize || undefined}
        style={isHiddenByMaximize ? { contentVisibility: "hidden" } : undefined}
        className={cn(
          "relative flex min-h-0 min-w-0 flex-1 overflow-hidden",
          isHiddenByMaximize && "invisible pointer-events-none",
          isMaximized && "absolute inset-0 z-30",
        )}
        data-split-pane-id={node.paneId}
        data-focused={isFocused ? "true" : "false"}
        data-maximized={isMaximized ? "true" : undefined}
      >
        {node.content.kind === "thread" ? (
          <PaneStaleWatcher
            threadId={node.content.threadId}
            onStale={() => props.onPruneStalePane(node.paneId)}
          />
        ) : null}
        <WorkspacePaneContent
          content={node.content}
          paneId={node.paneId}
          isFocused={isFocused}
          isHidden={isHiddenByMaximize}
          isSplitPane
          secondaryPanelRegistry={props.secondaryPanelRegistry}
          reservesWindowPanelToggle={isMaximized || (isTopRow && isRightEdge)}
          onRequestClose={() => props.onClosePane(node.paneId)}
          isMaximized={isMaximized}
          onToggleMaximize={() => props.onToggleMaximizePane(node.paneId)}
          onMoveToSide={(side) => props.onMovePaneToSide(node.paneId, side)}
          isBoundedPane
          isTopRow={isMaximized || isTopRow}
          ownsWindowTopLeft={
            props.maximizedPaneId !== null
              ? isMaximized
              : isTopRow && isLeftEdge
          }
          onNavigateInPane={props.onNavigateInPane}
          onBeginPaneDrag={props.onBeginPaneDrag}
        />
        <div
          aria-hidden
          data-pane-focus-scrim=""
          className={cn(
            "pointer-events-none absolute inset-0 z-20 transition-colors",
            isFocused || !props.dimsInactiveSplits
              ? "bg-transparent"
              : "bg-background/30",
          )}
        />
      </div>
    );
  }

  return (
    <div
      data-split-resize-grid-root=""
      className={cn(
        "flex min-h-0 min-w-0 flex-1",
        node.dir === "col" ? "flex-col" : "flex-row",
      )}
    >
      {node.children.map((child, index) => (
        <Fragment key={paneKey(child)}>
          {index > 0 ? (
            <SplitDivider
              boundaryIndex={index}
              childCount={node.children.length}
              dir={node.dir}
              hidden={props.maximizedPaneId !== null}
              onResize={(fraction) => props.onResize(path, index - 1, fraction)}
            />
          ) : null}
          <div
            className="flex min-h-0 min-w-0"
            style={{ flex: `${node.sizes[index] ?? 1} 1 0` }}
          >
            <SplitTree
              {...props}
              node={child}
              path={[...path, index]}
              isTopRow={isTopRow && (node.dir === "row" || index === 0)}
              isLeftEdge={isLeftEdge && (node.dir === "col" || index === 0)}
              isRightEdge={
                isRightEdge &&
                (node.dir === "col" || index === node.children.length - 1)
              }
            />
          </div>
        </Fragment>
      ))}
    </div>
  );
}

interface WorkspacePaneContentProps {
  content: PaneContent;
  paneId: string;
  isFocused: boolean;
  isHidden?: boolean;
  isSplitPane: boolean;
  secondaryPanelRegistry: PaneSecondaryPanelRegistry | null;
  reservesWindowPanelToggle: boolean;
  onRequestClose: (() => void) | null;
  isMaximized: boolean;
  onToggleMaximize: (() => void) | null;
  onMoveToSide?: (side: SplitSide) => void;
  isBoundedPane: boolean;
  isTopRow: boolean;
  ownsWindowTopLeft: boolean;
  onNavigateInPane: NavigateInPane;
  onBeginPaneDrag?: BeginPaneDrag;
}

function WorkspacePaneContent({
  content,
  paneId,
  isFocused,
  isHidden = false,
  isSplitPane,
  secondaryPanelRegistry,
  reservesWindowPanelToggle,
  onRequestClose,
  isMaximized,
  onToggleMaximize,
  onMoveToSide,
  isBoundedPane,
  isTopRow,
  ownsWindowTopLeft,
  onNavigateInPane,
  onBeginPaneDrag,
}: WorkspacePaneContentProps) {
  const navigateInPane = useCallback(
    (thread: ThreadRoutePathArgs) => onNavigateInPane(paneId, thread),
    [onNavigateInPane, paneId],
  );
  const beginPaneDrag = useMemo(
    () =>
      onBeginPaneDrag
        ? (event: ReactPointerEvent, label: string) =>
            onBeginPaneDrag(paneId, event, label)
        : undefined,
    [onBeginPaneDrag, paneId],
  );
  const secondaryPanelHost = useMemo<PaneSecondaryPanelRegistration | null>(
    () =>
      secondaryPanelRegistry === null
        ? null
        : {
            publish: (model) => secondaryPanelRegistry.publish(paneId, model),
            clear: () => secondaryPanelRegistry.clear(paneId),
          },
    [paneId, secondaryPanelRegistry],
  );
  const value = useMemo<PaneContextValue>(
    () => ({
      paneId,
      isFocused,
      isHidden,
      isSplitPane,
      secondaryPanelHost,
      reservesWindowPanelToggle,
      onRequestClose,
      isMaximized,
      onToggleMaximize,
      onMoveToSide,
      isBoundedPane,
      isTopRow,
      ownsWindowTopLeft,
      navigateInPane,
      beginPaneDrag,
    }),
    [
      beginPaneDrag,
      isBoundedPane,
      isFocused,
      isHidden,
      isSplitPane,
      isTopRow,
      ownsWindowTopLeft,
      navigateInPane,
      onRequestClose,
      isMaximized,
      onToggleMaximize,
      onMoveToSide,
      paneId,
      reservesWindowPanelToggle,
      secondaryPanelHost,
    ],
  );

  if (content.kind !== "thread") {
    return (
      <PaneContext.Provider value={value}>
        <NonThreadPaneContent
          content={content}
          onRequestClose={onRequestClose}
          beginPaneDrag={beginPaneDrag}
          isBoundedPane={isBoundedPane}
          isTopRow={isTopRow}
          ownsWindowTopLeft={ownsWindowTopLeft}
        />
      </PaneContext.Provider>
    );
  }

  return (
    <PaneContext.Provider value={value}>
      <ThreadDetailView
        surface="pane"
        projectId={content.projectId}
        threadId={content.threadId}
      />
    </PaneContext.Provider>
  );
}

/** A project action's page (`experimental_projectAction`) is not a nav panel, so its header comes from the action. */
function useProjectActionChrome(content: PaneContent) {
  const { projectActions } = usePluginSlots();
  const action =
    content.kind === "plugin-panel"
      ? projectActions.find(
          (candidate) =>
            candidate.pluginId === content.pluginId &&
            candidate.id === content.panelPath,
        )
      : undefined;
  return action
    ? { pluginId: action.pluginId, icon: action.icon, title: action.title }
    : undefined;
}

function StandalonePaneContent({
  content,
  paneId,
}: {
  content: PaneContent;
  paneId?: string;
}) {
  const navPanelChrome = usePluginNavPanelChrome();
  const projectActionChrome = useProjectActionChrome(content);
  if (content.kind === "thread") {
    return <ThreadDetailView surface="page" />;
  }
  if (content.kind === "new-thread") {
    return <RootComposeView />;
  }
  const panelEntry = navPanelChrome.find(
    (candidate) =>
      candidate.chrome.pluginId === content.pluginId &&
      candidate.chrome.path === content.panelPath,
  );
  const panel = panelEntry?.panel ?? undefined;
  const panelChrome = panelEntry?.chrome ?? projectActionChrome;
  const body = (
    <PluginPanelView
      pluginId={content.pluginId}
      panelPath={content.panelPath}
      subPath={content.subPath}
    />
  );
  return (
    <PluginPagePanelHost
      flushPageInsets
      pluginId={content.pluginId}
      panelPath={content.panelPath}
      paneId={paneId}
      subPath={content.subPath}
    >
      {panelChrome ? (
        <div className="flex h-full min-h-0 flex-col">
          <AppPageHeader
            className="border-b-0"
            center={<PluginPanelHeaderCenter chrome={panelChrome} />}
            actions={
              panel ? (
                <PluginPanelHeaderActions
                  panel={panel}
                  paneId={paneId}
                  subPath={content.subPath}
                />
              ) : undefined
            }
          />
          <div className="flex min-h-0 flex-1 flex-col p-4 md:p-5">{body}</div>
        </div>
      ) : (
        body
      )}
    </PluginPagePanelHost>
  );
}

function NonThreadPaneContent({
  content,
  onRequestClose,
  beginPaneDrag,
  isBoundedPane,
  isTopRow,
  ownsWindowTopLeft,
}: {
  content: Exclude<PaneContent, { kind: "thread" }>;
  onRequestClose: (() => void) | null;
  beginPaneDrag?: (event: ReactPointerEvent, label: string) => void;
  isBoundedPane: boolean;
  isTopRow: boolean;
  ownsWindowTopLeft: boolean;
}) {
  const navPanelChrome = usePluginNavPanelChrome();
  const projectActionChrome = useProjectActionChrome(content);
  const resourceRouteLabel = useAtomValue(resourceRouteLabelAtom);
  const dimsInactiveSplits = useAtomValue(dimInactiveSplitsAtom);
  const { reservesWindowPanelToggle, isFocused } = useOptionalPaneContext() ?? {
    reservesWindowPanelToggle: false,
    isFocused: true,
  };
  const hostLayout = useContext(SecondaryPanelHostLayoutContext);
  const showsWindowPanelToggle = hostLayout?.pinsCornerToggle === true;
  const [desktopInfo] = useState(getRoomDesktopInfo);
  const usesDesktopChrome = shouldUseMacosDesktopChrome(desktopInfo);
  const panelEntry =
    content.kind === "plugin-panel"
      ? navPanelChrome.find(
          (candidate) =>
            candidate.chrome.pluginId === content.pluginId &&
            candidate.chrome.path === content.panelPath,
        )
      : undefined;
  const panel = panelEntry?.panel ?? undefined;
  const panelChrome = panelEntry?.chrome ?? projectActionChrome;
  const automationBreadcrumbs =
    content.kind === "plugin-panel"
      ? resolveAutomationBreadcrumbs(
          paneContentRoute(content),
          isFocused ? resourceRouteLabel : null,
        )
      : null;
  const label = panelChrome?.title ?? "New thread";
  const handlePointerDown = (event: ReactPointerEvent) => {
    if (
      event.target instanceof Element &&
      event.target.closest("a, button") !== null
    ) {
      return;
    }
    if (event.button === 0) beginPaneDrag?.(event, label);
  };
  const actions = (
    <>
      {panel ? (
        <PluginPanelHeaderActions
          panel={panel}
          subPath={content.kind === "plugin-panel" ? content.subPath : ""}
        />
      ) : null}
      <PaneMaximizeButton />
      {onRequestClose ? (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn(
            HEADER_PANE_ACTION_ICON_BUTTON_CLASS,
            CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS,
          )}
          aria-label="Close pane"
          onClick={onRequestClose}
        >
          <Icon
            name={
              content.kind === "new-thread"
                ? "CloseThreadPane"
                : "ClosePluginPane"
            }
          />
        </Button>
      ) : null}
      {reservesWindowPanelToggle && showsWindowPanelToggle ? (
        <span aria-hidden className={HEADER_ICON_BUTTON_CLASS} />
      ) : null}
    </>
  );

  const contentMarkup = (
    <div
      className={cn(
        "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
        !isBoundedPane && content.kind === "new-thread" && "-m-4 md:-m-5",
      )}
    >
      {isBoundedPane || panel || projectActionChrome ? (
        <AppPageHeader
          isWindowDragRegion={isTopRow}
          ownsWindowTopLeft={ownsWindowTopLeft}
          className={cn(
            isBoundedPane && "z-[21]",
            content.kind === "plugin-panel" && "border-b-0",
          )}
          center={
            <div
              data-pane-header-focus-tab={
                isBoundedPane && isFocused ? "" : undefined
              }
              className={cn(
                "relative flex min-w-0 flex-1 items-center",
                isBoundedPane && "-my-1 -ml-2 rounded-md px-2 py-1",
                isBoundedPane && isFocused && CONTEXT_SELECTION_SURFACE_CLASS,
                beginPaneDrag &&
                  cn(
                    "cursor-grab touch-none select-none",
                    usesDesktopChrome && MACOS_WINDOW_NO_DRAG_CLASS,
                  ),
              )}
              onPointerDown={beginPaneDrag ? handlePointerDown : undefined}
            >
              {automationBreadcrumbs ? (
                <AppBreadcrumbs
                  breadcrumbs={automationBreadcrumbs}
                  usesDesktopChrome={usesDesktopChrome}
                />
              ) : panelChrome ? (
                <PluginPanelHeaderCenter chrome={panelChrome} />
              ) : (
                <p
                  className={cn(
                    "relative truncate text-sm font-normal transition-colors",
                    isBoundedPane &&
                      !isFocused &&
                      dimsInactiveSplits &&
                      CONTEXT_INACTIVE_TEXT_CLASS,
                  )}
                >
                  New thread
                </p>
              )}
            </div>
          }
          actions={actions}
        />
      ) : null}
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col p-4 md:p-5",
          isBoundedPane && content.kind === "plugin-panel" && "isolate",
        )}
      >
        {content.kind === "new-thread" ? (
          <RootComposeView />
        ) : (
          <PluginPanelView
            pluginId={content.pluginId}
            panelPath={content.panelPath}
            subPath={content.subPath}
          />
        )}
      </div>
    </div>
  );

  return content.kind === "plugin-panel" ? (
    <PluginPagePanelHost
      flushPageInsets={!isBoundedPane}
      pluginId={content.pluginId}
      panelPath={content.panelPath}
      subPath={content.subPath}
    >
      {contentMarkup}
    </PluginPagePanelHost>
  ) : (
    contentMarkup
  );
}

interface SplitDividerProps {
  boundaryIndex: number;
  childCount: number;
  dir: "row" | "col";
  hidden: boolean;
  onResize: (fraction: number) => void;
}

interface FrozenTimelineRow {
  containIntrinsicBlockSize: string;
  contentVisibility: string;
  element: HTMLElement;
  height: string;
}

function findVerticalScrollViewport(element: HTMLElement): HTMLElement | null {
  let candidate = element.parentElement;
  while (candidate !== null) {
    const overflowY = window.getComputedStyle(candidate).overflowY;
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      candidate.scrollHeight > candidate.clientHeight
    ) {
      return candidate;
    }
    candidate = candidate.parentElement;
  }
  return null;
}

function freezeOffscreenTimelineRows(
  previous: HTMLElement,
  next: HTMLElement,
): () => void {
  const rows = [
    ...previous.querySelectorAll<HTMLElement>("[data-timeline-row-id]"),
    ...next.querySelectorAll<HTMLElement>("[data-timeline-row-id]"),
  ];
  const frozenRows: FrozenTimelineRow[] = [];
  const viewportRects = new Map<HTMLElement, DOMRect>();

  for (const row of rows) {
    const viewport = findVerticalScrollViewport(row);
    if (viewport === null) continue;
    const rowRect = row.getBoundingClientRect();
    let viewportRect = viewportRects.get(viewport);
    if (viewportRect === undefined) {
      viewportRect = viewport.getBoundingClientRect();
      viewportRects.set(viewport, viewportRect);
    }
    const overscan = viewportRect.height;
    const isOffscreen =
      rowRect.bottom < viewportRect.top - overscan ||
      rowRect.top > viewportRect.bottom + overscan;
    if (!isOffscreen || rowRect.height <= 0) continue;
    frozenRows.push({
      containIntrinsicBlockSize: row.style.containIntrinsicBlockSize,
      contentVisibility: row.style.contentVisibility,
      element: row,
      height: `${rowRect.height}px`,
    });
  }

  for (const { element, height } of frozenRows) {
    element.style.containIntrinsicBlockSize = height;
    element.style.contentVisibility = "hidden";
  }

  return () => {
    for (const {
      containIntrinsicBlockSize,
      contentVisibility,
      element,
    } of frozenRows) {
      element.style.containIntrinsicBlockSize = containIntrinsicBlockSize;
      element.style.contentVisibility = contentVisibility;
    }
  };
}

function SplitDivider({
  boundaryIndex,
  childCount,
  dir,
  hidden,
  onResize,
}: SplitDividerProps) {
  const horizontal = dir === "row";
  const finishResizeRef = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      finishResizeRef.current?.();
    },
    [],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      finishResizeRef.current?.();
      const hitTarget = event.currentTarget;
      const divider = hitTarget.parentElement;
      if (!(divider instanceof HTMLDivElement)) {
        return;
      }
      const previous = divider.previousElementSibling;
      const next = divider.nextElementSibling;
      if (
        !(previous instanceof HTMLElement) ||
        !(next instanceof HTMLElement)
      ) {
        return;
      }
      const previousRect = previous.getBoundingClientRect();
      const nextRect = next.getBoundingClientRect();
      const start = horizontal ? previousRect.left : previousRect.top;
      const end = horizontal ? nextRect.right : nextRect.bottom;
      const span = end - start;
      if (span <= 0) {
        return;
      }

      hitTarget.setPointerCapture(event.pointerId);
      divider.dataset.dragging = "true";
      const pointerId = event.pointerId;
      const snapSession = createSplitResizeSnapSession(
        divider,
        horizontal ? "x" : "y",
        { boundaryIndex, childCount },
      );
      const pointerDownPosition = horizontal ? event.clientX : event.clientY;
      snapSession.resolve({ end, pointer: pointerDownPosition, start });

      const pair = createSplitResizeFlexPair(previous, next);
      const restoreTimelineRows = freezeOffscreenTimelineRows(previous, next);
      let pendingFraction: number | null = null;
      let finished = false;

      const onMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        const pointer = horizontal ? moveEvent.clientX : moveEvent.clientY;
        const { fraction } = snapSession.resolve({
          end,
          pointer,
          start,
        });
        pendingFraction = fraction;

        pair.apply(fraction);
      };
      const finish = (commit: boolean) => {
        if (finished) return;
        finished = true;
        finishResizeRef.current = null;
        delete divider.dataset.dragging;
        hitTarget.removeEventListener("pointermove", onMove);
        hitTarget.removeEventListener("pointerup", onUp);
        hitTarget.removeEventListener("pointercancel", onCancel);
        hitTarget.removeEventListener("lostpointercapture", onLostCapture);
        if (hitTarget.hasPointerCapture?.(pointerId)) {
          hitTarget.releasePointerCapture(pointerId);
        }
        snapSession.clear();
        restoreTimelineRows();
        if (commit && pendingFraction !== null) {
          onResize(pendingFraction);
          return;
        }
        pair.restore();
      };
      const onUp = (upEvent: PointerEvent) => {
        if (upEvent.pointerId !== pointerId) return;
        finish(true);
      };
      const onCancel = (cancelEvent: PointerEvent) => {
        if (cancelEvent.pointerId !== pointerId) return;
        finish(false);
      };
      const onLostCapture = (lostEvent: PointerEvent) => {
        if (lostEvent.pointerId !== pointerId) return;
        finish(false);
      };
      hitTarget.addEventListener("pointermove", onMove);
      hitTarget.addEventListener("pointerup", onUp);
      hitTarget.addEventListener("pointercancel", onCancel);
      hitTarget.addEventListener("lostpointercapture", onLostCapture);
      finishResizeRef.current = () => finish(false);
    },
    [boundaryIndex, childCount, horizontal, onResize],
  );

  return (
    <div
      role="separator"
      data-split-resize-grid-boundary={boundaryIndex}
      data-split-resize-grid-count={childCount}
      aria-orientation={horizontal ? "vertical" : "horizontal"}
      className={cn(
        "group relative z-[25] flex-shrink-0 transition-colors",
        "bg-border-seam",
        "hover:bg-foreground/40 data-[dragging]:bg-foreground/40",
        hidden && "invisible pointer-events-none",
        horizontal ? "w-px cursor-col-resize" : "h-px cursor-row-resize",
      )}
    >
      <div
        aria-hidden
        data-split-divider-hit-target=""
        onPointerDown={handlePointerDown}
        className={cn(
          "absolute z-10 touch-none bg-transparent",
          horizontal
            ? "-left-1.5 top-0 h-full w-3 cursor-col-resize"
            : "left-0 -top-1.5 h-3 w-full cursor-row-resize",
        )}
      />
    </div>
  );
}

interface PaneStaleWatcherProps {
  threadId: string;
  onStale: () => void;
}

function PaneStaleWatcher({ threadId, onStale }: PaneStaleWatcherProps) {
  const { data: thread, isSuccess, isError, error } = useThread(threadId);
  const archivesInFlight = useIsMutating({
    predicate: (mutation) =>
      mutation.options.meta?.lifecycleOperation === "archive_thread",
  });
  const isGone =
    isError && error instanceof RoomHttpError && error.status === 404;
  const isDeleted =
    isSuccess && thread !== undefined && thread.deletedAt !== null;
  const isConfirmedArchived =
    isSuccess &&
    thread !== undefined &&
    thread.archivedAt !== null &&
    archivesInFlight === 0;
  const isStale = isGone || isDeleted || isConfirmedArchived;

  const onStaleRef = useRef(onStale);
  useEffect(() => {
    onStaleRef.current = onStale;
  }, [onStale]);
  useEffect(() => {
    if (isStale) {
      onStaleRef.current();
    }
  }, [isStale]);

  return null;
}

function paneKey(node: LayoutNode): string {
  return node.type === "pane"
    ? node.paneId
    : listPanes(node)
        .map((pane) => pane.paneId)
        .join("-");
}
