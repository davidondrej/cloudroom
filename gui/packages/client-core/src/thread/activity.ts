// The thread list loads this file before first paint. Never import timeline
// code here: it pulls in @pierre/diffs, Shiki and KaTeX.
import type {
  Thread,
  ThreadListEntry,
  ThreadRuntimeDisplayStatus,
} from "@cloudroom/domain";

export type ThreadReadState = Pick<Thread, "lastReadAt" | "latestAttentionAt">;
type ThreadStatusShape = ThreadReadState &
  Pick<Thread, "parentThreadId" | "status">;
type ThreadRuntimeShape = Pick<ThreadListEntry, "runtime">;
type ThreadActivityStateShape = Pick<ThreadListEntry, "activity">;
type ThreadActivityShape = ThreadStatusShape &
  ThreadRuntimeShape &
  Pick<ThreadListEntry, "id" | "activity" | "hasPendingInteraction">;

export function isThreadRead(thread: ThreadReadState): boolean {
  return (thread.lastReadAt ?? 0) >= thread.latestAttentionAt;
}

export function getThreadReadToggleAction(
  thread: ThreadReadState,
): "mark_read" | "mark_unread" {
  return isThreadRead(thread) ? "mark_unread" : "mark_read";
}

// Both tables are Records so a new status fails the type check until it is sorted.
const IS_DONE_STATUS: Record<Thread["status"], boolean> = {
  error: true,
  idle: true,
  active: false,
  // It never ran, so it has no outcome to read.
  pending: false,
  starting: false,
  stopping: false,
};

const IS_RUNNING_DISPLAY_STATUS: Record<ThreadRuntimeDisplayStatus, boolean> = {
  active: true,
  "host-reconnecting": true,
  provisioning: true,
  starting: true,
  stopping: true,
  error: false,
  idle: false,
  pending: false,
  "waiting-for-host": false,
};

export function isUnreadDoneThread(thread: ThreadStatusShape): boolean {
  return IS_DONE_STATUS[thread.status] && !isThreadRead(thread);
}

export function isRunningThreadRuntimeDisplayStatus(
  status: ThreadRuntimeDisplayStatus,
): boolean {
  return IS_RUNNING_DISPLAY_STATUS[status];
}

export function isRuntimeBusyThread({ runtime }: ThreadRuntimeShape): boolean {
  return isRunningThreadRuntimeDisplayStatus(runtime.displayStatus);
}

const hasActive =
  (counter: keyof ThreadListEntry["activity"]) =>
  ({ activity }: ThreadActivityStateShape): boolean =>
    activity[counter] > 0;

export const hasActiveWorkflowActivity = hasActive("activeWorkflowCount");
export const hasActiveBackgroundAgentActivity = hasActive(
  "activeBackgroundAgentCount",
);
export const hasActiveBackgroundCommandActivity = hasActive(
  "activeBackgroundCommandCount",
);
export const hasActivePlanModeActivity = hasActive("activePlanModeCount");
export const hasActiveGoalActivity = hasActive("activeGoalCount");

export function isBusyThread(
  thread: ThreadRuntimeShape & ThreadActivityStateShape,
): boolean {
  return (
    isRuntimeBusyThread(thread) ||
    Object.values(thread.activity).some((count) => count > 0)
  );
}

export interface ThreadListIndicatorState {
  hasPendingInteraction: boolean;
  hasUnreadError: boolean;
  hasUnreadSuccess: boolean;
  hasUnsubmittedDraft: boolean;
  isBackgroundAgentActive: boolean;
  isBackgroundCommandActive: boolean;
  isGoalActive: boolean;
  isPlanModeActive: boolean;
  isRuntimeActive: boolean;
  /**
   * The thread itself is idle while a subagent under it works. Shows a still
   * grey cube, not a spinner (#1537).
   */
  isWaitingOnSubagents?: boolean;
  isWorkflowActive: boolean;
  queuedWork: ThreadListEntry["queuedWork"];
}

export function threadListIndicatorStateForThread(
  thread: ThreadListEntry,
  hasUnsubmittedDraft: boolean,
): ThreadListIndicatorState {
  const isUnreadDone = isUnreadDoneThread(thread);
  return {
    hasPendingInteraction: thread.hasPendingInteraction,
    hasUnreadError: isUnreadDone && thread.status === "error",
    hasUnreadSuccess: isUnreadDone && thread.status !== "error",
    hasUnsubmittedDraft,
    isBackgroundAgentActive: hasActiveBackgroundAgentActivity(thread),
    isBackgroundCommandActive: hasActiveBackgroundCommandActivity(thread),
    isGoalActive: hasActiveGoalActivity(thread),
    isPlanModeActive: hasActivePlanModeActivity(thread),
    isRuntimeActive: isRuntimeBusyThread(thread),
    isWorkflowActive: hasActiveWorkflowActivity(thread),
    // Never guessed from the status: an idle thread with a scheduled send waits too.
    queuedWork: thread.queuedWork,
  };
}

const WORKING_FLAGS = [
  "isRuntimeActive",
  "isWorkflowActive",
  "isBackgroundAgentActive",
  "isBackgroundCommandActive",
  "isPlanModeActive",
  "isGoalActive",
] as const;

export function hasThreadListWorkingActivity(
  state: ThreadListIndicatorState,
  hasRunningPluginStatus = false,
): boolean {
  return hasRunningPluginStatus || WORKING_FLAGS.some((flag) => state[flag]);
}

type IndicatorRule = readonly [
  kind: string,
  label: string,
  applies: (state: ThreadListIndicatorState) => boolean | undefined,
];

/** In order of priority: the first rule that applies wins. */
const INDICATOR_RULES = [
  ["unread-error", "Unread thread failed", (s) => s.hasUnreadError],
  [
    "waiting-for-input",
    "Thread needs user input",
    (s) => s.hasPendingInteraction,
  ],
  [
    "working-draft",
    "Thread working with unsubmitted draft",
    (s) => s.hasUnsubmittedDraft && hasThreadListWorkingActivity(s),
  ],
  [
    "waiting-on-subagents",
    "Waiting on subagents",
    (s) => s.isWaitingOnSubagents,
  ],
  ["plan-mode", "Plan mode active", (s) => s.isPlanModeActive],
  ["goal", "Goal active", (s) => s.isGoalActive],
  ["runtime", "Thread working", (s) => s.isRuntimeActive],
  ["workflow", "Workflow running", (s) => s.isWorkflowActive],
  [
    "background-agent",
    "Background agent running",
    (s) => s.isBackgroundAgentActive,
  ],
  [
    "background-command",
    "Background command running",
    (s) => s.isBackgroundCommandActive,
  ],
  [
    "queued-failed",
    "Queued message failed to send",
    (s) => s.queuedWork === "failed",
  ],
  ["unread-success", "Unread thread succeeded", (s) => s.hasUnreadSuccess],
  [
    "queued-waiting",
    "Thread has a message waiting to send",
    (s) => s.queuedWork === "waiting",
  ],
  ["draft", "Thread has unsubmitted draft", (s) => s.hasUnsubmittedDraft],
] as const satisfies readonly IndicatorRule[];

export type ThreadListIndicatorKind =
  | (typeof INDICATOR_RULES)[number][0]
  | "none";

export function resolveThreadListIndicator(
  state: ThreadListIndicatorState,
): ThreadListIndicatorKind {
  return INDICATOR_RULES.find(([, , applies]) => applies(state))?.[0] ?? "none";
}

export function getThreadListIndicatorLabel(
  kind: ThreadListIndicatorKind,
): string | null {
  return INDICATOR_RULES.find((rule) => rule[0] === kind)?.[1] ?? null;
}

export const NO_COLLAPSED_CHILD_ACTIVITY = {
  pending: false,
  working: false,
  hasUnsubmittedDraft: false,
  runtimeWorking: false,
  workflow: false,
  backgroundAgent: false,
  backgroundCommand: false,
  planMode: false,
  goal: false,
  unread: false,
  unreadError: false,
};

export type CollapsedChildActivity = typeof NO_COLLAPSED_CHILD_ACTIVITY;

export function getCollapsedChildActivity(
  threads: readonly ThreadActivityShape[],
  draftThreadIds?: ReadonlySet<string>,
): CollapsedChildActivity {
  const activity = { ...NO_COLLAPSED_CHILD_ACTIVITY };
  for (const thread of threads) {
    activity.pending ||= thread.hasPendingInteraction;
    activity.working ||= isBusyThread(thread);
    activity.hasUnsubmittedDraft ||= draftThreadIds?.has(thread.id) ?? false;
    activity.runtimeWorking ||= isRuntimeBusyThread(thread);
    activity.workflow ||= hasActiveWorkflowActivity(thread);
    activity.backgroundAgent ||= hasActiveBackgroundAgentActivity(thread);
    activity.backgroundCommand ||= hasActiveBackgroundCommandActivity(thread);
    activity.planMode ||= hasActivePlanModeActivity(thread);
    activity.goal ||= hasActiveGoalActivity(thread);
    if (isUnreadDoneThread(thread)) {
      activity[thread.status === "error" ? "unreadError" : "unread"] = true;
    }
  }
  return activity;
}
