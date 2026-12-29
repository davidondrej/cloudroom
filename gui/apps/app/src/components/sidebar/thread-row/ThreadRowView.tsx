import {
  hasThreadListWorkingActivity,
  isBusyThread,
  NO_COLLAPSED_CHILD_ACTIVITY,
  type CollapsedChildActivity,
  getThreadRoutePath,
} from "@cloudroom/client-core";
import { cloudGitEnvironmentId, type ThreadListEntry } from "@cloudroom/domain";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useQueryClient } from "@tanstack/react-query";
import { useAtomValue, useSetAtom, useStore } from "jotai";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEventHandler,
  type PointerEventHandler,
} from "react";
import { Link } from "react-router";
import { macIsOff } from "@/cloud/cloud-mode";
import { getThreadConversationCollapsedAtom } from "@/components/right-panel/store/panel-prefs";
import { harnessIconModeAtom } from "@/components/settings/HarnessIconsSetting";
import { useInlineThreadTitle } from "@/components/thread/InlineThreadTitle";
import { ThreadActionsContextMenu } from "@/components/thread/ThreadActionsMenu";
import { useThreadActions } from "@/components/thread/ThreadActionsProvider";
import {
  enterSidebarPurposeCard,
  leaveSidebarPurposeCard,
  useSidebarPurposeCard,
} from "@/components/thread/ThreadPurposeHoverCard";
import {
  ThreadTitleMentions,
  useSidebarProjectName,
  useThreadTitleDisplayText,
} from "@/components/thread/ThreadTitleMentions";
import { SidebarStickyTier } from "@/components/ui/sidebar.js";
import { SIDEBAR_HOVER_ACTIONS_INSET_CLASS } from "@/components/ui/sidebar-hover-actions.js";
import type { ConsumeDragClickSuppression } from "@/components/ui/use-drag-click-suppression";
import { invalidateEnvironmentWorkspaceStateQueries } from "@/hooks/cache-owners/environment-cache-effects";
import {
  useCloudLock,
  useTeleportDirection,
} from "@/hooks/queries/cloudroom-queries";
import { usePrefetchThreadOnHover } from "@/hooks/queries/thread-queries";
import { useCloudThreadRowWake } from "@/hooks/useCloudThreadWake";
import { useComposedRefs } from "@/hooks/useComposedRefs";
import { useHasFailedVoice } from "@/hooks/useUnsentVoice";
import { useComputerUseActivity } from "@/lib/computer-use-active";
import { useStartedByLoop } from "@/lib/loop-threads";
import { usePluginThreadRowStatus } from "@/lib/plugins/row-status";
import { getThreadDisplayTitle } from "@/lib/threads/threads";
import { usePaneContentSplitIndicator } from "../paneContentSplitIndicator";
import { SidebarChildToggleChevron } from "../SidebarChildToggleChevron";
import { showLoopMarkAtom } from "../sidebarCollapsedAtoms";
import { getSidebarThreadRowPaddingLeft } from "../sidebarRowClasses";
import type { ThreadRowNestDrop } from "../sidebarThreadRowDroppable";
import { useSidebarThreadShortcut } from "../sidebarThreadShortcuts";
import type { SidebarSortableDragBindings } from "../sortableMotion";
import { useThreadRowSplitDrag } from "../useThreadRowSplitDrag";
import { ThreadRowLeadingVisual, ThreadTitleMark } from "./leading-icon";
import {
  buildThreadRowAccessibleLabel,
  buildThreadRowIndicatorState,
  composeThreadRowClasses,
  consumeSidebarTitleDoubleClick,
  formatCreditBurnSubtitle,
  visibleCreditBurn,
  type CreditBurnSummary,
} from "./row-interactions";
import {
  resolveThreadTrailingIndicatorStatus,
  type HardwareWaitingDescriptor,
} from "./status-glyphs";
import { ThreadRowTrailingSlot } from "./ThreadRowTrailingSlot";

interface ThreadRowCommonOptions {
  depth: number;
  isCompact: boolean;
  consumeClickSuppression?: ConsumeDragClickSuppression;
  dragBindings?: SidebarSortableDragBindings;
  nestDrop?: ThreadRowNestDrop;
}

export type ThreadRowOptions =
  | (ThreadRowCommonOptions & { kind: "default" })
  | (ThreadRowCommonOptions & {
      kind: "parent";
      isCollapsed: boolean;
      childCount: number;
      childActivity: CollapsedChildActivity;
      stickyLevel?: number;
      onToggleCollapsed: (threadId: string) => void;
    });

export interface ThreadRowProps {
  projectId: string;
  thread: ThreadListEntry;
  crossProjectId: string | null;
  isActive: boolean;
  hasComposerDraft: boolean;
  onProjectSelect?: () => void;
  options: ThreadRowOptions;
}

function useRowPurposeHover(
  threadId: string,
  purposeCard: ReturnType<typeof useSidebarPurposeCard>,
  isEditing: boolean,
  onRevealActions: () => void,
) {
  const store = useStore();
  const activeCard = isEditing ? null : purposeCard;

  useEffect(() => {
    if (!activeCard) {
      leaveSidebarPurposeCard(store, threadId);
    }
    return () => leaveSidebarPurposeCard(store, threadId);
  }, [activeCard, store, threadId]);

  const onPointerEnter = useCallback<PointerEventHandler<HTMLElement>>(
    (event) => {
      onRevealActions();
      if (activeCard && event.pointerType !== "touch") {
        enterSidebarPurposeCard(
          store,
          threadId,
          activeCard,
          event.currentTarget,
        );
      }
    },
    [activeCard, onRevealActions, store, threadId],
  );

  const onPointerLeave = useCallback<PointerEventHandler<HTMLElement>>(
    (event) => {
      if (event.pointerType !== "touch") {
        leaveSidebarPurposeCard(store, threadId);
      }
    },
    [store, threadId],
  );

  return { onPointerEnter, onPointerLeave };
}

export function ThreadRowView({
  projectId,
  thread,
  crossProjectId,
  isActive,
  hasComposerDraft,
  onProjectSelect,
  options,
  waiting,
  burn,
}: ThreadRowProps & {
  waiting: HardwareWaitingDescriptor | null;
  burn: CreditBurnSummary | null;
}) {
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [actionsMounted, setActionsMounted] = useState(false);

  const queryClient = useQueryClient();
  const isPointerCoarse = usePointerCoarse();
  const { renameThread } = useThreadActions();
  const setConversationCollapsed = useSetAtom(
    getThreadConversationCollapsedAtom(thread.id),
  );
  const shortcut = useSidebarThreadShortcut(thread.id);
  const prefetchHandlers = usePrefetchThreadOnHover(thread.id);
  const pluginRowStatus = usePluginThreadRowStatus(thread.id);
  const harnessIconMode = useAtomValue(harnessIconModeAtom);
  const purposeCard = useSidebarPurposeCard(thread.id, thread.purpose ?? null);
  const isLoopThread = useStartedByLoop(thread.id);
  const showLoopMark = useAtomValue(showLoopMarkAtom) && isLoopThread;
  const hasFailedVoice = useHasFailedVoice(thread.id);
  const locked = useCloudLock(thread.executionTarget) !== null;
  const computerUse = useComputerUseActivity(thread.id);
  const teleportDirection = useTeleportDirection(thread);

  const rawTitle = getThreadDisplayTitle(thread);
  const displayTitle = useThreadTitleDisplayText(rawTitle);
  const crossProjectName = useSidebarProjectName(crossProjectId);
  const crossProjectTooltip =
    crossProjectId === null
      ? null
      : crossProjectName
        ? `In project ${crossProjectName}`
        : "In another project";

  const commitRename = useCallback(
    (nextTitle: string) => renameThread(thread.id, nextTitle),
    [renameThread, thread.id],
  );
  const { editor, isEditing, startEditing } = useInlineThreadTitle({
    onCommit: commitRename,
    resetKey: thread.id,
    title: rawTitle,
  });

  const beginInlineRename = useCallback(
    (event: { preventDefault: () => void; stopPropagation: () => void }) => {
      event.preventDefault();
      event.stopPropagation();
      startEditing();
    },
    [startEditing],
  );

  const splitIndicator = usePaneContentSplitIndicator(
    { kind: "thread", projectId, threadId: thread.id },
    true,
  );
  const splitDrag = useThreadRowSplitDrag({
    projectId,
    threadId: thread.id,
    title: displayTitle,
  });
  const canOpenInSplit = splitDrag.onPointerDown !== undefined;

  const parentMeta = options.kind === "parent" ? options : null;
  const isParentCollapsed = parentMeta?.isCollapsed ?? false;
  const hasChildren = (parentMeta?.childCount ?? 0) > 0;
  const hasHiddenChildren =
    parentMeta !== null && isParentCollapsed && hasChildren;
  const childActivity =
    parentMeta?.childActivity ?? NO_COLLAPSED_CHILD_ACTIVITY;

  // A thread family burning credits fast gets a small red second line and a red loader (David, 2026-12-24, design 6B,
  // docs/scopes/credit-burn.md) while it works. A GPU or resize row wins.
  const burnLine = formatCreditBurnSubtitle(
    visibleCreditBurn(
      thread.id,
      burn,
      isBusyThread(thread) || childActivity.working,
    ),
    waiting,
  );
  // A two-line row would break the pinned stack, so it scrolls like a normal row.
  const stickyLevel = burnLine ? undefined : parentMeta?.stickyLevel;

  const { state: indicatorState, threadUnreadSuccess } =
    buildThreadRowIndicatorState({
      thread,
      hasComposerDraft,
      hasFailedVoice,
      hasChildren,
      hasHiddenChildren,
      childActivity,
    });

  // Any other wait (question, approval, API key form, a folded subagent) gets a soft yellow row
  // with a "Needs you" chip instead of the grey "?" (David, 2026-11-13, design Y3). One line, so it still pins.
  const needsYou =
    !waiting && !isActive && indicatorState.hasPendingInteraction;
  const isFlagged = waiting !== null || needsYou;
  // A Local thread shown while the Mac is off: read-only, so no actions, menus, renames or dragging.
  const isMacOffReadOnly = macIsOff() && thread.executionTarget !== "cloud";

  const trailingResolution = resolveThreadTrailingIndicatorStatus(
    indicatorState,
    pluginRowStatus,
  );
  const splitWorking = hasThreadListWorkingActivity(
    indicatorState,
    pluginRowStatus?.tone === "running",
  );
  const splitAriaLabel = trailingResolution.accessibleLabel
    ? `${displayTitle} — open in split; ${trailingResolution.accessibleLabel}`
    : `${displayTitle} — open in split`;

  const computerUseActive = computerUse !== null;
  const computerUseLabel = computerUse
    ? computerUse.appName
      ? `Using ${computerUse.appName}`
      : "Using your computer"
    : null;

  const accessibleLinkLabel = buildThreadRowAccessibleLabel({
    labelTitle: displayTitle,
    waiting,
    needsYou,
    computerUseLabel,
    burnLine,
    hasComposerDraft,
  });

  const effectiveDragBindings = isMacOffReadOnly
    ? undefined
    : options.dragBindings;
  const nestState = options.nestDrop?.state ?? null;
  const reorderPlacement = options.nestDrop?.reorderPlacement ?? null;

  const mergedContainerRef = useComposedRefs<HTMLDivElement>(
    effectiveDragBindings?.setActivatorNodeRef,
    options.nestDrop?.setNodeRef,
  );

  const rowClasses = composeThreadRowClasses({
    isCompact: options.isCompact,
    isActive,
    stickyLevel,
    flagged: isFlagged,
    computerUseActive,
    openInSplit: splitIndicator.isOpenInSplit,
    draggable: Boolean(
      effectiveDragBindings && !effectiveDragBindings.disabled,
    ),
    nestTargetState: nestState,
    reorderPlacement,
    waiting,
    burnLine,
    needsYou,
  });

  const mountHoverControls = useCallback(() => setActionsMounted(true), []);
  const purposeHover = useRowPurposeHover(
    thread.id,
    purposeCard,
    isEditing,
    mountHoverControls,
  );

  const handleClickCapture = useCallback<MouseEventHandler<HTMLDivElement>>(
    (event) => {
      if (options.consumeClickSuppression?.()) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    [options],
  );

  const anchorRef = useRef<HTMLAnchorElement>(null);
  const showCloudBadge =
    thread.executionTarget === "cloud" &&
    (!thread.teleport ||
      thread.teleport.phase === "complete" ||
      thread.teleport.phase === "cancelled");
  const wakeCloudOnPress = useCloudThreadRowWake(
    thread.id,
    showCloudBadge && !isEditing,
  );

  const anyMenuOpen = dropdownOpen || contextMenuOpen;
  const shouldRenderHoverControls =
    actionsMounted || anyMenuOpen || isPointerCoarse;

  const activateAnchor = useCallback(() => {
    anchorRef.current?.click();
  }, []);

  const handleLinkClick: MouseEventHandler<HTMLAnchorElement> = (event) => {
    if (isEditing) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    setConversationCollapsed(false);
    if (canOpenInSplit && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      splitDrag.openInSplit();
      return;
    }
    if (
      !isMacOffReadOnly &&
      // Shortcut clicks (detail 0) never count as a double-click.
      event.detail > 0 &&
      consumeSidebarTitleDoubleClick(thread.id)
    ) {
      event.preventDefault();
      event.stopPropagation();
      startEditing();
      return;
    }
    if (isActive) {
      const envId =
        !thread.environmentId && thread.executionTarget === "cloud"
          ? cloudGitEnvironmentId(thread.id)
          : thread.environmentId;
      if (envId) {
        invalidateEnvironmentWorkspaceStateQueries({
          environmentId: envId,
          queryClient,
        });
      }
    }
    onProjectSelect?.();
  };

  const rowChildren = (
    <>
      <Link
        ref={anchorRef}
        to={getThreadRoutePath({ projectId, threadId: thread.id })}
        aria-current={isActive ? "page" : undefined}
        data-sidebar-thread-shortcut-target=""
        data-sidebar-thread-id={thread.id}
        data-sidebar-project-id={projectId}
        data-sidebar-thread-child={thread.parentThreadId ? "" : undefined}
        onPointerEnter={prefetchHandlers.onPointerEnter}
        onPointerLeave={prefetchHandlers.onPointerLeave}
        onMouseDown={wakeCloudOnPress}
        onClick={handleLinkClick}
        onDoubleClick={
          isEditing || isMacOffReadOnly ? undefined : beginInlineRename
        }
        aria-label={accessibleLinkLabel}
        aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
        className="absolute inset-0 rounded-md outline-none ring-sidebar-ring focus-visible:ring-2"
      />

      <span
        className={cn(
          "flex min-w-0 flex-1 items-center gap-1.5",
          // Greyed out, but taps still reach the row link beneath (opacity makes this span paint above it).
          (isMacOffReadOnly || locked) && "pointer-events-none opacity-50",
          !shortcut &&
            !isFlagged &&
            (parentMeta && hasChildren
              ? "pr-7.5 max-md:pointer-coarse:pr-9"
              : SIDEBAR_HOVER_ACTIONS_INSET_CLASS),
        )}
      >
        <ThreadRowLeadingVisual
          thread={thread}
          waiting={waiting}
          teleportDirection={teleportDirection}
          computerUseLabel={computerUseLabel}
          locked={locked}
          showCloudIcon={showCloudBadge}
          harnessIconMode={harnessIconMode}
          showLoopMark={showLoopMark}
          onActivateRow={activateAnchor}
        />

        {isEditing ? (
          <span className="relative z-10 min-w-0 flex-1 overflow-visible">
            {editor}
          </span>
        ) : (
          <span
            className="room-thread-title"
            title={purposeCard ? undefined : displayTitle}
            onDoubleClick={isMacOffReadOnly ? undefined : beginInlineRename}
          >
            <ThreadTitleMentions title={rawTitle} />
          </span>
        )}

        {crossProjectTooltip ? (
          <ThreadTitleMark
            icon="FolderExport"
            label={crossProjectTooltip}
            onClick={activateAnchor}
          />
        ) : null}

        {parentMeta && hasChildren ? (
          <SidebarChildToggleChevron
            isCollapsed={isParentCollapsed}
            expandLabel={`Expand ${displayTitle} threads`}
            collapseLabel={`Collapse ${displayTitle} threads`}
            onToggle={() => parentMeta.onToggleCollapsed(thread.id)}
            revealOnHover={!isParentCollapsed}
          />
        ) : null}
      </span>

      <ThreadRowTrailingSlot
        thread={thread}
        waiting={waiting}
        isFlagged={isFlagged}
        shortcut={shortcut}
        anyMenuOpen={anyMenuOpen}
        shouldRenderHoverControls={shouldRenderHoverControls}
        isMacOffReadOnly={isMacOffReadOnly}
        canOpenInSplit={canOpenInSplit}
        onOpenInSplit={splitDrag.openInSplit}
        onDropdownOpenChange={setDropdownOpen}
        splitMiniMap={splitIndicator.miniMap}
        splitAriaLabel={splitAriaLabel}
        splitWorking={splitWorking}
        indicatorState={indicatorState}
        hideIdleDraftLabel={
          !hasHiddenChildren && trailingResolution.indicatorKind === "draft"
        }
        computerUseActive={computerUseActive}
        lastSenderThreadId={
          threadUnreadSuccess ? thread.lastSenderThreadId : null
        }
        pluginRowStatus={pluginRowStatus}
      />

      {/* Every burn line starts with its number, which is a bit bolder than the words. */}
      {burnLine ? (
        <span className="-mt-[5px] basis-full truncate pr-2 pb-[5px] pl-5 text-xs text-destructive">
          <span className="font-medium tabular-nums">
            {burnLine.slice(0, burnLine.indexOf(" "))}
          </span>
          {burnLine.slice(burnLine.indexOf(" "))}
        </span>
      ) : null}
    </>
  );

  // Pass the concrete DOM element (SidebarStickyTier or div) directly as the child
  // of ThreadActionsContextMenu so Radix ContextMenuTrigger asChild and compact
  // long-press Slot attach onContextMenu and pointer lifecycle listeners directly.
  const surfaceProps = {
    className: rowClasses,
    style: {
      paddingLeft: getSidebarThreadRowPaddingLeft(options.depth),
    } satisfies CSSProperties,
    "data-sidebar-nest-target": nestState ?? undefined,
    "data-sidebar-reorder-placement": reorderPlacement ?? undefined,
    ...effectiveDragBindings?.attributes,
    ...(effectiveDragBindings?.listeners ?? {}),
    onClickCapture: options.consumeClickSuppression
      ? handleClickCapture
      : undefined,
    onFocus: mountHoverControls,
    onPointerEnter: purposeHover.onPointerEnter,
    onPointerLeave: purposeHover.onPointerLeave,
    onPointerDown: splitDrag.onPointerDown,
  };

  const rowElement =
    stickyLevel !== undefined ? (
      <SidebarStickyTier
        ref={mergedContainerRef}
        tier="parent"
        level={stickyLevel}
        {...surfaceProps}
      >
        {rowChildren}
      </SidebarStickyTier>
    ) : (
      <div ref={mergedContainerRef} {...surfaceProps}>
        {rowChildren}
      </div>
    );

  if (isMacOffReadOnly) {
    return rowElement;
  }

  return (
    <ThreadActionsContextMenu
      thread={thread}
      onOpenInSplit={canOpenInSplit ? splitDrag.openInSplit : undefined}
      onOpenChange={setContextMenuOpen}
    >
      {rowElement}
    </ThreadActionsContextMenu>
  );
}
