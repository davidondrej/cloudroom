import {
  Suspense,
  useCallback,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { useSetAtom } from "jotai";
import { useNavigate } from "react-router";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { OptionalLazy } from "@/components/AppErrorBoundary";
import {
  closeSidebarPurposeCardAtom,
  SidebarPurposeHoverCardHost,
} from "@/components/thread/ThreadPurposeHoverCard";
import {
  Sidebar,
  SidebarContent,
  useCloseMobileSidebar,
  useSidebar,
} from "@/components/ui/sidebar.js";
import { useSidebarNavigationThreadSelection } from "@/hooks/queries/sidebar-navigation-query";
import { useSidebarPreload } from "@/hooks/useCloudThreadWake";
import { useLiteMode } from "@/hooks/useLiteMode";
import { useQuickCreateProjectController } from "@/hooks/useQuickCreateProject";
import { useRouteState } from "@/hooks/useRouteState";
import { useSidebarScrollJankMonitor, useSlowRenderSpan } from "@/lib/perf";
import { getRoomDesktopInfo } from "@/lib/room-desktop";
import { useSetRootComposeIntent } from "@/lib/composer/new-thread";
import { getRootComposeRoutePath } from "@cloudroom/client-core";
import {
  LazyGhostChats,
  LazyPluginThreadList,
  LazyViewingMacBar,
} from "./app-sidebar/lazy-components";
import { useSidebarShortcutNavigation } from "./app-sidebar/shortcut-navigation";
import { SidebarFooterRegion } from "./app-sidebar/SidebarFooterRegion";
import {
  summarizeSidebarRevision,
  useDirectorThreadWarmup,
  useShortcutTargetPreload,
} from "./app-sidebar/warmup-hooks";
import {
  PluginThreadListTopSlot,
  ProjectList,
  TopSlotAboveContext,
} from "./ProjectList";
import { SidebarResizeHandle, SidebarTopReserveRow } from "./SidebarChrome";
import { SidebarNavigationRegion } from "./SidebarNavigationRegion";
import { SidebarNeedsYou } from "./SidebarNeedsYou";
import { SidebarThreadShortcutKeysContext } from "./sidebarThreadShortcuts";
import { useThreadListReplacement } from "./threadListProvider";
import { usePaneContentSplitDrag } from "./usePaneContentSplitDrag";

const NEW_THREAD_SPLIT_TARGET = { kind: "new-thread" } as const;

export interface AppSidebarProps {
  onResizeMouseDown: (event: MouseEvent<HTMLDivElement>) => void;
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

  const navigate = useNavigate();
  const sidebarRef = useRef<HTMLDivElement | null>(null);
  const quickCreate = useQuickCreateProjectController();
  const replacement = useThreadListReplacement();
  const { projectId: activeProjectId, threadId: activeThreadId } =
    useRouteState();
  const closeOnMobile = useCloseMobileSidebar();
  const closePurposeCard = useSetAtom(closeSidebarPurposeCardAtom);
  const setComposeIntent = useSetRootComposeIntent();
  const { isCompactViewport, openMobile } = useSidebar();
  const isPointerCoarse = usePointerCoarse();

  const hiddenHosted = mobileHosted?.hidden === true;
  const customizeAllowed = isCompactViewport && openMobile && !hiddenHosted;
  const [customizeState, setCustomizeState] = useState({
    allowed: customizeAllowed,
    enabled: false,
  });
  if (customizeState.allowed !== customizeAllowed) {
    setCustomizeState({ allowed: customizeAllowed, enabled: false });
  }
  const customizeActive = customizeAllowed && customizeState.enabled;

  const setCustomizeMode = useCallback((next: boolean) => {
    setCustomizeState((prev) => ({
      ...prev,
      enabled: prev.allowed ? next : false,
    }));
  }, []);

  const newThreadSplit = usePaneContentSplitDrag({
    content: NEW_THREAD_SPLIT_TARGET,
    enabled: true,
    label: "New thread",
  });

  const { data: revision } = useSidebarNavigationThreadSelection(
    summarizeSidebarRevision,
  );
  useSidebarPreload(sidebarRef, revision);
  useSidebarScrollJankMonitor(sidebarRef, hiddenHosted);

  const preloadOff =
    useLiteMode() || hiddenHosted || isCompactViewport || isPointerCoarse;
  useShortcutTargetPreload(
    sidebarRef,
    activeProjectId,
    activeThreadId,
    revision,
    preloadOff,
  );
  useDirectorThreadWarmup(
    sidebarRef,
    activeThreadId,
    preloadOff,
    replacement.kind === "plugin",
  );

  const shortcutKeysById = useSidebarShortcutNavigation({
    sidebarRef,
    activeProjectId,
    activeThreadId,
    isHidden: hiddenHosted,
    closeOnMobile,
  });

  const openNewChat = useCallback(() => {
    closeOnMobile();
    setComposeIntent();
    void navigate(getRootComposeRoutePath());
  }, [closeOnMobile, navigate, setComposeIntent]);

  const defaultThreadList = (
    <ProjectList
      onNewProject={
        quickCreate.isAvailable ? quickCreate.openCreateDialog : undefined
      }
      onProjectSelect={closeOnMobile}
      isCreatingProject={quickCreate.isCreating}
    />
  );

  const innerContent = (
    <>
      <SidebarTopReserveRow testId="app-sidebar-top-reserve-row" />
      {getRoomDesktopInfo() !== null ? (
        <OptionalLazy>
          <LazyViewingMacBar />
        </OptionalLazy>
      ) : null}
      <SidebarNavigationRegion
        compactCustomizeMode={customizeActive}
        onCompactCustomizeModeChange={setCustomizeMode}
        onNavigate={closeOnMobile}
        splitEnabled
        newThreadSplit={newThreadSplit}
        onNewChat={openNewChat}
        onSearchThreads={closeOnMobile}
      />
      <div
        aria-hidden="true"
        className={cn(
          "room-sidebar-hairline mx-2 my-2 shrink-0",
          customizeActive && "hidden",
        )}
        data-testid="app-sidebar-navigation-divider"
      />
      {replacement.kind === "plugin" ? (
        <PluginThreadListTopSlot hidden={customizeActive} />
      ) : null}
      {customizeActive ? null : <SidebarNeedsYou onNavigate={closeOnMobile} />}
      <SidebarContent
        // The footer's Archived list shrinks before the threads do.
        className={cn("min-h-24", customizeActive && "hidden")}
        aria-hidden={customizeActive ? true : undefined}
        inert={customizeActive ? true : undefined}
        onPointerLeave={closePurposeCard}
        onScroll={closePurposeCard}
      >
        {replacement.kind === "plugin" ? (
          <TopSlotAboveContext.Provider value>
            <Suspense fallback={defaultThreadList}>
              <LazyPluginThreadList
                replacement={replacement}
                original={defaultThreadList}
                searchQuery=""
                onNavigate={closeOnMobile}
              />
            </Suspense>
          </TopSlotAboveContext.Provider>
        ) : (
          <>
            {defaultThreadList}
            {isCompactViewport ? null : (
              <OptionalLazy>
                <LazyGhostChats />
              </OptionalLazy>
            )}
          </>
        )}
      </SidebarContent>
      {hiddenHosted ? null : <SidebarPurposeHoverCardHost />}
      <SidebarFooterRegion
        compactCustomizeActive={customizeActive}
        isCompactViewport={isCompactViewport}
        isHiddenHostedBody={hiddenHosted}
        settingsRoutePath={settingsRoutePath}
        closeOnMobile={closeOnMobile}
      />
      <SidebarResizeHandle
        testId="app-sidebar-resize-handle"
        isResizing={isResizing}
        onMouseDown={onResizeMouseDown}
      />
    </>
  );

  return (
    <SidebarThreadShortcutKeysContext.Provider value={shortcutKeysById}>
      {mobileHosted ? (
        <div
          ref={sidebarRef}
          data-testid="app-sidebar-body"
          hidden={mobileHosted.hidden}
          className="flex min-h-0 flex-1 flex-col"
        >
          {innerContent}
        </div>
      ) : (
        <Sidebar ref={sidebarRef}>{innerContent}</Sidebar>
      )}
    </SidebarThreadShortcutKeysContext.Provider>
  );
}
