import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useAtomValue, useSetAtom, useStore } from "jotai";
import { useQueryClient } from "@tanstack/react-query";
import { getThreadConversationCollapsedAtom } from "@/components/right-panel/store/panel-prefs";
import {
  prefetchThreadDetailBootstrap,
  prefetchThreadTimeline,
} from "@/hooks/queries/thread-queries";
import { RECENT_THREAD_GC_TIME } from "@/hooks/cache-owners/recent-thread-cache";
import { threadTimelineQueryKey } from "@/hooks/queries/query-keys";
import { useSidebarNavigationThreadSelection } from "@/hooks/queries/sidebar-navigation-query";
import { warmDirectorThreadAtom } from "@/lib/split-layout/atoms";
import { isDocumentVisible } from "@/lib/document-visibility";
import { useSidebarScrollJankMonitor, useSlowRenderSpan } from "@/lib/perf";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { setSidebarCards } from "@cloudroom/shared-ui/lib/sidebar-cards";
import {
  isMentionableHiddenThread,
  THREAD_JUMP_APP_COMMAND_IDS,
  type ThreadListEntry,
} from "@cloudroom/domain";
import { useNavigate } from "react-router";
import { OverflowFade } from "@/components/ui/overflow-fade.js";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarMenu,
  useCloseMobileSidebar,
  useSidebar,
} from "@/components/ui/sidebar.js";
import { OptionalLazy } from "@/components/AppErrorBoundary";
import { ProjectList } from "./ProjectList";
import { useThreadListReplacement } from "./threadListProvider";
import {
  PluginSidebarFooterDisclosure,
  PluginSidebarFooterItems,
  usePluginSidebarFooterDisclosure,
} from "@/components/plugin/PluginSidebarFooterItems";
import { SidebarPluginAttentionGlyph } from "./SidebarPluginAttentionGlyph";
import { SidebarResizeHandle, SidebarTopReserveRow } from "./SidebarChrome";
import { SIDEBAR_FOOTER_ACTION_CLASS } from "./sidebarRowClasses";
import { useQuickCreateProjectController } from "@/hooks/useQuickCreateProject";
import {
  requestCloudThreadWake,
  useSidebarPreload,
} from "@/hooks/useCloudThreadWake";
import { getRootComposeRoutePath, getThreadRoutePath } from "@/lib/route-paths";
import { useSetRootComposeIntent } from "@/lib/root-compose-selection";
import { usePaneContentSplitDrag } from "./usePaneContentSplitDrag";
import { getRoomDesktopInfo } from "@/lib/room-desktop";
import {
  EMPTY_SIDEBAR_THREAD_SHORTCUT_KEYS,
  getSidebarThreadNavigationTargets,
  getSidebarThreadShortcutTargets,
  revealSidebarProject,
  revealSidebarThread,
  SidebarThreadShortcutKeysContext,
  type SidebarThreadShortcutPresentation,
  type SidebarThreadShortcutTarget,
} from "./sidebarThreadShortcuts";
import {
  useAppCommandHandler,
  useAppCommandShortcut,
  useAppCommandShortcuts,
  useIsAppCommandModifierHeld,
  useIndexedAppCommandHandlers,
} from "@/components/commands/AppCommandProvider";
import { useRouteState } from "@/hooks/useRouteState";
import { SidebarNavigationRegion } from "./SidebarNavigationRegion";
import { SidebarNeedsYou } from "./SidebarNeedsYou";
import {
  sidebarProjectRevealRequestAtom,
  sidebarProjectRevealStateAtom,
} from "./sidebarCollapsedAtoms";
import {
  closeSidebarPurposeCardAtom,
  SidebarPurposeHoverCardHost,
} from "@/components/thread/ThreadPurposeHoverCard";

const LazyViewingMacBar = lazy(() =>
  import("@/components/settings/YourComputers").then((m) => ({
    default: m.ViewingMacBar,
  })),
);
const LazySidebarUpdatesBadge = lazy(() =>
  import("./SidebarUpdatesBadge").then((m) => ({
    default: m.SidebarUpdatesBadge,
  })),
);
const LazyMacAccessChip = lazy(() =>
  import("./MacAccessChip").then((m) => ({
    default: m.MacAccessChip,
  })),
);
const LazyPlanCard = lazy(() =>
  import("@/components/CloudQueue").then((m) => ({
    default: m.PlanCard,
  })),
);
const LazyCloudQueueChip = lazy(() =>
  import("@/components/CloudQueue").then((m) => ({
    default: m.CloudQueueChip,
  })),
);
const LazyCloudCapacityChip = lazy(() =>
  import("@/components/CloudQueue").then((m) => ({
    default: m.CloudCapacityChip,
  })),
);
const LazySidebarArchived = lazy(() =>
  import("./SidebarArchived").then((m) => ({
    default: m.SidebarArchived,
  })),
);
const LazyGhostChats = lazy(() =>
  import("./GhostChats").then((m) => ({ default: m.GhostChats })),
);
const LazyPluginThreadList = lazy(() =>
  import("./PluginThreadList").then((m) => ({
    default: m.PluginThreadList,
  })),
);

const NEW_THREAD_PANE_CONTENT = { kind: "new-thread" } as const;
const SHORTCUT_PRELOAD_DELAY_MS = 400;
const SHORTCUT_PRELOAD_CONCURRENCY = 2;
const DIRECTOR_HOVER_PREFETCH_DELAY_MS = 60;

const selectSidebarRevision = (threads: ThreadListEntry[]) => {
  let pinned = 0;
  for (const thread of threads) {
    if (thread.pinnedAt !== null) pinned += 1;
  }
  return `${threads.length}:${pinned}:${threads[0]?.id ?? ""}:${threads.at(-1)?.id ?? ""}`;
};

const selectPrimaryDirectorThread = (threads: ThreadListEntry[]) =>
  threads.reduce<ThreadListEntry | null>(
    (best, thread) =>
      isMentionableHiddenThread(thread) &&
      thread.archivedAt === null &&
      thread.deletedAt === null &&
      (best === null || thread.updatedAt > best.updatedAt)
        ? thread
        : best,
    null,
  );

function useDirectorThreadWarmup(
  sidebarRef: RefObject<HTMLElement | null>,
  activeThreadId: string | undefined,
  disabled: boolean,
): void {
  const queryClient = useQueryClient();
  const setWarmDirectorThread = useSetAtom(warmDirectorThreadAtom);
  const [rowDirectorId, setRowDirectorId] = useState<string | null>(null);

  useEffect(() => {
    const root = sidebarRef.current;
    if (!root || disabled) return;
    let observedTarget: Element | null = null;
    const observeTopSlotOrRoot = (observer: MutationObserver) => {
      const target =
        root.querySelector<HTMLElement>("[data-sidebar-top-slot]") ?? root;
      if (target === observedTarget) return;
      observer.disconnect();
      observedTarget = target;
      observer.observe(target, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-director-thread-id"],
      });
    };
    const sync = () => {
      observeTopSlotOrRoot(observer);
      const scope = observedTarget ?? root;
      const id =
        scope.querySelector<HTMLElement>("[data-director-thread-id]")?.dataset
          .directorThreadId ?? null;
      setRowDirectorId((prev) => (prev === id ? prev : id));
    };
    const observer = new MutationObserver(sync);
    observeTopSlotOrRoot(observer);
    const raf = window.requestAnimationFrame(sync);
    return () => {
      window.cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [disabled, sidebarRef]);

  const selectDirector = useCallback(
    (threads: ThreadListEntry[]) =>
      (rowDirectorId
        ? threads.find(
            (t) =>
              t.id === rowDirectorId &&
              t.archivedAt === null &&
              t.deletedAt === null,
          )
        : undefined) ?? selectPrimaryDirectorThread(threads),
    [rowDirectorId],
  );
  const { data: director } = useSidebarNavigationThreadSelection(
    selectDirector,
    { includeMentionableHidden: true },
  );
  const directorId = director?.id ?? null;
  const directorProjectId = director?.projectId ?? null;
  const directorAttentionAt = director?.latestAttentionAt ?? 0;
  const directorMayBeCloud =
    director == null || director.executionTarget === "cloud";
  const activeThreadIdRef = useRef(activeThreadId);
  useEffect(() => {
    activeThreadIdRef.current = activeThreadId;
  }, [activeThreadId]);

  useEffect(() => {
    if (disabled || !directorId || !directorProjectId) {
      setWarmDirectorThread(null);
      return;
    }
    let cancelled = false;
    const isAlreadyCached =
      queryClient.getQueryData(threadTimelineQueryKey(directorId)) !== undefined;
    const warm = () => {
      if (cancelled || !isDocumentVisible()) return;
      void Promise.all([
        prefetchThreadDetailBootstrap(queryClient, directorId, {
          gcTime: RECENT_THREAD_GC_TIME,
        }).catch(() => {}),
        activeThreadIdRef.current === directorId
          ? Promise.resolve()
          : prefetchThreadTimeline(queryClient, directorId, {
              gcTime: RECENT_THREAD_GC_TIME,
              refresh: isAlreadyCached ? "force" : true,
            }).catch(() => {}),
      ]).then(() => {
        if (cancelled) return;
        setWarmDirectorThread((cur) =>
          cur?.threadId === directorId && cur.projectId === directorProjectId
            ? cur
            : { projectId: directorProjectId, threadId: directorId },
        );
      });
    };
    let cancelScheduled: (() => void) | undefined;
    if (isAlreadyCached) {
      warm();
    } else {
      // Wait past first paint before mounting the hidden Director <Activity> pane.
      let idleId: number | null = null;
      const timerId = window.setTimeout(() => {
        if (typeof window.requestIdleCallback === "function") {
          idleId = window.requestIdleCallback(warm);
        } else {
          warm();
        }
      }, 1_500);
      cancelScheduled = () => {
        window.clearTimeout(timerId);
        if (idleId !== null && typeof window.cancelIdleCallback === "function") {
          window.cancelIdleCallback(idleId);
        }
      };
    }
    return () => {
      cancelled = true;
      cancelScheduled?.();
    };
  }, [
    directorAttentionAt,
    directorId,
    directorProjectId,
    disabled,
    queryClient,
    setWarmDirectorThread,
  ]);

  useEffect(() => {
    const root = sidebarRef.current;
    if (!root || disabled) return;
    let prefetchTimer: number | null = null;
    let hoveredId: string | null = null;
    const cancelHover = () => {
      hoveredId = null;
      if (prefetchTimer !== null) {
        window.clearTimeout(prefetchTimer);
        prefetchTimer = null;
      }
    };
    const directorIdOf = (target: EventTarget | null) =>
      target instanceof Element
        ? target.closest<HTMLElement>("[data-director-thread-id]")?.dataset
            .directorThreadId ?? null
        : null;
    const sidebarThreadIdOf = (target: EventTarget | null) =>
      target instanceof Element
        ? target.closest<HTMLElement>("[data-sidebar-thread-id]")?.dataset
            .sidebarThreadId ?? null
        : null;
    const prefetchRowData = (id: string, isDirector: boolean) => {
      void prefetchThreadDetailBootstrap(
        queryClient,
        id,
        isDirector ? { gcTime: RECENT_THREAD_GC_TIME } : undefined,
      ).catch(() => {});
      void prefetchThreadTimeline(queryClient, id, {
        ...(isDirector ? { gcTime: RECENT_THREAD_GC_TIME, refresh: true } : {}),
      }).catch(() => {});
    };
    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const id = directorIdOf(event.target);
      if (!id || id === hoveredId) return;
      cancelHover();
      hoveredId = id;
      prefetchTimer = window.setTimeout(() => {
        prefetchTimer = null;
        prefetchRowData(id, true);
      }, DIRECTOR_HOVER_PREFETCH_DELAY_MS);
    };
    const onPointerOut = (event: PointerEvent) => {
      if (hoveredId && directorIdOf(event.target) !== directorIdOf(event.relatedTarget)) {
        cancelHover();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      const directorRowId = directorIdOf(event.target);
      if (directorRowId) {
        cancelHover();
        prefetchRowData(directorRowId, true);
        if (directorMayBeCloud) requestCloudThreadWake(directorRowId, "view");
        return;
      }
      const rowThreadId = sidebarThreadIdOf(event.target);
      if (rowThreadId && rowThreadId !== activeThreadIdRef.current) {
        prefetchRowData(rowThreadId, false);
      }
    };
    root.addEventListener("pointerover", onPointerOver);
    root.addEventListener("pointerout", onPointerOut);
    root.addEventListener("pointerdown", onPointerDown);
    return () => {
      cancelHover();
      root.removeEventListener("pointerover", onPointerOver);
      root.removeEventListener("pointerout", onPointerOut);
      root.removeEventListener("pointerdown", onPointerDown);
    };
  }, [directorMayBeCloud, disabled, queryClient, sidebarRef]);
}

function collectShortcutPreloadThreadIds(
  root: HTMLElement | null,
  activeProjectId: string | undefined,
  activeThreadId: string | undefined,
): string[] {
  if (!root) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (threadId: string | undefined) => {
    if (!threadId || threadId === activeThreadId || seen.has(threadId)) return;
    seen.add(threadId);
    ids.push(threadId);
  };
  // Priority 1: Cmd+E (last non-child pinned thread)
  const pinnedSection = root.querySelector<HTMLElement>(
    '[data-sidebar-section-id="pinned"]',
  );
  const lastPinned = getSidebarThreadNavigationTargets(pinnedSection)
    .filter((target) => !target.isChild && target.threadId !== activeThreadId)
    .at(-1);
  add(lastPinned?.threadId);
  // Priority 2: Cmd+L (oldest non-child thread in active project)
  const allTargets = getSidebarThreadNavigationTargets(root);
  const projectId =
    activeProjectId ??
    allTargets.find((target) => target.threadId === activeThreadId)?.projectId;
  if (projectId) {
    const oldestInProject = allTargets
      .filter(
        (target) =>
          target.projectId === projectId &&
          !target.isChild &&
          target.threadId !== activeThreadId,
      )
      .at(-1);
    add(oldestInProject?.threadId);
  }
  // Priority 3: Cmd+1..9 jump targets
  for (const target of getSidebarThreadShortcutTargets(root)) {
    add(target.threadId);
  }
  return ids;
}

function useShortcutTargetPreload(
  sidebarRef: RefObject<HTMLElement | null>,
  activeProjectId: string | undefined,
  activeThreadId: string | undefined,
  sidebarRevision: string | undefined,
  disabled: boolean,
): void {
  const queryClient = useQueryClient();
  const preloadedIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (disabled || !sidebarRef.current) return;
    let cancelled = false;
    let idleId: number | null = null;

    const runPreload = () => {
      if (cancelled || !isDocumentVisible()) return;
      const ids = collectShortcutPreloadThreadIds(
        sidebarRef.current,
        activeProjectId,
        activeThreadId,
      ).filter((threadId) => !preloadedIdsRef.current.has(threadId));
      if (ids.length === 0) return;
      let cursor = 0;
      const worker = async () => {
        while (!cancelled && cursor < ids.length) {
          const threadId = ids[cursor++];
          if (!threadId || preloadedIdsRef.current.has(threadId)) continue;
          preloadedIdsRef.current.add(threadId);
          await prefetchThreadTimeline(queryClient, threadId).catch(() => {});
        }
      };
      const workerCount = Math.min(SHORTCUT_PRELOAD_CONCURRENCY, ids.length);
      for (let i = 0; i < workerCount; i += 1) {
        void worker();
      }
    };

    const timerId = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") {
        idleId = window.requestIdleCallback(() => {
          idleId = null;
          runPreload();
        });
      } else {
        runPreload();
      }
    }, SHORTCUT_PRELOAD_DELAY_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
      if (idleId !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
    };
  }, [
    activeProjectId,
    activeThreadId,
    disabled,
    queryClient,
    sidebarRef,
    sidebarRevision,
  ]);
}

interface AppSidebarProps {
  onResizeMouseDown: (event: React.MouseEvent<HTMLDivElement>) => void;
  isResizing: boolean;
  settingsRoutePath: string;
  mobileHosted?: { hidden: boolean };
}

export function AppSidebar({
  onResizeMouseDown,
  isResizing,
  settingsRoutePath,
  mobileHosted,
}: AppSidebarProps) {
  useSlowRenderSpan("sidebar");
  const quickCreateProject = useQuickCreateProjectController();
  const threadListReplacement = useThreadListReplacement();
  const { projectId: activeProjectId, threadId: activeThreadId } =
    useRouteState();
  const navigate = useNavigate();
  const store = useStore();
  const newThreadSplit = usePaneContentSplitDrag({
    content: NEW_THREAD_PANE_CONTENT,
    enabled: true,
    label: "New thread",
  });
  const closeOnMobile = useCloseMobileSidebar();
  const cardsRef = useCallback(
    (element: HTMLDivElement | null) =>
      setSidebarCards(element && { element, close: closeOnMobile }),
    [closeOnMobile],
  );
  const closePurposeCard = useSetAtom(closeSidebarPurposeCardAtom);
  const { isCompactViewport, openMobile } = useSidebar();
  const isPointerCoarse = usePointerCoarse();
  const [compactCustomizeMode, setCompactCustomizeMode] = useState(false);
  const [threadShortcutKeysById, setThreadShortcutKeysById] = useState<
    ReadonlyMap<string, SidebarThreadShortcutPresentation>
  >(EMPTY_SIDEBAR_THREAD_SHORTCUT_KEYS);
  const sidebarRef = useRef<HTMLDivElement | null>(null);
  const { data: sidebarRevision } = useSidebarNavigationThreadSelection(
    selectSidebarRevision,
  );
  useSidebarPreload(sidebarRef, sidebarRevision);
  const preloadDisabled =
    mobileHosted?.hidden === true || isCompactViewport || isPointerCoarse;
  useSidebarScrollJankMonitor(sidebarRef, mobileHosted?.hidden === true);
  useShortcutTargetPreload(
    sidebarRef,
    activeProjectId,
    activeThreadId,
    sidebarRevision,
    preloadDisabled,
  );
  useDirectorThreadWarmup(sidebarRef, activeThreadId, preloadDisabled);
  const threadShortcutTargetsRef = useRef<
    readonly SidebarThreadShortcutTarget[]
  >([]);
  const threadJumpShortcuts = useAppCommandShortcuts(
    THREAD_JUMP_APP_COMMAND_IDS,
  );
  const isAppCommandModifierHeld = useIsAppCommandModifierHeld();
  const settingsShortcut = useAppCommandShortcut("settings.open");
  const pluginSidebarFooter = usePluginSidebarFooterDisclosure();

  const setRootComposeIntent = useSetRootComposeIntent();
  const handleNewChat = useCallback(() => {
    closeOnMobile();
    setRootComposeIntent();
    void navigate(getRootComposeRoutePath());
  }, [closeOnMobile, navigate, setRootComposeIntent]);

  const showThreadShortcuts = useCallback(() => {
    const targets = getSidebarThreadShortcutTargets(sidebarRef.current);
    threadShortcutTargetsRef.current = targets;
    setThreadShortcutKeysById(
      new Map(
        targets.flatMap((target, index) => {
          const command = THREAD_JUMP_APP_COMMAND_IDS[index];
          const shortcut = command
            ? threadJumpShortcuts.get(command)
            : undefined;
          return shortcut ? [[target.threadId, shortcut] as const] : [];
        }),
      ),
    );
  }, [threadJumpShortcuts]);

  const hideThreadShortcuts = useCallback(() => {
    threadShortcutTargetsRef.current = [];
    setThreadShortcutKeysById(EMPTY_SIDEBAR_THREAD_SHORTCUT_KEYS);
  }, []);

  const cancelThreadRevealRef = useRef<(() => void) | null>(null);
  const scheduleThreadReveal = useCallback((threadId: string) => {
    cancelThreadRevealRef.current?.();
    cancelThreadRevealRef.current = revealSidebarThread(
      sidebarRef.current,
      threadId,
    );
  }, []);

  const openNavigationTarget = useCallback(
    (target: SidebarThreadShortcutTarget | undefined): boolean => {
      if (!target) return false;
      const projectId =
        target.projectId ?? target.element?.dataset.sidebarProjectId;
      if (!projectId) {
        if (!target.element) return false;
        target.element.click();
        return true;
      }
      const collapsedAtom = getThreadConversationCollapsedAtom(target.threadId);
      if (store.get(collapsedAtom)) {
        store.set(collapsedAtom, false);
      }
      closeOnMobile();
      if (target.threadId === activeThreadId) {
        scheduleThreadReveal(target.threadId);
        return true;
      }
      void navigate(
        getThreadRoutePath({
          projectId,
          threadId: target.threadId,
        }),
      );
      return true;
    },
    [activeThreadId, closeOnMobile, navigate, scheduleThreadReveal, store],
  );

  const activateThreadShortcut = useCallback(
    (index: number): boolean => {
      return openNavigationTarget(
        threadShortcutTargetsRef.current[index] ??
          getSidebarThreadShortcutTargets(sidebarRef.current)[index],
      );
    },
    [openNavigationTarget],
  );

  const activateAdjacentThread = useCallback(
    (offset: -1 | 1): boolean => {
      const targets = getSidebarThreadNavigationTargets(sidebarRef.current);
      if (targets.length === 0) return false;
      const activeIndex = targets.findIndex(
        (target) => target.threadId === activeThreadId,
      );
      const nextIndex =
        activeIndex === -1
          ? offset === 1
            ? 0
            : targets.length - 1
          : (activeIndex + offset + targets.length) % targets.length;
      return openNavigationTarget(targets[nextIndex]);
    },
    [activeThreadId, openNavigationTarget],
  );

  const activateOldestProjectThread = useCallback((): boolean => {
    const targets = getSidebarThreadNavigationTargets(sidebarRef.current);
    const projectId =
      activeProjectId ??
      targets.find((target) => target.threadId === activeThreadId)?.projectId;
    if (!projectId) return false;
    // Skip the open thread: after a send it stays last until the list re-sorts.
    return openNavigationTarget(
      targets
        .filter(
          (target) =>
            target.projectId === projectId &&
            !target.isChild &&
            target.threadId !== activeThreadId,
        )
        .at(-1),
    );
  }, [activeProjectId, activeThreadId, openNavigationTarget]);

  const activateLastPinnedThread = useCallback(
    (): boolean =>
      openNavigationTarget(
        getSidebarThreadNavigationTargets(
          sidebarRef.current?.querySelector<HTMLElement>(
            '[data-sidebar-section-id="pinned"]',
          ) ?? null,
        )
          .filter(
            (target) => !target.isChild && target.threadId !== activeThreadId,
          )
          .at(-1),
      ),
    [activeThreadId, openNavigationTarget],
  );

  const isHiddenHostedBody = mobileHosted?.hidden === true;
  const isCompactCustomizeModeActive =
    isCompactViewport && compactCustomizeMode;
  useEffect(() => {
    if (!isCompactViewport || !openMobile || isHiddenHostedBody) {
      setCompactCustomizeMode(false);
    }
  }, [isCompactViewport, isHiddenHostedBody, openMobile]);
  const activateVisibleThreadShortcut = useCallback(
    (index: number) =>
      isHiddenHostedBody ? false : activateThreadShortcut(index),
    [activateThreadShortcut, isHiddenHostedBody],
  );
  useIndexedAppCommandHandlers(
    THREAD_JUMP_APP_COMMAND_IDS,
    activateVisibleThreadShortcut,
  );
  useAppCommandHandler("thread.previous", () =>
    isHiddenHostedBody ? false : activateAdjacentThread(-1),
  );
  useAppCommandHandler("thread.next", () =>
    isHiddenHostedBody ? false : activateAdjacentThread(1),
  );
  useAppCommandHandler("thread.oldestInProject", () =>
    isHiddenHostedBody ? false : activateOldestProjectThread(),
  );
  useAppCommandHandler("thread.lastPinned", () =>
    isHiddenHostedBody ? false : activateLastPinnedThread(),
  );

  const projectRevealState = useAtomValue(sidebarProjectRevealStateAtom);
  const setProjectRevealRequest = useSetAtom(sidebarProjectRevealRequestAtom);

  useEffect(() => {
    if (activeThreadId && !isHiddenHostedBody) {
      scheduleThreadReveal(activeThreadId);
    }
    return () => {
      cancelThreadRevealRef.current?.();
      cancelThreadRevealRef.current = null;
    };
  }, [activeThreadId, isHiddenHostedBody, scheduleThreadReveal]);

  useEffect(() => {
    if (
      isHiddenHostedBody ||
      projectRevealState.status === "idle" ||
      projectRevealState.status === "waiting-expand"
    ) {
      return;
    }
    const clearRequest = () => {
      setProjectRevealRequest((current) =>
        current?.id === projectRevealState.id ? null : current,
      );
    };
    if (projectRevealState.status === "skip") {
      clearRequest();
      return;
    }
    return revealSidebarProject(
      sidebarRef.current,
      projectRevealState.projectId,
      clearRequest,
    );
  }, [isHiddenHostedBody, projectRevealState, setProjectRevealRequest]);

  useEffect(() => {
    if (isAppCommandModifierHeld) {
      showThreadShortcuts();
      return;
    }
    hideThreadShortcuts();
  }, [hideThreadShortcuts, isAppCommandModifierHeld, showThreadShortcuts]);

  const originalThreadList = (
    <ProjectList
      onNewProject={
        quickCreateProject.isAvailable
          ? quickCreateProject.openCreateDialog
          : undefined
      }
      onProjectSelect={closeOnMobile}
      isCreatingProject={quickCreateProject.isCreating}
    />
  );

  const body = (
    <>
      <SidebarTopReserveRow testId="app-sidebar-top-reserve-row" />
      {getRoomDesktopInfo() !== null ? (
        <OptionalLazy>
          <LazyViewingMacBar />
        </OptionalLazy>
      ) : null}
      <SidebarNavigationRegion
        compactCustomizeMode={isCompactCustomizeModeActive}
        onCompactCustomizeModeChange={setCompactCustomizeMode}
        onNavigate={closeOnMobile}
        splitEnabled
        newThreadSplit={newThreadSplit}
        onNewChat={handleNewChat}
        onSearchThreads={closeOnMobile}
      />
      <div
        aria-hidden="true"
        className={cn(
          "room-sidebar-hairline mx-2 my-2 shrink-0",
          isCompactCustomizeModeActive && "hidden",
        )}
        data-testid="app-sidebar-navigation-divider"
      />
      {isCompactCustomizeModeActive ? null : (
        <SidebarNeedsYou onNavigate={closeOnMobile} />
      )}
      <SidebarContent
        // The footer's Archived list shrinks before the threads do.
        className={cn("min-h-24", isCompactCustomizeModeActive && "hidden")}
        aria-hidden={isCompactCustomizeModeActive ? true : undefined}
        inert={isCompactCustomizeModeActive ? true : undefined}
        onPointerLeave={closePurposeCard}
        onScroll={closePurposeCard}
      >
        {threadListReplacement.kind === "plugin" ? (
          <Suspense fallback={originalThreadList}>
            <LazyPluginThreadList
              replacement={threadListReplacement}
              original={originalThreadList}
              searchQuery=""
              onNavigate={closeOnMobile}
            />
          </Suspense>
        ) : (
          <>
            {originalThreadList}
            {isCompactViewport ? null : (
              <OptionalLazy>
                <LazyGhostChats />
              </OptionalLazy>
            )}
          </>
        )}
      </SidebarContent>
      {isHiddenHostedBody ? null : <SidebarPurposeHoverCardHost />}
      <SidebarFooter className="relative min-h-0">
        <OverflowFade placement="above" tone="sidebar" size="sm" />
        <PluginSidebarFooterDisclosure
          item={pluginSidebarFooter.activeItem}
          warmItem={pluginSidebarFooter.warmItem}
          onDismiss={pluginSidebarFooter.dismiss}
        />
        <div ref={cardsRef} className="empty:hidden" />
        <OptionalLazy>
          <LazyPlanCard />
        </OptionalLazy>
        {isCompactCustomizeModeActive ? null : (
          <OptionalLazy>
            <LazySidebarArchived
              cardOpen={pluginSidebarFooter.activeKey !== null}
              onCloseCard={pluginSidebarFooter.dismiss}
              onNavigate={closeOnMobile}
            />
          </OptionalLazy>
        )}
        <SidebarMenu className="flex-row flex-wrap-reverse items-center gap-1">
          <PluginSidebarFooterItems
            activeDisclosureKey={pluginSidebarFooter.activeKey}
            onDisclosureCommand={pluginSidebarFooter.handleCommand}
            onDisclosureWarm={pluginSidebarFooter.handleWarm}
            onNavigate={closeOnMobile}
            builtInActions={[
              {
                id: "settings",
                href: settingsRoutePath,
                ariaLabel: settingsShortcut
                  ? `Settings (${settingsShortcut.label})`
                  : "Settings",
                ariaKeyShortcuts: settingsShortcut?.ariaKeyshortcuts,
                onActivate: () => {
                  closeOnMobile();
                  void navigate(settingsRoutePath);
                },
              },
            ]}
          />
          <li aria-hidden="true" className="min-w-0 flex-1" />
          <SidebarPluginAttentionGlyph
            className={SIDEBAR_FOOTER_ACTION_CLASS}
            onNavigate={closeOnMobile}
          />
          {/* Mac-only on a phone: updating the Mac's tools and its computer access happen at the Mac. */}
          {isCompactViewport ? null : (
            <OptionalLazy>
              <LazySidebarUpdatesBadge onNavigate={closeOnMobile} />
            </OptionalLazy>
          )}
          <OptionalLazy>
            <LazyCloudQueueChip />
            <LazyCloudCapacityChip />
          </OptionalLazy>
          {isCompactViewport ? null : (
            <OptionalLazy>
              <LazyMacAccessChip hidden={isHiddenHostedBody} />
            </OptionalLazy>
          )}
        </SidebarMenu>
      </SidebarFooter>
      <SidebarResizeHandle
        testId="app-sidebar-resize-handle"
        isResizing={isResizing}
        onMouseDown={onResizeMouseDown}
      />
    </>
  );

  return (
    <SidebarThreadShortcutKeysContext.Provider value={threadShortcutKeysById}>
      {mobileHosted ? (
        <div
          ref={sidebarRef}
          data-testid="app-sidebar-body"
          hidden={mobileHosted.hidden}
          className="flex min-h-0 flex-1 flex-col"
        >
          {body}
        </div>
      ) : (
        <Sidebar ref={sidebarRef}>{body}</Sidebar>
      )}
    </SidebarThreadShortcutKeysContext.Provider>
  );
}
