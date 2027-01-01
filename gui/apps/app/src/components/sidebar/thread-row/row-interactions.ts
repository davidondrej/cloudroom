import {
  hasActiveBackgroundAgentActivity,
  hasActiveBackgroundCommandActivity,
  hasActiveGoalActivity,
  hasActivePlanModeActivity,
  hasActiveWorkflowActivity,
  isRuntimeBusyThread,
  isUnreadDoneThread,
  type CollapsedChildActivity,
  type ThreadListIndicatorState,
} from "@cloudroom/client-core";
import type { ThreadListEntry } from "@cloudroom/domain";
import {
  COARSE_POINTER_COMPACT_ROW_HEIGHT_CLASS,
  COARSE_POINTER_ROW_HEIGHT_CLASS,
} from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { LIST_HOVER_TRANSITION } from "@cloudroom/shared-ui/motion";
import { SIDEBAR_HOVER_ACTIONS_ROW_CLASS } from "@/components/ui/sidebar-hover-actions.js";
import {
  SIDEBAR_ROW_BASE_CLASS,
  SIDEBAR_ROW_COMPUTER_USE_STATE_CLASS,
  SIDEBAR_ROW_INTERACTIVE_STATE_CLASS,
  SIDEBAR_ROW_OPEN_IN_SPLIT_STATE_CLASS,
  SIDEBAR_ROW_SELECTED_STATE_CLASS,
} from "../sidebarRowClasses";
import type {
  SidebarNestTargetState,
  SidebarReorderPlacement,
} from "../sidebarThreadRowDroppable";
import type { HardwareWaitingDescriptor } from "./status-glyphs";

const TITLE_DOUBLE_CLICK_WINDOW_MS = 400;

let priorTitleClick: { threadId: string; timestamp: number } | null = null;

export function consumeSidebarTitleDoubleClick(threadId: string): boolean {
  const timestamp = Date.now();
  const previous = priorTitleClick;
  priorTitleClick = { threadId, timestamp };
  if (!previous || previous.threadId !== threadId) {
    return false;
  }
  return timestamp - previous.timestamp < TITLE_DOUBLE_CLICK_WINDOW_MS;
}

export function resetSidebarTitleDoubleClickForTest(): void {
  priorTitleClick = null;
}

export interface CreditBurnSummary {
  credits: number;
  subagents: number;
}

/** What each finished family's credits were at the last check, by top thread. */
const finishedBurnCredits = new Map<string, number>();

/**
 * The burn to show: only while the thread, a subagent, or a background job works. After that it returns only once the
 * credits climb again, so a quick follow-up never brings it back (David, 2026-12-28, docs/scopes/credit-burn.md).
 */
export function visibleCreditBurn(
  threadId: string,
  burn: CreditBurnSummary | null,
  isWorking: boolean,
): CreditBurnSummary | null {
  if (!burn) return null;
  if (isWorking && burn.credits > (finishedBurnCredits.get(threadId) ?? 0)) {
    return burn;
  }
  finishedBurnCredits.set(threadId, burn.credits);
  return null;
}

export function formatCreditBurnSubtitle(
  burn: CreditBurnSummary | null,
  waiting: HardwareWaitingDescriptor | null,
): string | null {
  if (!burn || waiting) return null;
  if (burn.subagents > 0) {
    const noun = burn.subagents === 1 ? "subagent" : "subagents";
    return `${burn.subagents} ${noun} using lots of credits`;
  }
  return `${burn.credits.toLocaleString("en-US")} credits/hr`;
}

export function buildThreadRowIndicatorState(args: {
  thread: ThreadListEntry;
  hasComposerDraft: boolean;
  hasFailedVoice: boolean;
  hasChildren: boolean;
  hasHiddenChildren: boolean;
  childActivity: CollapsedChildActivity;
}): {
  state: ThreadListIndicatorState;
  threadUnreadSuccess: boolean;
} {
  const {
    thread,
    hasComposerDraft,
    hasFailedVoice,
    hasChildren,
    hasHiddenChildren,
    childActivity,
  } = args;

  const runtimeBusy = isRuntimeBusyThread(thread);
  const workflowBusy = hasActiveWorkflowActivity(thread);
  const bgAgentBusy = hasActiveBackgroundAgentActivity(thread);
  const bgCommandBusy = hasActiveBackgroundCommandActivity(thread);
  const planModeBusy = hasActivePlanModeActivity(thread);
  const goalBusy = hasActiveGoalActivity(thread);

  const unreadDone = isUnreadDoneThread(thread);
  const unreadError = unreadDone && thread.status === "error";
  const threadUnreadSuccess = unreadDone && !unreadError;

  const ownActivityBusy =
    runtimeBusy ||
    workflowBusy ||
    bgAgentBusy ||
    bgCommandBusy ||
    planModeBusy ||
    goalBusy;

  const state: ThreadListIndicatorState = {
    hasPendingInteraction:
      thread.hasPendingInteraction ||
      (hasHiddenChildren && childActivity.pending),
    hasUnsubmittedDraft:
      hasComposerDraft ||
      (hasHiddenChildren && childActivity.hasUnsubmittedDraft),
    hasUnreadError:
      unreadError || (hasHiddenChildren && childActivity.unreadError),
    hasUnreadSuccess:
      threadUnreadSuccess || (hasHiddenChildren && childActivity.unread),
    isBackgroundAgentActive:
      bgAgentBusy || (hasHiddenChildren && childActivity.backgroundAgent),
    isBackgroundCommandActive:
      bgCommandBusy || (hasHiddenChildren && childActivity.backgroundCommand),
    isGoalActive: goalBusy || (hasHiddenChildren && childActivity.goal),
    queuedWork: hasFailedVoice ? "failed" : thread.queuedWork,
    isPlanModeActive:
      planModeBusy || (hasHiddenChildren && childActivity.planMode),
    isRuntimeActive:
      runtimeBusy || (hasHiddenChildren && childActivity.runtimeWorking),
    isWorkflowActive:
      workflowBusy || (hasHiddenChildren && childActivity.workflow),
    // Idle itself, with a subagent at work: expanded or folded, the row shows the cube (David, 2026-11-24).
    isWaitingOnSubagents:
      hasChildren && childActivity.working && !ownActivityBusy,
  };

  return { state, threadUnreadSuccess };
}

export function buildThreadRowAccessibleLabel(args: {
  labelTitle: string;
  waiting: HardwareWaitingDescriptor | null;
  needsYou: boolean;
  computerUseLabel: string | null;
  burnLine: string | null;
  hasComposerDraft: boolean;
}): string {
  const {
    labelTitle,
    waiting,
    needsYou,
    computerUseLabel,
    burnLine,
    hasComposerDraft,
  } = args;

  if (waiting) return `Open ${labelTitle} (${waiting.label})`;
  if (needsYou) return `Open ${labelTitle} (needs you)`;
  if (computerUseLabel) return `Open ${labelTitle} (${computerUseLabel})`;
  if (burnLine) return `Open ${labelTitle} (${burnLine})`;
  if (hasComposerDraft) return `Open ${labelTitle} (unsubmitted draft)`;
  return `Open ${labelTitle}`;
}

const NEST_RING_CLASSES: Readonly<Record<SidebarNestTargetState, string>> = {
  valid:
    "bg-sidebar-accent text-sidebar-accent-foreground ring-1 ring-inset ring-sidebar-ring",
  blocked: "ring-1 ring-inset ring-destructive/60",
  unchanged: "ring-1 ring-inset ring-sidebar-border",
};

const REORDER_BAR_CLASSES: Readonly<Record<SidebarReorderPlacement, string>> = {
  before:
    "before:pointer-events-none before:absolute before:inset-x-1 before:-top-px before:h-0.5 before:rounded-full before:bg-sidebar-ring before:content-['']",
  after:
    "after:pointer-events-none after:absolute after:inset-x-1 after:-bottom-px after:h-0.5 after:rounded-full after:bg-sidebar-ring after:content-['']",
};

export function composeThreadRowClasses(args: {
  isCompact: boolean;
  isActive: boolean;
  stickyLevel: number | undefined;
  flagged: boolean;
  computerUseActive: boolean;
  openInSplit: boolean;
  draggable: boolean;
  nestTargetState: SidebarNestTargetState | null;
  reorderPlacement: SidebarReorderPlacement | null;
  waiting: HardwareWaitingDescriptor | null;
  burnLine: string | null;
  needsYou: boolean;
}): string {
  const {
    isCompact,
    isActive,
    stickyLevel,
    flagged,
    computerUseActive,
    openInSplit,
    draggable,
    nestTargetState,
    reorderPlacement,
    waiting,
    burnLine,
    needsYou,
  } = args;

  return cn(
    SIDEBAR_HOVER_ACTIONS_ROW_CLASS,
    "group/thread-row",
    SIDEBAR_ROW_BASE_CLASS,
    LIST_HOVER_TRANSITION,
    stickyLevel === undefined && "relative",
    isCompact
      ? COARSE_POINTER_COMPACT_ROW_HEIGHT_CLASS
      : COARSE_POINTER_ROW_HEIGHT_CLASS,
    isActive
      ? SIDEBAR_ROW_SELECTED_STATE_CLASS
      : SIDEBAR_ROW_INTERACTIVE_STATE_CLASS,
    // A waiting row's red or yellow wins over computer-use and split tints.
    !flagged && computerUseActive && SIDEBAR_ROW_COMPUTER_USE_STATE_CLASS,
    !isActive &&
      !flagged &&
      !computerUseActive &&
      openInSplit &&
      SIDEBAR_ROW_OPEN_IN_SPLIT_STATE_CLASS,
    !isActive && "has-[[data-state=open]]:bg-sidebar-accent",
    draggable && "select-none",
    nestTargetState && NEST_RING_CLASSES[nestTargetState],
    reorderPlacement && REORDER_BAR_CLASSES[reorderPlacement],
    waiting?.rowClass,
    burnLine &&
      "room-credit-burn h-auto flex-wrap gap-y-0 max-md:pointer-coarse:h-auto",
    // Opaque, so a pinned row never shows rows scrolling under it.
    needsYou &&
      "bg-[color-mix(in_oklab,var(--attention)_10%,var(--sidebar))] hover:bg-[color-mix(in_oklab,var(--attention)_15%,var(--sidebar))]",
  );
}
