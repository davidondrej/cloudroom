import { useCallback, useContext, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useAtomValue } from "jotai";
import type { Thread, ThreadPurpose } from "@cloudroom/domain";
import { Button } from "@cloudroom/shared-ui/button";
import { CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Pill } from "@cloudroom/shared-ui/pill";
import { Tooltip, TooltipContent, TooltipTrigger } from "@cloudroom/shared-ui/tooltip";
import { useAppCommandHandler, useAppCommandShortcut } from "@/components/commands/AppCommandProvider";
import { AppCommandShortcutHint } from "@/components/commands/AppCommandShortcutHint";
import {
  AppPageHeader,
  COMPACT_SHELF_HIDDEN_PAGE_HEADER_ACTIONS_CLASS,
  HEADER_ICON_BUTTON_CLASS,
  HEADER_PANE_ACTION_ICON_BUTTON_CLASS,
} from "@/components/layout/AppPageHeader";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import { RIGHT_PANEL_TOGGLE_ICON_NAME, SecondaryPanelHostLayoutContext } from "@/components/right-panel/shell/panel-tokens";
import { useInlineThreadTitle } from "@/components/thread/InlineThreadTitle";
import { useThreadActions } from "@/components/thread/ThreadActionsProvider";
import { ThreadPurposeHoverCard } from "@/components/thread/ThreadPurposeHoverCard";
import { ThreadTitleMentions } from "@/components/thread/ThreadTitleMentions";
import { ScanProgress } from "@/components/thread/scan-progress/ScanProgress";
import type { ThreadTimelineUnreadDividerPlacement } from "@/components/thread/timeline";
import { ThreadTimelineSurface, type ThreadTimelineSurfaceProps } from "@/components/thread/timeline/ThreadTimelineSurface";
import { ScrollToPromptButton } from "@/components/thread/toc/ScrollToPromptButton";
import { ThreadTableOfContents } from "@/components/thread/toc/ThreadTableOfContents";
import { useBottomAnchoredScroll } from "@/components/ui/bottom-anchored-scroll-body.js";
import { CONTEXT_INACTIVE_TEXT_CLASS, CONTEXT_SELECTION_SURFACE_CLASS } from "@/components/ui/context-selection";
import { PageShell } from "@/components/ui/page-shell.js";
import { ScrollToBottomButton } from "@/components/ui/scroll-to-bottom-button.js";
import {
  getRoomDesktopInfo,
  MACOS_APP_REGION_NO_DRAG_CLASS,
  MACOS_WINDOW_NO_DRAG_CLASS,
  shouldUseMacosDesktopChrome,
} from "@/lib/room-desktop";
import { dimInactiveSplitsAtom } from "@/lib/split/state";
import { usePaneContext } from "./pane-context";
import { PaneMaximizeButton } from "./pane-maximize-button";

export function ThreadArchiveCommandHandler({ thread }: { thread: Thread }) {
  const { isFocused } = usePaneContext();
  const { archiveThreadAndChildren } = useThreadActions();
  useAppCommandHandler("thread.archive", () => {
    if (!isFocused || thread.archivedAt !== null) return false;
    archiveThreadAndChildren(thread);
    return true;
  });
  return null;
}

export function ThreadRenameCommandHandler({ thread }: { thread: Thread }) {
  const { isFocused } = usePaneContext();
  const { requestRename } = useThreadActions();
  useAppCommandHandler("thread.rename", () => {
    if (!isFocused) return false;
    requestRename(thread);
    return true;
  });
  return null;
}

export function ThreadTimelineScrollToBottomButton({ active }: { active: boolean }) {
  const scroll = useBottomAnchoredScroll();
  if (!scroll) return null;
  return <ScrollToBottomButton visible={!scroll.isAtBottom} active={active} onClick={scroll.scrollToBottom} />;
}

export interface ThreadTimelinePaneProps extends ThreadTimelineSurfaceProps {
  canSpawnChild: boolean;
  footer: ReactNode;
  hasOlderTimelineRows: boolean;
  isLoadingOlderTimelineRows: boolean;
  isStopping: boolean;
  onLoadOlderRows: () => void;
  resolveMentionLink: PromptMentionLinkResolver;
  stoppingAnchorAt: number;
  unreadDividerAutoScroll: boolean;
  unreadDividerPlacement: ThreadTimelineUnreadDividerPlacement | null;
}

export function ThreadTimelinePane({ footer, ...surface }: ThreadTimelinePaneProps) {
  const [targetRowId, setTargetRowId] = useState<string | null>(null);
  return (
    <div data-thread-window="" data-wallpaper="thread" className="flex h-full min-h-0 min-w-0 flex-col overflow-clip">
      <PageShell
        key={surface.threadId}
        scrollBehavior="bottom-anchor"
        scrollAnchorThreadId={surface.threadId}
        shellClassName="!mx-0 !mt-0 md:!mx-0 md:!mt-0"
        contentClassName="gap-2 pt-4"
        footerClassName="chat-prompt-box"
        footer={footer}
        scrollOverlay={
          <>
            <ScrollToPromptButton timelineRows={surface.timelineRows} onNavigateToRow={setTargetRowId} />
            <ThreadTableOfContents
              contextBoundarySeq={surface.contextBoundarySeq}
              threadId={surface.threadId}
              timelineRows={surface.timelineRows}
              hasOlderTimelineRows={surface.hasOlderTimelineRows}
              loadOlderTimelineRows={surface.onLoadOlderRows}
              onNavigateToRow={setTargetRowId}
            />
          </>
        }
      >
        <ThreadTimelineSurface
          {...surface}
          timelineNavigationTargetRowId={targetRowId}
          leadingContent={
            <>
              {surface.leadingContent}
              <ScanProgress threadId={surface.threadId} />
            </>
          }
        />
      </PageShell>
    </div>
  );
}

export function ThreadDetailHeader({
  actionsMenu,
  childPillLabel,
  isExperiment = false,
  isSecondaryPanelOpen,
  onClosePane,
  onToggleSecondaryPanel,
  onStartSideChat,
  pluginActions,
  shareButton,
  threadId,
  threadPurpose = null,
  threadTitle,
}: {
  actionsMenu: ReactNode;
  childPillLabel: "child" | "side chat" | null;
  isExperiment?: boolean;
  isSecondaryPanelOpen: boolean;
  onClosePane?: () => void;
  onToggleSecondaryPanel: () => void;
  onStartSideChat?: () => void;
  pluginActions?: ReactNode;
  shareButton?: ReactNode;
  threadId: string;
  threadPurpose?: ThreadPurpose | null;
  threadTitle: string;
}) {
  const isCompact = useIsCompactViewport();
  const { renameThread } = useThreadActions();
  const onCommitRename = useCallback((next: string) => renameThread(threadId, next), [renameThread, threadId]);
  const { editor, isEditing, startEditing } = useInlineThreadTitle({ onCommit: onCommitRename, resetKey: threadId, title: threadTitle });

  const [desktopInfo] = useState(getRoomDesktopInfo);
  const macChrome = shouldUseMacosDesktopChrome(desktopInfo);
  const dimsInactive = useAtomValue(dimInactiveSplitsAtom);
  const panelShortcut = useAppCommandShortcut("panel.toggle");
  const pane = usePaneContext();
  const hostPanelOpen = useContext(SecondaryPanelHostLayoutContext)?.isOpen === true;
  const isSplitHeader = pane.beginPaneDrag !== undefined;
  const showPanelToggle = pane.secondaryPanelHost === null && (!isSecondaryPanelOpen || isCompact);
  const panelLabel = isSecondaryPanelOpen ? "Hide right panel" : "Show right panel";

  const onTitlePointerDown = (event: ReactPointerEvent) => {
    if (!isEditing && pane.beginPaneDrag && event.button === 0) pane.beginPaneDrag(event, threadTitle);
  };

  return (
    <AppPageHeader
      compact
      isWindowDragRegion={pane.isTopRow}
      ownsWindowTopLeft={pane.ownsWindowTopLeft}
      className={pane.beginPaneDrag ? "z-[21]" : undefined}
      center={
        <>
          {isExperiment && <Icon name="Beaker" aria-label="Experiment" className="cloud-icon-sidebar size-3.5 shrink-0" />}
          <div
            data-pane-header-focus-tab={isSplitHeader && pane.isFocused ? "" : undefined}
            className={cn(
              "relative min-w-0",
              isSplitHeader && "-my-1 -ml-2 rounded-md px-2 py-1",
              isSplitHeader && pane.isFocused && CONTEXT_SELECTION_SURFACE_CLASS,
            )}
          >
            <ThreadPurposeHoverCard purpose={isEditing ? null : threadPurpose} threadId={threadId}>
              <p
                className={cn(
                  "relative min-w-0 text-xs font-normal text-foreground/70 transition-colors",
                  isEditing ? "overflow-visible" : "room-thread-title",
                  macChrome && MACOS_WINDOW_NO_DRAG_CLASS,
                  isSplitHeader && !pane.isFocused && dimsInactive && CONTEXT_INACTIVE_TEXT_CLASS,
                  pane.beginPaneDrag && !isEditing && "cursor-grab touch-none select-none",
                )}
                onDoubleClick={() => {
                  if (!isEditing) startEditing();
                }}
                onPointerDown={pane.beginPaneDrag ? onTitlePointerDown : undefined}
              >
                {isEditing ? editor : <ThreadTitleMentions title={threadTitle} />}
              </p>
            </ThreadPurposeHoverCard>
          </div>
          {childPillLabel && (
            <Pill variant="outline" size="sm">
              {childPillLabel}
            </Pill>
          )}
          {actionsMenu != null && (
            <span
              data-testid="thread-detail-header-actions-menu"
              className={cn("flex items-center", COMPACT_SHELF_HIDDEN_PAGE_HEADER_ACTIONS_CLASS, macChrome && MACOS_WINDOW_NO_DRAG_CLASS)}
            >
              {actionsMenu}
            </span>
          )}
          <span data-thread-header-left-slot={threadId} className={cn("flex shrink-0 items-center empty:hidden", macChrome && MACOS_WINDOW_NO_DRAG_CLASS)} />
        </>
      }
      actions={
        <>
          <div className="flex items-center gap-1" data-thread-header-workflow-actions="">
            {shareButton}
            {pluginActions}
          </div>
          <div className="relative ml-1 flex items-center gap-0.5" data-thread-header-pane-actions="">
            {onStartSideChat && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label="Side chat"
                    onClick={onStartSideChat}
                    className={cn(
                      HEADER_ICON_BUTTON_CLASS,
                      CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS,
                      "absolute right-0 top-full z-20 mt-2",
                      macChrome && MACOS_APP_REGION_NO_DRAG_CLASS,
                    )}
                  >
                    <Icon name="SideChat" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="left">Side chat</TooltipContent>
              </Tooltip>
            )}
            {showPanelToggle && (
              <span className="inline-flex items-center gap-1.5">
                <AppCommandShortcutHint shortcut={panelShortcut} />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className={cn(HEADER_ICON_BUTTON_CLASS, CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS)}
                  aria-label={panelShortcut ? `${panelLabel} (${panelShortcut.label})` : panelLabel}
                  aria-keyshortcuts={panelShortcut?.ariaKeyshortcuts}
                  aria-expanded={isSecondaryPanelOpen}
                  onClick={onToggleSecondaryPanel}
                >
                  <Icon name={RIGHT_PANEL_TOGGLE_ICON_NAME} />
                </Button>
              </span>
            )}
            <PaneMaximizeButton />
            {onClosePane && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Close pane"
                onClick={onClosePane}
                className={cn(HEADER_PANE_ACTION_ICON_BUTTON_CLASS, CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS)}
              >
                <Icon name="CloseThreadPane" />
              </Button>
            )}
            {pane.reservesWindowPanelToggle && !hostPanelOpen && <span aria-hidden className={HEADER_ICON_BUTTON_CLASS} />}
          </div>
        </>
      }
    />
  );
}


