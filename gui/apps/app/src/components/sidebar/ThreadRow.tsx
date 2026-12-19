import { SidebarRowControls } from "./SidebarRowControls";
import {
  memo,
  useCallback,
  useEffect,
  useState,
  type CSSProperties,
  type MouseEventHandler,
  type PointerEventHandler,
  type ReactNode,
  useRef,
} from "react";
import { useAtomValue, useSetAtom, useStore } from "jotai";
import {
  cloudGitEnvironmentId,
  isPluginPendingInteraction,
  type PendingInteraction,
  type ThreadListEntry,
} from "@cloudroom/domain";
import type { PluginComposerThreadRowStatus } from "@cloudroom/plugin-sdk";
import { getThreadConversationCollapsedAtom } from "@/components/right-panel/store/panel-prefs";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@cloudroom/shared-ui/tooltip";
import { SidebarStickyTier } from "@/components/ui/sidebar.js";
import { Link } from "react-router";
import {
  ThreadActionsContextMenu,
  ThreadActionsMenu,
  ThreadArchiveQuickAction,
} from "@/components/thread/ThreadActionsMenu";
import { useThreadActions } from "@/components/thread/ThreadActionsProvider";
import { useCloudLock, useTeleportDirection, useThreadCreditBurn } from "@/hooks/queries/cloudroom-queries";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { invalidateEnvironmentWorkspaceStateQueries } from "@/hooks/cache-owners/environment-cache-effects";
import { usePrefetchThreadOnHover } from "@/hooks/queries/thread-queries";
import { useCloudThreadRowWake } from "@/hooks/useCloudThreadWake";
import { useHasFailedVoice } from "@/hooks/useUnsentVoice";
import { threadPendingInteractionsQueryKey } from "@/hooks/queries/query-keys";
import { REALTIME_OWNED_NO_FOCUS_QUERY_POLICY } from "@/hooks/queries/query-policies";
import { sdk } from "@/lib/sdk";
import { useInlineThreadTitle } from "@/components/thread/InlineThreadTitle";
import {
  enterSidebarPurposeCard,
  leaveSidebarPurposeCard,
  useSidebarPurposeCard,
} from "@/components/thread/ThreadPurposeHoverCard";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import {
  COARSE_POINTER_COMPACT_ROW_HEIGHT_CLASS,
  COARSE_POINTER_GLYPH_BOX_CLASS,
  COARSE_POINTER_ICON_SIZE_CLASS,
  COARSE_POINTER_ROW_ACTION_SIZE_CLASS,
  COARSE_POINTER_ROW_HEIGHT_CLASS,
} from "@cloudroom/shared-ui/coarse-pointer-sizing";
import {
  SIDEBAR_HOVER_ACTIONS_CLASS,
  SIDEBAR_HOVER_ACTIONS_FADE_CLASS,
  SIDEBAR_HOVER_ACTIONS_INSET_CLASS,
  SIDEBAR_HOVER_ACTIONS_MOBILE_ALWAYS_VALUE,
  SIDEBAR_HOVER_ACTIONS_ROW_CLASS,
} from "@/components/ui/sidebar-hover-actions.js";
import {
  hasActiveBackgroundAgentActivity,
  hasActiveBackgroundCommandActivity,
  hasActiveGoalActivity,
  hasActivePlanModeActivity,
  hasActiveWorkflowActivity,
  isRuntimeBusyThread,
  isUnreadDoneThread,
  getThreadListIndicatorLabel,
  hasThreadListWorkingActivity,
  NO_COLLAPSED_CHILD_ACTIVITY,
  resolveThreadListIndicator,
  type CollapsedChildActivity,
  type ThreadListIndicatorKind,
  type ThreadListIndicatorState,
} from "@cloudroom/client-core";
import { getThreadDisplayTitle } from "@/lib/thread-title";
import { ChildProgressGrid, useHiddenChildCells } from "./ChildProgressGrid";
import { getThreadRoutePath } from "@/lib/route-paths";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { macIsOff } from "@/cloud/cloud-mode";
import { LIST_HOVER_TRANSITION } from "@cloudroom/shared-ui/motion";
import {
  SIDEBAR_NEEDS_YOU_CHIP_CLASS,
  SIDEBAR_ROW_BASE_CLASS,
  SIDEBAR_ROW_GLYPH_SLOT_CLASS,
  SIDEBAR_ROW_INTERACTIVE_STATE_CLASS,
  SIDEBAR_ROW_SELECTED_STATE_CLASS,
  SIDEBAR_CONTROL_BUTTON_CLASS,
  SIDEBAR_ROW_COMPUTER_USE_STATE_CLASS,
  SIDEBAR_ROW_OPEN_IN_SPLIT_STATE_CLASS,
  SIDEBAR_SUCCESS_STATUS_COLOR_CLASS,
  SIDEBAR_SUCCESS_STATUS_DOT_CLASS,
  SIDEBAR_WORKING_STATUS_COLOR_CLASS,
  getSidebarThreadRowPaddingLeft,
} from "./sidebarRowClasses";
import type { ConsumeDragClickSuppression } from "@/components/ui/use-drag-click-suppression";
import type { SidebarSortableDragBindings } from "./sortableMotion";
import { useComposedRefs } from "@/hooks/useComposedRefs";
import type {
  SidebarNestTargetState,
  SidebarReorderPlacement,
  ThreadRowNestDrop,
} from "./sidebarThreadRowDroppable";
import { SidebarChildToggleChevron } from "./SidebarChildToggleChevron";
import { useSidebarThreadShortcut } from "./sidebarThreadShortcuts";
import { SplitPaneMiniMap } from "./SplitPaneMiniMap";
import { usePaneContentSplitIndicator } from "./paneContentSplitIndicator";
import { useThreadRowSplitDrag } from "./useThreadRowSplitDrag";
import { AppCommandShortcutPill } from "@/components/commands/AppCommandShortcutHint";
import {
  ThreadTitleMentions,
  useSidebarProjectName,
  useThreadTitleDisplayText,
} from "@/components/thread/ThreadTitleMentions";
import { pluginIconName } from "@/components/plugin/PluginIcon";
import { useComputerUseActivity } from "@/lib/computer-use-active";
import { usePluginThreadRowStatus } from "@/lib/plugin-thread-row-status";
import { harnessIconModeAtom } from "@/components/settings/HarnessIconsSetting";
import { ProviderIconMark } from "@/components/settings/ProviderIconMark";
import { useSystemProviders } from "@/hooks/queries/system-queries";
import { getProviderIconInfo } from "@/lib/provider-icon";
import { useStartedByLoop } from "@/lib/loop-threads";
import { showLoopMarkAtom } from "./sidebarCollapsedAtoms";

const SIDEBAR_TITLE_DOUBLE_CLICK_MS = 400;

/** A small glyph after the title (other project); a click opens the row, hovering names it. */
function ThreadTitleMark({
  icon,
  label,
  onClick,
}: {
  icon: IconName;
  label: string;
  onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          role="img"
          aria-label={label}
          className="relative top-px z-10 flex shrink-0 items-center text-muted-foreground"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onClick();
          }}
        >
          <Icon name={icon} className="size-3.5" aria-hidden />
        </span>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}

let lastSidebarTitleClick: { at: number; threadId: string } | null = null;

function consumeSidebarTitleDoubleClick(threadId: string): boolean {
  const now = Date.now();
  const previous = lastSidebarTitleClick;
  lastSidebarTitleClick = { at: now, threadId };
  return (
    previous !== null &&
    previous.threadId === threadId &&
    now - previous.at < SIDEBAR_TITLE_DOUBLE_CLICK_MS
  );
}

export function resetSidebarTitleDoubleClickForTest(): void {
  lastSidebarTitleClick = null;
}

interface ThreadRowBaseOptions {
  depth: number;
  isCompact: boolean;
  consumeClickSuppression?: ConsumeDragClickSuppression;
  dragBindings?: SidebarSortableDragBindings;
  nestDrop?: ThreadRowNestDrop;
}

export type ThreadRowOptions =
  | (ThreadRowBaseOptions & {
      kind: "default";
    })
  | (ThreadRowBaseOptions & {
      kind: "parent";
      isCollapsed: boolean;
      childCount: number;
      childActivity: CollapsedChildActivity;
      stickyLevel?: number;
      onToggleCollapsed: (threadId: string) => void;
    });

interface ThreadRowProps {
  projectId: string;
  thread: ThreadListEntry;
  crossProjectId: string | null;
  isActive: boolean;
  hasComposerDraft: boolean;
  onProjectSelect?: () => void;
  options: ThreadRowOptions;
}

type ThreadRowClickCaptureHandler = MouseEventHandler<HTMLDivElement>;

interface ThreadRowContainerArgs {
  children: ReactNode;
  className: string;
  containerRef: (element: HTMLDivElement | null) => void;
  dragBindings?: SidebarSortableDragBindings;
  nestTargetState: SidebarNestTargetState | null;
  reorderPlacement: SidebarReorderPlacement | null;
  onClickCapture?: ThreadRowClickCaptureHandler;
  onFocus?: () => void;
  onPointerEnter?: PointerEventHandler<HTMLElement>;
  onPointerLeave?: PointerEventHandler<HTMLElement>;
  onSplitDragPointerDown?: PointerEventHandler<HTMLElement>;
  stickyLevel?: number;
  style: CSSProperties;
}

const NEST_TARGET_STATE_CLASS: Record<SidebarNestTargetState, string> = {
  valid:
    "bg-sidebar-accent text-sidebar-accent-foreground ring-1 ring-inset ring-sidebar-ring",
  blocked: "ring-1 ring-inset ring-destructive/60",
  unchanged: "ring-1 ring-inset ring-sidebar-border",
};

const REORDER_PLACEMENT_CLASS: Record<SidebarReorderPlacement, string> = {
  before:
    "before:pointer-events-none before:absolute before:inset-x-1 before:-top-px before:h-0.5 before:rounded-full before:bg-sidebar-ring before:content-['']",
  after:
    "after:pointer-events-none after:absolute after:inset-x-1 after:-bottom-px after:h-0.5 after:rounded-full after:bg-sidebar-ring after:content-['']",
};

const WORKING_ACTIVITY_ICONS = {
  workflow: "Workflow",
  "background-agent": "UserRoundPlus",
  "background-command": "Terminal",
  "plan-mode": "ListTodo",
  goal: "Target",
} satisfies Partial<Record<ThreadListIndicatorKind, IconName>>;

const BACKGROUND_ACTIVITY_KINDS: ReadonlySet<ThreadListIndicatorKind> =
  new Set(["workflow", "background-agent", "background-command"]);

const WAITING_ICONS = {
  "waiting-for-input": "CircleQuestion",
  "queued-waiting": "Clock",
} satisfies Partial<Record<ThreadListIndicatorKind, IconName>>;

interface WaitingRequest {
  label: string;
  action: string;
  icon: IconName;
  rowClass: string;
  textClass: string;
  borderClass: string;
}

/**
 * The GPU plugin's cards name themselves in the row, by renderer (plugins/gpu/contract.ts): red for a GPU, yellow for a
 * bigger sandbox (David, 2026-12-17, design 4). Row colors are opaque, so a pinned row never shows rows scrolling under it.
 */
const HARDWARE_WAITING: Record<string, WaitingRequest> = {
  "gpu-approval": {
    label: "Agent wants a GPU",
    action: "Approve GPU",
    icon: "Cpu",
    rowClass:
      "bg-[color-mix(in_oklab,var(--destructive)_10%,var(--sidebar))] hover:bg-[color-mix(in_oklab,var(--destructive)_15%,var(--sidebar))]",
    textClass: "text-destructive-text",
    borderClass: "border-destructive/55",
  },
  "sandbox-resize-approval": {
    label: "Agent wants a bigger sandbox",
    action: "Approve resize",
    icon: "Server",
    rowClass:
      "bg-[color-mix(in_oklab,var(--attention)_8%,var(--sidebar))] hover:bg-[color-mix(in_oklab,var(--attention)_13%,var(--sidebar))]",
    textClass:
      "text-[color-mix(in_oklab,var(--attention)_62%,black)] dark:text-attention/85",
    borderClass: "border-attention/90 dark:border-attention/45",
  },
};

function getHardwareWaiting(
  interactions: PendingInteraction[] = [],
): WaitingRequest | null {
  const card = interactions
    .filter(isPluginPendingInteraction)
    .find(({ origin }) => origin.pluginId === "gpu");
  return (card && HARDWARE_WAITING[card.origin.rendererId]) ?? null;
}

function ThreadDraftIndicator({
  hideIdleLabel = false,
  isWorking,
}: {
  hideIdleLabel?: boolean;
  isWorking: boolean;
}) {
  const label = getThreadListIndicatorLabel(
    isWorking ? "working-draft" : "draft",
  );
  return (
    <Icon
      name="Edit"
      className={cn(
        "pointer-events-none shrink-0",
        COARSE_POINTER_ICON_SIZE_CLASS,
        isWorking
          ? ["animate-shine-icon", SIDEBAR_WORKING_STATUS_COLOR_CLASS]
          : "text-muted-foreground",
      )}
      {...(!isWorking && hideIdleLabel
        ? { "aria-hidden": true }
        : { "aria-label": label ?? undefined })}
    />
  );
}

function PluginThreadRowStatusIndicator({
  status,
}: {
  status: PluginComposerThreadRowStatus;
}) {
  if (status.tone === "running") {
    return (
      <span
        className={cn(
          "inline-flex items-center justify-center motion-safe:animate-pulse",
          COARSE_POINTER_ICON_SIZE_CLASS,
          "text-success",
        )}
      >
        <Icon
          name={pluginIconName(status.icon)}
          className={cn(
            "pointer-events-none shrink-0 animate-shine-icon",
            COARSE_POINTER_ICON_SIZE_CLASS,
            "motion-safe:[animation-duration:1.5s]",
          )}
          aria-label={status.label}
        />
      </span>
    );
  }

  return (
    <Icon
      name={pluginIconName(status.icon)}
      className={cn(
        "pointer-events-none shrink-0",
        COARSE_POINTER_ICON_SIZE_CLASS,
        status.tone === "success"
          ? SIDEBAR_SUCCESS_STATUS_COLOR_CLASS
          : status.tone === "error"
            ? "text-destructive"
            : "text-muted-foreground",
      )}
      aria-label={status.label}
    />
  );
}

function ThreadHarnessIcon({ providerId }: { providerId: string }) {
  const provider =
    useSystemProviders().data?.find((entry) => entry.id === providerId) ?? null;
  const { icon: Mark, ariaLabel } = getProviderIconInfo(
    "agent",
    providerId,
    provider,
  );
  return (
    <span
      role="img"
      aria-label={ariaLabel}
      className="pointer-events-none flex shrink-0 text-muted-foreground"
    >
      {provider === null ? (
        <Mark className="size-3.5" />
      ) : (
        <ProviderIconMark provider={provider} icon={Mark} className="size-3.5" />
      )}
    </span>
  );
}

function getThreadRowStyle(depth: number): CSSProperties {
  return {
    paddingLeft: getSidebarThreadRowPaddingLeft(depth),
  };
}

function renderThreadRowContainer({
  children,
  className,
  containerRef,
  dragBindings,
  nestTargetState,
  onClickCapture,
  onFocus,
  onPointerEnter,
  onPointerLeave,
  onSplitDragPointerDown,
  reorderPlacement,
  stickyLevel,
  style,
}: ThreadRowContainerArgs) {
  const containerProps = {
    className,
    style,
    "data-sidebar-nest-target": nestTargetState ?? undefined,
    "data-sidebar-reorder-placement": reorderPlacement ?? undefined,
    ...dragBindings?.attributes,
    ...(dragBindings?.listeners ?? {}),
    onClickCapture,
    onFocus,
    onPointerEnter,
    onPointerLeave,
    onPointerDown: onSplitDragPointerDown,
  };
  if (stickyLevel !== undefined) {
    return (
      <SidebarStickyTier
        ref={containerRef}
        tier="parent"
        level={stickyLevel}
        {...containerProps}
      >
        {children}
      </SidebarStickyTier>
    );
  }

  return (
    <div ref={containerRef} {...containerProps}>
      {children}
    </div>
  );
}

interface ThreadStatusGlyphProps extends ThreadListIndicatorState {
  hideIdleDraftLabel?: boolean;
  isComputerUseActive?: boolean;
  /** The thread that sent the latest turn's message. Its plugin may color the unread dot (the Director does). */
  lastSenderThreadId?: string | null;
}

export function ThreadStatusGlyph({
  hasPendingInteraction,
  hasUnsubmittedDraft,
  hasUnreadError,
  hasUnreadSuccess,
  hideIdleDraftLabel = false,
  isBackgroundAgentActive,
  isBackgroundCommandActive,
  isComputerUseActive = false,
  isGoalActive,
  isPlanModeActive,
  isRuntimeActive,
  isWaitingOnSubagents,
  isWorkflowActive,
  lastSenderThreadId = null,
  queuedWork,
}: ThreadStatusGlyphProps) {
  const kind = resolveThreadListIndicator({
    hasPendingInteraction,
    hasUnsubmittedDraft,
    hasUnreadError,
    hasUnreadSuccess,
    isBackgroundAgentActive,
    isBackgroundCommandActive,
    isGoalActive,
    isPlanModeActive,
    isRuntimeActive,
    isWaitingOnSubagents,
    isWorkflowActive,
    queuedWork,
  });

  switch (kind) {
    case "unread-error":
    case "queued-failed":
      return (
        <Icon
          name="CircleX"
          className={cn("text-destructive", COARSE_POINTER_ICON_SIZE_CLASS)}
          aria-label={getThreadListIndicatorLabel(kind) ?? undefined}
        />
      );
    case "waiting-for-input":
    case "queued-waiting":
      return (
        <Icon
          name={WAITING_ICONS[kind]}
          className={cn(
            "text-muted-foreground/75",
            COARSE_POINTER_ICON_SIZE_CLASS,
          )}
          aria-label={getThreadListIndicatorLabel(kind) ?? undefined}
        />
      );
    case "working-draft":
      return <ThreadDraftIndicator isWorking />;
    case "waiting-on-subagents":
      return (
        <span
          role="img"
          className="flex"
          aria-label={getThreadListIndicatorLabel(kind) ?? undefined}
        >
          <span className="subagent-grid is-waiting" aria-hidden>
            {[0, 1, 3, 2].map((n, index) => (
              <i
                key={index}
                style={{ "--n": n, "--o": "0ms" } as CSSProperties}
              />
            ))}
          </span>
        </span>
      );
    case "workflow":
    case "background-agent":
    case "background-command":
    case "plan-mode":
    case "goal":
      return (
        <Icon
          name={WORKING_ACTIVITY_ICONS[kind]}
          className={cn(
            !BACKGROUND_ACTIVITY_KINDS.has(kind) && "animate-shine-icon",
            kind === "background-command" && "motion-safe:animate-pulse",
            SIDEBAR_WORKING_STATUS_COLOR_CLASS,
            COARSE_POINTER_ICON_SIZE_CLASS,
          )}
          aria-label={getThreadListIndicatorLabel(kind) ?? undefined}
        />
      );
    case "runtime":
      return (
        <Icon
          name="Loading"
          className={cn(
            "animate-spin",
            isComputerUseActive
              ? "bb-sidebar-computer-use-spinner"
              : SIDEBAR_WORKING_STATUS_COLOR_CLASS,
            COARSE_POINTER_ICON_SIZE_CLASS,
          )}
          aria-label={getThreadListIndicatorLabel(kind) ?? undefined}
        />
      );
    case "draft":
      return (
        <ThreadDraftIndicator
          hideIdleLabel={hideIdleDraftLabel}
          isWorking={false}
        />
      );
    case "unread-success":
      return (
        <span
          data-last-sender-thread-id={lastSenderThreadId ?? undefined}
          className={SIDEBAR_SUCCESS_STATUS_DOT_CLASS}
          aria-label={getThreadListIndicatorLabel(kind) ?? undefined}
        />
      );
    case "none":
      return null;
  }
}

interface CollapsedThreadStatusGlyphProps {
  activity: CollapsedChildActivity;
  pluginStatus?: PluginComposerThreadRowStatus | null;
}

export function CollapsedThreadStatusGlyph({
  activity,
  pluginStatus = null,
}: CollapsedThreadStatusGlyphProps) {
  const statusProps: ThreadListIndicatorState = {
    hasPendingInteraction: activity.pending,
    hasUnsubmittedDraft: activity.hasUnsubmittedDraft,
    hasUnreadError: activity.unreadError,
    hasUnreadSuccess: activity.unread,
    isBackgroundAgentActive: activity.backgroundAgent,
    isBackgroundCommandActive: activity.backgroundCommand,
    isGoalActive: activity.goal,
    queuedWork: "none",
    isPlanModeActive: activity.planMode,
    isRuntimeActive: activity.runtimeWorking,
    isWorkflowActive: activity.workflow,
  };
  const { pluginStatusIsVisible } = resolveThreadTrailingIndicatorStatus(
    statusProps,
    pluginStatus,
  );

  if (pluginStatusIsVisible && pluginStatus) {
    return <PluginThreadRowStatusIndicator status={pluginStatus} />;
  }

  return <ThreadStatusGlyph {...statusProps} />;
}
type ThreadTrailingIndicatorProps = ThreadStatusGlyphProps & {
  pluginStatus: PluginComposerThreadRowStatus | null;
};

interface ThreadTrailingIndicatorResolution {
  accessibleLabel: string | null;
  indicatorKind: ReturnType<typeof resolveThreadListIndicator>;
  pluginStatusIsVisible: boolean;
}

function resolveThreadTrailingIndicatorStatus(
  statusProps: ThreadStatusGlyphProps,
  pluginStatus: PluginComposerThreadRowStatus | null,
): ThreadTrailingIndicatorResolution {
  const indicatorKind = resolveThreadListIndicator(statusProps);
  const pluginStatusIsVisible =
    pluginStatus !== null &&
    indicatorKind !== "runtime" &&
    indicatorKind !== "unread-error" &&
    indicatorKind !== "waiting-for-input";

  return {
    accessibleLabel: pluginStatusIsVisible
      ? pluginStatus.label
      : getThreadListIndicatorLabel(indicatorKind),
    indicatorKind,
    pluginStatusIsVisible,
  };
}

function ThreadTrailingIndicator({
  pluginStatus,
  ...statusProps
}: ThreadTrailingIndicatorProps) {
  const { indicatorKind, pluginStatusIsVisible } =
    resolveThreadTrailingIndicatorStatus(statusProps, pluginStatus);

  if (indicatorKind === "none" && !pluginStatusIsVisible) {
    return null;
  }

  return (
    <span
      data-sidebar-thread-trailing-indicator=""
      className={cn(
        SIDEBAR_ROW_GLYPH_SLOT_CLASS,
        COARSE_POINTER_GLYPH_BOX_CLASS,
      )}
    >
      {pluginStatusIsVisible && pluginStatus ? (
        <PluginThreadRowStatusIndicator status={pluginStatus} />
      ) : (
        <ThreadStatusGlyph {...statusProps} />
      )}
    </span>
  );
}

type CreditBurn = { credits: number; subagents: number };

function ThreadRowComponent({
  projectId,
  thread,
  crossProjectId,
  isActive,
  hasComposerDraft,
  onProjectSelect,
  options,
  waiting,
  burn,
}: ThreadRowProps & { waiting: WaitingRequest | null; burn: CreditBurn | null }) {
  const [isDropdownActionsOpen, setIsDropdownActionsOpen] = useState(false);
  const [isContextActionsOpen, setIsContextActionsOpen] = useState(false);
  const { renameThread } = useThreadActions();
  const setConversationCollapsed = useSetAtom(
    getThreadConversationCollapsedAtom(thread.id),
  );
  const shortcut = useSidebarThreadShortcut(thread.id);
  const prefetchOnHover = usePrefetchThreadOnHover(thread.id);
  const pluginThreadRowStatus = usePluginThreadRowStatus(thread.id);
  const harnessIconMode = useAtomValue(harnessIconModeAtom);
  const sidebarCard = useSidebarPurposeCard(thread.id, thread.purpose ?? null);
  const showActive = isActive;
  const startedByLoop = useStartedByLoop(thread.id);
  const showLoopMark = useAtomValue(showLoopMarkAtom) && startedByLoop;
  const hasPendingInteraction = thread.hasPendingInteraction;
  const hasFailedVoice = useHasFailedVoice(thread.id);
  const threadRuntimeBusy = isRuntimeBusyThread(thread);
  const threadWorkflowActive = hasActiveWorkflowActivity(thread);
  const threadBackgroundAgentActive = hasActiveBackgroundAgentActivity(thread);
  const threadBackgroundCommandActive =
    hasActiveBackgroundCommandActivity(thread);
  const threadPlanModeActive = hasActivePlanModeActivity(thread);
  const threadGoalActive = hasActiveGoalActivity(thread);
  const threadUnreadDone = isUnreadDoneThread(thread);
  const threadUnreadError = threadUnreadDone && thread.status === "error";
  const threadUnreadSuccess = threadUnreadDone && !threadUnreadError;
  const queryClient = useQueryClient();
  const threadTitle = getThreadDisplayTitle(thread);
  const labelTitle = useThreadTitleDisplayText(threadTitle);
  const crossProjectName = useSidebarProjectName(crossProjectId);
  const crossProjectLabel =
    crossProjectId === null
      ? null
      : crossProjectName
        ? `In project ${crossProjectName}`
        : "In another project";
  const handleRename = useCallback(
    (nextTitle: string) => {
      renameThread(thread.id, nextTitle);
    },
    [renameThread, thread.id],
  );
  const { editor, isEditing, startEditing } = useInlineThreadTitle({
    onCommit: handleRename,
    resetKey: thread.id,
    title: threadTitle,
  });
  const startTitleEditing = useCallback(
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
  const { onPointerDown: onSplitDragPointerDown, openInSplit } =
    useThreadRowSplitDrag({
      projectId,
      threadId: thread.id,
      title: labelTitle,
    });
  const splitAvailable = onSplitDragPointerDown !== undefined;
  const parentOptions = options.kind === "parent" ? options : null;
  const isParentRow = parentOptions !== null;
  const isParentCollapsed = parentOptions?.isCollapsed ?? false;
  const childCount = parentOptions?.childCount ?? 0;
  const childActivity =
    parentOptions?.childActivity ?? NO_COLLAPSED_CHILD_ACTIVITY;
  const hasChildren = childCount > 0;
  const hasHiddenChildren = isParentRow && isParentCollapsed && hasChildren;
  // A thread family burning credits fast gets a red second line and a red bottom edge (David, 2026-11-23, design D2,
  // docs/scopes/credit-burn.md). A GPU or resize row wins.
  const burnLine =
    burn && !waiting
      ? burn.subagents > 0
        ? `${burn.subagents} subagent${burn.subagents === 1 ? "" : "s"} using lots of credits`
        : `Using a lot of credits · ${burn.credits.toLocaleString("en-US")}/hr`
      : null;
  // A two-line row would break the pinned stack, so it scrolls like a normal row.
  const stickyLevel = burnLine ? undefined : parentOptions?.stickyLevel;
  const trailingIndicatorState: ThreadListIndicatorState = {
    hasPendingInteraction:
      hasPendingInteraction || (hasHiddenChildren && childActivity.pending),
    hasUnsubmittedDraft:
      hasComposerDraft ||
      (hasHiddenChildren && childActivity.hasUnsubmittedDraft),
    hasUnreadError:
      threadUnreadError || (hasHiddenChildren && childActivity.unreadError),
    hasUnreadSuccess:
      threadUnreadSuccess || (hasHiddenChildren && childActivity.unread),
    isBackgroundAgentActive:
      threadBackgroundAgentActive ||
      (hasHiddenChildren && childActivity.backgroundAgent),
    isBackgroundCommandActive:
      threadBackgroundCommandActive ||
      (hasHiddenChildren && childActivity.backgroundCommand),
    isGoalActive: threadGoalActive || (hasHiddenChildren && childActivity.goal),
    queuedWork: hasFailedVoice ? "failed" : thread.queuedWork,
    isPlanModeActive:
      threadPlanModeActive || (hasHiddenChildren && childActivity.planMode),
    isRuntimeActive:
      threadRuntimeBusy || (hasHiddenChildren && childActivity.runtimeWorking),
    isWorkflowActive:
      threadWorkflowActive || (hasHiddenChildren && childActivity.workflow),
    // Idle itself, with a subagent at work: expanded or folded, the row shows the cube (David, 2026-11-24).
    isWaitingOnSubagents:
      hasChildren &&
      childActivity.working &&
      !threadRuntimeBusy &&
      !threadWorkflowActive &&
      !threadBackgroundAgentActive &&
      !threadBackgroundCommandActive &&
      !threadPlanModeActive &&
      !threadGoalActive,
  };
  // Any other wait (question, approval, API key form, a folded subagent) gets a soft yellow row
  // with a "Needs you" chip instead of the grey "?" (David, 2026-11-13, design Y3). One line, so it still pins.
  const needsYou =
    !waiting && !showActive && trailingIndicatorState.hasPendingInteraction;
  const flagged = waiting !== null || needsYou;
  // A Local thread shown while the Mac is off: read-only, so no actions, menus or renames.
  const macOnly = macIsOff() && thread.executionTarget !== "cloud";
  const locked = useCloudLock(thread.executionTarget) !== null;
  const trailingIndicatorResolution = resolveThreadTrailingIndicatorStatus(
    trailingIndicatorState,
    pluginThreadRowStatus,
  );
  const trailingIndicatorKind = trailingIndicatorResolution.indicatorKind;
  const splitIndicatorIsWorking = hasThreadListWorkingActivity(
    trailingIndicatorState,
    pluginThreadRowStatus?.tone === "running",
  );
  const splitIndicatorLabel = trailingIndicatorResolution.accessibleLabel
    ? `${labelTitle} — open in split; ${trailingIndicatorResolution.accessibleLabel}`
    : `${labelTitle} — open in split`;
  const computerUse = useComputerUseActivity(thread.id);
  const computerUseActive = computerUse !== null;
  const computerUseLabel = computerUse
    ? computerUse.appName
      ? `Using ${computerUse.appName}`
      : "Using your computer"
    : null;
  const linkLabel = waiting
    ? `Open ${labelTitle} (${waiting.label})`
    : needsYou
      ? `Open ${labelTitle} (needs you)`
      : computerUseLabel
        ? `Open ${labelTitle} (${computerUseLabel})`
        : burnLine
          ? `Open ${labelTitle} (${burnLine})`
          : hasComposerDraft
            ? `Open ${labelTitle} (unsubmitted draft)`
            : `Open ${labelTitle}`;
  // A read-only Local row with the Mac off can't be dragged.
  const rowDragBindings = macOnly ? undefined : options.dragBindings;
  const nestTargetState = options.nestDrop?.state ?? null;
  const reorderPlacement = options.nestDrop?.reorderPlacement ?? null;
  const containerRef = useComposedRefs<HTMLDivElement>(
    rowDragBindings?.setActivatorNodeRef,
    options.nestDrop?.setNodeRef,
  );
  const rowClassName = cn(
    SIDEBAR_HOVER_ACTIONS_ROW_CLASS,
    "group/thread-row",
    SIDEBAR_ROW_BASE_CLASS,
    LIST_HOVER_TRANSITION,
    stickyLevel === undefined && "relative",
    options.isCompact
      ? COARSE_POINTER_COMPACT_ROW_HEIGHT_CLASS
      : COARSE_POINTER_ROW_HEIGHT_CLASS,
    showActive
      ? SIDEBAR_ROW_SELECTED_STATE_CLASS
      : SIDEBAR_ROW_INTERACTIVE_STATE_CLASS,
    // A waiting row's red or yellow wins over computer-use and split tints.
    !showActive &&
      !flagged &&
      computerUseActive &&
      SIDEBAR_ROW_COMPUTER_USE_STATE_CLASS,
    !showActive &&
      !flagged &&
      !computerUseActive &&
      splitIndicator.isOpenInSplit &&
      SIDEBAR_ROW_OPEN_IN_SPLIT_STATE_CLASS,
    !showActive && "has-[[data-state=open]]:bg-sidebar-accent",
    rowDragBindings && !rowDragBindings.disabled && "select-none",
    nestTargetState && NEST_TARGET_STATE_CLASS[nestTargetState],
    reorderPlacement && REORDER_PLACEMENT_CLASS[reorderPlacement],
    waiting?.rowClass,
    burnLine &&
      cn("h-auto flex-wrap gap-y-0 pt-0.5 pb-1.5 max-md:pointer-coarse:h-auto shadow-[inset_0_-2px_0_var(--destructive)]", !showActive && "bg-sidebar-accent/60"),
    // Opaque, so a pinned row never shows rows scrolling under it.
    needsYou &&
      "bg-[color-mix(in_oklab,var(--attention)_10%,var(--sidebar))] hover:bg-[color-mix(in_oklab,var(--attention)_15%,var(--sidebar))]",
  );
  const rowStyle = getThreadRowStyle(options.depth);
  const store = useStore();
  const isPointerCoarse = usePointerCoarse();
  const [hoverActionsMounted, setHoverActionsMounted] = useState(false);
  const activePurposeCard = isEditing ? null : sidebarCard;
  const activateHoverActions = useCallback(() => {
    setHoverActionsMounted(true);
  }, []);
  const handleRowPointerEnter = useCallback<PointerEventHandler<HTMLElement>>(
    (event) => {
      setHoverActionsMounted(true);
      if (activePurposeCard && event.pointerType !== "touch") {
        enterSidebarPurposeCard(
          store,
          thread.id,
          activePurposeCard,
          event.currentTarget,
        );
      }
    },
    [activePurposeCard, store, thread.id],
  );
  const handleRowPointerLeave = useCallback<PointerEventHandler<HTMLElement>>(
    (event) => {
      if (event.pointerType !== "touch") {
        leaveSidebarPurposeCard(store, thread.id);
      }
    },
    [store, thread.id],
  );
  useEffect(() => {
    if (!activePurposeCard) leaveSidebarPurposeCard(store, thread.id);
    return () => leaveSidebarPurposeCard(store, thread.id);
  }, [activePurposeCard, store, thread.id]);
  const isActionsOpen = isDropdownActionsOpen || isContextActionsOpen;
  const showHoverActions =
    hoverActionsMounted || isActionsOpen || isPointerCoarse;
  const handleRowClickCapture = useCallback<ThreadRowClickCaptureHandler>(
    (event) => {
      if (!options.consumeClickSuppression?.()) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    },
    [options],
  );

  const rowLinkRef = useRef<HTMLAnchorElement>(null);
  const showCloudIcon = thread.executionTarget === "cloud" && (!thread.teleport || ["complete", "cancelled"].includes(thread.teleport.phase));
  const wakeOnMouseDown = useCloudThreadRowWake(thread.id, showCloudIcon && !isEditing);
  const teleportDirection = useTeleportDirection(thread);
  const locationIcon = teleportDirection ? (
    <span
      role="img"
      aria-label={teleportDirection === "cloud" ? "Teleporting to Cloud" : "Teleporting to Local"}
      className="pointer-events-none size-3.5 shrink-0 overflow-hidden"
    >
      <Icon
        name={teleportDirection === "cloud" ? "ArrowUp" : "ArrowDown"}
        aria-hidden
        className={cn(
          "size-3.5 text-primary [&_path]:stroke-[1.9]",
          teleportDirection === "cloud" ? "room-teleport-up" : "room-teleport-down",
        )}
      />
    </span>
  ) : computerUseLabel !== null ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          data-sidebar-thread-computer-use-icon=""
          role="img"
          aria-label={computerUseLabel}
          className="pointer-events-auto relative z-10 flex shrink-0 items-center"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            rowLinkRef.current?.click();
          }}
        >
          <Icon
            name="Laptop"
            aria-hidden
            className="size-3.5 shrink-0 bb-sidebar-computer-use-laptop"
          />
        </span>
      </TooltipTrigger>
      <TooltipContent side="top">{computerUseLabel}</TooltipContent>
    </Tooltip>
  ) : (
    <Icon
      name={locked ? "Lock" : showCloudIcon ? "Cloud" : "Laptop"}
      aria-label={thread.executionTarget === "cloud" ? "Cloud thread" : "Local thread"}
      className={cn(
        "pointer-events-none size-3.5 shrink-0",
        locked ? "text-muted-foreground" : showCloudIcon ? "cloud-icon-sidebar" : "text-muted-foreground opacity-50",
      )}
    />
  );
  const harnessIcon = <ThreadHarnessIcon providerId={thread.providerId} />;
  const leadingIcon =
    teleportDirection || harnessIconMode === "off" ? (
      locationIcon
    ) : harnessIconMode === "beside" ? (
      <>
        {locationIcon}
        {harnessIcon}
      </>
    ) : computerUseActive ? (
      locationIcon
    ) : harnessIconMode === "instead" ? (
      harnessIcon
    ) : (
      <span className="relative flex shrink-0">
        <span className="flex transition-opacity group-hover/thread-row:opacity-0">
          {locationIcon}
        </span>
        <span className="absolute inset-0 flex opacity-0 transition-opacity group-hover/thread-row:opacity-100">
          {harnessIcon}
        </span>
      </span>
    );
  const rowContent = (
    <>
      <Link
        ref={rowLinkRef}
        to={getThreadRoutePath({ projectId, threadId: thread.id })}
        aria-current={isActive ? "page" : undefined}
        data-sidebar-thread-shortcut-target=""
        data-sidebar-thread-id={thread.id}
        data-sidebar-project-id={projectId}
        data-sidebar-thread-child={thread.parentThreadId ? "" : undefined}
        onPointerEnter={prefetchOnHover.onPointerEnter}
        onPointerLeave={prefetchOnHover.onPointerLeave}
        onMouseDown={wakeOnMouseDown}
        onClick={(event) => {
          if (isEditing) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          setConversationCollapsed(false);
          if (splitAvailable && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            openInSplit();
            return;
          }
          // Shortcut clicks (detail 0) never count as a double-click.
          if (
            !macOnly &&
            event.detail > 0 &&
            consumeSidebarTitleDoubleClick(thread.id)
          ) {
            event.preventDefault();
            event.stopPropagation();
            startEditing();
            return;
          }
          if (isActive) {
            const environmentId =
              !thread.environmentId && thread.executionTarget === "cloud"
                ? cloudGitEnvironmentId(thread.id)
                : thread.environmentId;
            if (environmentId) {
              invalidateEnvironmentWorkspaceStateQueries({
                environmentId,
                queryClient,
              });
            }
          }
          onProjectSelect?.();
        }}
        onDoubleClick={isEditing || macOnly ? undefined : startTitleEditing}
        aria-label={linkLabel}
        aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
        className="absolute inset-0 rounded-md outline-none ring-sidebar-ring focus-visible:ring-2"
      />
      <span
        className={cn(
          "flex min-w-0 flex-1 items-center gap-1.5",
          // Greyed out, but taps still reach the row link beneath (opacity makes this span paint above it).
          (macOnly || locked) && "pointer-events-none opacity-50",
          !shortcut &&
            !flagged &&
            (parentOptions && hasChildren
              ? "pr-7.5 max-md:pointer-coarse:pr-9"
              : SIDEBAR_HOVER_ACTIONS_INSET_CLASS),
        )}
      >
        {waiting ? (
          <Icon
            name={waiting.icon}
            aria-hidden
            className={cn("pointer-events-none size-3.5 shrink-0", waiting.textClass)}
          />
        ) : showLoopMark ? (
          // A thread a loop started: its icon and a small ∞ share one soft tile (David, 2026-12-02, "tile pair").
          <span className="pointer-events-none relative isolate mr-[3px] flex shrink-0 items-center gap-1">
            {leadingIcon}
            <Icon
              name="Repeat"
              aria-label="Started by a loop"
              className="pointer-events-none size-3 shrink-0 text-muted-foreground"
            />
            <span className="pointer-events-none absolute -inset-[3px] -z-10 rounded-[5px] bg-foreground/[0.12]" />
          </span>
        ) : thread.parentThreadId !== null ? (
          // The plugin that owns the parent may mark the row: the Director draws its icon beside a thread it started,
          // in a tile like the loop mark (David, 2026-12-03, option B of 5).
          <span
            data-parent-thread-id={thread.parentThreadId}
            className="pointer-events-none relative isolate flex shrink-0 items-center gap-1"
          >
            {leadingIcon}
          </span>
        ) : (
          leadingIcon
        )}
        {isEditing ? (
          <span className="relative z-10 min-w-0 flex-1 overflow-visible">
            {editor}
          </span>
        ) : (
          <span
            className="room-thread-title"
            title={sidebarCard ? undefined : labelTitle}
            onDoubleClick={macOnly ? undefined : startTitleEditing}
          >
            <ThreadTitleMentions title={threadTitle} />
          </span>
        )}
        {crossProjectLabel !== null ? (
          <ThreadTitleMark
            icon="FolderExport"
            label={crossProjectLabel}
            onClick={() => rowLinkRef.current?.click()}
          />
        ) : null}
        {parentOptions && hasChildren ? (
          <SidebarChildToggleChevron
            isCollapsed={isParentCollapsed}
            expandLabel={`Expand ${labelTitle} threads`}
            collapseLabel={`Collapse ${labelTitle} threads`}
            onToggle={() => parentOptions.onToggleCollapsed(thread.id)}
            revealOnHover={!isParentCollapsed}
          />
        ) : null}
      </span>
      <span className="flex shrink-0 items-center gap-0.5">
        {flagged && !shortcut ? (
          // Opens the thread, where the card waits. Desktop rows hide the hover buttons, so the chip never moves.
          <span
            aria-hidden
            className={cn(
              "pointer-events-none -mr-6 max-md:pointer-coarse:mr-0",
              SIDEBAR_NEEDS_YOU_CHIP_CLASS,
              waiting?.textClass,
              waiting?.borderClass,
            )}
          >
            {waiting ? waiting.action : "Needs you"}
          </span>
        ) : null}
        {shortcut ? (
          <AppCommandShortcutPill shortcut={shortcut} />
        ) : (
          <span
            className={cn(
              "flex shrink-0 items-center justify-end max-md:pointer-coarse:pointer-events-none",
              COARSE_POINTER_COMPACT_ROW_HEIGHT_CLASS,
            )}
          >
            <span
              className={cn(
                "relative shrink-0",
                COARSE_POINTER_ROW_ACTION_SIZE_CLASS,
              )}
            >
              <span
                data-sidebar-hover-actions-open={
                  isActionsOpen ? "true" : undefined
                }
                className={cn(
                  SIDEBAR_HOVER_ACTIONS_FADE_CLASS,
                  // Coarse phones: status sits left of the always-visible menu.
                  "absolute inset-0 flex items-center justify-center max-md:pointer-coarse:-translate-x-full",
                )}
              >
                {flagged ? null : splitIndicator.miniMap ? (
                  <span
                    data-sidebar-thread-trailing-indicator=""
                    className={cn(
                      SIDEBAR_ROW_GLYPH_SLOT_CLASS,
                      COARSE_POINTER_GLYPH_BOX_CLASS,
                    )}
                  >
                    <SplitPaneMiniMap
                      slots={splitIndicator.miniMap}
                      label={splitIndicatorLabel}
                      isWorking={splitIndicatorIsWorking}
                    />
                  </span>
                ) : (
                  <ThreadTrailingIndicator
                    {...trailingIndicatorState}
                    hideIdleDraftLabel={
                      !hasHiddenChildren && trailingIndicatorKind === "draft"
                    }
                    isComputerUseActive={computerUseActive}
                    lastSenderThreadId={
                      threadUnreadSuccess ? thread.lastSenderThreadId : null
                    }
                    pluginStatus={pluginThreadRowStatus}
                  />
                )}
              </span>
              <div
                data-sidebar-hover-actions-open={
                  isActionsOpen ? "true" : undefined
                }
                data-sidebar-hover-actions-mobile={
                  SIDEBAR_HOVER_ACTIONS_MOBILE_ALWAYS_VALUE
                }
                className={cn(
                  SIDEBAR_HOVER_ACTIONS_CLASS,
                  "absolute inset-y-0 right-0 z-10 flex items-center justify-end",
                  flagged && "hidden max-md:pointer-coarse:flex",
                  macOnly && "hidden max-md:pointer-coarse:hidden",
                )}
              >
                {showHoverActions ? (
                  <SidebarRowControls
                    primaryAction={
                      <ThreadArchiveQuickAction
                        thread={thread}
                        className={cn(
                          SIDEBAR_CONTROL_BUTTON_CLASS,
                          "max-md:pointer-coarse:hidden",
                        )}
                      />
                    }
                  >
                    <ThreadActionsMenu
                      thread={thread}
                      triggerClassName={cn(
                        SIDEBAR_CONTROL_BUTTON_CLASS,
                        "max-md:pointer-coarse:opacity-50 max-md:pointer-coarse:data-[state=open]:opacity-100",
                      )}
                      onOpenInSplit={splitAvailable ? openInSplit : undefined}
                      onOpenChange={setIsDropdownActionsOpen}
                    />
                  </SidebarRowControls>
                ) : null}
              </div>
            </span>
          </span>
        )}
      </span>
      {burnLine ? (
        // A second line under the title, the row's full width (design D2).
        <span className="-mt-1 basis-full truncate pr-2 pl-5 text-xs font-medium text-destructive">
          {burnLine}
        </span>
      ) : null}
    </>
  );

  const row = renderThreadRowContainer({
    children: rowContent,
    className: rowClassName,
    containerRef,
    dragBindings: rowDragBindings,
    nestTargetState,
    reorderPlacement,
    onClickCapture: options.consumeClickSuppression
      ? handleRowClickCapture
      : undefined,
    onFocus: activateHoverActions,
    onPointerEnter: handleRowPointerEnter,
    onPointerLeave: handleRowPointerLeave,
    onSplitDragPointerDown,
    stickyLevel,
    style: rowStyle,
  });

  // A read-only Local row with the Mac off has no actions menu.
  if (macOnly) return row;
  return (
    <ThreadActionsContextMenu
      thread={thread}
      onOpenInSplit={splitAvailable ? openInSplit : undefined}
      onOpenChange={setIsContextActionsOpen}
    >
      {row}
    </ThreadActionsContextMenu>
  );
}

/**
 * Only rows with a pending card fetch it, to check for a GPU or resize card. A plain query, like
 * useChildThreadPendingAttention: the thread list's interactions-changed message keeps it
 * fresh, and no thread-detail subscription tells the server the thread is open.
 */
function WaitingThreadRow(props: ThreadRowProps & { burn: CreditBurn | null }) {
  const threadId = props.thread.id;
  const { data } = useQuery({
    queryKey: threadPendingInteractionsQueryKey(threadId),
    queryFn: ({ signal }) => sdk.threads.interactions.list({ threadId, signal }),
    refetchOnMount: true,
    ...REALTIME_OWNED_NO_FOCUS_QUERY_POLICY,
  });
  return (
    <ThreadRowComponent
      {...props}
      waiting={getHardwareWaiting(data)}
    />
  );
}

function ThreadRowWithChildProgress(props: ThreadRowProps) {
  const cells = useHiddenChildCells(props.thread);
  // Only top threads: subagents' burn shows on their parent's row.
  const burn = useThreadCreditBurn(props.thread.id, !props.thread.parentThreadId);
  // The open thread shows its own card, so its row stays normal (docs/scopes/sidebar.md).
  const row =
    props.thread.hasPendingInteraction && !props.isActive ? (
      <WaitingThreadRow {...props} burn={burn} />
    ) : (
      <ThreadRowComponent {...props} waiting={null} burn={burn} />
    );
  if (!cells) return row;
  return (
    <div>
      {row}
      <ChildProgressGrid
        cells={cells}
        paddingLeft={getSidebarThreadRowPaddingLeft(props.options.depth) + 22}
      />
    </div>
  );
}

export const ThreadRow = memo(ThreadRowWithChildProgress);
