import { Buffer } from "node:buffer";
import { and, desc, eq, gt, lt, sql } from "drizzle-orm";
import {
  appendDaemonEventsInTransaction,
  deriveStoredEventItemFields,
  getEnvironment,
  getLatestStoredThreadEventOfTypes,
  getLatestThreadSequence,
  getThread,
  hasQueuedThreadNoticeWaitingForTurnEnd,
  isHermesLostTurnErrorText,
  isLiveStreamEventType,
  listStoredEventRows,
  listStoredTurnCompletedKeys,
  listThreadEnvironmentAssignmentsOnHost,
  MissingStoredTurnStartedError,
  events as storedEvents,
} from "@cloudroom/db";
import type {
  AcceptedDaemonEvent,
  AppendDaemonEventInput,
  AppendDaemonEventsResult,
  LiveStreamEventInput,
} from "@cloudroom/db";
import {
  hostDaemonEventBatchRequestSchema,
  ungroupHostDaemonEvents,
  typedRoutes,
  type HostDaemonEventBatchResponse,
  type HostDaemonEventEnvelope,
  type HostDaemonInternalSchema,
  type HostDaemonRejectedEvent,
} from "@cloudroom/host-daemon-contract";
import {
  isStandaloneBuiltinCompactCommand,
  LOCAL_WORKFLOW_TASK_TYPE,
  requireThreadEventScopeTurnId,
  UNDELIVERED_MESSAGE_WARNING,
  type ProviderRateLimitState,
  type ThreadEventType,
  type ThreadEventTurnStatus,
} from "@cloudroom/domain";
import { emitPluginProviderRateLimits } from "../services/plugins/plugin-thread-events.js";
import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import type {
  AppDeps,
  LoggedPendingInteractionWorkSessionDeps,
} from "../types.js";
import {
  isActivePruneTriggerThreadEventType,
  maybePruneActiveThreadEventHistory,
} from "../services/system/event-pruning.js";
import {
  hasPendingChildThreadNotifications,
  hasReportedChildThreadTurnEnd,
  queueChildThreadStuckNotice,
  queueChildThreadTurnNotificationBestEffort,
  releaseHeldChildThreadReport,
  trackParentChildReportDelivery,
} from "../services/threads/child-thread-notifications.js";
import { getLastThreadOutput } from "../services/threads/thread-data.js";
import {
  clearTurnEndDeadline,
  countHostInterruptionsSinceLastRequest,
} from "../services/threads/thread-lifecycle.js";
import { isParentNotifiableChildThread } from "../services/threads/thread-parent.js";
import { hasPendingWorktreeAutoContinue } from "../services/threads/thread-worktree-move.js";
import { chosenStopSequence } from "../services/threads/turn-retry.js";
import {
  requestQueuedMessageDispatch,
  runQueuedMessageDispatch,
  type QueuedMessageDispatchWake,
} from "../services/threads/queued-message-dispatch.js";
import { deferAfterResponse } from "../services/lib/response-deferral.js";
import {
  isCommandTimeoutError,
  runtimeErrorLogFields,
} from "../services/lib/error-log-fields.js";
import { applyLoggedThreadLifecycleEvent } from "../services/threads/lifecycle-outcome.js";
import { settleDanglingBackgroundTasks } from "../services/threads/background-task-reconciliation.js";
import { loadFailedTurn } from "../services/threads/turn-failed.js";
import {
  ANTIGRAVITY_MEDIA_BUDGET_ERROR,
  claudeLostSession,
} from "../services/threads/thread-transcript.js";
import { isCloudThread } from "../services/cloudroom/commands.js";
import { clearAcceptedUnconfirmedQueuedRetry } from "../services/threads/queue-waits.js";
import { applyTurnCompletedEvent } from "./turn-completed-events.js";
import { settleCompactFollowUp } from "../services/threads/compact-follow-up.js";
import {
  forgetLostBackgroundTask,
  isLostBackgroundTask,
} from "./session-owner-side-effects.js";
import {
  getInactiveSessionLogFields,
  requireAuthenticatedDaemonSession,
} from "./session-state.js";
import { getAuthenticatedDaemon } from "./auth.js";
import { validateExtensionPayloads } from "./extension-payloads.js";
import { validatePresentationIcons } from "./presentation-icons.js";
import { isThreeLayerStorageEnabled } from "../services/threads/chat-storage.js";
import { materializeBufferedLiveDeltasInTransaction } from "../services/threads/thread-events.js";

interface ToStoredEventArgs {
  envelope: HostDaemonEventEnvelope;
  environmentId: string | null;
}

interface ResolvePostableEventBatchEntriesArgs {
  hostId: string;
  events: HostDaemonEventEnvelope[];
}

interface PostableEventBatchEntry {
  envelope: HostDaemonEventEnvelope;
  environmentId: string | null;
  eventIndex: number;
}

interface ResolvePostableEventBatchEntriesResult {
  entries: PostableEventBatchEntry[];
  rejectedEvents: HostDaemonEventBatchResponse["rejectedEvents"];
}

interface RejectedDaemonEventSummary {
  count: number;
  threadIds: string[];
}

interface ResolveEventsToApplyArgs {
  db: AppDeps["db"];
  events: HostDaemonEventEnvelope[];
  insertedEventIndexes: number[];
}

interface NotifyInsertedEventThreadsDeps {
  hub: AppDeps["hub"];
}

interface NotifyInsertedEventThreadsArgs {
  eventInputs: AppendDaemonEventInput[];
  insertedInputIndexes: number[];
}

/** The provider exited, or a turn it accepted will never start (#1364). */
const RUN_FAILING_SYSTEM_ERROR_CODES = new Set([
  "provider_process_exited",
  "provider_turn_start_failed",
]);

function preserveTerminalProvisioningStatus(
  deps: Pick<AppDeps, "db">,
  entry: PostableEventBatchEntry,
): PostableEventBatchEntry {
  const event = entry.envelope.event;
  if (event.type !== "system/thread-provisioning") {
    return entry;
  }
  const latest = deps.db
    .select({
      status: sql<unknown>`json_extract(${storedEvents.data}, '$.status')`,
    })
    .from(storedEvents)
    .where(
      and(
        eq(storedEvents.threadId, entry.envelope.threadId),
        eq(storedEvents.type, "system/thread-provisioning"),
        sql`json_extract(${storedEvents.data}, '$.provisioningId') = ${event.provisioningId}`,
      ),
    )
    .orderBy(desc(storedEvents.sequence))
    .limit(1)
    .get();
  const status = latest?.status;
  if (status !== "completed" && status !== "failed" && status !== "cancelled") {
    return entry;
  }
  return {
    ...entry,
    envelope: {
      ...entry.envelope,
      event: { ...event, status },
    },
  };
}

function parseStoredBackgroundTaskItemField(
  data: string,
  field: "status" | "taskType",
): string | undefined {
  const parsed: unknown = JSON.parse(data);
  if (parsed === null || typeof parsed !== "object" || !("item" in parsed)) {
    return undefined;
  }
  const item = parsed.item;
  if (item === null || typeof item !== "object") {
    return undefined;
  }
  const value: unknown = (item as Record<string, unknown>)[field];
  return typeof value === "string" ? value : undefined;
}

function eventInputChangesBackgroundActivity(
  input: AppendDaemonEventInput,
): boolean {
  if (input.itemKind !== "backgroundTask") {
    return false;
  }
  if (
    input.type === "item/started" ||
    input.type === "item/backgroundTask/completed"
  ) {
    return true;
  }
  if (input.type !== "item/backgroundTask/progress") {
    return false;
  }
  try {
    return (
      parseStoredBackgroundTaskItemField(input.data, "status") !== "pending"
    );
  } catch {
    return false;
  }
}

interface ShouldApplyEventEffectArgs {
  completedTurnKeyLookup: Set<string>;
  entry: HostDaemonEventEnvelope;
  index: number;
  insertedEventIndexLookup: Set<number>;
}

interface ListCompletedTurnKeysForStartedEventsArgs {
  batchEvents: HostDaemonEventEnvelope[];
  db: AppDeps["db"];
  insertedEventIndexLookup: ReadonlySet<number>;
}

interface TurnKeyArgs {
  threadId: string;
  turnId: string;
}

interface HasThreadCommandFailureSystemErrorForTurnDeps {
  db: AppDeps["db"];
}

interface HasThreadCommandFailureSystemErrorForTurnArgs {
  threadId: string;
  turnId: string;
}

interface ActivePruneCandidate {
  latestPrunableSequence: number;
  threadId: string;
}

interface ResolveActivePruneCandidatesArgs {
  acceptedEvents: AcceptedDaemonEvent[];
  events: HostDaemonEventEnvelope[];
  insertedEventIndexes: number[];
}

interface AddParentTurnNotificationFollowUpArgs {
  failedParentNotificationThreadIds: Set<string>;
  followUps: EventEffectFollowUp[];
  failureReason?: string;
  thread: NonNullable<ReturnType<typeof getThread>>;
  turnId?: string;
  turnStatus: ThreadEventTurnStatus;
}

interface ParentTurnNotificationFollowUp {
  kind: "parent-turn-notification";
  mediaRecovery?: { result: Promise<boolean>; turnRequestId: string };
  childThreadId: string;
  projectId: string;
  parentThreadId: string;
  title: string | null;
  failureReason?: string;
  turnId?: string;
  turnStatus: ThreadEventTurnStatus;
}

interface QueuedMessageDispatchFollowUp {
  kind: "queued-message-dispatch";
  wake: Extract<
    QueuedMessageDispatchWake,
    { kind: "thread-ready" } | { kind: "turn-started" }
  >;
}

interface AntigravityMediaRecoveryFollowUp {
  kind: "antigravity-media-recovery";
  settle?: (recovered: boolean) => void;
  threadId: string;
  turnRequestId: string;
  providerThreadId: string | null;
  /** A lost Claude session, which starts fresh instead (#5307). */
  lostSession?: true;
}

type EventEffectFollowUp =
  | ParentTurnNotificationFollowUp
  | QueuedMessageDispatchFollowUp
  | AntigravityMediaRecoveryFollowUp;

const ATTEMPTED_ANTIGRAVITY_MEDIA_RECOVERIES_LIMIT = 1_000;
const attemptedAntigravityMediaRecoveries = new WeakMap<
  AppDeps["db"],
  Set<string>
>();

/** Allow at most one automatic media-budget recovery per failed turn request so replays never revive a reported child. */
function claimAntigravityMediaRecoveryAttempt(
  db: AppDeps["db"],
  threadId: string,
  turnRequestId: string,
): boolean {
  let attempted = attemptedAntigravityMediaRecoveries.get(db);
  if (!attempted) {
    attempted = new Set();
    attemptedAntigravityMediaRecoveries.set(db, attempted);
  }
  const key = `${threadId}:${turnRequestId}`;
  if (attempted.has(key)) return false;
  attempted.add(key);
  if (attempted.size > ATTEMPTED_ANTIGRAVITY_MEDIA_RECOVERIES_LIMIT) {
    attempted.delete(attempted.keys().next().value!);
  }
  return true;
}

function isRootTurnStartedEvent(
  event: Extract<HostDaemonEventEnvelope["event"], { type: "turn/started" }>,
): boolean {
  return !event.parentToolCallId;
}

function resolveProviderIdentifiers(event: HostDaemonEventEnvelope["event"]): {
  providerThreadId: string | null;
} {
  switch (event.type) {
    case "thread/started":
    case "client/thread/start":
    case "client/turn/requested":
    case "client/turn/rejected":
    case "client/turn/start":
    case "system/error":
    case "system/manager/user_message":
    case "system/thread/interrupted":
    case "system/operation":
    case "system/interaction/lifecycle":
    case "system/permissionGrant/lifecycle":
    case "system/userQuestion/lifecycle":
    case "system/thread-provisioning":
    case "system/provider-turn-watchdog":
      return { providerThreadId: null };
    case "thread/identity":
    case "thread/name/updated":
    case "provider/warning":
    case "provider/modelFallback":
    case "provider/rateLimits/updated":
    case "provider.env-resolved":
    case "thread/compacted":
    case "thread/context/cleared":
    case "thread/goal/updated":
    case "thread/goal/cleared":
    case "thread/extensionState/updated":
    case "turn/started":
    case "turn/completed":
    case "turn/input/accepted":
    case "item/started":
    case "item/completed":
    case "item/backgroundTask/progress":
    case "item/backgroundTask/completed":
    case "item/delegation/progress":
    case "item/delegation/completed":
    case "item/agentMessage/delta":
    case "item/commandExecution/outputDelta":
    case "item/fileChange/outputDelta":
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta":
    case "item/plan/delta":
    case "item/mcpToolCall/progress":
    case "item/toolCall/progress":
    case "thread/contextWindowUsage/updated":
    case "thread/tokenUsage/updated":
    case "turn/plan/updated":
    case "turn/diff/updated":
    case "provider/error":
    case "provider/unhandled":
      return { providerThreadId: event.providerThreadId };
    default: {
      const exhaustive: never = event;
      throw new Error(
        `Unsupported event type: ${String((exhaustive as { type?: string }).type)}`,
      );
    }
  }
}

function toStoredEvent(args: ToStoredEventArgs): AppendDaemonEventInput {
  const envelope = args.envelope;
  const { scope, type, threadId, ...data } = envelope.event;
  return {
    threadId: envelope.threadId,
    environmentId: args.environmentId,
    ...resolveProviderIdentifiers(envelope.event),
    scope,
    type,
    ...deriveStoredEventItemFields(envelope.event),
    data: JSON.stringify(data),
  };
}

function notifyInsertedEventThreads(
  deps: NotifyInsertedEventThreadsDeps,
  args: NotifyInsertedEventThreadsArgs,
): void {
  const eventTypesByThreadId = new Map<string, Set<ThreadEventType>>();
  const backgroundActivityThreadIds = new Set<string>();
  for (const index of args.insertedInputIndexes) {
    const eventInput = args.eventInputs[index];
    if (eventInput) {
      const eventTypes =
        eventTypesByThreadId.get(eventInput.threadId) ??
        new Set<ThreadEventType>();
      eventTypes.add(eventInput.type);
      eventTypesByThreadId.set(eventInput.threadId, eventTypes);
      if (eventInputChangesBackgroundActivity(eventInput)) {
        backgroundActivityThreadIds.add(eventInput.threadId);
      }
    }
  }
  for (const [threadId, eventTypes] of eventTypesByThreadId) {
    deps.hub.notifyThread(threadId, ["events-appended"], {
      ...(backgroundActivityThreadIds.has(threadId)
        ? { backgroundActivityChanged: true }
        : {}),
      eventTypes: Array.from(eventTypes),
    });
  }
}

function addParentTurnNotificationFollowUp(
  args: AddParentTurnNotificationFollowUpArgs,
): ParentTurnNotificationFollowUp | undefined {
  if (!isParentNotifiableChildThread(args.thread)) {
    return;
  }
  // A self-moving child ends this turn only so Cloudroom can move and resume it; report once real work finishes.
  if (
    args.turnStatus === "completed" &&
    hasPendingWorktreeAutoContinue(args.thread.id)
  ) {
    return;
  }
  if (args.turnStatus === "failed") {
    if (args.failedParentNotificationThreadIds.has(args.thread.id)) {
      return;
    }
    args.failedParentNotificationThreadIds.add(args.thread.id);
  }
  const notice: ParentTurnNotificationFollowUp = {
    kind: "parent-turn-notification",
    childThreadId: args.thread.id,
    projectId: args.thread.projectId,
    parentThreadId: args.thread.parentThreadId,
    title: args.thread.title,
    ...(args.failureReason === undefined
      ? {}
      : { failureReason: args.failureReason }),
    ...(args.turnId === undefined ? {} : { turnId: args.turnId }),
    turnStatus: args.turnStatus,
  };
  args.followUps.push(notice);
  return notice;
}

async function applyEventEffects(
  deps: LoggedPendingInteractionWorkSessionDeps,
  hostId: string,
  events: HostDaemonEventEnvelope[],
): Promise<EventEffectFollowUp[]> {
  const followUps: EventEffectFollowUp[] = [];
  const failedParentNotificationThreadIds = new Set<string>();
  for (const entry of events) {
    try {
      const event = entry.event;
      if (event.type === "turn/started") {
        const turnId = requireThreadEventScopeTurnId({
          type: event.type,
          scope: event.scope,
        });
        if (
          readTurnStart(deps, {
            threadId: entry.threadId,
            turnId,
          })?.interruption
        ) {
          continue;
        }
        if (!isRootTurnStartedEvent(event)) {
          continue;
        }
        clearTurnEndDeadline(entry.threadId);
        followUps.push({
          kind: "queued-message-dispatch",
          wake: { kind: "turn-started", threadId: entry.threadId },
        });
        if (hasThreadAlreadyStartedRun(deps, entry.threadId)) {
          continue;
        }
        applyLoggedThreadLifecycleEvent(deps, {
          event: { type: "run.started" },
          threadId: entry.threadId,
        });
        continue;
      }

      if (event.type === "turn/input/accepted") {
        clearAcceptedUnconfirmedQueuedRetry(deps, {
          threadId: entry.threadId,
          clientRequestId: event.clientRequestId,
        });
        continue;
      }

      if (event.type === "turn/completed") {
        const turnId = requireThreadEventScopeTurnId({
          type: event.type,
          scope: event.scope,
        });
        const start =
          event.status === "interrupted"
            ? null
            : readTurnStart(deps, {
                threadId: entry.threadId,
                turnId,
              });
        const interruption = start?.interruption;
        if (
          interruption &&
          (event.status !== "completed" || !interruption.hostLossOnly)
        ) {
          continue;
        }
        const turnCompleted = applyTurnCompletedEvent(
          deps,
          { ...event, threadId: entry.threadId },
          interruption?.requestSequence,
        );
        if (turnCompleted.isRootTurnCompletion) {
          clearTurnEndDeadline(entry.threadId);
          if (start && event.status === "completed" && turnCompleted.thread?.providerId === "claude-code") {
            deps.lifecycleDedupers.providerModelCatalogs.afterClaudeTurn(deps, hostId, start.startedAt);
          }
        }
        // `room-cli thread compact`'s follow-up says how the compaction went, and runs next even after a failure.
        const followUp =
          turnCompleted.isRootTurnCompletion &&
          settleCompactFollowUp(deps, {
            threadId: entry.threadId,
            turnId,
            status: event.status,
            ...(event.status === "failed" && event.error !== undefined
              ? { error: event.error.message }
              : {}),
          });
        let parentNotice: ParentTurnNotificationFollowUp | undefined;
        if (
          turnCompleted.thread &&
          turnCompleted.isRootTurnCompletion &&
          isParentNotifiableChildThread(turnCompleted.thread)
        ) {
          // A late `interrupted` of a request the server already failed on a
          // daemon loss was reported then, even before its turn started (#2142).
          const alreadyHandledByCommandFailure =
            (event.status === "failed" &&
              hasThreadCommandFailureSystemErrorForTurn(deps, {
                threadId: turnCompleted.thread.id,
                turnId,
              })) ||
            (event.status === "interrupted" &&
              countHostInterruptionsSinceLastRequest(
                deps.db,
                turnCompleted.thread.id,
              ) > 0);
          // A wake before archive cleanup can still carry a background job's result (#540).
          const emptyWakeAfterArchive =
            event.status === "completed" &&
            start !== null &&
            turnCompleted.thread.archivedAt !== null &&
            start.startedAt > turnCompleted.thread.archivedAt &&
            !getLastThreadOutput(deps.db, entry.threadId, turnId, true)?.trim();
          if (!alreadyHandledByCommandFailure && !emptyWakeAfterArchive) {
            parentNotice = addParentTurnNotificationFollowUp({
              failedParentNotificationThreadIds,
              followUps,
              ...(event.status === "failed" && event.error !== undefined
                ? { failureReason: event.error.message }
                : {}),
              thread: turnCompleted.thread,
              turnId,
              turnStatus: event.status,
            });
          }
        }
        if (
          event.status === "failed" &&
          !followUp &&
          turnCompleted.nextStatus === "error" &&
          turnCompleted.thread &&
          (turnCompleted.thread.providerId === "acp-antigravity" ||
            turnCompleted.thread.providerId === "claude-code") &&
          !isCloudThread(turnCompleted.thread)
        ) {
          const failed = loadFailedTurn(deps.db, entry.threadId);
          if (
            failed &&
            !isStandaloneBuiltinCompactCommand(failed.request.input)
          ) {
            // Claude couldn't reopen the session it resumed (#5307): a new one may start on its own.
            const lostSession =
              turnCompleted.thread.providerId === "claude-code";
            const direct = lostSession
              ? claudeLostSession(deps.db, entry.threadId, failed.requestSequence)
              : event.error !== undefined &&
                ANTIGRAVITY_MEDIA_BUDGET_ERROR.test(event.error.message);
            let detailMatched = direct;
            if (!detailMatched && !lostSession) {
              const providerErr = getLatestStoredThreadEventOfTypes(deps.db, {
                threadId: entry.threadId,
                types: ["provider/error"],
                afterSequence: failed.requestSequence,
              });
              if (providerErr) {
                detailMatched = ANTIGRAVITY_MEDIA_BUDGET_ERROR.test(
                  providerErr.data,
                );
              }
            }
            const canRecoverChild =
              !isParentNotifiableChildThread(turnCompleted.thread) ||
              (parentNotice !== undefined &&
                !hasReportedChildThreadTurnEnd(entry.threadId, turnId, "failed"));
            if (
              detailMatched &&
              canRecoverChild &&
              claimAntigravityMediaRecoveryAttempt(
                deps.db,
                entry.threadId,
                failed.request.requestId,
              )
            ) {
              const recovery: AntigravityMediaRecoveryFollowUp = {
                kind: "antigravity-media-recovery",
                threadId: entry.threadId,
                turnRequestId: failed.request.requestId,
                providerThreadId: event.providerThreadId ?? null,
                ...(lostSession ? { lostSession: true as const } : {}),
              };
              // Both follow-ups run together. The retry reports its own outcome if it starts.
              if (parentNotice) {
                parentNotice.mediaRecovery = {
                  result: new Promise((resolve) => { recovery.settle = resolve; }),
                  turnRequestId: recovery.turnRequestId,
                };
              }
              followUps.push(recovery);
            }
          }
        }
        if (turnCompleted.nextStatus === "idle" || followUp) {
          followUps.push({
            kind: "queued-message-dispatch",
            wake: { kind: "thread-ready", threadId: entry.threadId },
          });
        }
        continue;
      }

      // The runtime saw no progress for 10 minutes (#977): a child's parent hears once, and nothing is stopped
      // (ADR 20261128-121637).
      if (
        event.type === "system/error" &&
        event.code === "provider_turn_silent"
      ) {
        queueChildThreadStuckNotice(deps, {
          childThreadId: entry.threadId,
          kind: "silent",
        });
        continue;
      }

      if (
        event.type === "system/error" &&
        event.code !== undefined &&
        RUN_FAILING_SYSTEM_ERROR_CODES.has(event.code)
      ) {
        const thread = getThread(deps.db, entry.threadId);
        if (!thread) {
          continue;
        }
        // Its agents and commands died with it, and the next session can't
        // close their rows: it starts with a fresh item map (#3972).
        if (event.code === "provider_process_exited") {
          settleDanglingBackgroundTasks(deps, { threadId: entry.threadId });
        }
        deps.pendingInteractions.interruptPendingInteractionsForThreadIds({
          threadIds: [entry.threadId],
          reason:
            "Provider process exited while awaiting user interaction; retry the thread to continue",
        });
        const outcome = applyLoggedThreadLifecycleEvent(deps, {
          event: { type: "run.failed" },
          threadId: entry.threadId,
        });
        if (outcome.applied) {
          addParentTurnNotificationFollowUp({
            failedParentNotificationThreadIds,
            // The detail is the provider's raw stderr, which can hold secrets.
            failureReason: event.message,
            followUps,
            thread,
            turnStatus: "failed",
          });
        }
        continue;
      }

      if (
        event.type === "provider/error" &&
        event.willRetry !== true
      ) {
        if (event.errorInfo?.providerCode === "modelNotFound") {
          refreshThreadModelCatalog(deps, entry.threadId);
        }
        const errText = `${event.detail ?? ""} ${event.message ?? ""}`;
        if (
          isHermesLostTurnErrorText(errText) &&
          getThread(deps.db, entry.threadId)?.providerId === "acp-hermes-agent"
        ) {
          deps.hub.notifyThread(entry.threadId, ["queue-changed"]);
        }
      }
    } catch (error) {
      deps.logger.error(
        {
          err: error,
          eventType: entry.event.type,
          threadId: entry.threadId,
        },
        "Failed to apply event side effects",
      );
    }
  }
  return followUps;
}

/**
 * The account can't use the thread's model (anymore): list its agent's models
 * again now, not in up to 10 minutes. The push makes the picker drop the model
 * and offer one the account has (#2009).
 */
function refreshThreadModelCatalog(
  deps: LoggedPendingInteractionWorkSessionDeps,
  threadId: string,
): void {
  const thread = getThread(deps.db, threadId);
  const hostId =
    thread?.environmentId == null
      ? undefined
      : getEnvironment(deps.db, thread.environmentId)?.hostId;
  const provider = thread
    ? deps.providerRegistry.get(thread.providerId)?.info
    : undefined;
  if (!hostId || !provider) return;
  const model = loadFailedTurn(deps.db, threadId)?.request.execution.model;
  void deps.lifecycleDedupers.providerModelCatalogs
    .refreshRefusedModel(deps, { hostId, provider, model: model ?? null })
    .catch((error: unknown) =>
      deps.logger.warn(
        { hostId, threadId, ...runtimeErrorLogFields(deps.config, error) },
        "Provider model catalog refresh after an unsupported model failed",
      ),
    );
}

async function executeEventFollowUpBestEffort(
  deps: LoggedPendingInteractionWorkSessionDeps,
  followUp: EventEffectFollowUp,
): Promise<void> {
  try {
    switch (followUp.kind) {
      case "parent-turn-notification":
        await queueChildThreadTurnNotificationBestEffort(deps, {
          childThread: {
            id: followUp.childThreadId,
            projectId: followUp.projectId,
            title: followUp.title,
          },
          parentThreadId: followUp.parentThreadId,
          ...(followUp.failureReason === undefined
            ? {}
            : { failureReason: followUp.failureReason }),
          ...(followUp.turnId === undefined
            ? {}
            : { turnId: followUp.turnId }),
          turnStatus: followUp.turnStatus,
          mediaRecovery: followUp.mediaRecovery,
        });
        return;
      case "queued-message-dispatch":
        await runQueuedMessageDispatch(deps, followUp.wake);
        return;
      case "antigravity-media-recovery": {
        let recovered = false;
        try {
          const { continueInFreshSession, recoverAntigravityMediaBudget } =
            await import("../services/threads/thread-harness-switch.js");
          recovered = followUp.lostSession
            ? (
                await continueInFreshSession(
                  deps,
                  followUp.threadId,
                  followUp.providerThreadId,
                  {
                    turnRequestId: followUp.turnRequestId,
                    sendAt: null,
                    reason: "New session",
                  },
                  true,
                )
              ).delivery === "sent"
            : await recoverAntigravityMediaBudget(deps, followUp.threadId, {
                turnRequestId: followUp.turnRequestId,
                providerThreadId: followUp.providerThreadId,
              });
        } catch (error) {
          if (
            !(error instanceof ApiError && error.body.code === "no_failed_turn")
          ) {
            deps.logger.warn(
              {
                threadId: followUp.threadId,
                turnRequestId: followUp.turnRequestId,
                ...runtimeErrorLogFields(deps.config, error),
              },
              followUp.lostSession
                ? "Claude fresh-session auto-recovery failed"
                : "Antigravity media-budget auto-recovery failed",
            );
          }
        } finally {
          followUp.settle?.(recovered);
        }
        return;
      }
    }
  } catch (error) {
    if (isCommandTimeoutError(error)) {
      deps.logger.warn(
        {
          followUp,
          ...runtimeErrorLogFields(deps.config, error),
        },
        "Event follow-up deferred by host timeout",
      );
      return;
    }
    deps.logger.error(
      {
        err: error,
        followUp,
      },
      "Failed to run event follow-up",
    );
  }
}

function deferEventFollowUpBatch(
  deps: LoggedPendingInteractionWorkSessionDeps,
  followUps: EventEffectFollowUp[],
): void {
  if (followUps.length === 0) {
    return;
  }
  const scheduled = followUps.map((followUp) => ({
    followUp,
    // Hold parent Hard Queue before any earlier deferred dispatch runs while media recovery is starting.
    release:
      followUp.kind === "parent-turn-notification" &&
      followUp.mediaRecovery !== undefined
        ? trackParentChildReportDelivery(followUp.parentThreadId)
        : undefined,
  }));

  deferAfterResponse({
    config: deps.config,
    logger: deps.logger,
    name: "Event follow-up scheduling",
    work: async () => {
      await Promise.all(
        scheduled.map(async ({ followUp, release }) => {
          try {
            await executeEventFollowUpBestEffort(deps, followUp);
          } finally {
            release?.();
            if (
              release &&
              followUp.kind === "parent-turn-notification" &&
              !hasPendingChildThreadNotifications(followUp.parentThreadId)
            ) {
              requestQueuedMessageDispatch(deps, {
                kind: "thread-ready",
                threadId: followUp.parentThreadId,
              });
            }
          }
        }),
      );
    },
  });
}

function toTurnKey(args: TurnKeyArgs): string {
  return `${args.threadId}:${args.turnId}`;
}

function hasThreadCommandFailureSystemErrorForTurn(
  deps: HasThreadCommandFailureSystemErrorForTurnDeps,
  args: HasThreadCommandFailureSystemErrorForTurnArgs,
): boolean {
  return (
    deps.db
      .select({ id: storedEvents.id })
      .from(storedEvents)
      .where(
        and(
          eq(storedEvents.threadId, args.threadId),
          eq(storedEvents.turnId, args.turnId),
          eq(storedEvents.scopeKind, "turn"),
          eq(storedEvents.type, "system/error"),
          sql`json_extract(${storedEvents.data}, '$.code') = 'thread_command_failed'`,
        ),
      )
      .limit(1)
      .get() !== undefined
  );
}

function readTurnStart(
  deps: Pick<AppDeps, "db">,
  args: TurnKeyArgs,
) {
  const turnStarted = deps.db
    .select({ sequence: storedEvents.sequence, startedAt: storedEvents.createdAt })
    .from(storedEvents)
    .where(
      and(
        eq(storedEvents.threadId, args.threadId),
        eq(storedEvents.turnId, args.turnId),
        eq(storedEvents.type, "turn/started"),
      ),
    )
    .limit(1)
    .get();
  if (!turnStarted) {
    return null;
  }

  const latestTurnRequest = deps.db
    .select({ sequence: storedEvents.sequence })
    .from(storedEvents)
    .where(
      and(
        eq(storedEvents.threadId, args.threadId),
        eq(storedEvents.type, "client/turn/requested"),
        lt(storedEvents.sequence, turnStarted.sequence),
      ),
    )
    .orderBy(desc(storedEvents.sequence))
    .limit(1)
    .get();
  const lowerSequence = latestTurnRequest?.sequence ?? 0;

  // A real Stop anywhere since the request wins, even if the host also dropped (#3460).
  const interruption = deps.db
    .select({
      first: sql<number | null>`min(${storedEvents.sequence})`,
      hostLossOnly: sql<number>`min(json_extract(${storedEvents.data}, '$.reason') IS 'host-daemon-restarted')`,
    })
    .from(storedEvents)
    .where(
      and(
        eq(storedEvents.threadId, args.threadId),
        eq(storedEvents.type, "system/thread/interrupted"),
        gt(storedEvents.sequence, lowerSequence),
      ),
    )
    .get();
  return {
    startedAt: turnStarted.startedAt,
    interruption: interruption?.first != null && interruption.first < turnStarted.sequence
      ? { hostLossOnly: interruption.hostLossOnly === 1, requestSequence: lowerSequence }
      : null,
  };
}

function hasThreadAlreadyStartedRun(
  deps: Pick<AppDeps, "db">,
  threadId: string,
): boolean {
  const thread = getThread(deps.db, threadId);
  return (
    thread?.status === "active" &&
    thread.archivedAt === null &&
    thread.deletedAt === null
  );
}

function listCompletedTurnKeysForStartedEvents(
  args: ListCompletedTurnKeysForStartedEventsArgs,
): Set<string> {
  const startedTurnKeys: TurnKeyArgs[] = [];

  for (const entry of args.batchEvents) {
    if (entry.event.type !== "turn/started") {
      continue;
    }
    startedTurnKeys.push({
      threadId: entry.threadId,
      turnId: requireThreadEventScopeTurnId({
        type: entry.event.type,
        scope: entry.event.scope,
      }),
    });
  }

  if (startedTurnKeys.length === 0) {
    return new Set<string>();
  }

  const completedTurnKeys = new Set(
    listStoredTurnCompletedKeys(args.db, { keys: startedTurnKeys }).map(
      toTurnKey,
    ),
  );

  for (const [index, entry] of args.batchEvents.entries()) {
    if (
      !args.insertedEventIndexLookup.has(index) ||
      entry.event.type !== "turn/completed"
    ) {
      continue;
    }
    completedTurnKeys.delete(
      toTurnKey({
        threadId: entry.threadId,
        turnId: requireThreadEventScopeTurnId({
          type: entry.event.type,
          scope: entry.event.scope,
        }),
      }),
    );
  }
  return completedTurnKeys;
}

function shouldApplyEventEffect(args: ShouldApplyEventEffectArgs): boolean {
  const { entry } = args;

  if (entry.event.type === "turn/completed") {
    return args.insertedEventIndexLookup.has(args.index);
  }

  if (entry.event.type === "turn/started") {
    return !args.completedTurnKeyLookup.has(
      toTurnKey({
        threadId: entry.threadId,
        turnId: requireThreadEventScopeTurnId({
          type: entry.event.type,
          scope: entry.event.scope,
        }),
      }),
    );
  }

  return true;
}

function resolveEventsToApply(
  args: ResolveEventsToApplyArgs,
): HostDaemonEventEnvelope[] {
  const insertedEventIndexLookup = new Set(args.insertedEventIndexes);
  const completedTurnKeyLookup = listCompletedTurnKeysForStartedEvents({
    batchEvents: args.events,
    db: args.db,
    insertedEventIndexLookup,
  });

  return args.events.filter((entry, index) =>
    shouldApplyEventEffect({
      completedTurnKeyLookup,
      entry,
      index,
      insertedEventIndexLookup,
    }),
  );
}

function resolveActivePruneCandidates(
  args: ResolveActivePruneCandidatesArgs,
): ActivePruneCandidate[] {
  const latestPrunableSequenceByThreadId = new Map<string, number>();

  for (const [acceptedIndex, acceptedEvent] of args.acceptedEvents.entries()) {
    const inputIndex = args.insertedEventIndexes[acceptedIndex];
    if (inputIndex === undefined) {
      throw new Error("Missing inserted event index for accepted daemon event");
    }
    const entry = args.events[inputIndex];
    if (entry === undefined) {
      throw new Error("Missing daemon event for inserted event index");
    }
    if (!isActivePruneTriggerThreadEventType(entry.event.type)) {
      continue;
    }

    const previousSequence = latestPrunableSequenceByThreadId.get(
      entry.threadId,
    );
    if (
      previousSequence === undefined ||
      acceptedEvent.sequence > previousSequence
    ) {
      latestPrunableSequenceByThreadId.set(
        entry.threadId,
        acceptedEvent.sequence,
      );
    }
  }

  return [...latestPrunableSequenceByThreadId.entries()].map(
    ([threadId, latestPrunableSequence]) => ({
      threadId,
      latestPrunableSequence,
    }),
  );
}

function summarizeRejectedDaemonEvents(
  rejectedEvents: readonly HostDaemonRejectedEvent[],
): RejectedDaemonEventSummary {
  return {
    count: rejectedEvents.length,
    threadIds: [...new Set(rejectedEvents.map((event) => event.threadId))],
  };
}

function resolvePostableEventBatchEntries(
  deps: Pick<AppDeps, "db">,
  args: ResolvePostableEventBatchEntriesArgs,
): ResolvePostableEventBatchEntriesResult {
  const threadIds = [...new Set(args.events.map((entry) => entry.threadId))];
  if (threadIds.length === 0) {
    return {
      entries: [],
      rejectedEvents: [],
    };
  }

  const ownedThreads = listThreadEnvironmentAssignmentsOnHost(deps.db, {
    hostId: args.hostId,
    threadIds,
  });

  const canonicalEnvironmentIdByThreadId = new Map<string, string | null>();
  for (const ownedThread of ownedThreads) {
    canonicalEnvironmentIdByThreadId.set(
      ownedThread.threadId,
      ownedThread.environmentId,
    );
  }

  const entries: PostableEventBatchEntry[] = [];
  const rejectedEvents: HostDaemonRejectedEvent[] = [];
  for (const [eventIndex, entry] of args.events.entries()) {
    if (!canonicalEnvironmentIdByThreadId.has(entry.threadId)) {
      rejectedEvents.push({
        eventIndex,
        reason: "thread_not_owned_by_host",
        threadId: entry.threadId,
      });
      continue;
    }
    const canonicalEnvironmentId =
      canonicalEnvironmentIdByThreadId.get(entry.threadId) ?? null;
    entries.push({
      envelope: entry,
      environmentId: canonicalEnvironmentId,
      eventIndex,
    });
  }

  return {
    entries,
    rejectedEvents,
  };
}

interface DroppedLifecycleEvent {
  eventIndex: number;
  eventType: string;
  interactionId: string;
  threadId: string;
}

function lifecycleInteractionId(
  event: HostDaemonEventEnvelope["event"],
): string | null {
  switch (event.type) {
    case "system/interaction/lifecycle":
      return event.interaction.id;
    case "system/permissionGrant/lifecycle":
    case "system/userQuestion/lifecycle":
      return event.interactionId;
    default:
      return null;
  }
}

function dropInteractionLifecycleEvents(entries: PostableEventBatchEntry[]): {
  entries: PostableEventBatchEntry[];
  droppedLifecycleEvents: DroppedLifecycleEvent[];
} {
  const kept: PostableEventBatchEntry[] = [];
  const droppedLifecycleEvents: DroppedLifecycleEvent[] = [];
  for (const entry of entries) {
    const interactionId = lifecycleInteractionId(entry.envelope.event);
    if (interactionId === null) {
      kept.push(entry);
      continue;
    }
    droppedLifecycleEvents.push({
      eventIndex: entry.eventIndex,
      eventType: entry.envelope.event.type,
      interactionId,
      threadId: entry.envelope.threadId,
    });
  }
  return { entries: kept, droppedLifecycleEvents };
}

/**
 * The runtime's "may be stalled" warnings (#977, #3202) are noise once the thread is archived: archive stops its turn,
 * a parent never hears of an archived child, and a self-archived loop run got 17 of them while it stayed open (#4186).
 */
function isStallWarningOnArchivedThread(
  db: AppDeps["db"],
  { event, threadId }: HostDaemonEventEnvelope,
): boolean {
  return (
    event.type === "system/error" &&
    (event.code === "provider_turn_silent" ||
      event.code === "provider_turn_start_timeout") &&
    (getThread(db, threadId)?.archivedAt ?? null) !== null
  );
}

/**
 * The bridge marks a message it may have lost at any stop of a turn. The mark
 * stands only for a Stop someone chose; an edit, move, or harness switch plans
 * the turn's messages itself. A turn stops once and the bridge sends all its
 * marks together, so marks for a turn that has some are a replay (#2137).
 */
function isWarningForChosenStop(
  db: AppDeps["db"],
  { event, threadId }: HostDaemonEventEnvelope,
): boolean {
  if (event.type !== "provider/warning" || event.summary !== UNDELIVERED_MESSAGE_WARNING) {
    return true;
  }
  const stoppedAt = chosenStopSequence(threadId);
  if (event.scope.kind !== "turn" || stoppedAt === null) return false;
  const marked = db
    .select({ sequence: storedEvents.sequence })
    .from(storedEvents)
    .where(
      and(
        eq(storedEvents.threadId, threadId),
        eq(storedEvents.turnId, event.scope.turnId),
        eq(storedEvents.type, "provider/warning"),
        sql`json_extract(${storedEvents.data}, '$.summary') = ${UNDELIVERED_MESSAGE_WARNING}`,
      ),
    )
    .limit(1)
    .get();
  if (marked !== undefined) return false;
  const started = db
    .select({ sequence: storedEvents.sequence })
    .from(storedEvents)
    .where(
      and(
        eq(storedEvents.threadId, threadId),
        eq(storedEvents.type, "turn/started"),
        eq(storedEvents.turnId, event.scope.turnId),
      ),
    )
    .limit(1)
    .get();
  return started !== undefined && started.sequence <= stoppedAt;
}

export function registerInternalEventRoutes(app: Hono, deps: AppDeps): void {
  const { post } = typedRoutes<HostDaemonInternalSchema>(app, {
    onValidationError: (msg) => new ApiError(400, "invalid_request", msg),
  });

  post(
    "/session/events",
    hostDaemonEventBatchRequestSchema,
    async (context, payload) => {
      let session: ReturnType<typeof requireAuthenticatedDaemonSession>;
      try {
        session = requireAuthenticatedDaemonSession({
          context,
          db: deps.db,
          sessionId: payload.sessionId,
        });
      } catch (error) {
        if (
          error instanceof ApiError &&
          error.body.code === "inactive_session"
        ) {
          deps.logger.info(
            getInactiveSessionLogFields(deps.db, {
              authenticatedHostId: getAuthenticatedDaemon(context).hostId,
              now: Date.now(),
              sessionId: payload.sessionId,
            }),
            "Daemon event batch for inactive session",
          );
        }
        throw error;
      }
      const events = ungroupHostDaemonEvents(payload.eventGroups);
      const { entries: ownedEntries, rejectedEvents } =
        resolvePostableEventBatchEntries(deps, {
          hostId: session.hostId,
          events,
        });
      const { entries: daemonEntries, droppedLifecycleEvents } =
        dropInteractionLifecycleEvents(ownedEntries);
      // The server alone writes `client/*` turn requests; a forged one could make retry resolve plugin mentions for a remote host.
      const entries = daemonEntries.filter(
        ({ envelope }) =>
          envelope.event.type !== "system/operation" &&
          !envelope.event.type.startsWith("client/") &&
          isWarningForChosenStop(deps.db, envelope) &&
          !isStallWarningOnArchivedThread(deps.db, envelope),
      );
      if (droppedLifecycleEvents.length > 0) {
        deps.logger.warn(
          {
            hostId: session.hostId,
            sessionId: session.id,
            droppedEvents: droppedLifecycleEvents,
          },
          "Dropped daemon-posted interaction lifecycle events; the server is their only author",
        );
      }
      if (rejectedEvents.length > 0) {
        deps.logger.warn(
          {
            hostId: session.hostId,
            rejectedEvents: summarizeRejectedDaemonEvents(rejectedEvents),
            sessionId: session.id,
          },
          "Rejected daemon events for threads outside the session host",
        );
      }
      const validatedEnvelopes = validatePresentationIcons(
        deps,
        await validateExtensionPayloads(
          deps,
          entries.map((entry) => entry.envelope),
        ),
      );
      const labelledEntries = entries
        .map((entry, index) => {
          const validated = validatedEnvelopes[index];
          if (validated === undefined) {
            throw new Error(
              "Missing validated envelope for daemon event entry",
            );
          }
          return {
            ...entry,
            envelope: validated,
          };
        })
        .map((entry) => preserveTerminalProvisioningStatus(deps, entry));
      const allEventInputs = labelledEntries.map((entry) => {
        return toStoredEvent({
          envelope: entry.envelope,
          environmentId: entry.environmentId,
        });
      });
      const liveBuffer = deps.liveStreamBuffer;
      const durableIndices: number[] = [];
      const liveDeltaAccepted: HostDaemonEventBatchResponse["acceptedEvents"] = [];
      const liveNotifiedTypesByThread = new Map<string, Set<ThreadEventType>>();
      const pendingLivePushes: LiveStreamEventInput[] = [];
      const completedItemIdsByThread = new Map<string, Set<string>>();
      const interruptedThreads = new Set<string>();
      const endedTurnsByThread = new Map<string, Set<string>>();
      if (liveBuffer) {
        // Items completed in this exact batch should not leave stale deltas in RAM.
        const completedInBatch = new Set<string>();
        for (const input of allEventInputs) {
          if (
            (input.type === "item/completed" ||
              input.type === "item/backgroundTask/completed") &&
            input.itemId !== null
          ) {
            completedInBatch.add(`${input.threadId}\0${input.itemId}`);
            let set = completedItemIdsByThread.get(input.threadId);
            if (!set) {
              set = new Set();
              completedItemIdsByThread.set(input.threadId, set);
            }
            set.add(input.itemId);
          } else if (input.type === "system/thread/interrupted") {
            interruptedThreads.add(input.threadId);
          } else if (input.type === "turn/completed") {
            const turnId =
              input.scope.kind === "turn" ? input.scope.turnId : null;
            if (turnId === null) {
              interruptedThreads.add(input.threadId);
            } else {
              let turns = endedTurnsByThread.get(input.threadId);
              if (!turns) {
                turns = new Set();
                endedTurnsByThread.set(input.threadId, turns);
              }
              turns.add(turnId);
            }
          }
        }
        const liveSeqCache = new Map<string, number>();
        for (let i = 0; i < allEventInputs.length; i += 1) {
          const input = allEventInputs[i]!;
          const entry = entries[i]!;
          if (!isLiveStreamEventType(input.type)) {
            durableIndices.push(i);
            continue;
          }
          const completedKey =
            input.itemId !== null ? `${input.threadId}\0${input.itemId}` : null;
          const isCompletedInBatch =
            completedKey !== null && completedInBatch.has(completedKey);
          const turnId = input.scope.kind === "turn" ? input.scope.turnId : null;
          const endsUncompletedInBatch =
            !isCompletedInBatch &&
            (interruptedThreads.has(input.threadId) ||
              (turnId !== null &&
                (endedTurnsByThread.get(input.threadId)?.has(turnId) ?? false)));
          if (endsUncompletedInBatch) {
            // Keep deltas durable when the turn/thread stops in this batch without item/completed.
            durableIndices.push(i);
            continue;
          }
          if (!isCompletedInBatch) {
            pendingLivePushes.push({
              data: input.data,
              itemId: input.itemId,
              itemKind: input.itemKind,
              parentToolCallId: input.parentToolCallId,
              providerThreadId: input.providerThreadId,
              scopeKind: input.scope.kind,
              threadId: input.threadId,
              turnId,
              type: input.type,
            });
          }
          let seq = liveSeqCache.get(input.threadId);
          if (seq === undefined) {
            seq = getLatestThreadSequence(deps.db, { threadId: input.threadId });
            liveSeqCache.set(input.threadId, seq);
          }
          liveDeltaAccepted.push({
            eventIndex: entry.eventIndex,
            sequence: seq,
            threadId: input.threadId,
          });
        }
      } else {
        for (let i = 0; i < allEventInputs.length; i += 1) {
          durableIndices.push(i);
        }
      }

      const eventInputs = durableIndices.map((i) => allEventInputs[i]!);
      const durableEntries = durableIndices.map((i) => entries[i]!);
      const postableEvents = durableIndices.map((i) => labelledEntries[i]!.envelope);
      let appendResult: AppendDaemonEventsResult;
      try {
        appendResult =
          eventInputs.length === 0
            ? {
                acceptedEvents: [],
                insertedInputIndexes: [],
                skippedTurnUnstartedInputIndexes: [],
              }
            : deps.db.transaction(
                (tx) => {
                  if (liveBuffer) {
                    for (const threadId of interruptedThreads) {
                      materializeBufferedLiveDeltasInTransaction(tx, liveBuffer, {
                        skipItemIds: completedItemIdsByThread.get(threadId),
                        threadId,
                      });
                    }
                    for (const [threadId, turnIds] of endedTurnsByThread) {
                      if (interruptedThreads.has(threadId)) continue;
                      const skipItemIds = completedItemIdsByThread.get(threadId);
                      for (const turnId of turnIds) {
                        materializeBufferedLiveDeltasInTransaction(tx, liveBuffer, {
                          skipItemIds,
                          threadId,
                          turnId,
                        });
                      }
                    }
                  }
                  return appendDaemonEventsInTransaction(
                    tx,
                    eventInputs,
                    (input) =>
                      input.type === "item/backgroundTask/completed" &&
                      isLostBackgroundTask(session.hostId, input),
                  );
                },
                { behavior: "immediate" },
              );
      } catch (error) {
        if (error instanceof MissingStoredTurnStartedError) {
          deps.logger.warn(
            {
              ...error.details,
              sessionId: session.id,
              ...runtimeErrorLogFields(deps.config, error),
            },
            "Rejected daemon event before turn/started",
          );
          throw new ApiError(409, "invalid_request", error.message);
        }
        throw error;
      }
      if (liveBuffer) {
        for (const push of pendingLivePushes) {
          liveBuffer.push(push);
          let types = liveNotifiedTypesByThread.get(push.threadId);
          if (!types) {
            types = new Set();
            liveNotifiedTypesByThread.set(push.threadId, types);
          }
          types.add(push.type);
        }
        for (const index of appendResult.insertedInputIndexes) {
          const input = eventInputs[index];
          if (!input) continue;
          if (
            input.type === "item/completed" ||
            input.type === "item/backgroundTask/completed"
          ) {
            liveBuffer.clearItem(input.threadId, input.itemId);
          } else if (input.type === "turn/completed") {
            liveBuffer.clearTurn(
              input.threadId,
              input.scope.kind === "turn" ? input.scope.turnId : null,
            );
          } else if (input.type === "system/thread/interrupted") {
            liveBuffer.clearThread(input.threadId);
          }
        }
      }
      if (
        isThreeLayerStorageEnabled() &&
        deps.historyStore &&
        appendResult.acceptedEvents.length > 0
      ) {
        const touchedMigratedThreads = new Set<string>();
        const compactThreads = new Set<string>();
        for (let idx = 0; idx < appendResult.acceptedEvents.length; idx += 1) {
          const accepted = appendResult.acceptedEvents[idx]!;
          if (!deps.historyStore.hasHistory(accepted.threadId)) continue;
          touchedMigratedThreads.add(accepted.threadId);
          const inputIndex = appendResult.insertedInputIndexes[idx];
          const input = inputIndex !== undefined ? eventInputs[inputIndex] : undefined;
          if (input?.type === "turn/completed") {
            compactThreads.add(accepted.threadId);
          }
        }
        for (const threadId of touchedMigratedThreads) {
          const journalMaxSeq = deps.historyStore.getMaxSequence(threadId);
          const committedRows = listStoredEventRows(deps.db, {
            afterSequence: journalMaxSeq,
            order: "asc",
            threadId,
          });
          if (committedRows.length > 0) {
            deps.historyStore.appendSync(threadId, committedRows);
          }
          if (compactThreads.has(threadId)) {
            deps.historyStore.scheduleCompact(threadId);
          }
        }
      }
      for (const index of appendResult.skippedTurnUnstartedInputIndexes) {
        const skipped = eventInputs[index];
        deps.logger.warn(
          {
            eventType: skipped?.type,
            threadId: skipped?.threadId,
            sessionId: session.id,
          },
          "Dropped orphan thread-state snapshot with no stored turn/started",
        );
      }
      for (const [threadId, types] of liveNotifiedTypesByThread) {
        deps.hub.notifyThread(threadId, ["events-appended"], {
          eventTypes: [...types],
        });
      }
      notifyInsertedEventThreads(deps, {
        eventInputs,
        insertedInputIndexes: appendResult.insertedInputIndexes,
      });
      const latestRateLimitsByThread = new Map<
        string,
        { rateLimits: ProviderRateLimitState; observedAtMs: number }
      >();
      for (const index of appendResult.insertedInputIndexes) {
        const item = postableEvents[index];
        if (item?.event.type === "provider/rateLimits/updated") {
          latestRateLimitsByThread.set(item.threadId, {
            rateLimits: item.event.rateLimits,
            observedAtMs: Date.now(),
          });
        }
      }
      for (const [threadId, entry] of latestRateLimitsByThread) {
        emitPluginProviderRateLimits(threadId, entry.rateLimits, entry.observedAtMs);
      }
      // The daemon says a job finished, by completion or progress, so it was
      // never lost, even if the server already marked it stopped (#1026).
      for (const input of eventInputs) {
        if (
          (input.type === "item/backgroundTask/completed" ||
            input.type === "item/backgroundTask/progress") &&
          input.itemId !== null &&
          parseStoredBackgroundTaskItemField(input.data, "status") !== "pending"
        ) {
          forgetLostBackgroundTask(input.threadId, input.itemId);
          releaseHeldChildThreadReport(deps, input.threadId);
          // A notice its workflow held goes once that workflow ends (#4543).
          if (
            parseStoredBackgroundTaskItemField(input.data, "taskType") ===
              LOCAL_WORKFLOW_TASK_TYPE &&
            hasQueuedThreadNoticeWaitingForTurnEnd(deps.db, input.threadId)
          )
            requestQueuedMessageDispatch(deps, {
              kind: "thread-ready",
              threadId: input.threadId,
            });
        }
      }

      const followUps = await applyEventEffects(
        deps,
        session.hostId,
        resolveEventsToApply({
          db: deps.db,
          events: postableEvents,
          insertedEventIndexes: appendResult.insertedInputIndexes,
        }),
      );
      for (const candidate of resolveActivePruneCandidates({
        acceptedEvents: appendResult.acceptedEvents,
        events: postableEvents,
        insertedEventIndexes: appendResult.insertedInputIndexes,
      })) {
        maybePruneActiveThreadEventHistory(deps, candidate);
      }

      deferEventFollowUpBatch(deps, followUps);
      const durableAccepted = appendResult.acceptedEvents.map(
        (acceptedEvent, acceptedIndex) => {
          const inputIndex = appendResult.insertedInputIndexes[acceptedIndex];
          if (inputIndex === undefined) {
            throw new Error(
              "Missing inserted event index for accepted daemon event",
            );
          }
          const entry = durableEntries[inputIndex];
          if (entry === undefined) {
            throw new Error("Missing daemon event entry for accepted event");
          }
          return {
            eventIndex: entry.eventIndex,
            sequence: acceptedEvent.sequence,
            threadId: acceptedEvent.threadId,
          };
        },
      );
      const response: HostDaemonEventBatchResponse = {
        acceptedEvents: [...liveDeltaAccepted, ...durableAccepted].sort(
          (a, b) => a.eventIndex - b.eventIndex,
        ),
        rejectedEvents,
      };
      const body = JSON.stringify(response);
      return context.body(body, 200, {
        "content-length": String(Buffer.byteLength(body)),
        "content-type": "application/json",
      });
    },
  );
}
