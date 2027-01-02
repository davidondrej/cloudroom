import { createHash } from "node:crypto";
import {
  clientTurnRequestIdSchema,
  describeThreadInterruption,
  queuedMessageSystemNoticeSchema,
  THREAD_ACCOUNT_SWITCH_OPERATION,
  THREAD_HARNESS_SWITCH_OPERATION,
  UNDELIVERED_MESSAGE_WARNING,
  withoutHtmlPages,
  type PromptInput,
  type QueuedMessageSystemNotice,
  type SystemMessageSubject,
  type SystemThreadInterruptedEventData,
  type Thread,
  type ThreadEventTurnStatus,
} from "@cloudroom/domain";
import {
  events,
  getLatestThreadOutputEventRow,
  getLatestThreadSequence,
  getPendingInteraction,
  getRootTurnInterruption,
  getThread,
  isSqliteFullError,
  isThreadQueueAutoSendPaused,
  listActiveBackgroundTaskCountsByThreadIds,
  listQueuedThreadMessages,
  listQueuedThreadMessagesWaitingOnKind,
  listStoredTurnInputAcceptedRowsByClientRequestIds,
  listUnarchivedAssignedChildThreads,
  queuedThreadMessages,
  threads,
  type DbConnection,
} from "@cloudroom/db";
import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  max,
  notExists,
  or,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { renderTemplate } from "@cloudroom/templates";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import {
  buildParentSystemInputFromTemplateSlot,
  buildParentSystemThreadMention,
  deliverParentSystemMessage,
  parentSystemThreadLabel,
  queueParentSystemMessage,
  UnsentParentSystemMessageError,
  type ParentSystemInputSegment,
  type ParentSystemMessageTaxonomy,
  type ParentSystemRenderedMention,
  type ParentSystemThreadMentionSource,
} from "./parent-system-messages.js";
import {
  childOutcomeSystemMessageKind,
  systemMessageKindForTemplate,
} from "./system-message-kind.js";
import { defuseInstructions } from "./custom-instructions.js";
import { getLastThreadOutput, getTurnErrorText } from "./thread-data.js";
import {
  releaseMovedOnChildNotices,
  requestQueuedMessageDispatch,
  waitForHeldMessageDrain,
} from "./queued-message-dispatch.js";
import { waitForHeldTurnFailures } from "../plugins/plugin-thread-events.js";
import { isParentNotifiableChildThread } from "./thread-parent.js";
import { failureHold, loadFailedTurn } from "./turn-failed.js";

export type ChildThreadNotificationSource = ParentSystemThreadMentionSource;

export interface ChildThreadTurnNotificationBatchItem {
  activeBackgroundCommandCount?: number;
  activeWorkflowCount: number;
  /** Display only. Repeat detection still compares the last turn's own reply. */
  batchedOutput?: string;
  childThread: ChildThreadNotificationSource;
  /**
   * Its failure, reported at `failureSequence`, continued on another account;
   * current only while it runs (#2255).
   */
  continued?: { failureSequence: number };
  /** How the parent takes a Cloud child's edits (ADR 20261226-203400). */
  edits?: string;
  failureReason?: string | null;
  /** Reported by the server for a Local child, not by the Cloud hook (#2887). */
  local?: true;
  /** The recorded stop that ended an interrupted turn, read at flush (#1159). */
  interruption?: SystemThreadInterruptedEventData | null;
  /** Messages the stop ended the child before it read (#2137). */
  undeliveredMessageCount?: number;
  turnId?: string;
  /** Failed turn that triggered Antigravity media recovery; drop if its retry starts before flush. */
  mediaRecoveryTurnRequestId?: string;
  /** The automatic retry already queued for a failed child (#1365). */
  queuedRetry?: { sendAt: number | null };
  /** A failed login holds messages from other threads (#2019). */
  signedOut?: boolean;
  terminalOutput: string | null;
  turnStatus: ThreadEventTurnStatus;
}

type ChildReport = NonNullable<QueuedMessageSystemNotice["childReport"]>;

interface ChildThreadTurnNotificationBatch {
  /** When the first turn ended, and each child's latest event then (#1208). */
  childReport: ChildReport;
  items: ChildThreadTurnNotificationBatchItem[];
  timer: ReturnType<typeof setTimeout>;
}

interface ChildThreadTurnStatusBatchLine {
  item: ChildThreadTurnNotificationBatchItem;
  mention: ParentSystemRenderedMention;
}

interface RenderChildThreadTurnStatusBatchTextArgs {
  lines: ChildThreadTurnStatusBatchLine[];
}

interface FormatChildThreadTurnStatusLineArgs {
  line: ChildThreadTurnStatusBatchLine;
}

interface BuildChildThreadTurnStatusBatchInputArgs {
  items: ChildThreadTurnNotificationBatchItem[];
}

interface BuildChildThreadNeedsAttentionInputArgs {
  blockerSummary: string | null;
  childThread: ChildThreadNotificationSource;
}

interface QueueChildThreadTurnNotificationArgs {
  childThread: ChildThreadNotificationSource;
  mediaRecovery?: { result: Promise<boolean>; turnRequestId: string } | undefined;
  parentThreadId: string;
  /** Why the child failed, when the caller already knows (feedback #390). */
  failureReason?: string | null;
  /** The turn that just ended; its reply is the only one worth reporting. */
  turnId?: string;
  turnStatus: ThreadEventTurnStatus;
  /** Reported by the Cloud runtime's hook: the server doesn't own that turn's events (#2887). */
  cloud?: true;
  /** How the parent takes a Cloud child's edits, now in its repo (ADR 20261226-203400). */
  edits?: string;
}

interface QueueChildThreadNeedsAttentionNotificationArgs {
  blockerSummary: string | null;
  childThread: ChildThreadNotificationSource;
  interactionId: string;
  parentThreadId: string;
}

const CHILD_THREAD_TURN_NOTIFICATION_BATCH_DELAY_MS = 2_000;
const CHILD_THREAD_TURN_NOTIFICATION_DISK_FULL_RETRY_MS = 5_000;
const CHILD_THREAD_OUTCOME_BATCH_UPDATES_SLOT =
  "__BB_CHILD_THREAD_OUTCOME_BATCH_UPDATES__";
const CHILD_THREAD_MENTION_SLOT = "__BB_CHILD_THREAD_MENTION__";
const CHILD_THREAD_TERMINAL_OUTPUT_EXCERPT_CHAR_LIMIT = 4_000;
const CHILD_THREAD_FAILURE_REASON_CHAR_LIMIT = 1_000;
const CHILD_THREAD_BATCH_FAILURE_REASON_CHAR_LIMIT = 300;
const CHILD_THREAD_OUTPUT_TRUNCATION_MARKER = "\n\n[... output truncated ...]";
const CHILD_THREAD_INSPECTION_GUIDANCE =
  "Review the thread before deciding next steps.";
const CHILD_THREAD_INTERRUPTED_GUIDANCE =
  "The user or Cloudroom may have stopped it. Only treat this as a request to stop if the user said so in this chat.";
const CHILD_THREAD_BATCH_INTERRUPTED_GUIDANCE =
  "The user or Cloudroom may have stopped these threads. Only treat this as a request to stop if the user said so in this chat.";
const CHILD_THREAD_NEEDS_ATTENTION_FALLBACK_SUMMARY =
  "It is blocked on a pending interaction.";
const CHILD_THREAD_RUNNING_WORKFLOW_GUIDANCE =
  "A workflow it started is still running, so this output is not its final result. The thread will report again when the workflow finishes.";
const CHILD_THREAD_BATCH_RUNNING_WORKFLOW_GUIDANCE =
  "Threads with a workflow still running have not finished; they will report again when their workflow does.";
const CHILD_THREAD_RUNNING_COMMAND_GUIDANCE =
  "Background commands it started are still running, so this may not be its final result. Check its thread if you need to know.";
const CHILD_THREAD_BATCH_RUNNING_COMMAND_GUIDANCE =
  "Threads with background commands still running may not have finished. Check their threads if you need to know.";
/** How long a finished child's report waits for the children still working (docs/scopes/queue.md). */
const CHILD_THREAD_SIBLING_WAIT_MS = 2 * 60_000;
const childThreadTurnNotificationBatches = new Map<
  string,
  ChildThreadTurnNotificationBatch
>();
/** Each child's newest outcome; a batch the disk refused keeps only these (#1542). */
const latestChildThreadTurnItems = new Map<
  string,
  ChildThreadTurnNotificationBatchItem
>();
/** Outcomes a full disk refused once; they are skipped once a newer one exists. */
const retriedChildThreadTurnItems =
  new WeakSet<ChildThreadTurnNotificationBatchItem>();
/**
 * Each child's newest turn that ended with its background work still running:
 * not its result, so it waits for that work (#862, F#6639).
 */
const heldChildThreadTurnItems = new Map<
  string,
  {
    item: ChildThreadTurnNotificationBatchItem;
    parentThreadId: string;
    /** One release timer, restarted by each finished command. */
    timer?: ReturnType<typeof setTimeout>;
  }
>();
/** Long enough for a harness that wakes on a finished command to start its turn. */
const HELD_CHILD_THREAD_REPORT_RELEASE_MS = 5_000;
/** Each child's last reported turn end, so a replay of it doesn't report again (#1671). */
const reportedChildThreadTurnEnds = new Map<string, string>();
/** Children whose failure went to their parent, by the report's sequence (#2255). */
const toldChildThreadFailures = new Map<string, number>();
const TOLD_CHILD_THREAD_FAILURES_LIMIT = 1_000;
/** Queued child reports being delivered, as "child:sequence" (#2255). */
const deliveringChildReports = new Set<string>();
/** In-flight child report flushes and deliveries per parent thread, so Hard Queue waits until they land. */
const deliveringChildReportsByParent = new Map<string, number>();

export function trackParentChildReportDelivery(parentThreadId: string): () => void {
  deliveringChildReportsByParent.set(
    parentThreadId,
    (deliveringChildReportsByParent.get(parentThreadId) ?? 0) + 1,
  );
  return () => {
    const next = (deliveringChildReportsByParent.get(parentThreadId) ?? 1) - 1;
    if (next <= 0) {
      deliveringChildReportsByParent.delete(parentThreadId);
    } else {
      deliveringChildReportsByParent.set(parentThreadId, next);
    }
  };
}

/** Reports in the batch window or already being delivered. */
export function hasPendingChildThreadNotifications(
  parentThreadId: string,
): boolean {
  return (
    childThreadTurnNotificationBatches.has(parentThreadId) ||
    deliveringChildReportsByParent.has(parentThreadId)
  );
}

/** Only a live child still assigned to this parent can hold its queue. */
export function hasHeldChildThreadReport(childId: string, parentId: string): boolean {
  return heldChildThreadTurnItems.get(childId)?.parentThreadId === parentId;
}

/** Follows the child's subject: "It" or its ID (#2255). */
const formatChildThreadContinued = (failure: "this" | "its") =>
  `has since continued on another account, so ${failure} failure is not final. Don't start a replacement; it will report again when it finishes.`;
const formatChildThreadRunningAgain = (failure: "this" | "its") =>
  `is running again, so ${failure} failure is not final. Don't start a replacement; it will report again when it finishes.`;
const CHILD_THREAD_CONTINUED_LINE =
  " continued on another account after its reported failure, so that failure is not final.";
const CHILD_THREAD_CONTINUED_GUIDANCE =
  "Don't start a replacement; it will report again when it finishes.";
const CHILD_THREAD_BATCH_CONTINUED_GUIDANCE =
  "Don't start replacements for threads that continued; they will report again when they finish.";
/** The last report each child's parent got (#1395): its reply's hash ("empty" for an empty reply, null for none), where its turn started, whether work still ran or it failed, and, for an empty reply, whether the child was Local (#2887). */
const lastChildReports = new Map<
  string,
  {
    failed: boolean;
    local: boolean;
    parentThreadId: string;
    reply: string | null;
    since: number;
    waiting: boolean;
  }
>();

function childThreadTurnStatusLabel(turnStatus: ThreadEventTurnStatus): string {
  switch (turnStatus) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "was interrupted";
    default: {
      const exhaustiveCheck: never = turnStatus;
      return exhaustiveCheck;
    }
  }
}

function truncateChildThreadOutput(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }

  const retainedLength = Math.max(
    0,
    limit - CHILD_THREAD_OUTPUT_TRUNCATION_MARKER.length,
  );
  if (retainedLength === 0) {
    return CHILD_THREAD_OUTPUT_TRUNCATION_MARKER.trimStart();
  }
  return `${text.slice(0, retainedLength).trimEnd()}${CHILD_THREAD_OUTPUT_TRUNCATION_MARKER}`;
}

function formatChildThreadCompletionOutputExcerpt(
  output: string | null,
): string {
  const trimmedOutput = output?.trim();
  // A reply of only zero-width characters is empty too (feedback #427).
  if (!trimmedOutput?.replace(/[\u200B-\u200D\u2060\uFEFF]/gu, "")) {
    return "No final output was recorded.";
  }
  // The child's words never carry the envelope Cloudroom's own instructions come in.
  return defuseInstructions(
    truncateChildThreadOutput(
      trimmedOutput,
      CHILD_THREAD_TERMINAL_OUTPUT_EXCERPT_CHAR_LIMIT,
    ),
  );
}

function formatChildThreadNeedsAttentionSummary(
  summary: string | null,
): string {
  const trimmedSummary = summary?.trim();
  if (!trimmedSummary) {
    return CHILD_THREAD_NEEDS_ATTENTION_FALLBACK_SUMMARY;
  }
  return defuseInstructions(trimmedSummary);
}

function hasRunningBackgroundCommands(
  item: ChildThreadTurnNotificationBatchItem,
): boolean {
  return (item.activeBackgroundCommandCount ?? 0) > 0;
}

function formatChildThreadRunningWorkClause(
  item: ChildThreadTurnNotificationBatchItem,
): string {
  const running = (
    [
      [item.activeWorkflowCount, "workflow"],
      [item.activeBackgroundCommandCount ?? 0, "background command"],
    ] as const
  ).flatMap(([count, noun]) =>
    count > 0 ? [`${count} ${noun}${count === 1 ? "" : "s"}`] : [],
  );
  return running.length === 0
    ? ""
    : `, with ${running.join(" and ")} still running`;
}

/**
 * Tells the parent a retry is coming, so it doesn't start a second builder
 * (#1365). It always follows every mention, so {@link withChildReportAge} can
 * swap it for the generic line at delivery without moving mention offsets.
 */
function formatChildThreadQueuedRetry(
  item: ChildThreadTurnNotificationBatchItem,
  subject: string,
): string | null {
  if (item.queuedRetry === undefined) return null;
  const { sendAt } = item.queuedRetry;
  // UTC as `provider-retry status` prints it, so the two can be compared
  // (#2148). A time outside Date's range would make toISOString throw.
  const utc =
    sendAt === null || Number.isNaN(new Date(sendAt).getTime())
      ? ""
      : ` local, ${new Date(sendAt).toISOString()}`;
  const when =
    sendAt === null ? "soon" : `at ${formatChildNoticeTime(sendAt)}${utc}`;
  return `Cloudroom will retry ${subject} automatically ${when}. Don't start a replacement. To cancel the retry: room-cli provider-retry cancel ${item.childThread.id}`;
}

/** Tells the parent why its messages wait and how to continue (#2019). */
function formatChildThreadSignedOut(
  item: ChildThreadTurnNotificationBatchItem,
  subject: string,
): string | null {
  if (item.signedOut !== true) return null;
  return `${subject} can't run until its agent is signed in again, so messages from other threads wait instead of failing the same way. Once the user has signed in, continue it: room-cli thread retry ${item.childThread.id}`;
}

function buildSingleChildThreadTurnStatusSegments(
  args: FormatChildThreadTurnStatusLineArgs,
): ParentSystemInputSegment[] {
  const { line } = args;
  if (line.item.continued)
    return [
      { kind: "mention", mention: line.mention },
      {
        kind: "text",
        text: `${CHILD_THREAD_CONTINUED_LINE}\n\n${CHILD_THREAD_CONTINUED_GUIDANCE}`,
      },
    ];
  switch (line.item.turnStatus) {
    case "completed": {
      const guidance = [
        ...(line.item.activeWorkflowCount > 0
          ? [CHILD_THREAD_RUNNING_WORKFLOW_GUIDANCE]
          : []),
        ...(hasRunningBackgroundCommands(line.item)
          ? [CHILD_THREAD_RUNNING_COMMAND_GUIDANCE]
          : []),
      ]
        .map((text) => `\n\n${text}`)
        .join("");
      return [
        { kind: "mention", mention: line.mention },
        {
          kind: "text",
          text: ` completed${formatChildThreadRunningWorkClause(line.item)}:\n\n${formatChildThreadCompletionOutputExcerpt(line.item.batchedOutput ?? line.item.terminalOutput)}${guidance}`,
        },
      ];
    }
    case "failed":
      return [
        { kind: "mention", mention: line.mention },
        {
          kind: "text",
          text: ` failed.${formatChildThreadFailureReason(line.item.failureReason, CHILD_THREAD_FAILURE_REASON_CHAR_LIMIT, "\n\nError: ")}\n\n${formatChildThreadQueuedRetry(line.item, "this turn") ?? formatChildThreadSignedOut(line.item, "It") ?? CHILD_THREAD_INSPECTION_GUIDANCE}`,
        },
      ];
    case "interrupted":
      return [
        { kind: "mention", mention: line.mention },
        {
          kind: "text",
          text: ` was interrupted${formatChildThreadInterruption(line.item)}.\n\n${CHILD_THREAD_INSPECTION_GUIDANCE}\n\n${CHILD_THREAD_INTERRUPTED_GUIDANCE}`,
        },
      ];
    default: {
      const exhaustiveCheck: never = line.item.turnStatus;
      return exhaustiveCheck;
    }
  }
}

function buildChildThreadBatchStatusLineSegments(
  args: FormatChildThreadTurnStatusLineArgs,
): ParentSystemInputSegment[] {
  const { line } = args;
  if (line.item.continued)
    return [
      { kind: "mention", mention: line.mention },
      { kind: "text", text: CHILD_THREAD_CONTINUED_LINE },
    ];
  return [
    { kind: "mention", mention: line.mention },
    {
      kind: "text",
      text: ` ${childThreadTurnStatusLabel(line.item.turnStatus)}${formatChildThreadInterruption(line.item)}${formatChildThreadRunningWorkClause(line.item)}.${line.item.turnStatus === "failed" ? formatChildThreadFailureReason(line.item.failureReason, CHILD_THREAD_BATCH_FAILURE_REASON_CHAR_LIMIT, " Error: ") : ""}`,
    },
  ];
}

function formatChildThreadInterruption(
  item: ChildThreadTurnNotificationBatchItem,
): string {
  if (!item.interruption) return "";
  const count = item.undeliveredMessageCount ?? 0;
  const unread =
    count === 0
      ? ""
      : `; it may not have read ${count === 1 ? "1 message" : `${count} messages`} sent to it, so send again if still needed`;
  return ` (${describeThreadInterruption(item.interruption)}${unread})`;
}

function formatChildThreadFailureReason(
  reason: string | null | undefined,
  limit: number,
  prefix: string,
): string {
  const trimmed = reason && withoutHtmlPages(reason).trim();
  return trimmed
    ? `${prefix}${defuseInstructions(truncateChildThreadOutput(trimmed, limit))}`
    : "";
}

function getChildThreadFailureReason(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: QueueChildThreadTurnNotificationArgs,
): string | null {
  if (args.turnStatus !== "failed") return null;
  if (args.failureReason) return args.failureReason;
  return args.turnId === undefined
    ? null
    : getTurnErrorText(deps.db, args.childThread.id, args.turnId);
}

function getChildThreadCompletionOutput(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: QueueChildThreadTurnNotificationArgs,
): string | null {
  if (args.turnStatus !== "completed") {
    return null;
  }
  // An empty final reply is no output, not an earlier progress message (#1670).
  return getLastThreadOutput(deps.db, args.childThread.id, args.turnId, true);
}

function getChildThreadRunningTaskCounts(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: { childThread: { id: string } },
) {
  const [activity] = listActiveBackgroundTaskCountsByThreadIds(deps.db, {
    threadIds: [args.childThread.id],
  });
  return {
    activeBackgroundCommandCount: activity?.activeBackgroundCommandCount ?? 0,
    activeWorkflowCount: activity?.activeWorkflowCount ?? 0,
  };
}

function buildChildThreadTurnStatusBatchSegments(
  args: RenderChildThreadTurnStatusBatchTextArgs,
): ParentSystemInputSegment[] {
  if (args.lines.length === 1 && args.lines[0]) {
    const { edits } = args.lines[0].item;
    return [
      ...buildSingleChildThreadTurnStatusSegments({ line: args.lines[0] }),
      ...(edits ? [{ kind: "text" as const, text: `\n\n${edits}` }] : []),
    ];
  }

  const segments: ParentSystemInputSegment[] = [];
  segments.push({ kind: "text", text: "Child thread updates:" });
  args.lines.forEach((line, index) => {
    segments.push({ kind: "text", text: index === 0 ? "\n\n- " : "\n- " });
    segments.push(...buildChildThreadBatchStatusLineSegments({ line }));
  });
  for (const { item } of args.lines) {
    const retry =
      formatChildThreadQueuedRetry(item, item.childThread.id) ??
      formatChildThreadSignedOut(item, item.childThread.id);
    if (retry !== null) segments.push({ kind: "text", text: `\n\n${retry}` });
    if (item.edits)
      segments.push({ kind: "text", text: `\n\n${item.childThread.id}: ${item.edits}` });
  }
  if (args.lines.some((line) => line.item.continued)) {
    segments.push({
      kind: "text",
      text: `\n\n${CHILD_THREAD_BATCH_CONTINUED_GUIDANCE}`,
    });
  }
  if (args.lines.some((line) => line.item.turnStatus === "interrupted")) {
    segments.push({
      kind: "text",
      text: `\n\n${CHILD_THREAD_BATCH_INTERRUPTED_GUIDANCE}`,
    });
  }
  if (args.lines.some((line) => line.item.activeWorkflowCount > 0)) {
    segments.push({
      kind: "text",
      text: `\n\n${CHILD_THREAD_BATCH_RUNNING_WORKFLOW_GUIDANCE}`,
    });
  }
  if (args.lines.some((line) => hasRunningBackgroundCommands(line.item))) {
    segments.push({
      kind: "text",
      text: `\n\n${CHILD_THREAD_BATCH_RUNNING_COMMAND_GUIDANCE}`,
    });
  }
  return segments;
}

function buildChildThreadTurnStatusBatchLines(
  args: BuildChildThreadTurnStatusBatchInputArgs,
): ChildThreadTurnStatusBatchLine[] {
  return args.items.map((item) => ({
    item,
    mention: buildParentSystemThreadMention({
      thread: item.childThread,
    }),
  }));
}

function childThreadSubject(
  thread: ChildThreadNotificationSource,
): SystemMessageSubject {
  return {
    kind: "thread",
    threadId: thread.id,
    threadName: parentSystemThreadLabel(thread),
  };
}

function childThreadTurnStatusBatchTaxonomy(
  items: ChildThreadTurnNotificationBatchItem[],
): ParentSystemMessageTaxonomy {
  const single = items.length === 1 ? items[0] : undefined;
  if (single) {
    return {
      systemMessageKind: single.continued
        ? "unlabeled"
        : childOutcomeSystemMessageKind(single.turnStatus),
      systemMessageSubject: childThreadSubject(single.childThread),
    };
  }
  return {
    systemMessageKind: "child-outcome-batch",
    systemMessageSubject: { kind: "thread-batch", count: items.length },
  };
}

export function buildChildThreadTurnStatusBatchInput(
  args: BuildChildThreadTurnStatusBatchInputArgs,
): PromptInput[] {
  const lines = buildChildThreadTurnStatusBatchLines(args);
  const renderedText = renderTemplate("systemMessageChildThreadOutcomeBatch", {
    updates: CHILD_THREAD_OUTCOME_BATCH_UPDATES_SLOT,
  });
  return buildParentSystemInputFromTemplateSlot({
    renderedText,
    slot: CHILD_THREAD_OUTCOME_BATCH_UPDATES_SLOT,
    segments: buildChildThreadTurnStatusBatchSegments({ lines }),
  });
}

export function buildChildThreadNeedsAttentionInput(
  args: BuildChildThreadNeedsAttentionInputArgs,
): PromptInput[] {
  const mention = buildParentSystemThreadMention({
    thread: args.childThread,
  });
  const renderedText = renderTemplate(
    "systemMessageChildThreadNeedsAttention",
    {
      blockerSummary: formatChildThreadNeedsAttentionSummary(
        args.blockerSummary,
      ),
      threadMention: CHILD_THREAD_MENTION_SLOT,
    },
  );
  return buildParentSystemInputFromTemplateSlot({
    renderedText,
    slot: CHILD_THREAD_MENTION_SLOT,
    segments: [{ kind: "mention", mention }],
  });
}

function childThreadTurnNotificationLogMessage(
  turnStatus: ThreadEventTurnStatus,
): string {
  switch (turnStatus) {
    case "completed":
      return "Failed to queue parent completed-thread notification";
    case "failed":
      return "Failed to queue parent failed-thread notification";
    case "interrupted":
      return "Failed to queue parent interrupted-thread notification";
    default: {
      const exhaustiveCheck: never = turnStatus;
      return exhaustiveCheck;
    }
  }
}

/**
 * An idle parent's children report together: a report waits for the ones still
 * working, at most 2 minutes from the first, so one turn takes them all. An
 * answer to the parent never waits, nor does the last child's report.
 */
function siblingWaitUntil(
  db: DbConnection,
  parentThreadId: string,
  items: ChildThreadTurnNotificationBatchItem[],
): number | undefined {
  const parent = getThread(db, parentThreadId);
  const working = listUnarchivedAssignedChildThreads(db, { parentThreadId }).some(
    (child) =>
      (child.status === "starting" || child.status === "active") &&
      !items.some((item) => item.childThread.id === child.id) &&
      isParentNotifiableChildThread(child) &&
      (child.visibility !== "hidden" || parent?.visibility === "hidden"),
  );
  if (
    !working ||
    items.some((item) => answersParent(db, childTurnReport(parentThreadId, item)))
  ) {
    return undefined;
  }
  const waiting = listQueuedThreadMessagesWaitingOnKind(db, {
    kind: "time",
    threadId: parentThreadId,
  }).flatMap((row) =>
    row.systemNotice !== null && row.sendAt !== null ? [row.sendAt] : [],
  );
  return Math.min(Date.now() + CHILD_THREAD_SIBLING_WAIT_MS, ...waiting);
}

async function flushChildThreadTurnNotificationBatch(
  deps: LoggedPendingInteractionWorkSessionDeps,
  parentThreadId: string,
): Promise<void> {
  const batch = childThreadTurnNotificationBatches.get(parentThreadId);
  if (!batch) {
    return;
  }
  const finishDelivery = trackParentChildReportDelivery(parentThreadId);
  childThreadTurnNotificationBatches.delete(parentThreadId);
  let retained = false;
  let deliveredAny = false;
  try {
    // Progress messages a settled interaction just released go first (#851).
    await waitForHeldMessageDrain(parentThreadId);
    // After an app restart, the children's retries are queued only once plugins load, and the report says so.
    await waitForHeldTurnFailures();
    const sequence = (id: string) => batch.childReport.sequences[id] ?? 0;
    // Failures that continued on another account since their report, in one
    // read for the batch: each reports when that turn ends instead (#2255).
    const readContinued = (items: ChildThreadTurnNotificationBatchItem[]) => {
      const running = readRunningChildThreads(
        deps.db,
        items.flatMap((item) =>
          item.turnStatus === "failed" ? [item.childThread.id] : [],
        ),
      );
      const ids = items.flatMap(
        ({ childThread: { id }, continued, mediaRecoveryTurnRequestId, turnStatus }) =>
          turnStatus === "failed" &&
          !continued &&
          (hasContinuedOnAnotherAccount(running, id, sequence(id)) ||
            (mediaRecoveryTurnRequestId !== undefined &&
              (getThread(deps.db, id)?.status !== "error" ||
                loadFailedTurn(deps.db, id)?.request.requestId !==
                  mediaRecoveryTurnRequestId)))
            ? [id]
            : [],
      );
      return { ids, running };
    };
    let continuedMeanwhile: string[] = [];
    const send = async (
      sent: ChildThreadTurnNotificationBatchItem[],
      checked: boolean,
    ) => {
      // Checked again right before the parent's request is written, since its
      // preparation can be slow; a report that queues is checked at delivery.
      const check = () => {
        const { ids, running } = readContinued(sent);
        continuedMeanwhile = ids;
        return (
          ids.length === 0 &&
          (!checked ||
            sent.every((item) => isCurrentChildThreadTurnItem(item, running)))
        );
      };
      const toldRequest =
        sent.length === 1 &&
        !checked &&
        told.has(sent[0]!) &&
        getThread(deps.db, parentThreadId)?.status === "active"
          ? told.get(sent[0]!)
          : undefined;
      const delivered = await queueParentSystemMessage(deps, {
        ...(toldRequest ? { toldRequest } : {}),
        input: buildChildThreadTurnStatusBatchInput({
          items: sent.map((item) =>
            withInterruption(deps.db, withQueuedRetry(deps.db, item)),
          ),
        }),
        parentThreadId,
        ...childThreadTurnStatusBatchTaxonomy(sent),
        childReport: {
          at: batch.childReport.at,
          sequences: Object.fromEntries(
            sent.map(({ childThread: { id } }) => [id, sequence(id)]),
          ),
        },
        ...(checked
          ? { stillCurrent: check }
          : {
              stillAccurate: check,
              waitUntil: () => siblingWaitUntil(deps.db, parentThreadId, sent),
            }),
      });
      // A child that moved on while this was prepared gets it sent now.
      if (toldRequest)
        void releaseMovedOnChildNotices(deps, parentThreadId).catch(
          () => undefined,
        );
      return delivered ? sent : [];
    };
    // A continued line is advice: it goes only if the notice goes now and the
    // child still runs. Otherwise the rest goes as it would without it (#2255).
    const sendBatch = async (items: ChildThreadTurnNotificationBatchItem[]) => {
      const rest = items.filter((item) => !item.continued);
      if (rest.length < items.length) {
        const sent = await send(items, true).catch((error: unknown) => {
          const stale = error instanceof UnsentParentSystemMessageError;
          if (stale && continuedMeanwhile.length === 0) return undefined;
          throw error;
        });
        if (sent !== undefined || rest.length === 0) return sent ?? [];
      }
      return send(
        rest,
        rest.some((item) => retriedChildThreadTurnItems.has(item)),
      );
    };
    // A reply that repeats the child's tell this turn is dropped once the
    // parent turn that took it completed, and waits for that turn while it
    // runs; any other end, or no such tell, reports as before (#2671).
    const told = new Map<ChildThreadTurnNotificationBatchItem, ToldRequest>();
    let items = withoutHeldContinuations(
      deps.db,
      parentThreadId,
      batch.items,
    ).filter((item) => {
      const tell =
        item.continued || item.batchedOutput || retriedChildThreadTurnItems.has(item)
          ? null
          : findChildTell(deps.db, parentThreadId, item);
      const status = tell && toldTurnStatus(deps.db, parentThreadId, tell);
      if (tell && status === null) told.set(item, tell);
      if (status !== "completed") return true;
      rememberChildReport(deps.db, childTurnReport(parentThreadId, item));
      return false;
    });
    let sent: ChildThreadTurnNotificationBatchItem[] | undefined;
    while (sent === undefined) {
      const { ids, running } = readContinued(items);
      const left = [...ids, ...continuedMeanwhile];
      items = items.filter((item) =>
        item.continued
          ? isCurrentChildThreadTurnItem(item, running)
          : !left.includes(item.childThread.id),
      );
      if (items.length === 0) return;
      continuedMeanwhile = [];
      sent = await sendBatch(items).catch((error: unknown) => {
        if (continuedMeanwhile.length === 0) throw error;
        return undefined; // Send the rest again, without those (#2255).
      });
    }
    // Told only once delivered or queued, and only for a child's latest
    // report, so "continued" never goes ahead of its failure (#2255).
    for (const item of sent) {
      const { id } = item.childThread;
      if (item.turnStatus !== "failed" || item.continued) continue;
      if (latestChildThreadTurnItems.get(id) !== item) continue;
      toldChildThreadFailures.set(id, sequence(id));
      // A child that never continues drops out, oldest first.
      if (toldChildThreadFailures.size > TOLD_CHILD_THREAD_FAILURES_LIMIT)
        toldChildThreadFailures.delete(
          toldChildThreadFailures.keys().next().value!,
        );
    }
    for (const item of sent) {
      rememberChildReport(deps.db, childTurnReport(parentThreadId, item));
    }
    deliveredAny = sent.length > 0;
  } catch (error) {
    // A full disk rolled the send and its queue fallback back, and a retried
    // notice is never written stale or queued, so nothing reached the parent:
    // keep the batch in memory and try again, minus stale children (#1542).
    const unsent = error instanceof UnsentParentSystemMessageError;
    const full = isSqliteFullError(error);
    retained = unsent || full;
    if (full)
      batch.items.forEach((item) => retriedChildThreadTurnItems.add(item));
    if (retained)
      retainChildThreadTurnNotificationBatch(deps, parentThreadId, batch);
    if (!unsent)
      deps.logger.error(
        {
          err: error,
          parentThreadId,
          retained,
          childThreads: batch.items.map((item) => ({
            childThreadId: item.childThread.id,
            turnStatus: item.turnStatus,
          })),
        },
        "Failed to queue batched parent turn notifications",
      );
  } finally {
    finishDelivery();
    for (const item of retained ? [] : batch.items) {
      if (latestChildThreadTurnItems.get(item.childThread.id) === item) {
        latestChildThreadTurnItems.delete(item.childThread.id);
      }
    }
    if (
      !retained &&
      !deliveredAny &&
      !hasPendingChildThreadNotifications(parentThreadId)
    ) {
      requestQueuedMessageDispatch(deps, {
        kind: "thread-ready",
        threadId: parentThreadId,
      });
    }
  }
}

/**
 * False for a retried outcome once its child reported again, even if sent,
 * and for a continuation once its child failed again or reported (#2255).
 */
function isCurrentChildThreadTurnItem(
  item: ChildThreadTurnNotificationBatchItem,
  running: RunningChildThreads = new Map(),
): boolean {
  const latest = latestChildThreadTurnItems.get(item.childThread.id) === item;
  return item.continued
    ? latest && running.has(item.childThread.id)
    : !retriedChildThreadTurnItems.has(item) || latest;
}

function retainChildThreadTurnNotificationBatch(
  deps: LoggedPendingInteractionWorkSessionDeps,
  parentThreadId: string,
  batch: ChildThreadTurnNotificationBatch,
): void {
  const items = batch.items.filter(
    (item) => !item.continued && isCurrentChildThreadTurnItem(item),
  );
  if (items.length === 0) return;
  const newer = childThreadTurnNotificationBatches.get(parentThreadId);
  if (!newer) {
    childThreadTurnNotificationBatches.set(parentThreadId, {
      ...batch,
      items,
      timer: scheduleChildThreadTurnNotificationBatchFlush(
        deps,
        parentThreadId,
        CHILD_THREAD_TURN_NOTIFICATION_DISK_FULL_RETRY_MS,
      ),
    });
    return;
  }
  newer.items.unshift(...items);
  newer.childReport = {
    at: batch.childReport.at,
    sequences: {
      ...batch.childReport.sequences,
      ...newer.childReport.sequences,
    },
  };
}

/**
 * A queued retry that still runs on its own, like provider-retry's
 * `findQueuedRetry`: not one that failed to send, nor on an archived child.
 */
function findRunnableQueuedRetry(db: DbConnection, threadId: string) {
  return db
    .select({ sendAt: queuedThreadMessages.sendAt })
    .from(queuedThreadMessages)
    .innerJoin(threads, eq(threads.id, queuedThreadMessages.threadId))
    .where(
      and(
        eq(queuedThreadMessages.threadId, threadId),
        eq(queuedThreadMessages.payloadKind, "retry"),
        isNull(queuedThreadMessages.failureReason),
        isNull(threads.archivedAt),
        isNull(threads.deletedAt),
      ),
    )
    .limit(1)
    .get();
}

/** Each running child's latest account-switch sequence, or null (#2255). */
type RunningChildThreads = ReadonlyMap<string, number | null>;

/**
 * The children a turn runs on that aren't archived or deleted, with the
 * sequence of their latest account switch (accounts plugin, or Core for
 * Cloud), in one read for a whole batch (#2255).
 */
function readRunningChildThreads(
  db: DbConnection,
  threadIds: string[],
): RunningChildThreads {
  if (threadIds.length === 0) return new Map();
  const rows = db
    .select({ id: threads.id, switched: max(events.sequence) })
    .from(threads)
    .leftJoin(
      events,
      and(
        eq(events.threadId, threads.id),
        eq(events.type, "system/operation"),
        sql`(json_extract(${events.data}, '$.operation') = ${THREAD_ACCOUNT_SWITCH_OPERATION} OR (json_extract(${events.data}, '$.operation') = ${THREAD_HARNESS_SWITCH_OPERATION} AND json_extract(${events.data}, '$.metadata.neverStop.kind') = 'bridge'))`,
      ),
    )
    .where(
      and(
        inArray(threads.id, threadIds),
        inArray(threads.status, ["pending", "starting", "active"]),
        isNull(threads.archivedAt),
        isNull(threads.deletedAt),
      ),
    )
    .groupBy(threads.id)
    .all();
  return new Map(rows.map(({ id, switched }) => [id, switched]));
}

/**
 * Whether a failed child runs again on another account since `sequence`: an
 * account switch retried its turn, and that retry still runs (#2255).
 */
function hasContinuedOnAnotherAccount(
  running: RunningChildThreads,
  threadId: string,
  sequence: number,
): boolean {
  return (running.get(threadId) ?? -1) > sequence;
}

/**
 * A parent that already heard its child fail hears, in the next child report,
 * that a running retry continued it on another account, so it doesn't replace
 * a healthy child (#2255). That line is dropped if the child fails again or
 * reports first. A failure notice still in the parent's queue, or being
 * delivered from it, says it at delivery instead. `switched` is the account
 * switch's own sequence, so siblings resumed together read nothing here.
 */
export function queueChildThreadContinuedNotificationBestEffort(
  deps: LoggedPendingInteractionWorkSessionDeps,
  child: Thread,
  switched: number,
): void {
  const failureSequence = toldChildThreadFailures.get(child.id);
  if (failureSequence === undefined || !isParentNotifiableChildThread(child))
    return;
  addChildThreadTurnNotificationBatchItem(
    deps,
    child.parentThreadId,
    {
      activeWorkflowCount: 0,
      childThread: child,
      continued: { failureSequence },
      terminalOutput: null,
      turnStatus: "failed",
    },
    switched,
  );
}

/** A queued row's child report, as [child, sequence] pairs; none for any other row. */
function queuedChildReportSequences(row: {
  systemNotice: string | null;
}): [string, number][] {
  try {
    return Object.entries(
      queuedMessageSystemNoticeSchema.safeParse(
        JSON.parse(row.systemNotice ?? "null"),
      ).data?.childReport?.sequences ?? {},
    );
  } catch {
    return []; // An unreadable notice reports nothing.
  }
}

/**
 * Drops "continued" lines whose failure is still in the parent's queue, or
 * being delivered from it: that delivery says it. One queue read for the
 * whole batch, however many siblings an account switch resumed (#2255).
 */
function withoutHeldContinuations(
  db: DbConnection,
  parentThreadId: string,
  items: ChildThreadTurnNotificationBatchItem[],
): ChildThreadTurnNotificationBatchItem[] {
  if (!items.some((item) => item.continued)) return items;
  const queued = new Set(
    listQueuedThreadMessages(db, parentThreadId).flatMap((row) =>
      queuedChildReportSequences(row).map(
        ([id, sequence]) => `${id}:${sequence}`,
      ),
    ),
  );
  return items.filter(({ childThread: { id }, continued }) => {
    const key = `${id}:${continued?.failureSequence}`;
    return !continued || (!queued.has(key) && !deliveringChildReports.has(key));
  });
}

/**
 * The provider-retry plugin queues its retry on `turn.failed`, so it is read
 * at flush, after the batch delay (#1365). Without one, a failed login says
 * its messages wait (#2019).
 */
function withQueuedRetry(
  db: DbConnection,
  item: ChildThreadTurnNotificationBatchItem,
): ChildThreadTurnNotificationBatchItem {
  if (item.turnStatus !== "failed" || item.continued) return item;
  const retry = findRunnableQueuedRetry(db, item.childThread.id);
  if (retry) return { ...item, queuedRetry: { sendAt: retry.sendAt } };
  const child = getThread(db, item.childThread.id);
  return child && failureHold(db, child) === "sign-in"
    ? { ...item, signedOut: true }
    : item;
}

/** A stop can be recorded just after the turn ends, so it is read at flush too (#1159). */
function withInterruption(
  db: DbConnection,
  item: ChildThreadTurnNotificationBatchItem,
): ChildThreadTurnNotificationBatchItem {
  if (item.turnStatus !== "interrupted" || item.turnId === undefined) return item;
  const interruption = getRootTurnInterruption(db, { threadId: item.childThread.id, turnId: item.turnId });
  if (!interruption) return item;
  // One row per message: the event route drops a replayed batch's marks.
  const undelivered =
    db
      .select({ count: sql<number>`count(*)` })
      .from(events)
      .where(
        and(
          eq(events.threadId, item.childThread.id),
          eq(events.turnId, item.turnId),
          eq(events.type, "provider/warning"),
          sql`json_extract(${events.data}, '$.summary') = ${UNDELIVERED_MESSAGE_WARNING}`,
        ),
      )
      .get()?.count ?? 0;
  return { ...item, interruption, ...(undelivered > 0 ? { undeliveredMessageCount: undelivered } : {}) };
}

function scheduleChildThreadTurnNotificationBatchFlush(
  deps: LoggedPendingInteractionWorkSessionDeps,
  parentThreadId: string,
  delayMs = CHILD_THREAD_TURN_NOTIFICATION_BATCH_DELAY_MS,
): ReturnType<typeof setTimeout> {
  return setTimeout(() => {
    void flushChildThreadTurnNotificationBatch(deps, parentThreadId);
  }, delayMs);
}

/**
 * A daemon that lost the reply to its event post sends the same batch again,
 * and the server stores and applies the turn's end each time (#1671).
 */
export function hasReportedChildThreadTurnEnd(
  childThreadId: string,
  turnId: string,
  turnStatus: ThreadEventTurnStatus,
): boolean {
  return reportedChildThreadTurnEnds.get(childThreadId) === `${turnId}:${turnStatus}`;
}

function isReplayedChildThreadTurnEnd(
  args: QueueChildThreadTurnNotificationArgs,
): boolean {
  if (args.turnId === undefined) return false;
  const key = `${args.turnId}:${args.turnStatus}`;
  if (reportedChildThreadTurnEnds.get(args.childThread.id) === key) return true;
  reportedChildThreadTurnEnds.set(args.childThread.id, key);
  return false;
}

/** A child's finished turn as its parent would hear of it (#1395). */
export interface ChildTurnReport {
  childThreadId: string;
  parentThreadId: string;
  /** That turn's own reply; without `turnId` it is never judged a repeat. */
  reply: string | null | undefined;
  turnId?: string | undefined;
  turnStatus: string;
  /** Why it failed: a failure with the same cause as the last report is a repeat too (#700). */
  failure?: string | null | undefined;
  /** Background commands or workflows still ran when it ended (#862). */
  waiting?: boolean;
  /** The turn ran Local and the server reported it (#2887). */
  local?: boolean;
}

/** Whitespace is ignored and nothing else is (#1395). */
const words = (text: string | null | undefined) =>
  text?.trim().split(/\s+/u).join(" ") ?? "";

/** A completed turn's empty reply: a repeat only when the child did nothing else either (#2887). */
const EMPTY_REPLY_KEY = "empty";

/** Antigravity's quota notice counts down to its reset, so each retry's same failure would read as new (#3995). */
const QUOTA_COUNTDOWN = /\bResets in (?:\d+ ?[dhms] ?)+/gu;

function replyKey(report: ChildTurnReport): string | null {
  const text =
    report.turnStatus === "completed"
      ? words(report.reply)
      : report.turnStatus === "failed" && words(report.failure)
        ? `failed\n${words(report.failure).replace(QUOTA_COUNTDOWN, "Resets in ")}`
        : "";
  if (!text) return report.turnStatus === "completed" ? EMPTY_REPLY_KEY : null;
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Whether a Local child, Local at its last report too, got no message and
 * finished no tool, background task, or delegation after event `since`, and
 * has no delegation still open (#2887). A Cloud child never counts as idle: a
 * rewind there reuses event numbers, and its reports can miss a relayed parent
 * message or pending work.
 */
function isIdleLocalChild(
  db: DbConnection,
  childThreadId: string,
  last: { local: boolean; since: number },
): boolean {
  if (!last.local) return false;
  if (getThread(db, childThreadId)?.executionTarget !== "local") return false;
  // Two queries, so each uses its own index on a long thread.
  const acted = db
    .select({ sequence: events.sequence })
    .from(events)
    .where(
      and(
        eq(events.threadId, childThreadId),
        sql`${events.sequence} > ${last.since}`,
        or(
          // Any sender: a cold start can save a parent's message without its ID.
          eq(events.type, "client/turn/requested"),
          and(
            inArray(events.type, [
              "item/completed",
              "item/backgroundTask/completed",
              "item/delegation/completed",
            ]),
            sql`${events.itemKind} NOT IN ('agentMessage', 'reasoning', 'userMessage')`,
          ),
          and(
            eq(events.itemKind, "delegation"),
            inArray(events.type, ["item/started", "item/delegation/progress"]),
          ),
        ),
      ),
    )
    .limit(1)
    .get();
  if (acted) return false;
  const done = alias(events, "delegation_done");
  // Open: no completion after it, so a reopened one counts too.
  const open = db
    .select({ sequence: events.sequence })
    .from(events)
    .where(
      and(
        eq(events.threadId, childThreadId),
        inArray(events.type, ["item/started", "item/delegation/progress"]),
        eq(events.itemKind, "delegation"),
        notExists(
          db
            .select({ sequence: done.sequence })
            .from(done)
            .where(
              and(
                eq(done.threadId, events.threadId),
                inArray(done.type, [
                  "item/completed",
                  "item/delegation/completed",
                ]),
                eq(done.itemKind, "delegation"),
                eq(done.itemId, events.itemId),
                sql`${done.sequence} > ${events.sequence}`,
              ),
            ),
        ),
      ),
    )
    .limit(1)
    .get();
  return open === undefined;
}

/**
 * A finished turn whose reply repeats, word for word, the one its parent last
 * got ("No change.") tells it nothing new: it neither wakes the parent nor
 * shows in its chat (#1395). So does a failure with the same cause as the last
 * report (#700), and a Local child's second empty reply when no tool or task
 * finished across both turns (#2887). Interruptions, a changed reply or cause,
 * work still running, and any turn after the parent messaged the child report.
 */
export function isRepeatedChildReport(
  db: DbConnection,
  report: ChildTurnReport,
): boolean {
  const last = lastChildReports.get(report.childThreadId);
  const key = replyKey(report);
  return Boolean(
    report.turnId &&
    key &&
    !report.waiting &&
    last &&
    !last.waiting &&
    last.parentThreadId === report.parentThreadId &&
    last.reply === key &&
    !hasParentMessageSince(db, report, last.since) &&
    (key !== EMPTY_REPLY_KEY ||
      (report.local === true &&
        isIdleLocalChild(db, report.childThreadId, last))),
  );
}

/** Call once a report is queued for the parent, so a failed send never counts as heard. */
export function rememberChildReport(
  db: DbConnection,
  report: ChildTurnReport,
): void {
  const started = report.turnId
    ? db
        .select({ sequence: events.sequence })
        .from(events)
        .where(
          and(
            eq(events.threadId, report.childThreadId),
            eq(events.turnId, report.turnId),
            eq(events.type, "turn/started"),
          ),
        )
        .limit(1)
        .get()?.sequence
    : undefined;
  const reply = replyKey(report);
  lastChildReports.set(report.childThreadId, {
    failed: report.turnStatus === "failed",
    local: reply === EMPTY_REPLY_KEY && report.local === true,
    parentThreadId: report.parentThreadId,
    reply,
    // From the reported turn's start, so a message steered into it counts
    // too; without one, from now, never from the spawn prompt.
    since:
      started ??
      getLatestThreadSequence(db, { threadId: report.childThreadId }),
    waiting: Boolean(report.waiting),
  });
}

/** Whether the parent (or anyone, without one) sent the child a message after event `since`. */
function hasParentMessageSince(
  db: DbConnection,
  report: Pick<ChildTurnReport, "childThreadId"> & { parentThreadId?: string },
  since: number | SQLWrapper,
): boolean {
  return (
    db
      .select({ sequence: events.sequence })
      .from(events)
      .where(
        and(
          eq(events.threadId, report.childThreadId),
          eq(events.type, "client/turn/requested"),
          sql`${events.sequence} > (${since})`,
          report.parentThreadId === undefined
            ? undefined
            : sql`json_extract(${events.data}, '$.senderThreadId') = ${report.parentThreadId}`,
        ),
      )
      .limit(1)
      .get() !== undefined
  );
}

/** A held report whose child had new input since, so it goes now (#2671). */
export function hasChildMovedOn(
  db: DbConnection,
  notice: QueuedMessageSystemNotice,
): boolean {
  const [child] = Object.entries(notice.childReport?.sequences ?? {});
  return (
    child !== undefined &&
    hasParentMessageSince(db, { childThreadId: child[0] }, child[1])
  );
}

/**
 * A queued child report its parent no longer needs: a newer queued report
 * covers each of its children, or it only says a child failed that runs again
 * or completed a turn since (F#5952, F#6180). That failure was never heard, so
 * it is forgotten: a retry that fails alike still reports.
 */
export function isStaleChildReport(
  db: DbConnection,
  row: { id: string; threadId: string },
  notice: QueuedMessageSystemNotice,
): boolean {
  const children = Object.entries(notice.childReport?.sequences ?? {});
  if (children.length === 0) return false;
  const [failed, at] =
    notice.kind === "child-failed" && children.length === 1
      ? children[0]!
      : [];
  if (
    failed !== undefined &&
    (readRunningChildThreads(db, [failed]).has(failed) ||
      hasCompletedTurnSince(db, failed, at!))
  ) {
    if (lastChildReports.get(failed)?.failed) lastChildReports.delete(failed);
    toldChildThreadFailures.delete(failed);
    return true;
  }
  const newest = new Map<string, number>();
  for (const queued of listQueuedThreadMessages(db, row.threadId)) {
    // A row that failed to send never goes by itself, so it covers nothing.
    if (queued.id === row.id || queued.failureReason !== null) continue;
    for (const [id, sequence] of queuedChildReportSequences(queued))
      newest.set(id, Math.max(newest.get(id) ?? sequence, sequence));
  }
  return children.every(
    ([id, sequence]) => (newest.get(id) ?? sequence) > sequence,
  );
}

/** Whether the child completed a turn after event `sequence`. */
function hasCompletedTurnSince(
  db: DbConnection,
  threadId: string,
  sequence: number,
): boolean {
  return (
    db
      .select({ sequence: events.sequence })
      .from(events)
      .where(
        and(
          eq(events.threadId, threadId),
          eq(events.type, "turn/completed"),
          isNull(events.parentToolCallId),
          sql`${events.sequence} > ${sequence}`,
          sql`json_extract(${events.data}, '$.status') = 'completed'`,
        ),
      )
      .limit(1)
      .get() !== undefined
  );
}

type ToldRequest = NonNullable<QueuedMessageSystemNotice["toldRequest"]>;

/**
 * The child's newest tell to its parent during the reported turn, when it has
 * the same words as its reply (#2671). Not one a later tell replaced, one the
 * queue or a retry delivered (it may be from an earlier turn), one behind a
 * tell still queued, or one the parent answered since (#1395). Read from the
 * parent's last 20 requests. A report with work still running says more than
 * its tell, so it never counts. Nor does a Cloud child's: its new input never
 * releases a held report, and its clock isn't the Mac's.
 */
function findChildTell(
  db: DbConnection,
  parentThreadId: string,
  item: ChildThreadTurnNotificationBatchItem,
): ToldRequest | null {
  const report = childTurnReport(parentThreadId, item);
  const turnId = item.turnId;
  const key = replyKey(report);
  if (
    item.turnStatus !== "completed" ||
    !key ||
    key === EMPTY_REPLY_KEY ||
    report.waiting ||
    !turnId
  )
    return null;
  if (getThread(db, item.childThread.id)?.executionTarget === "cloud")
    return null;
  const turnStart = alias(events, "told_turn_start");
  const started = (column: "createdAt" | "sequence") =>
    db
      .select({ value: turnStart[column] })
      .from(turnStart)
      .where(
        and(
          eq(turnStart.threadId, item.childThread.id),
          eq(turnStart.turnId, turnId),
          eq(turnStart.type, "turn/started"),
          isNull(turnStart.parentToolCallId),
        ),
      )
      .limit(1);
  const recent = db
    .select({
      createdAt: events.createdAt,
      data: events.data,
      sequence: events.sequence,
    })
    .from(events)
    .where(
      and(
        eq(events.threadId, parentThreadId),
        eq(events.type, "client/turn/requested"),
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(20)
    .as("recent_requests");
  const tell = db
    .select({ data: recent.data, sequence: recent.sequence })
    .from(recent)
    .where(
      and(
        sql`${recent.createdAt} >= (${started("createdAt")})`,
        sql`json_extract(${recent.data}, '$.senderThreadId') = ${item.childThread.id}`,
      ),
    )
    .orderBy(desc(recent.sequence))
    .limit(1)
    .get();
  const data = tell
    ? (JSON.parse(tell.data) as {
        input?: PromptInput[];
        queueDelivered?: true;
        requestId?: string;
        retryOfRequestId?: string;
      })
    : null;
  // A tell reaches the parent wrapped in its sender line.
  const told = renderTemplate("agentThreadMessage", {
    messageText: defuseInstructions(report.reply ?? ""),
    senderThreadId: item.childThread.id,
  });
  if (
    !tell ||
    !data?.requestId ||
    data.queueDelivered ||
    data.retryOfRequestId ||
    words(data.input?.find((input) => input.type === "text")?.text) !==
      words(told) ||
    listQueuedThreadMessages(db, parentThreadId).some(
      (row) => row.senderThreadId === item.childThread.id,
    ) ||
    hasParentMessageSince(db, report, started("sequence"))
  )
    return null;
  return { id: data.requestId, sequence: tell.sequence };
}

/**
 * How the parent turn that took a tell ended: null while nothing took it yet
 * or its turn still runs (#2671).
 */
function toldTurnStatus(
  db: DbConnection,
  parentThreadId: string,
  told: ToldRequest,
): string | null {
  const requestId = clientTurnRequestIdSchema.safeParse(told.id);
  if (!requestId.success) return null;
  const [accepted] = listStoredTurnInputAcceptedRowsByClientRequestIds(db, {
    afterSequence: told.sequence,
    clientRequestIds: [requestId.data],
    threadId: parentThreadId,
  });
  if (!accepted?.turnId) return null;
  return (
    db
      .select({ status: sql<string>`json_extract(${events.data}, '$.status')` })
      .from(events)
      .where(
        and(
          eq(events.threadId, parentThreadId),
          eq(events.turnId, accepted.turnId),
          eq(events.type, "turn/completed"),
          isNull(events.parentToolCallId),
        ),
      )
      .limit(1)
      .get()?.status ?? null
  );
}

/** A queued report whose tell the parent took in a turn that completed (#2671). */
export function isHeardChildTell(
  db: DbConnection,
  parentThreadId: string,
  told: ToldRequest | undefined,
): boolean {
  return (
    told !== undefined &&
    toldTurnStatus(db, parentThreadId, told) === "completed"
  );
}

function childTurnReport(
  parentThreadId: string,
  item: ChildThreadTurnNotificationBatchItem,
): ChildTurnReport {
  return {
    childThreadId: item.childThread.id,
    parentThreadId,
    // New edits are news, even in the same words.
    reply: item.edits ? `${item.terminalOutput ?? ""}\n${item.edits}` : item.terminalOutput,
    turnId: item.turnId,
    turnStatus: item.turnStatus,
    // A "continued" line is no failure of its own (#2255).
    failure: item.continued ? null : item.failureReason,
    local: item.local === true,
    waiting:
      item.activeWorkflowCount + (item.activeBackgroundCommandCount ?? 0) > 0,
  };
}

function queueChildThreadTurnNotificationBatchItem(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: QueueChildThreadTurnNotificationArgs,
): void {
  dropHeldChildThreadReport(args.childThread.id); // This turn is newer.
  const item: ChildThreadTurnNotificationBatchItem = {
    ...getChildThreadRunningTaskCounts(deps, args),
    childThread: args.childThread,
    failureReason: getChildThreadFailureReason(deps, args),
    ...(args.cloud ? {} : { local: true as const }),
    ...(args.edits === undefined ? {} : { edits: args.edits }),
    ...(args.mediaRecovery === undefined
      ? {}
      : { mediaRecoveryTurnRequestId: args.mediaRecovery.turnRequestId }),
    ...(args.turnId === undefined ? {} : { turnId: args.turnId }),
    terminalOutput: getChildThreadCompletionOutput(deps, args),
    turnStatus: args.turnStatus,
  };
  const report = childTurnReport(args.parentThreadId, item);
  if (isRepeatedChildReport(deps.db, report)) return;
  // Core holds a Cloud child's own turns itself (#217).
  if (
    report.waiting &&
    item.turnStatus === "completed" &&
    getThread(deps.db, args.childThread.id)?.executionTarget !== "cloud" &&
    !answersParent(deps.db, report)
  ) {
    heldChildThreadTurnItems.set(args.childThread.id, {
      item,
      parentThreadId: args.parentThreadId,
    });
    return;
  }
  addChildThreadTurnNotificationBatchItem(deps, args.parentThreadId, item);
}

/**
 * Whether the parent messaged the child since its last report, or else since
 * its first turn started (so not its spawn prompt): a turn that may answer it
 * reports even with work still running (#862).
 */
function answersParent(db: DbConnection, report: ChildTurnReport): boolean {
  const last = lastChildReports.get(report.childThreadId);
  const firstTurn = db
    .select({ sequence: events.sequence })
    .from(events)
    .where(
      and(
        eq(events.threadId, report.childThreadId),
        eq(events.type, "turn/started"),
      ),
    )
    .orderBy(events.sequence)
    .limit(1);
  return hasParentMessageSince(
    db,
    report,
    last?.parentThreadId === report.parentThreadId ? last.since : firstTurn,
  );
}

/**
 * Sends a child's held report once its background work all ended and no new
 * turn started meanwhile; a turn that did reports instead (#862, F#6639).
 */
export function releaseHeldChildThreadReport(
  deps: LoggedPendingInteractionWorkSessionDeps,
  childThreadId: string,
): void {
  const held = heldChildThreadTurnItems.get(childThreadId);
  if (!held) return;
  clearTimeout(held.timer);
  held.timer = setTimeout(() => {
    try {
      if (heldChildThreadTurnItems.get(childThreadId) !== held) return;
      const child = getThread(deps.db, childThreadId);
      if (
        !child ||
        child.archivedAt !== null ||
        child.deletedAt !== null ||
        child.parentThreadId !== held.parentThreadId ||
        !isParentNotifiableChildThread(child)
      ) {
        discardHeldChildThreadReport(deps, childThreadId);
        return;
      }
      if (child.status !== "idle") return;
      const counts = getChildThreadRunningTaskCounts(deps, held.item);
      if (counts.activeWorkflowCount + counts.activeBackgroundCommandCount > 0)
        return;
      heldChildThreadTurnItems.delete(childThreadId);
      const { parentThreadId } = held;
      const item = { ...held.item, ...counts };
      if (
        isQuietChildThread(deps, { ...item, parentThreadId }) ||
        isRepeatedChildReport(deps.db, childTurnReport(parentThreadId, item))
      )
        return;
      addChildThreadTurnNotificationBatchItem(deps, parentThreadId, item);
    } catch (error) {
      deps.logger.error(
        { childThreadId, err: error },
        "Failed to release a held child turn notification",
      );
    }
  }, HELD_CHILD_THREAD_REPORT_RELEASE_MS).unref();
}

export function discardHeldChildThreadReport(
  deps: LoggedPendingInteractionWorkSessionDeps,
  childThreadId: string,
): void {
  const held = heldChildThreadTurnItems.get(childThreadId);
  if (!held) return;
  dropHeldChildThreadReport(childThreadId);
  requestQueuedMessageDispatch(deps, {
    kind: "thread-ready",
    threadId: held.parentThreadId,
  });
}

function dropHeldChildThreadReport(childThreadId: string): void {
  clearTimeout(heldChildThreadTurnItems.get(childThreadId)?.timer);
  heldChildThreadTurnItems.delete(childThreadId);
}

/** Adds a child's newest report to its parent's batch, replacing its older one. */
function addChildThreadTurnNotificationBatchItem(
  deps: LoggedPendingInteractionWorkSessionDeps,
  parentThreadId: string,
  item: ChildThreadTurnNotificationBatchItem,
  sequence = getLatestThreadSequence(deps.db, {
    threadId: item.childThread.id,
  }),
): void {
  const childThreadId = item.childThread.id;
  toldChildThreadFailures.delete(childThreadId);
  latestChildThreadTurnItems.set(childThreadId, item);
  const existingBatch = childThreadTurnNotificationBatches.get(parentThreadId);
  if (existingBatch) {
    existingBatch.childReport.sequences[childThreadId] = sequence;
    const existingIndex = existingBatch.items.findIndex(
      (entry) => entry.childThread.id === childThreadId,
    );
    if (existingIndex === -1) {
      existingBatch.items.push(item);
    } else {
      const previous = existingBatch.items[existingIndex]!;
      if (
        previous.turnStatus === "completed" &&
        item.turnStatus === "completed" &&
        previous.turnId && item.turnId &&
        previous.turnId !== item.turnId &&
        !retriedChildThreadTurnItems.has(previous)
      ) {
        const earlier = previous.batchedOutput ?? previous.terminalOutput?.trim();
        if (earlier && words(previous.terminalOutput) !== words(item.terminalOutput)) {
          // Split the excerpt evenly, letting either reply use space the other doesn't need.
          const separator = "\n\nNext turn:\n\n";
          const available = CHILD_THREAD_TERMINAL_OUTPUT_EXCERPT_CHAR_LIMIT - separator.length;
          const next = formatChildThreadCompletionOutputExcerpt(item.terminalOutput);
          const earlierLimit = Math.max(Math.floor(available / 2), available - next.length);
          item.batchedOutput = truncateChildThreadOutput(earlier, earlierLimit) + separator + next;
        } else if (previous.batchedOutput) {
          item.batchedOutput = previous.batchedOutput;
        }
      }
      existingBatch.items[existingIndex] = item;
    }
    clearTimeout(existingBatch.timer);
    existingBatch.timer = scheduleChildThreadTurnNotificationBatchFlush(
      deps,
      parentThreadId,
    );
    return;
  }

  childThreadTurnNotificationBatches.set(parentThreadId, {
    childReport: {
      at: Date.now(),
      sequences: { [childThreadId]: sequence },
    },
    items: [item],
    timer: scheduleChildThreadTurnNotificationBatchFlush(deps, parentThreadId),
  });
}

function isQuietChildThread(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: QueueChildThreadTurnNotificationArgs,
): boolean {
  return (
    getThread(deps.db, args.childThread.id)?.visibility === "hidden" &&
    getThread(deps.db, args.parentThreadId)?.visibility === "visible"
  );
}

export async function queueChildThreadTurnNotificationBestEffort(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: QueueChildThreadTurnNotificationArgs,
): Promise<void> {
  try {
    if (isQuietChildThread(deps, args) || isReplayedChildThreadTurnEnd(args)) return;
    if (args.mediaRecovery) {
      // Claim the turn before waiting so a replay cannot report it and Hard Queue stays held.
      const finish = trackParentChildReportDelivery(args.parentThreadId);
      let recovered = false;
      try {
        recovered = await args.mediaRecovery.result;
      } finally {
        finish();
      }
      const child = recovered ? null : getThread(deps.db, args.childThread.id);
      if (
        recovered ||
        child?.status !== "error" ||
        child.archivedAt !== null ||
        child.deletedAt !== null ||
        child.parentThreadId !== args.parentThreadId ||
        isQuietChildThread(deps, args) ||
        loadFailedTurn(deps.db, child.id)?.request.requestId !== args.mediaRecovery.turnRequestId
      ) {
        if (!hasPendingChildThreadNotifications(args.parentThreadId)) {
          requestQueuedMessageDispatch(deps, {
            kind: "thread-ready",
            threadId: args.parentThreadId,
          });
        }
        return;
      }
    }
    queueChildThreadTurnNotificationBatchItem(deps, args);
    if (args.mediaRecovery && !hasPendingChildThreadNotifications(args.parentThreadId)) {
      requestQueuedMessageDispatch(deps, {
        kind: "thread-ready",
        threadId: args.parentThreadId,
      });
    }
  } catch (error) {
    deps.logger.error(
      {
        childThreadId: args.childThread.id,
        parentThreadId: args.parentThreadId,
        turnStatus: args.turnStatus,
        err: error,
      },
      childThreadTurnNotificationLogMessage(args.turnStatus),
    );
  }
}

/**
 * True once a child's interaction was answered or interrupted, so its
 * needs-attention notice would wake the parent for nothing (#2452). A row
 * that is gone, or still pending or resolving, keeps the notice.
 */
export function isChildInteractionSettled(
  db: DbConnection,
  interactionId: string | undefined,
): boolean {
  if (interactionId === undefined) return false;
  const status = getPendingInteraction(db, interactionId)?.status;
  return status === "resolved" || status === "interrupted";
}

export async function queueChildThreadNeedsAttentionNotificationBestEffort(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: QueueChildThreadNeedsAttentionNotificationArgs,
): Promise<void> {
  if (isChildInteractionSettled(deps.db, args.interactionId)) return;
  try {
    await queueParentSystemMessage(deps, {
      input: buildChildThreadNeedsAttentionInput({
        blockerSummary: args.blockerSummary,
        childThread: args.childThread,
      }),
      interactionId: args.interactionId,
      parentThreadId: args.parentThreadId,
      systemMessageKind: systemMessageKindForTemplate(
        "systemMessageChildThreadNeedsAttention",
      ),
      systemMessageSubject: childThreadSubject(args.childThread),
    });
  } catch (error) {
    deps.logger.error(
      {
        childThreadId: args.childThread.id,
        parentThreadId: args.parentThreadId,
        err: error,
      },
      "Failed to queue parent needs-attention notification",
    );
  }
}

/** A queued child report this old says when it is from (#1208). */
const CHILD_THREAD_LATE_NOTICE_MS = 15 * 60_000;
/** The lines {@link withChildReportAge} adds, replaced on each delivery. */
const CHILD_THREAD_NOTICE_AGE_LINE =
  /(?:\n\n(?:From [^\n]* \(\d+ (?:min|h) ago\)|(?:This child has|Children with) newer output: room-cli thread output |\S+ has since continued on another account, so (?:this|its) failure )[^\n]*)+$/u;
/** The line {@link formatChildThreadQueuedRetry} writes, rechecked on delivery. */
const CHILD_THREAD_QUEUED_RETRY_LINE =
  /\n\nCloudroom will retry (this turn|\S+) automatically [^\n]* room-cli provider-retry cancel (\S+)$/gmu;

function formatChildNoticeTime(at: number): string {
  const date = new Date(at);
  return `${date.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
}

function formatChildNoticeAge(at: number, ageMs: number): string {
  const minutes = Math.max(1, Math.floor(ageMs / 60_000));
  const ago =
    minutes < 60 ? `${minutes} min ago` : `${Math.floor(minutes / 60)} h ago`;
  return `${formatChildNoticeTime(at)} (${ago})`;
}

/**
 * A child report the queue held says when its turns ended once it is late,
 * and which children have written output since, so the parent can't take an
 * old result for the latest (#1208). The line is rebuilt on every delivery,
 * because a notice re-queued behind a starting turn keeps the text it got.
 * A retry promise whose retry was cancelled, failed, or archived meanwhile
 * goes back to the generic line, so the parent doesn't wait forever (#1365).
 * A failure whose child continued on another account says so, unless `advise`
 * is false (#2255).
 */
export function withChildReportAge(
  db: DbConnection,
  input: PromptInput[],
  report: ChildReport | undefined,
  advise = true,
): {
  input: PromptInput[];
  continued: [string, number][];
  retrying: [string, number][];
  failed: [string, number][];
} {
  const last = input.at(-1);
  if (report === undefined || last?.type !== "text")
    return { input, continued: [], retrying: [], failed: [] };
  const children = Object.entries(report.sequences);
  const newer = children.flatMap(([threadId, sequence]) =>
    (getLatestThreadOutputEventRow(db, { threadId })?.sequence ?? 0) > sequence
      ? [`room-cli thread output ${threadId}`]
      : [],
  );
  const ageMs = Date.now() - report.at;
  const newerOutput =
    newer.length === 0
      ? ""
      : `${children.length === 1 ? "this child has" : "children with"} newer output: ${newer.join(", ")}`;
  const line =
    ageMs >= CHILD_THREAD_LATE_NOTICE_MS
      ? `From ${formatChildNoticeAge(report.at, ageMs)}${newerOutput ? `; ${newerOutput}` : "."}`
      : `${newerOutput.charAt(0).toUpperCase()}${newerOutput.slice(1)}`;
  const failed = children.filter(([threadId]) =>
    last.text.includes(`@thread:${threadId} failed`),
  );
  const running = readRunningChildThreads(
    db,
    advise ? failed.map(([threadId]) => threadId) : [],
  );
  const continued = failed.filter(([threadId, sequence]) =>
    hasContinuedOnAnotherAccount(running, threadId, sequence),
  );
  const retrying = failed.filter(
    ([threadId]) =>
      running.has(threadId) && !continued.some(([id]) => id === threadId),
  );
  const body = last.text
    .replace(CHILD_THREAD_NOTICE_AGE_LINE, "")
    .replace(CHILD_THREAD_QUEUED_RETRY_LINE, (retryLine, subject, threadId) =>
      findRunnableQueuedRetry(db, threadId)
        ? retryLine
        : subject === "this turn" &&
            !continued.some(([id]) => id === threadId) &&
            !retrying.some(([id]) => id === threadId)
          ? `\n\n${CHILD_THREAD_INSPECTION_GUIDANCE}`
          : "",
    );
  const lines = [
    ...continued.map(([threadId]) =>
      children.length === 1
        ? `It ${formatChildThreadContinued("this")}`
        : `${threadId} ${formatChildThreadContinued("its")}`,
    ),
    ...retrying.map(([threadId]) =>
      children.length === 1
        ? `It ${formatChildThreadRunningAgain("this")}`
        : `${threadId} ${formatChildThreadRunningAgain("its")}`,
    ),
  ];
  const text = [body, ...lines, ...(line ? [line] : [])].join("\n\n");
  return {
    input: [...input.slice(0, -1), { ...last, text }],
    continued,
    retrying,
    failed,
  };
}

/**
 * Delivers a queued parent notice with the lines {@link withChildReportAge}
 * adds. Its failed children are checked again right before the parent's
 * request is written, since preparation can be slow: if one continued on
 * another account, or stopped, since the notice was built, it is built again.
 * One that would queue again goes without any "has since continued" line, so
 * that line is only ever written with its check. Each attempt reads the parent
 * afresh, and a third refusal leaves the row queued for its next delivery
 * (#2255).
 */
export async function deliverQueuedParentNotice(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: Parameters<typeof deliverParentSystemMessage>[1],
): Promise<boolean> {
  // A switch meanwhile leaves its "continued" line to this delivery.
  const keys = Object.entries(args.childReport?.sequences ?? {}).map(
    ([id, sequence]) => `${id}:${sequence}`,
  );
  keys.forEach((key) => deliveringChildReports.add(key));
  const finishDelivery = trackParentChildReportDelivery(args.parentThread.id);
  try {
    let advise = true;
    let { parentThread } = args;
    for (let attempt = 1; ; attempt += 1) {
      const { input, continued, retrying, failed } = withChildReportAge(
        deps.db,
        args.input,
        args.childReport,
        advise,
      );
      let changed = false;
      // One read for the whole notice, right before it is written.
      const check = () => {
        const running = readRunningChildThreads(
          deps.db,
          failed.map(([id]) => id),
        );
        changed = failed.some(([id, sequence]) => {
          const isContinued = hasContinuedOnAnotherAccount(
            running,
            id,
            sequence,
          );
          const isRetrying = running.has(id) && !isContinued;
          return (
            continued.some(([continuedId]) => continuedId === id) !==
              isContinued ||
            retrying.some(([retryingId]) => retryingId === id) !== isRetrying
          );
        });
        return !changed;
      };
      try {
        const delivered = await deliverParentSystemMessage(deps, {
          ...args,
          input,
          parentThread,
          ...(continued.length > 0 || retrying.length > 0
            ? { stillCurrent: check }
            : { stillAccurate: check }),
        });
        // Their "continued" lines went with it, so their own notices don't.
        for (const [id, sequence] of delivered ? continued : [])
          if (
            latestChildThreadTurnItems.get(id)?.continued?.failureSequence ===
            sequence
          )
            latestChildThreadTurnItems.delete(id);
        return delivered;
      } catch (error) {
        if (!(error instanceof UnsentParentSystemMessageError)) throw error;
        if (attempt === 3) return false; // Not sent: the row stays queued.
        advise = changed;
        parentThread = getThread(deps.db, parentThread.id) ?? parentThread;
      }
    }
  } finally {
    finishDelivery();
    keys.forEach((key) => deliveringChildReports.delete(key));
  }
}

const CHILD_THREAD_LOST_WORK_GUIDANCE =
  "Nothing was rerun, and lost work never reports back. Check the thread before running anything again.";

/**
 * A child waiting on background work never hears that a Cloudroom restart
 * ended it, so its parent is told once (#1026). Skips a stopped child.
 */
export async function queueChildThreadLostBackgroundWorkNotifications(
  deps: LoggedPendingInteractionWorkSessionDeps,
  lost: ReadonlyMap<string, readonly { itemId: string; description: string }[]>,
): Promise<void> {
  const byParent = new Map<
    string,
    { child: ChildThreadNotificationSource; names: string[] }[]
  >();
  for (const [threadId, tasks] of lost) {
    if (tasks.length === 0) continue;
    const child = getThread(deps.db, threadId);
    if (
      (child?.status !== "idle" && child?.status !== "error") ||
      child.archivedAt !== null ||
      child.deletedAt !== null ||
      !isParentNotifiableChildThread(child) ||
      (child.visibility === "hidden" &&
        getThread(deps.db, child.parentThreadId)?.visibility === "visible") ||
      isThreadQueueAutoSendPaused(deps.db, threadId)
    ) {
      continue;
    }
    const names = tasks.map(
      ({ description: d }) => `"${d.length > 80 ? `${d.slice(0, 79)}…` : d}"`,
    );
    const siblings = byParent.get(child.parentThreadId) ?? [];
    byParent.set(child.parentThreadId, [...siblings, { child, names }]);
  }
  for (const [parentThreadId, children] of byParent) {
    await queueChildThreadListNotice(
      deps,
      parentThreadId,
      children.map(({ child, names }) => ({
        child,
        text: ` lost its background work when Cloudroom restarted: ${names.join(", ")}.`,
      })),
      CHILD_THREAD_LOST_WORK_GUIDANCE,
    );
  }
}

/** One notice to a parent about some of its children: a line per child, then one guidance line. */
export async function queueChildThreadListNotice(
  deps: LoggedPendingInteractionWorkSessionDeps,
  parentThreadId: string,
  lines: readonly { child: ChildThreadNotificationSource; text: string }[],
  guidance: string,
  delivered?: () => void,
): Promise<void> {
  const segments = lines.flatMap(
    ({ child, text }, index): ParentSystemInputSegment[] => [
      ...(lines.length > 1
        ? [{ kind: "text" as const, text: index === 0 ? "- " : "\n- " }]
        : []),
      {
        kind: "mention",
        mention: buildParentSystemThreadMention({ thread: child }),
      },
      { kind: "text", text },
    ],
  );
  const single = lines.length === 1 ? lines[0]!.child : null;
  await queueParentSystemMessage(deps, {
    input: buildParentSystemInputFromTemplateSlot({
      renderedText: renderTemplate("systemMessageChildThreadOutcomeBatch", {
        updates: CHILD_THREAD_OUTCOME_BATCH_UPDATES_SLOT,
      }),
      slot: CHILD_THREAD_OUTCOME_BATCH_UPDATES_SLOT,
      segments: [...segments, { kind: "text", text: `\n\n${guidance}` }],
    }),
    parentThreadId,
    systemMessageKind: single
      ? systemMessageKindForTemplate("systemMessageChildThreadNeedsAttention")
      : "child-outcome-batch",
    systemMessageSubject: single
      ? childThreadSubject(single)
      : { kind: "thread-batch", count: lines.length },
    delivered,
  }).catch(() => undefined);
}

type ChildThreadStuck = "silent" | "not-started";
/** Stuck children of one parent within this window share one notice, so a burst of 30 starts sends one. */
const CHILD_THREAD_STUCK_BATCH_MS = 30_000;
const CHILD_THREAD_STUCK_GUIDANCE: Record<ChildThreadStuck, string> = {
  silent:
    "Cloudroom has not stopped it, so it may still finish. Check it with `room-cli thread show ID`. If it is stuck, stop it with `room-cli thread stop ID` and retry with another agent.",
  "not-started":
    "Cloudroom keeps trying, and it starts by itself once that clears, so don't spawn a duplicate. If the work can't wait, tell the user.",
};
/** `queued`: runs once the host accepted the parent's notice or it is durably queued, for a child it names (#3574). */
type ChildThreadStuckLine = { text: string; queued?: () => void };
const childThreadStuckBatches = new Map<string, Map<string, ChildThreadStuckLine>>();

/**
 * A child that sent nothing for 10 minutes, or hasn't started after 10
 * minutes, tells its parent once, with the reason when there is one. Nothing
 * is stopped. Children of one parent share a notice, and one that moved on
 * meanwhile is left out (ADR 20261128-121637).
 */
export function queueChildThreadStuckNotice(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: { childThreadId: string; kind: ChildThreadStuck; reason?: string; queued?: () => void },
  batchMs = CHILD_THREAD_STUCK_BATCH_MS,
): void {
  const child = getThread(deps.db, args.childThreadId);
  if (
    !child ||
    child.archivedAt !== null ||
    child.deletedAt !== null ||
    !isParentNotifiableChildThread(child) ||
    (child.visibility === "hidden" &&
      getThread(deps.db, child.parentThreadId)?.visibility === "visible")
  ) {
    return;
  }
  const key = `${child.parentThreadId}:${args.kind}`;
  const batch = childThreadStuckBatches.get(key) ?? new Map<string, ChildThreadStuckLine>();
  if (!childThreadStuckBatches.has(key)) {
    childThreadStuckBatches.set(key, batch);
    const parentThreadId = child.parentThreadId;
    setTimeout(() => {
      childThreadStuckBatches.delete(key);
      queueChildThreadStuckBatch(deps, parentThreadId, args.kind, batch).catch(
        (error: unknown) =>
          deps.logger.error(
            { err: error, parentThreadId },
            "Failed to queue parent stuck-child notification",
          ),
      );
    }, batchMs).unref();
  }
  const reason = args.reason?.trim().replace(/\.$/u, "");
  batch.set(child.id, {
    text:
      args.kind === "silent"
        ? " has sent nothing for 10 minutes and may be stuck."
        : ` has not started after 10 minutes${reason ? `: ${reason.length > 300 ? `${reason.slice(0, 299)}…` : reason}` : ""}.`,
    queued: args.queued,
  });
}

async function queueChildThreadStuckBatch(
  deps: LoggedPendingInteractionWorkSessionDeps,
  parentThreadId: string,
  kind: ChildThreadStuck,
  batch: ReadonlyMap<string, ChildThreadStuckLine>,
): Promise<void> {
  const lines = [...batch].flatMap(([id, { text, queued }]) => {
    const child = getThread(deps.db, id);
    // Archived, removed, or moved to another parent during the wait: not this parent's to hear of.
    if (
      !child ||
      child.archivedAt !== null ||
      child.deletedAt !== null ||
      child.parentThreadId !== parentThreadId
    ) {
      return [];
    }
    // Still stuck: a silent child's turn still runs, an unstarted one still waits to start.
    const stuck =
      kind === "silent"
        ? child.status === "active"
        : child.status === "pending" || child.status === "starting";
    return stuck ? [{ child, text, queued }] : [];
  });
  if (lines.length === 0) return;
  await queueChildThreadListNotice(
    deps,
    parentThreadId,
    lines,
    CHILD_THREAD_STUCK_GUIDANCE[kind],
    () => {
      // One child's failed save never skips the others' (#3574).
      for (const line of lines) {
        try {
          line.queued?.();
        } catch (error) {
          deps.logger.warn(
            { err: error, parentThreadId, childThreadId: line.child.id },
            "Stuck-child notice callback failed",
          );
        }
      }
    },
  );
}
