import { z } from "zod";
import {
  systemMessageKindSchema,
  systemMessageSubjectSchema,
} from "./event-data.js";
import type { ThreadEvent } from "./events.js";
import { gitCheckoutRefSchema } from "./git-state.js";
import { pluginIdSchema } from "./plugins.js";
import {
  permissionModeSchema,
  promptInputSchema,
  reasoningLevelSchema,
  serviceTierSchema,
} from "./prompts.js";
import {
  CLIENT_TURN_REQUEST_ID_ALPHABET,
  clientTurnRequestIdSchema,
} from "./request-ids.js";
import { count, flag, nonEmpty, num, positive, text } from "./shapes.js";
import {
  threadOriginKindSchema,
  threadStatusSchema,
  type ThreadStatus,
  threadStatusValues,
  threadVisibilitySchema,
} from "./thread-basics.js";
import { environmentWorkspaceDisplayKindSchema } from "./workspaces.js";

const timestamp = z.string().datetime();
const url = z.string().url();

export const GENERATED_ID_ALPHABET = CLIENT_TURN_REQUEST_ID_ALPHABET;
export const GENERATED_ID_SUFFIX_LENGTH = 10;
export const RAW_THREAD_ID_PATTERN_SOURCE = `thr_[${GENERATED_ID_ALPHABET}]{${GENERATED_ID_SUFFIX_LENGTH}}`;
const THREAD_ID = new RegExp(`^${RAW_THREAD_ID_PATTERN_SOURCE}$`, "u");
/** Runs on every piece of inline code in a chat, so it tests the pattern alone. */
export const isRawThreadId = (value: string): value is string =>
  THREAD_ID.test(value);
export const rawThreadIdSchema = z.string().regex(THREAD_ID);

export const threadRuntimeStateSchema = z.object({
  displayStatus: z.enum([
    ...threadStatusValues,
    "provisioning",
    "host-reconnecting",
    "waiting-for-host",
  ]),
  hostReconnectGraceExpiresAt: num.nullable(),
});
export type ThreadRuntimeState = z.infer<typeof threadRuntimeStateSchema>;
export type ThreadRuntimeDisplayStatus = ThreadRuntimeState["displayStatus"];

export const threadActivityStateSchema = z.object({
  activeWorkflowCount: count,
  activeBackgroundAgentCount: count,
  activeBackgroundCommandCount: count,
  activePlanModeCount: count,
  activeGoalCount: count,
});
export type ThreadActivityState = z.infer<typeof threadActivityStateSchema>;

const changeStats = z.object({
  insertions: num,
  deletions: num,
  lineStatsComplete: flag,
  files: z.array(
    z.object({
      path: text,
      status: z.enum(["M", "A", "D", "R", "C", "U", "??", "?"]),
      insertions: num.nullable(),
      deletions: num.nullable(),
    }),
  ),
});
export type WorkspaceChangeStats = z.infer<typeof changeStats>;
export type WorkspaceFileStatus = WorkspaceChangeStats["files"][number];
export type WorkspaceFileStatusKind = WorkspaceFileStatus["status"];

export const workspaceStatusSchema = z.object({
  workingTree: changeStats.extend({
    hasUncommittedChanges: flag,
    state: z.enum([
      "clean",
      "untracked",
      "dirty_uncommitted",
      "committed_unmerged",
      "dirty_and_committed_unmerged",
    ]),
  }),
  checkout: gitCheckoutRefSchema,
  branch: z.object({ currentBranch: text.nullable(), defaultBranch: text }),
  mergeBase: changeStats
    .extend({
      mergeBaseBranch: text,
      baseRef: text.nullable(),
      aheadCount: num,
      behindCount: num,
      hasCommittedUnmergedChanges: flag,
      commits: z.array(
        z.object({
          sha: text,
          shortSha: text,
          subject: text,
          authorName: text,
          authoredAt: num,
        }),
      ),
    })
    .nullable(),
});
export type WorkspaceStatus = z.infer<typeof workspaceStatusSchema>;
export type WorkspaceWorkingTree = WorkspaceStatus["workingTree"];
export type WorkspaceMergeBase = NonNullable<WorkspaceStatus["mergeBase"]>;
export type WorkspaceCommitSummary = WorkspaceMergeBase["commits"][number];

export const gitHostPullRequestSchema = z.strictObject({
  number: positive,
  title: text,
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  url,
  isDraft: flag,
  baseRefName: text,
  headRefName: text,
  updatedAt: timestamp,
  checks: z.array(
    z.strictObject({
      name: nonEmpty,
      status: z.enum(["queued", "in_progress", "completed", "unknown"]),
      conclusion: z
        .enum([
          "success",
          "failure",
          "cancelled",
          "skipped",
          "neutral",
          "timed_out",
          "action_required",
          "startup_failure",
          "stale",
          "unknown",
        ])
        .nullable(),
      url: url.nullable(),
      startedAt: timestamp.nullable(),
    }),
  ),
  reviewDecision: z
    .enum(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"])
    .nullable(),
  reviewRequestCount: count,
  mergeStateStatus: z
    .enum([
      "BEHIND",
      "BLOCKED",
      "CLEAN",
      "DIRTY",
      "DRAFT",
      "HAS_HOOKS",
      "UNKNOWN",
      "UNSTABLE",
    ])
    .nullable(),
  mergeable: z.enum(["CONFLICTING", "MERGEABLE", "UNKNOWN"]).nullable(),
});
export type GitHostPullRequest = z.infer<typeof gitHostPullRequestSchema>;
export type GitHostPullRequestCheck = GitHostPullRequest["checks"][number];
export type GitHostPullRequestCheckStatus = GitHostPullRequestCheck["status"];
export type GitHostPullRequestCheckConclusion = NonNullable<
  GitHostPullRequestCheck["conclusion"]
>;
export type GitHostPullRequestReviewDecision = NonNullable<
  GitHostPullRequest["reviewDecision"]
>;
export type GitHostPullRequestMergeStateStatus = NonNullable<
  GitHostPullRequest["mergeStateStatus"]
>;
export type GitHostPullRequestMergeable = NonNullable<
  GitHostPullRequest["mergeable"]
>;

export type ThreadPullRequest = {
  number: number;
  title: string;
  state: "draft" | "open" | "merged" | "closed";
  url: string;
  baseRefName: string;
  headRefName: string;
  updatedAt: string;
  checks: {
    state: "passing" | "failing" | "pending" | "no_checks" | "unknown";
    totalCount: number;
    passedCount: number;
    failedCount: number;
    pendingCount: number;
  };
  review: {
    state:
      | "approved"
      | "changes_requested"
      | "review_required"
      | "review_requested"
      | "none";
    reviewRequestCount: number;
  };
  mergeability: Pick<GitHostPullRequest, "mergeStateStatus" | "mergeable"> & {
    state: "mergeable" | "conflicts" | "blocked" | "draft" | "unknown";
  };
  attention:
    | "checks_failed"
    | "checks_pending"
    | "changes_requested"
    | "review_requested"
    | "conflicts"
    | "blocked"
    | "draft"
    | "ready_to_merge"
    | "merged"
    | "closed"
    | "none";
};
export type PullRequestState = ThreadPullRequest["state"];
export type ThreadPullRequestChecks = ThreadPullRequest["checks"];
export type ThreadPullRequestChecksState = ThreadPullRequestChecks["state"];
export type ThreadPullRequestReview = ThreadPullRequest["review"];
export type ThreadPullRequestReviewState = ThreadPullRequestReview["state"];
export type ThreadPullRequestMergeability = ThreadPullRequest["mergeability"];
export type ThreadPullRequestMergeabilityState =
  ThreadPullRequestMergeability["state"];
export type ThreadPullRequestAttentionState = ThreadPullRequest["attention"];

export const QUEUED_MESSAGE_WAIT_REASON_MAX_LENGTH = 200;
export const queuedMessageWaitReasonSchema = nonEmpty.max(
  QUEUED_MESSAGE_WAIT_REASON_MAX_LENGTH,
);
export const QUEUED_MESSAGE_FAILURE_REASON_MAX_LENGTH = 200;
const queuedMessageFailureReasonSchema = nonEmpty.max(
  QUEUED_MESSAGE_FAILURE_REASON_MAX_LENGTH,
);

export const queuedMessageWaitingOnSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("time") }),
  z.object({ kind: z.literal("thread-busy") }),
  z.object({ kind: z.literal("stopping") }),
  z.object({ kind: z.literal("provisioning") }),
  z.object({
    kind: z.literal("host-offline"),
    hostName: queuedMessageWaitReasonSchema,
  }),
  z.object({ kind: z.literal("interaction") }),
  z.object({
    kind: z.literal("plugin"),
    pluginId: pluginIdSchema,
    reason: queuedMessageWaitReasonSchema,
  }),
]);
export type QueuedMessageWaitingOn = z.infer<
  typeof queuedMessageWaitingOnSchema
>;
export type QueuedMessageWaitingOnKind = QueuedMessageWaitingOn["kind"];

export const QUEUED_MESSAGE_PLUGIN_WAIT_HOLDER_PREFIX = "plugin:";
/** Which plugin holds a message back, like "plugin:my-limiter". */
export const queuedMessageWaitHolderSchema = z.templateLiteral([
  QUEUED_MESSAGE_PLUGIN_WAIT_HOLDER_PREFIX,
  pluginIdSchema,
]);
export type QueuedMessageWaitHolder = z.infer<
  typeof queuedMessageWaitHolderSchema
>;

const queuedMessagePayloadSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("inline"),
    /** Typed by a person in the message box: never rate-limited as a repeat. */
    fromComposer: z.literal(true).optional(),
  }),
  z.object({
    kind: z.literal("retry"),
    retryOfTurnRequestId: clientTurnRequestIdSchema,
    attempt: z.number().int().min(2),
    reason: queuedMessageWaitReasonSchema,
  }),
]);
export type QueuedMessagePayload = z.infer<typeof queuedMessagePayloadSchema>;
export type QueuedMessagePayloadKind = QueuedMessagePayload["kind"];

export const queuedMessageSystemNoticeSchema = z.object({
  kind: systemMessageKindSchema,
  subject: systemMessageSubjectSchema.nullable(),
  /**
   * When a child report's turns ended, and each child's latest event sequence
   * then. A late report can say its age and who wrote more since (#1208).
   */
  childReport: z.object({ at: num, sequences: z.record(text, num) }).optional(),
  /** The child's interaction that needs attention (#2452). */
  interactionId: text.optional(),
  /**
   * The child's own message on the parent that this report repeats. The report
   * is dropped once the turn that took that message completed (#2671).
   */
  toldRequest: z.object({ id: text, sequence: num }).optional(),
});
export type QueuedMessageSystemNotice = z.infer<
  typeof queuedMessageSystemNoticeSchema
>;

export const threadQueuedMessageSchema = z.object({
  id: text,
  initiator: z.enum(["user", "agent", "system"]),
  senderThreadId: text.nullable(),
  senderThreadTitle: text.nullish(),
  threadId: text,
  content: z.array(promptInputSchema).min(1),
  model: nonEmpty,
  reasoningLevel: reasoningLevelSchema,
  permissionMode: permissionModeSchema,
  serviceTier: serviceTierSchema,
  hardQueue: flag.optional(),
  sendAt: count.nullable(),
  /** Null: just next in line behind the running turn. */
  waitingOn: queuedMessageWaitingOnSchema.nullable(),
  pausedByStop: flag.optional(),
  /** Cloud took it, and this app hasn't heard since whether it ran. The chat leaves it out until it has. */
  mayHaveRun: flag.optional(),
  /** Why the last try from the queue failed. A direct send tells its sender. */
  failureReason: queuedMessageFailureReasonSchema.nullable(),
  payload: queuedMessagePayloadSchema,
  /** False for a retry, and once sending has begun. */
  editable: flag,
  createdAt: num,
  updatedAt: num,
});
export type ThreadQueuedMessage = z.infer<typeof threadQueuedMessageSchema>;

/** A finished agent's report that isn't sent yet: it waits for the other agents. Its own chat shows it, not the queue. */
export const waitsForOtherAgents = (
  row: Pick<ThreadQueuedMessage, "initiator" | "waitingOn">,
): boolean => row.waitingOn?.kind === "time" && row.initiator === "system";

/** It waits out a message edit: a Stop holds it (#821), or it waits for the other agents. */
export const isHeldReport = (
  row: Pick<ThreadQueuedMessage, "initiator" | "pausedByStop" | "waitingOn">,
): boolean =>
  (row.pausedByStop === true && row.initiator !== "user") ||
  waitsForOtherAgents(row);

export const teleportLocalSteps = [
  "stopping",
  "downloading",
  "copying",
  "switching",
] as const;
export type TeleportLocalStep = (typeof teleportLocalSteps)[number];

export const threadSchema = z.object({
  id: text,
  executionTarget: z.enum(["local", "cloud"]).optional(),
  teleport: z
    .object({
      id: text,
      owner: text,
      phase: z.enum([
        "checking",
        "stopping",
        "uploading",
        "running",
        "complete",
        "cancelled",
        "error",
        "cancelling",
      ]),
      completed: num,
      total: num,
      error: text.optional(),
      cloudStarted: flag.optional(),
      sent: num.optional(),
      bytes: num.optional(),
      rate: num.optional(),
    })
    .optional(),
  teleportLocalStep: z.enum(teleportLocalSteps).optional(),
  projectCopy: z
    .object({
      /** `waiting`: the sandbox slept or dropped; the copy restarts after. */
      phase: z.enum(["cloning", "uploading", "waiting", "complete", "error"]),
      gitHost: z.enum(["github", "gitlab"]).optional(),
      completed: num,
      total: num,
      secondsLeft: num.optional(),
      error: text.optional(),
      /** Like Git-ignored hook scripts that didn't come along (#3273). */
      warning: text.optional(),
    })
    .optional(),
  projectId: text,
  environmentId: text.nullable(),
  providerId: text,
  title: text.nullable(),
  titleFallback: text.nullable(),
  purpose: z
    .object({
      text,
      /** What the whole thread is for: the start of `text`. */
      goal: text.optional(),
      percent: count.max(100),
      sourceSeq: count,
      updatedAt: num,
    })
    .nullish(),
  sectionId: text.nullable(),
  status: threadStatusSchema,
  parentThreadId: text.nullable(),
  sourceThreadId: text.nullable(),
  originKind: threadOriginKindSchema.nullable(),
  originPluginId: text.nullable(),
  visibility: threadVisibilitySchema,
  archivedAt: num.nullable(),
  pinnedAt: num.nullable(),
  deletedAt: num.nullable(),
  lastReadAt: num.nullable(),
  latestAttentionAt: num,
  createdAt: num,
  updatedAt: num,
  /**
   * The last agent, tool or message event, also during a turn. `updatedAt` is
   * for status changes. Set only by GET /threads and GET /threads/:id (#3294).
   */
  lastActivityAt: num.nullish(),
});
export type Thread = z.infer<typeof threadSchema>;
export type TeleportProgress = NonNullable<Thread["teleport"]>;
export type ProjectCopyProgress = NonNullable<Thread["projectCopy"]>;
export type ThreadPurpose = NonNullable<Thread["purpose"]>;

export const threadWithRuntimeSchema = threadSchema.extend({
  runtime: threadRuntimeStateSchema,
});
export type ThreadWithRuntime = z.infer<typeof threadWithRuntimeSchema>;

export const threadListEntrySchema = threadWithRuntimeSchema.extend({
  activity: threadActivityStateSchema,
  queuedWork: z.enum(["none", "waiting", "failed"]),
  pinSortKey: text.nullable(),
  hasPendingInteraction: flag,
  environmentHostId: text.nullable(),
  environmentName: text.nullable(),
  environmentBranchName: text.nullable(),
  environmentPath: text.nullable(),
  environmentProviderId: text.nullable(),
  environmentIsWorktree: flag.nullable(),
  environmentWorkspaceDisplayKind: environmentWorkspaceDisplayKindSchema,
  /** The thread that sent the latest turn's message, when one did. */
  lastSenderThreadId: text.nullish(),
  /**
   * Picked for the next turn, else the last turn's. Null before the first turn.
   * Like the two fields below, set only by GET /threads.
   */
  model: text.nullish(),
  reasoningLevel: text.nullish(),
  /** When this computer first saw the thread's Cloud sandbox asleep (#237). */
  asleepSince: text.optional(),
});
export type ThreadListEntry = z.infer<typeof threadListEntrySchema>;
export type ThreadQueuedWork = ThreadListEntry["queuedWork"];

export const threadSearchSourceKindSchema = z.enum([
  "title",
  "title_fallback",
  "user_message",
  "assistant_message",
  "system_message",
]);
export type ThreadSearchSourceKind = z.infer<
  typeof threadSearchSourceKindSchema
>;
export type ThreadDynamicContextFileStatus =
  | "present"
  | "missing"
  | "too_large"
  | "non_utf8";

export type ThreadLifecycleEventType =
  | "run.preparing"
  | "run.started"
  | "run.succeeded"
  | "run.failed"
  | "stop.requested"
  | "stop.settled";
export type ThreadLifecycleEvent = { type: ThreadLifecycleEventType };

/** What must hold for an event to count. */
export const THREAD_LIFECYCLE_EVENT_PREDICATES: Record<
  ThreadLifecycleEventType,
  { notArchived?: true; notDeleted?: true }
> = {
  "run.preparing": { notArchived: true, notDeleted: true },
  "run.started": { notArchived: true, notDeleted: true },
  "run.succeeded": {},
  "run.failed": { notDeleted: true },
  "stop.requested": {},
  "stop.settled": {},
};

/** The next status, by current status and event. */
export const THREAD_LIFECYCLE: Record<
  ThreadStatus,
  Partial<Record<ThreadLifecycleEventType, ThreadStatus>>
> = {
  pending: { "run.preparing": "starting" },
  idle: { "run.preparing": "starting", "run.started": "active" },
  starting: {
    "run.started": "active",
    "run.succeeded": "idle",
    "run.failed": "error",
    "stop.requested": "stopping",
  },
  active: {
    "run.succeeded": "idle",
    "run.failed": "error",
    "stop.requested": "stopping",
  },
  stopping: {
    "stop.settled": "idle",
    "run.succeeded": "idle",
    "run.failed": "error",
  },
  error: { "run.preparing": "starting", "run.started": "active" },
};

export interface ThreadLifecycleRowState {
  archivedAt: number | null;
  deletedAt: number | null;
  status: ThreadStatus;
}
export type ThreadLifecycleNoopReason = "illegal-transition" | "superseded";

export function evaluateThreadLifecycleEvent({
  event: { type },
  thread: { status, deletedAt, archivedAt },
}: {
  event: ThreadLifecycleEvent;
  thread: ThreadLifecycleRowState;
}): { to: ThreadStatus } | { noop: ThreadLifecycleNoopReason; detail: string } {
  const superseded = (detail: string) => ({
    noop: "superseded" as const,
    detail,
  });
  const { notArchived, notDeleted } = THREAD_LIFECYCLE_EVENT_PREDICATES[type];
  if (notDeleted && deletedAt !== null) return superseded("deletedAt set");
  if (notArchived && archivedAt !== null) return superseded("archivedAt set");

  const to = THREAD_LIFECYCLE[status][type];
  if (to) return { to };
  return {
    noop: "illegal-transition",
    detail: `no transition for ${type} from status ${status}`,
  };
}

export const toProviderExternalThreadName = (title: string): string =>
  `[cloudroom] ${title}`;

/** Threads from before the renames still have a `[room]` or `[bb]` tag. */
export const fromProviderExternalThreadName = (name: string): string =>
  name.replace(/^\[(cloudroom|room|bb)\] /u, "");

export const normalizeProviderThreadNameEvent = (
  event: ThreadEvent,
): ThreadEvent =>
  event.type === "thread/name/updated"
    ? { ...event, threadName: fromProviderExternalThreadName(event.threadName) }
    : event;

export const calculateExponentialBackoffDelay = (args: {
  attempt: number;
  baseDelayMs: number;
  maxDelayMs: number;
}): number =>
  Math.min(
    args.baseDelayMs * 2 ** (Math.max(args.attempt, 1) - 1),
    args.maxDelayMs,
  );
