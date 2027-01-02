import type { ProviderRegistryService } from "../providers/provider-registry.js";
import { advanceEnvironmentProvisioning } from "../environments/environment-engine.js";
import { revokeThreadDesktopBrowserControl } from "../desktop-browsers.js";
import {
  providerEnvironmentHasPendingWork,
  refreshProviderRetirement,
} from "../environments/environment-engine.js";
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  deleteThread,
  environments,
  events,
  getEnvironment,
  getLastStoredTurnRequestEvent,
  getLatestThreadInterruptedReason,
  getThread,
  listThreadIdsWithLatestHostDaemonRestartInterruption,
  listThreadTurnInterruptionEventStates,
  markThreadDeleted,
  markThreadStorageDeleted,
  runAfterTransactionCommit,
  threads,
  type DbConnection,
  type DbNotifier,
  type DbQueryConnection,
  type DbTransaction,
} from "@cloudroom/db";
import {
  isStandaloneBuiltinCompactCommand,
  type ProvisioningTranscriptEntry,
  type SystemThreadInterruptedEventData,
  type SystemThreadInterruptedReason,
  type Thread,
  type ThreadEventScope,
  type ThreadEventType,
  type ThreadLifecycleEvent,
  type ThreadStatus,
  threadScope,
  turnScope,
} from "@cloudroom/domain";
import type {
  AppDeps,
  LoggedPendingInteractionWorkSessionDeps,
  LoggedWorkSessionDeps,
} from "../../types.js";
import { cancelEnvironmentProvisioningForThreadStopInTransaction } from "../environments/environment-provisioning-cancellation.js";
import {
  emptyCommandResultSideEffects,
  type CommandResultFailureReportForType,
  type CommandResultPostCommitAction,
  type CommandResultSideEffectsDeps,
  type CommandResultReportForType,
  type CommandResultSideEffectsResult,
  type HostDaemonCommandExecutionRecord,
  type HostDaemonCommandForType,
} from "../../internal/command-result-side-effects.js";
import {
  appendSystemErrorEventInTransaction,
  buildSystemErrorEventData,
  appendThreadEventInTransaction,
  appendThreadEventsInTransaction,
  appendThreadInterruptedEventInTransaction,
  appendThreadProvisioningEventInTransaction,
  getActiveTurnId,
  getLastProviderThreadId,
  materializeBufferedLiveDeltasInTransaction,
} from "./thread-events.js";
import {
  applyLoggedThreadLifecycleEvent,
  applyLoggedThreadLifecycleEventInTransaction,
  isFirstFailureReportSinceStatusChange,
  unconfirmedThreadStops,
} from "./lifecycle-outcome.js";
import { buildThreadStatusChangeMetadata } from "./thread-runtime-display.js";
import {
  addRequestIdToTurnSubmitCommandPayload,
  buildThreadStartCommand,
  buildThreadStopCommand,
  buildThreadStorageDeleteCommand,
  prepareTurnSubmitCommandPayload,
  dispatchArchivedThreadProviderArchiveCommand,
  dispatchThreadRenameCommand,
  scheduleArchivedThreadProcessStop,
  sendThreadProcessesStop,
  type ThreadStartCommandArgs,
  type ThreadStopCommandArgs,
} from "./thread-commands.js";
import {
  carriesCustomInstructions,
  markCustomInstructionsLost,
} from "./custom-instructions.js";
import { ApiError } from "../../errors.js";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "../environments/environment-provider-ids.js";
import { ensureHostSessionReadyForWork } from "../hosts/host-lifecycle.js";
import {
  HOST_CONNECTION_INTERRUPTED,
  isHostUnavailableApiError,
  threadStartHostWaitMs,
} from "../hosts/online-rpc.js";
import {
  countThreadStartsSent,
  LIVE_DAEMON_COMMAND_TIMEOUT_MS,
  runLiveHostCommand,
} from "../hosts/live-command.js";
import { createAsyncDeduper } from "../lib/async-deduper.js";
import { runtimeErrorLogFields } from "../lib/error-log-fields.js";
import { requestQueuedMessageDispatch } from "./queued-message-dispatch.js";
import {
  isSuspendedHostUnavailableError,
  throwThreadNotWritable,
} from "../lib/lifecycle-api-errors.js";
import { NotificationBuffer } from "../lib/notification-buffer.js";
import {
  discardHeldChildThreadReport,
  queueChildThreadListNotice,
  queueChildThreadTurnNotificationBestEffort,
  releaseHeldChildThreadReport,
} from "./child-thread-notifications.js";
import { isParentNotifiableChildThread } from "./thread-parent.js";
import { loadFailedTurn, turnStartedBeforeBoot } from "./turn-failed.js";
import {
  clearThreadProvisionSchedule,
  getThreadProvisionContext,
} from "./thread-startup-store.js";
import { lostSession } from "./thread-transcript.js";
import { cancelAbandonedProviderCreations } from "./thread-environment-providers.js";
import {
  emitPluginMessageQueued,
  emitPluginThreadDeleted,
} from "../plugins/plugin-thread-events.js";
import { endTerminals } from "../terminals/terminals.js";
import { requeueRefusedTurnRequest } from "./queue-waits.js";
import { failRefusedCompactFollowUp } from "./compact-follow-up.js";
import { scheduleThreadProvisioningAdvance } from "./thread-provisioning.js";
import { pendingImportFork } from "./thread-fork-history.js";
import { isPreStartThreadStatus } from "./thread-status.js";
import { deleteLocalChatFileCopies } from "./thread-storage.js";
import { settleDanglingBackgroundTasksForStoppedThreadInTransaction } from "./background-task-reconciliation.js";

type ThreadStartCommand = Awaited<ReturnType<typeof buildThreadStartCommand>>;
type ThreadStopCommand = ReturnType<typeof buildThreadStopCommand>;
type ThreadStorageDeleteCommand =
  HostDaemonCommandForType<"thread.storage.delete">;
type ThreadPlanCancelCommand = HostDaemonCommandForType<"thread.plan.cancel">;
type TurnSubmitCommand = HostDaemonCommandForType<"turn.submit">;
type ThreadEventAppendArgs = Parameters<
  typeof appendThreadEventsInTransaction
>[1][number];

type ThreadFailureCommand = ThreadStartCommand | TurnSubmitCommand;

type ThreadFailureResultReport = CommandResultFailureReportForType<
  ThreadFailureCommand["type"]
>;
type ThreadStartCommandResultReport =
  CommandResultReportForType<"thread.start">;
type TurnSubmitCommandResultReport = CommandResultReportForType<"turn.submit">;
type ThreadStopCommandResultReport = CommandResultReportForType<"thread.stop">;
type ThreadStorageDeleteCommandResultReport =
  CommandResultReportForType<"thread.storage.delete">;
type ThreadPlanCancelCommandResultReport =
  CommandResultReportForType<"thread.plan.cancel">;

interface PreparedThreadStartCommand {
  command: ThreadStartCommand;
  mode: "thread.start";
}

interface PreparedReadyTurnSubmitCommand {
  command: TurnSubmitCommand;
  mode: "turn.submit";
}

type PreparedReadyThreadTurnCommand =
  | PreparedThreadStartCommand
  | PreparedReadyTurnSubmitCommand;

const threadStartRequestDeduper = createAsyncDeduper<string, void>();
const threadStopRequestDeduper = createAsyncDeduper<string, void>();

type InFlightThreadRpcKind =
  | "thread.start"
  | "thread.start.title-sync"
  | "thread.stop"
  | "thread.storage.delete";

class InFlightRpcGuard {
  private readonly held = new Set<string>();

  private key(threadId: string, kind: InFlightThreadRpcKind): string {
    return `${kind}:${threadId}`;
  }

  claim(threadId: string, kind: InFlightThreadRpcKind): boolean {
    const key = this.key(threadId, kind);
    if (this.held.has(key)) {
      return false;
    }
    this.held.add(key);
    return true;
  }

  release(threadId: string, kind: InFlightThreadRpcKind): void {
    this.held.delete(this.key(threadId, kind));
  }

  isHeld(threadId: string, kind: InFlightThreadRpcKind): boolean {
    return this.held.has(this.key(threadId, kind));
  }
}

const inFlightThreadRpcGuard = new InFlightRpcGuard();

export function hasLiveThreadStartInFlight(threadId: string): boolean {
  return inFlightThreadRpcGuard.isHeld(threadId, "thread.start");
}

export function hasLiveThreadStopInFlight(threadId: string): boolean {
  return inFlightThreadRpcGuard.isHeld(threadId, "thread.stop");
}

interface ThreadStartSuccessActivationArgs {
  commandStartedAt: number;
  providerThreadId: string;
  threadId: string;
}

interface HasThreadInterruptedEventAtOrAfterArgs {
  createdAt: number;
  threadId: string;
}

interface RequestThreadStopArgs extends Omit<ThreadStopCommandArgs, "intent"> {
  interruptionReason: SystemThreadInterruptedReason;
  memory?: SystemThreadInterruptedEventData["memory"];
  archived?: true;
}

const AWAITED_THREAD_STOP_TIMEOUT_MS = 60_000;
// How long Stop waits on a confirming stop before answering. Short, so both
// tries fit inside the CLI's 75-second request timeout.
const THREAD_STOP_CONFIRM_WAIT_MS = 10_000;

const MEMORY_LIMIT_STOP_DETAIL =
  "Thread stopped because it used over half of the computer's memory";

interface RequestThreadStopForCurrentStateEnvironment {
  hostId: string;
  id: string;
}

type RequestThreadStopForCurrentStateDeps =
  LoggedPendingInteractionWorkSessionDeps;

interface RequestThreadStopForCurrentStateThread {
  environmentId: string | null;
  id: string;
  status: ThreadStatus;
}

interface RequestPreStartThreadStopResult {
  abandonedProvider: boolean;
  cancelHostId: string | null;
  environmentId: string | null;
  finalized: boolean;
}

interface ProvisioningInterruptedThread {
  environmentId: string | null;
  id: string;
}

interface FinalizeStoppedThreadArgs {
  providerCheckpointId?: string;
  threadId: string;
}

interface InterruptActiveTurnForThreadArgs {
  activeTurnId: string;
  environmentId: string | null;
  providerCheckpointId?: string;
  reason: SystemThreadInterruptedReason;
  threadId: string;
}

interface InterruptActiveThreadArgs {
  environmentId: string | null;
  threadId: string;
}

interface InterruptActiveThreadsArgs {
  cause?: "host-connection-lost";
  reason: SystemThreadInterruptedReason;
  threads: readonly InterruptActiveThreadArgs[];
}

interface InterruptActiveThreadsForHostArgs {
  cause?: "host-connection-lost";
  hostId: string;
  reason: SystemThreadInterruptedReason;
}

interface InterruptedActiveThreadResult {
  failureEventAppended: boolean;
  interruptedTurnId: string | null;
  threadId: string;
}

interface InterruptActiveThreadsResult {
  threads: InterruptedActiveThreadResult[];
}

interface ReconcileDaemonReportedThreadsArgs {
  activeThreadIds: readonly string[];
  /** Listed only because their turn's end is still on its way (#2636). */
  turnEndedThreadIds: readonly string[];
  hostId: string;
  sessionId: string;
  sameDaemonInstance: boolean;
}

interface DispatchSettledArchivedThreadProviderArchiveCommandArgs {
  threadId: string;
}

interface ThreadCommandResultSettlementDeps {
  db: DbTransaction;
  hub: DbNotifier;
  logger: AppDeps["logger"];
  providerRegistry: AppDeps["providerRegistry"];
}

interface SettleThreadCommandFailureArgs {
  command: ThreadFailureCommand;
  deps: ThreadCommandResultSettlementDeps;
  report: ThreadFailureResultReport;
}

interface SettleThreadStartCommandResultArgs {
  command: ThreadStartCommand;
  deps: FinalizeStoppedThreadTransactionDeps &
    Pick<AppDeps, "providerRegistry">;
  execution: HostDaemonCommandExecutionRecord;
  report: ThreadStartCommandResultReport;
}

interface SettleTurnSubmitCommandResultArgs {
  command: TurnSubmitCommand;
  deps: ThreadCommandResultSettlementDeps;
  execution: HostDaemonCommandExecutionRecord;
  report: TurnSubmitCommandResultReport;
}

interface SettleThreadStopCommandResultArgs {
  command: ThreadStopCommand;
  deps: FinalizeStoppedThreadTransactionDeps;
  execution: HostDaemonCommandExecutionRecord;
  report: ThreadStopCommandResultReport;
}

interface SettleThreadStorageDeleteCommandResultArgs {
  command: ThreadStorageDeleteCommand;
  deps: FinalizeStoppedThreadTransactionDeps;
  execution: HostDaemonCommandExecutionRecord;
  report: ThreadStorageDeleteCommandResultReport;
}

interface SettleThreadPlanCancelCommandResultArgs {
  command: ThreadPlanCancelCommand;
  deps: FinalizeStoppedThreadTransactionDeps;
  execution: HostDaemonCommandExecutionRecord;
  report: ThreadPlanCancelCommandResultReport;
}

type RuntimeThreadInterruptionReason =
  | SystemThreadInterruptedReason
  | "host-connection-lost";

interface RuntimeThreadInterruptionPolicy {
  readonly lifecycleEvent: ThreadLifecycleEvent;
  readonly pendingInteractionStopReason: string;
  readonly commandFailureMessage: string | null;
  readonly commandFailureDetail: string;
}

const INTERRUPTION_POLICY: Record<
  RuntimeThreadInterruptionReason,
  RuntimeThreadInterruptionPolicy
> = {
  "manual-stop": {
    lifecycleEvent: { type: "stop.settled" },
    pendingInteractionStopReason: "Thread stopped by user request",
    commandFailureMessage: null,
    commandFailureDetail: "Thread stopped by user request",
  },
  "memory-limit": {
    lifecycleEvent: { type: "stop.settled" },
    pendingInteractionStopReason: MEMORY_LIMIT_STOP_DETAIL,
    commandFailureMessage: null,
    commandFailureDetail: MEMORY_LIMIT_STOP_DETAIL,
  },
  "host-daemon-restarted": {
    lifecycleEvent: { type: "run.failed" },
    pendingInteractionStopReason:
      "Host daemon restarted while awaiting user interaction",
    commandFailureMessage:
      "Thread interrupted because the host daemon disconnected",
    commandFailureDetail: "Please retry the thread to continue.",
  },
  "host-connection-lost": {
    lifecycleEvent: { type: "run.failed" },
    pendingInteractionStopReason:
      "Connection to host was lost while awaiting user interaction",
    commandFailureMessage:
      "Thread interrupted because the connection to the host was lost",
    commandFailureDetail: "Please retry the thread to continue.",
  },
  "provider-turn-idle": {
    lifecycleEvent: { type: "run.failed" },
    pendingInteractionStopReason:
      "Thread stopped after the provider stopped sending progress",
    commandFailureMessage:
      "Live runtime work failed because the provider stopped sending progress",
    commandFailureDetail:
      "Provider stopped sending progress while the thread was running",
  },
};

interface DispatchThreadStartFromRequestArgs {
  command: ThreadStartCommand;
  provisioningId: string | null;
  sourceThreadStatus: ThreadStatus;
  threadId: string;
}

type ThreadStartDispatchDisposition = "blocked" | "started";

interface DispatchThreadStartFromRequestResult {
  completedProvisionSequence: number | null;
  disposition: ThreadStartDispatchDisposition;
}

interface ThreadLifecycleReadDeps {
  db: DbQueryConnection;
}

interface ThreadLifecycleTransactionDeps extends ThreadLifecycleReadDeps {
  db: DbTransaction;
  hub: DbNotifier;
  liveStreamBuffer?: AppDeps["liveStreamBuffer"];
  logger: AppDeps["logger"];
}

interface FinalizeStoppedThreadTransactionDeps extends ThreadLifecycleTransactionDeps {
  config: AppDeps["config"];
  pendingInteractions: AppDeps["pendingInteractions"];
}

interface ApplyActiveTurnInterruptionArgs {
  activeTurnId: string;
  environmentId: string | null;
  providerCheckpointId?: string;
  providerThreadId: string | null;
  reason: SystemThreadInterruptedReason;
  threadId: string;
}

interface MarkThreadStopRequestedWithEventArgs {
  reason: SystemThreadInterruptedReason;
  threadId: string;
  memory?: SystemThreadInterruptedEventData["memory"];
  archived?: true;
}

function hasActiveThreadProvisioningContext(
  deps: ThreadLifecycleReadDeps,
  threadId: string,
): boolean {
  return getThreadProvisionContext(deps.db, threadId) !== null;
}

function hasStoredEvent(
  db: DbQueryConnection,
  ...conditions: (SQL | undefined)[]
): boolean {
  return (
    db
      .select({ id: events.id })
      .from(events)
      .where(and(...conditions))
      .limit(1)
      .get() !== undefined
  );
}

function buildProvisioningStoppedEntry(): ProvisioningTranscriptEntry {
  return {
    type: "step",
    key: "provisioning-stopped",
    text: "Provisioning stopped by user request",
    status: "completed",
    startedAt: Date.now(),
  };
}

function appendProvisioningInterruptedEventInTransaction(
  deps: ThreadLifecycleTransactionDeps,
  thread: ProvisioningInterruptedThread,
): void {
  const currentThread = getThread(deps.db, thread.id);
  const context = getThreadProvisionContext(deps.db, thread.id);
  if (!currentThread || !context) {
    return;
  }
  const environmentId = context.state.environmentId ?? thread.environmentId;
  if (context.state.provisionEventSequence === null) {
    return;
  }

  appendThreadProvisioningEventInTransaction(deps.db, {
    threadId: thread.id,
    environmentId,
    provisioningId: context.state.provisioningId,
    status: "cancelled",
    entries: [buildProvisioningStoppedEntry()],
  });
  deps.hub.notifyThread(thread.id, ["events-appended"], {
    eventTypes: ["system/thread-provisioning"],
  });
}

function appendThreadInterruptedEventIfMissingInTransaction(
  deps: ThreadLifecycleTransactionDeps,
  args: MarkThreadStopRequestedWithEventArgs,
): boolean {
  if (
    hasStoredEvent(
      deps.db,
      eq(events.threadId, args.threadId),
      eq(events.type, "system/thread/interrupted"),
    )
  ) {
    return false;
  }
  appendThreadInterruptedEventInTransaction(deps.db, {
    threadId: args.threadId,
    reason: args.reason,
    liveStreamBuffer: deps.liveStreamBuffer,
  });
  deps.hub.notifyThread(args.threadId, ["events-appended"], {
    eventTypes: ["system/thread/interrupted"],
  });
  return true;
}

function markThreadStoppingWithEventInTransaction(
  deps: ThreadLifecycleTransactionDeps,
  args: MarkThreadStopRequestedWithEventArgs,
): boolean {
  const outcome = applyLoggedThreadLifecycleEventInTransaction(deps, {
    event: { type: "stop.requested" },
    threadId: args.threadId,
  });
  if (!outcome.applied) {
    return false;
  }
  // A new stop starts with nothing left to confirm from an earlier one.
  unconfirmedThreadStops.delete(args.threadId);
  deps.hub.notifyThread(args.threadId, ["status-changed"]);
  appendThreadInterruptedEventInTransaction(deps.db, {
    threadId: args.threadId,
    reason: args.reason,
    memory: args.memory,
    archived: args.archived,
    liveStreamBuffer: deps.liveStreamBuffer,
  });
  deps.hub.notifyThread(args.threadId, ["events-appended"], {
    eventTypes: ["system/thread/interrupted"],
  });
  return true;
}

function applyActiveTurnInterruptionInTransaction(
  deps: ThreadLifecycleTransactionDeps,
  args: ApplyActiveTurnInterruptionArgs,
): boolean {
  appendThreadEventInTransaction(deps.db, {
    threadId: args.threadId,
    environmentId: args.environmentId,
    providerThreadId: args.providerThreadId,
    type: "turn/completed",
    scope: turnScope(args.activeTurnId),
    data: {
      providerThreadId: args.providerThreadId,
      status: "interrupted",
      ...(args.providerCheckpointId !== undefined
        ? { providerCheckpointId: args.providerCheckpointId }
        : {}),
    },
  });
  const appendedThreadInterruptedEvent =
    appendThreadInterruptedEventIfMissingInTransaction(deps, args);
  applyLoggedThreadLifecycleEventInTransaction(deps, {
    event: INTERRUPTION_POLICY[args.reason].lifecycleEvent,
    threadId: args.threadId,
  });
  return appendedThreadInterruptedEvent;
}

export function dispatchSettledArchivedThreadProviderArchiveCommand(
  deps: CommandResultSideEffectsDeps,
  args: DispatchSettledArchivedThreadProviderArchiveCommandArgs,
): boolean {
  const thread = getThread(deps.db, args.threadId);
  if (!thread || thread.status === "active" || thread.status === "stopping") {
    return false;
  }
  if (hasLiveThreadStartInFlight(thread.id)) {
    return false;
  }

  return dispatchArchivedThreadProviderArchiveCommand(deps, {
    threadId: thread.id,
  });
}

function getThreadFailureCommandErrorScope(
  command: ThreadFailureCommand,
): ThreadEventScope {
  if (command.type !== "turn.submit") {
    return threadScope();
  }

  return command.target.mode !== "start" && command.target.expectedTurnId
    ? turnScope(command.target.expectedTurnId)
    : threadScope();
}

function hasExpectedTurnCompletedEvent(
  deps: ThreadCommandResultSettlementDeps,
  command: ThreadFailureCommand,
): boolean {
  if (command.type !== "turn.submit" || command.target.mode === "start") {
    return false;
  }
  const turnId = command.target.expectedTurnId;
  if (!turnId) {
    return false;
  }

  return hasStoredEvent(
    deps.db,
    eq(events.threadId, command.threadId),
    eq(events.turnId, turnId),
    eq(events.type, "turn/completed"),
  );
}

function hasTerminalClientTurnRequestEvent(
  deps: ThreadCommandResultSettlementDeps,
  command: ThreadFailureCommand,
): boolean {
  if (command.type !== "turn.submit") {
    return false;
  }

  return hasStoredEvent(
    deps.db,
    eq(events.threadId, command.threadId),
    or(
      and(
        eq(events.type, "turn/input/accepted"),
        sql`json_extract(${events.data}, '$.clientRequestId') = ${command.requestId}`,
      ),
      and(
        eq(events.type, "client/turn/rejected"),
        sql`json_extract(${events.data}, '$.requestId') = ${command.requestId}`,
      ),
    ),
  );
}

function hasClientTurnRequestedAfter(
  deps: ThreadLifecycleReadDeps,
  args: HasThreadInterruptedEventAtOrAfterArgs,
): boolean {
  const latest = deps.db
    .select({ createdAt: events.createdAt })
    .from(events)
    .where(
      and(
        eq(events.threadId, args.threadId),
        eq(events.type, "client/turn/requested"),
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(1)
    .get();
  return latest !== undefined && latest.createdAt > args.createdAt;
}

function hasThreadInterruptedEventAtOrAfter(
  deps: ThreadLifecycleReadDeps,
  args: HasThreadInterruptedEventAtOrAfterArgs,
): boolean {
  return hasStoredEvent(
    deps.db,
    eq(events.threadId, args.threadId),
    eq(events.type, "system/thread/interrupted"),
    gte(events.createdAt, args.createdAt),
  );
}

function isThreadStartActivationStale(
  deps: ThreadLifecycleReadDeps,
  args: ThreadStartSuccessActivationArgs,
): boolean {
  return (
    hasThreadInterruptedEventAtOrAfter(deps, {
      createdAt: args.commandStartedAt,
      threadId: args.threadId,
    }) ||
    hasStoredEvent(
      deps.db,
      eq(events.threadId, args.threadId),
      eq(events.providerThreadId, args.providerThreadId),
      eq(events.type, "turn/completed"),
      gte(events.createdAt, args.commandStartedAt),
    )
  );
}

function lifecycleEventForSuccessfulThreadStart(
  command: ThreadStartCommand,
): ThreadLifecycleEvent {
  if (command.fork && command.input.length === 0) {
    return { type: "run.succeeded" };
  }
  return { type: "run.started" };
}

function shouldAutoSendQueuedMessagesAfterThreadStart(
  command: ThreadStartCommand,
): boolean {
  return command.fork !== null && command.input.length === 0;
}

function recordEmptyThreadStartProviderSessionInTransaction(
  args: SettleThreadStartCommandResultArgs & { thread: Thread },
): void {
  if (
    !args.report.ok ||
    !shouldAutoSendQueuedMessagesAfterThreadStart(args.command)
  ) {
    return;
  }
  appendThreadEventInTransaction(args.deps.db, {
    threadId: args.thread.id,
    environmentId: args.command.environmentId,
    providerThreadId: args.report.result.providerThreadId,
    type: "system/thread-provisioning",
    scope: threadScope(),
    data: {
      provisioningId: `thread-start:${args.execution.id}`,
      status: "completed",
      environmentId: args.command.environmentId,
      entries: [],
    },
  });
}

/** ACP agents' own auth errors name no fix (#1160): those that declare a sign-in command get its hint. */
export function offersSignIn(
  registry: Pick<ProviderRegistryService, "get">,
  providerId: string,
): boolean {
  return registry.get(providerId)?.info.strings?.signInCommand !== undefined;
}

/** A signed-out agent's failure gains its sign-in hint, e.g. `agy acp --login`. */
function threadFailureMessage(
  deps: ThreadCommandResultSettlementDeps,
  providerId: string,
  report: ThreadFailureResultReport,
): string {
  const strings = deps.providerRegistry.get(providerId)?.info.strings;
  // Cursor's own error already names its command; agy's and Grok's don't.
  const hint =
    report.errorCode === "auth_required" &&
    strings?.signInCommand !== undefined &&
    !report.errorMessage.includes(strings.signInCommand)
      ? strings.signInHint
      : undefined;
  return hint === undefined
    ? report.errorMessage
    : `${report.errorMessage.replace(/\.$/u, "")}. ${hint}`;
}

/**
 * The host only says the folder is missing. For a Cloudroom worktree it didn't
 * park or remove, say where its work is and how to go on (#1969).
 */
function vanishedWorktreeMessage(
  deps: ThreadCommandResultSettlementDeps,
  environmentId: string | null,
): string | null {
  const row =
    environmentId === null ? null : getEnvironment(deps.db, environmentId);
  if (
    row === null ||
    row.environmentProviderId !== DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree ||
    !row.providerOwnsPath ||
    row.parkedAt !== null ||
    row.teardownStatus !== null ||
    row.path === null ||
    row.branchName === null
  )
    return null;
  return `This thread's worktree folder is missing or can't be reached: ${row.path}. Its committed work is on branch ${row.branchName}. If the folder was moved, put it back; if it was deleted, its uncommitted changes are gone. To continue in a new thread, use New Thread → Worktree → Branch from ${row.branchName}.`;
}

/**
 * An ACP agent refused the model it listed, so its list changed: list the
 * thread's folder again now, past every cache. The push makes the picker drop
 * the model (#1236).
 */
function refreshRejectedModelCatalog(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: { environmentId: string; providerId: string; model: string | null },
): void {
  const environment = getEnvironment(deps.db, args.environmentId);
  const provider = deps.providerRegistry.get(args.providerId)?.info;
  if (environment === null || provider === undefined) return;
  const { hostId } = environment;
  void deps.lifecycleDedupers.providerModelCatalogs
    .refreshRefusedModel(deps, {
      hostId,
      provider,
      model: args.model,
      cwd: environment.path,
      fresh: true,
    })
    .catch((error: unknown) =>
      deps.logger.warn(
        { hostId, ...runtimeErrorLogFields(deps.config, error) },
        "Provider model catalog refresh after a rejected model failed",
      ),
    );
}

function settleThreadCommandFailure(
  args: SettleThreadCommandFailureArgs,
): CommandResultSideEffectsResult {
  const thread = getThread(args.deps.db, args.command.threadId);
  if (!thread || thread.deletedAt !== null) {
    return emptyCommandResultSideEffects();
  }
  // Runs on every return below, so an early one never drops the refresh.
  const modelRefresh: CommandResultPostCommitAction[] = [];
  if (args.report.errorCode === "model_rejected") {
    const rejected = {
      environmentId: args.command.environmentId,
      providerId: thread.providerId,
      model: args.command.options.model ?? null,
    };
    modelRefresh.push({
      run: (deps) => refreshRejectedModelCatalog(deps, rejected),
    });
  }
  const postCommitActions: CommandResultPostCommitAction[] = [...modelRefresh];
  const vanished =
    args.report.errorCode === "path_not_found"
      ? vanishedWorktreeMessage(args.deps, thread.environmentId)
      : null;
  const errorMessage =
    vanished ??
    threadFailureMessage(args.deps, thread.providerId, args.report);
  // The failed message may never have reached the agent, so the next one carries the custom instructions again.
  if (carriesCustomInstructions(args.command.input)) {
    markCustomInstructionsLost(args.deps.db, thread.id);
  }
  if (
    args.command.type === "turn.submit" &&
    args.report.errorCode === "command_timeout"
  ) {
    return { postCommitActions: modelRefresh };
  }
  if (hasTerminalClientTurnRequestEvent(args.deps, args.command)) {
    return { postCommitActions: modelRefresh };
  }
  if (args.command.type === "turn.submit") {
    appendThreadEventInTransaction(args.deps.db, {
      threadId: thread.id,
      environmentId: thread.environmentId,
      type: "client/turn/rejected",
      scope: threadScope(),
      data: {
        requestId: args.command.requestId,
        reason: args.report.errorCode,
        message: errorMessage,
      },
    });
    if (isStandaloneBuiltinCompactCommand(args.command.input)) {
      const threadId = thread.id;
      postCommitActions.push({
        run: (deps) =>
          failRefusedCompactFollowUp(deps, { threadId, error: errorMessage }),
      });
    }
  }
  if (hasExpectedTurnCompletedEvent(args.deps, args.command)) {
    return { postCommitActions: modelRefresh };
  }
  // A refused mode switch leaves the turn running. A thread_command_failed
  // event would also suppress the parent's notice if that turn later fails.
  const modeRejected =
    args.command.type === "turn.submit" &&
    args.report.errorCode === "steer_mode_rejected";
  const message = modeRejected
    ? "Your message was not sent. The agent can't change modes during a turn."
    : `Command ${args.report.type} failed`;
  appendSystemErrorEventInTransaction(args.deps, {
    threadId: thread.id,
    environmentId: thread.environmentId,
    code: modeRejected ? args.report.errorCode : "thread_command_failed",
    cause: args.report.errorCode,
    message,
    detail: errorMessage,
    scope: getThreadFailureCommandErrorScope(args.command),
  });
  if (modeRejected) {
    if (
      isParentNotifiableChildThread(thread) &&
      thread.archivedAt === null &&
      !(thread.visibility === "hidden" &&
        getThread(args.deps.db, thread.parentThreadId)?.visibility === "visible") &&
      hasStoredEvent(
        args.deps.db,
        eq(events.threadId, thread.id),
        eq(events.type, "client/turn/requested"),
        sql`json_extract(${events.data}, '$.requestId') = ${args.command.requestId}`,
        sql`json_extract(${events.data}, '$.senderThreadId') = ${thread.parentThreadId}`,
      )
    ) {
      postCommitActions.push({
        run: (deps) =>
          queueChildThreadListNotice(
            deps,
            thread.parentThreadId,
            [{ child: thread, text: " could not switch modes during its turn." }],
            "Your message was not sent. Send it again after the turn ends.",
          ),
      });
    }
    return { postCommitActions };
  }
  // Stop ended the send: the notice says the message was not sent, and the Stop settles the thread, not a failure.
  if (args.report.errorCode === "stopped_before_send") {
    return { postCommitActions };
  }
  const outcome = applyLoggedThreadLifecycleEventInTransaction(args.deps, {
    event: { type: "run.failed" },
    threadId: thread.id,
  });
  if (outcome.applied) {
    args.deps.hub.notifyThread(thread.id, ["status-changed"]);
  }
  if (isParentNotifiableChildThread(thread)) {
    const parentThreadId = thread.parentThreadId;
    postCommitActions.push({
      // Checked after commit, so a rolled-back failure never counts as told.
      run: async (deps) => {
        if (!isFirstFailureReportSinceStatusChange(thread.id)) return;
        await queueChildThreadTurnNotificationBestEffort(deps, {
          childThread: thread,
          failureReason: vanished ?? args.report.errorMessage,
          parentThreadId,
          turnStatus: "failed",
        });
      },
    });
  }
  return { postCommitActions };
}

export function settleThreadStartCommandResult(
  args: SettleThreadStartCommandResultArgs,
): CommandResultSideEffectsResult {
  const postCommitActions: CommandResultPostCommitAction[] = [];
  const thread = getThread(args.deps.db, args.command.threadId);
  if (!thread) {
    return emptyCommandResultSideEffects();
  }
  if (!args.report.ok) {
    // A stop supersedes a start whose failure arrives after reconnecting.
    if (
      hasThreadInterruptedEventAtOrAfter(args.deps, {
        createdAt: args.execution.createdAt,
        threadId: thread.id,
      })
    ) {
      return emptyCommandResultSideEffects();
    }
    // The host refused this start before touching the live turn it competed
    // with, so that turn's own end settles the thread: its result stands and
    // the parent hears no false failure. Its message waits on the queue for
    // that turn instead of being lost; an edit's is not resent (#1584).
    if (args.report.errorCode === "turn_busy") {
      const queued =
        args.command.replacesProviderThreadId === undefined
          ? requeueRefusedTurnRequest(args.deps, {
              requestId: args.command.requestId,
              threadId: thread.id,
            })
          : null;
      if (queued === null) return emptyCommandResultSideEffects();
      if (carriesCustomInstructions(args.command.input)) {
        markCustomInstructionsLost(args.deps.db, thread.id);
      }
      postCommitActions.push({
        run: (deps) => {
          emitPluginMessageQueued(queued);
          requestQueuedMessageDispatch(deps, {
            kind: "thread-ready",
            threadId: thread.id,
          });
        },
      });
      return { postCommitActions };
    }
    clearThreadProvisionSchedule(thread.id);
    // The host came back reporting this thread live, so the start arrived.
    if (
      args.report.errorCode === HOST_CONNECTION_INTERRUPTED &&
      thread.status === "active"
    ) {
      return emptyCommandResultSideEffects();
    }
    return settleThreadCommandFailure({
      command: args.command,
      deps: args.deps,
      report: args.report,
    });
  }

  const shouldSyncTitle =
    thread.title !== null &&
    inFlightThreadRpcGuard.isHeld(thread.id, "thread.start.title-sync");
  clearThreadProvisionSchedule(thread.id);
  const currentThread = getThread(args.deps.db, args.command.threadId);
  if (currentThread && currentThread.deletedAt !== null) {
    finalizeStoppedThreadInTransaction(args.deps, {
      threadId: currentThread.id,
    });
    return { postCommitActions };
  }
  if (
    currentThread &&
    !isThreadStartActivationStale(args.deps, {
      commandStartedAt: args.execution.createdAt,
      providerThreadId: args.report.result.providerThreadId,
      threadId: currentThread.id,
    })
  ) {
    const lifecycleEvent = lifecycleEventForSuccessfulThreadStart(args.command);
    recordEmptyThreadStartProviderSessionInTransaction({
      ...args,
      thread: currentThread,
    });
    const outcome = applyLoggedThreadLifecycleEventInTransaction(args.deps, {
      event: lifecycleEvent,
      threadId: currentThread.id,
    });
    if (outcome.applied) {
      args.deps.hub.notifyThread(currentThread.id, ["status-changed"]);
      if (shouldAutoSendQueuedMessagesAfterThreadStart(args.command)) {
        postCommitActions.push({
          run: async (deps) => {
            const { runQueuedMessageDispatch } =
              await import("./queued-message-dispatch.js");
            await runQueuedMessageDispatch(deps, {
              kind: "thread-ready",
              threadId: currentThread.id,
            });
          },
        });
      }
    }
  }
  const threadTitle = thread.title;
  if (threadTitle && shouldSyncTitle) {
    postCommitActions.push({
      run: (deps) =>
        dispatchThreadRenameCommand(deps, {
          environment: {
            id: args.command.environmentId,
            hostId: args.execution.hostId,
          },
          providerId: thread.providerId,
          threadId: thread.id,
          title: threadTitle,
        }),
    });
  }
  return { postCommitActions };
}

const CANNOT_STEER_COMPACT_TURN_ERROR = /\bcannot steer a compact turn\b/i;

export function settleTurnSubmitCommandResult(
  args: SettleTurnSubmitCommandResultArgs,
): CommandResultSideEffectsResult {
  if (!args.report.ok) {
    const stoppedSteer =
      args.report.errorCode === "stopped_before_send" &&
      args.command.target.mode !== "start";
    const requeueBusy =
      args.report.errorCode === "turn_busy" ||
      CANNOT_STEER_COMPACT_TURN_ERROR.test(args.report.errorMessage);
    // Requeue steers/autos that hit a compact turn, a still-starting turn, or a
    // Stop before send, instead of failing the thread or dropping the message.
    if (requeueBusy || stoppedSteer) {
      const thread = getThread(args.deps.db, args.command.threadId);
      if (
        !thread ||
        thread.deletedAt !== null ||
        hasTerminalClientTurnRequestEvent(args.deps, args.command)
      ) {
        return emptyCommandResultSideEffects();
      }
      appendThreadEventInTransaction(args.deps.db, {
        threadId: thread.id,
        environmentId: thread.environmentId,
        type: "client/turn/rejected",
        scope: threadScope(),
        data: {
          requestId: args.command.requestId,
          reason: stoppedSteer ? "stopped_before_send" : "turn_busy",
          message: args.report.errorMessage,
        },
      });
      args.deps.hub.notifyThread(thread.id, ["events-appended"]);
      if (carriesCustomInstructions(args.command.input)) {
        markCustomInstructionsLost(args.deps.db, thread.id);
      }
      const queued = requeueRefusedTurnRequest(args.deps, {
        requestId: args.command.requestId,
        threadId: thread.id,
        waitingOn: { kind: "thread-busy" },
      });
      const postCommitActions: CommandResultPostCommitAction[] = [
        {
          run: (deps) => {
            if (queued !== null) emitPluginMessageQueued(queued);
            if (!stoppedSteer) {
              requestQueuedMessageDispatch(deps, {
                kind: "thread-ready",
                threadId: thread.id,
              });
            }
          },
        },
      ];
      return { postCommitActions };
    }
    const result = settleThreadCommandFailure({
      command: args.command,
      deps: args.deps,
      report: args.report,
    });
    if (lostSession(args.command.resumeContext.providerId, args.report.errorMessage)) {
      const { requestId, resumeContext, threadId } = args.command;
      result.postCommitActions.push({
        run: async (deps) => {
          const { continueInFreshSession } =
            await import("./thread-harness-switch.js");
          await continueInFreshSession(
            deps,
            threadId,
            resumeContext.providerThreadId,
            { turnRequestId: requestId, sendAt: null, reason: "New session" },
            true,
          ).catch(() => {});
        },
      });
    }
    return result;
  }
  return emptyCommandResultSideEffects();
}

export function ensureThreadCanStartRequest(thread: Thread): void {
  if (isPreStartThreadStatus(thread.status)) {
    throwThreadNotWritable(
      thread,
      "still_starting",
      "Thread is still starting",
    );
  }
}

export async function prepareReadyThreadTurnCommand(
  deps: LoggedWorkSessionDeps,
  args: ThreadStartCommandArgs,
): Promise<PreparedReadyThreadTurnCommand> {
  await ensureHostSessionReadyForWork(deps, {
    hostId: args.environment.hostId,
  });
  const providerThreadId = getLastProviderThreadId(deps, args.thread.id);
  if (providerThreadId) {
    const preparedCommand = await prepareTurnSubmitCommandPayload(deps, {
      environment: args.environment,
      execution: args.execution,
      input: args.input,
      ...(args.inputGroups !== undefined
        ? { inputGroups: args.inputGroups }
        : {}),
      permissionEscalation: args.permissionEscalation,
      providerThreadId,
      target: { mode: "start" },
      thread: args.thread,
    });
    return {
      command: addRequestIdToTurnSubmitCommandPayload({
        preparedCommand,
        requestId: args.requestId,
      }),
      mode: "turn.submit",
    };
  }

  return {
    command: await buildThreadStartCommand(deps, {
      ...args,
      fork: args.fork ?? pendingImportFork(deps.db, args.thread.id),
    }),
    mode: "thread.start",
  };
}

export function settleThreadStopCommandResult(
  args: SettleThreadStopCommandResultArgs,
): CommandResultSideEffectsResult {
  // An ack settles only the turn it stopped. A turn asked for since the
  // command left means that stop already settled another way, and settling
  // now would end the new turn (#917).
  if (
    hasClientTurnRequestedAfter(args.deps, {
      createdAt: args.execution.createdAt,
      threadId: args.command.threadId,
    })
  ) {
    return emptyCommandResultSideEffects();
  }
  if (args.report.ok) {
    settleDanglingBackgroundTasksForStoppedThreadInTransaction(args.deps, {
      threadId: args.command.threadId,
    });
  }

  if (args.command.intent === "release") {
    return emptyCommandResultSideEffects();
  }

  if (!args.report.ok) {
    if (args.report.errorCode !== "unknown_environment") {
      return emptyCommandResultSideEffects();
    }

    const notice = finalizeStoppedThreadInTransaction(args.deps, {
      threadId: args.command.threadId,
    });
    return {
      postCommitActions: [
        ...(notice ? [notice] : []),
        drainQueuedMessagesAfterStopAction(args.command.threadId),
      ],
    };
  }

  const notice = finalizeStoppedThreadInTransaction(args.deps, {
    ...(args.report.result.providerCheckpointId !== null
      ? { providerCheckpointId: args.report.result.providerCheckpointId }
      : {}),
    threadId: args.command.threadId,
  });

  return {
    postCommitActions: [
      ...(notice ? [notice] : []),
      {
        run: (deps) => {
          dispatchSettledArchivedThreadProviderArchiveCommand(deps, {
            threadId: args.command.threadId,
          });
        },
      },
      drainQueuedMessagesAfterStopAction(args.command.threadId),
    ],
  };
}

export function settleThreadStorageDeleteCommandResult(
  args: SettleThreadStorageDeleteCommandResultArgs,
): CommandResultSideEffectsResult {
  if (!args.report.ok) {
    return emptyCommandResultSideEffects();
  }
  settleDanglingBackgroundTasksForStoppedThreadInTransaction(args.deps, {
    threadId: args.command.threadId,
  });
  markThreadStorageDeleted(args.deps.db, {
    threadId: args.command.threadId,
  });
  finalizeStoppedThreadInTransaction(args.deps, {
    ...(args.report.result.providerCheckpointId !== null
      ? { providerCheckpointId: args.report.result.providerCheckpointId }
      : {}),
    threadId: args.command.threadId,
  });
  return emptyCommandResultSideEffects();
}

export function requestThreadStorageDeletion(
  deps: CommandResultSideEffectsDeps,
  thread: Pick<Thread, "environmentId" | "id">,
  environment: { hostId: string; id: string } | null,
): void {
  unconfirmedThreadStops.delete(thread.id);
  deps.pendingInteractions.interruptPendingInteractionsForThreadIds({
    threadIds: [thread.id],
    reason: "thread-deleted",
  });
  if (thread.environmentId === null) {
    deleteLocalChatFileCopies(deps, thread.id);
    markThreadStorageDeleted(deps.db, { threadId: thread.id });
    finalizeStoppedThread(deps, { threadId: thread.id });
    return;
  }
  if (environment === null) {
    deps.logger.warn(
      { environmentId: thread.environmentId, threadId: thread.id },
      "Thread storage deletion environment is unavailable",
    );
    return;
  }
  if (!inFlightThreadRpcGuard.claim(thread.id, "thread.storage.delete")) {
    return;
  }
  void runLiveHostCommand(deps, {
    command: buildThreadStorageDeleteCommand({
      environmentId: environment.id,
      threadId: thread.id,
    }),
    hostId: environment.hostId,
    timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
  })
    .catch((error) => {
      deps.logger.warn(
        { err: error, threadId: thread.id },
        "Thread storage deletion command failed",
      );
    })
    .finally(() => {
      inFlightThreadRpcGuard.release(thread.id, "thread.storage.delete");
    });
}

export function deleteThreadOnMac(deps: AppDeps, thread: Thread): void {
  const deleted = markThreadDeleted(deps.db, deps.hub, { threadId: thread.id });
  if (deleted) {
    discardHeldChildThreadReport(deps, thread.id);
    emitPluginThreadDeleted(deleted);
  }
  void stopSharingDeleted(deps);
  cancelAbandonedProviderCreations(deps, thread.id);
  endTerminals(deps, { threadId: thread.id }, "thread-deleted");
  requestThreadStorageDeletion(
    deps,
    thread,
    thread.environmentId === null
      ? null
      : getEnvironment(deps.db, thread.environmentId),
  );
}

/**
 * The drain a settled stop owes the rows that were waiting on it.
 *
 * A completed turn wakes the queue; a stopped one never did, because the
 * manual-stop pause meant there was nothing for the drain to find. Rows
 * carrying a `stopping` wait are outside that pause — the user asked for them
 * after requesting the stop — so the moment the stop lands is the moment they
 * become dispatchable, and nothing else would tell the queue about it before
 * the next recovery sweep.
 */
function drainQueuedMessagesAfterStopAction(
  threadId: string,
): CommandResultPostCommitAction {
  return {
    run: (deps) => {
      requestQueuedMessageDispatch(deps, { kind: "thread-ready", threadId });
      // The stop ended its background work: a report held for it goes now.
      releaseHeldChildThreadReport(deps, threadId);
    },
  };
}

export function settleThreadPlanCancelCommandResult(
  args: SettleThreadPlanCancelCommandResultArgs,
): CommandResultSideEffectsResult {
  if (!args.report.ok || !args.report.result.cancelled) {
    return emptyCommandResultSideEffects();
  }
  const activeTurnId = getActiveTurnId(args.deps, args.command.threadId);
  if (activeTurnId !== null && activeTurnId !== args.command.expectedTurnId) {
    return emptyCommandResultSideEffects();
  }
  const notice = finalizeStoppedThreadInTransaction(args.deps, {
    threadId: args.command.threadId,
  });
  return { postCommitActions: notice ? [notice] : [] };
}

function dispatchThreadStartFromRequest(
  deps: Pick<AppDeps, "db" | "hub">,
  args: DispatchThreadStartFromRequestArgs,
): DispatchThreadStartFromRequestResult {
  const result: DispatchThreadStartFromRequestResult = deps.db.transaction(
    (tx) => {
      const currentThread = getThread(tx, args.threadId);
      const activeProvisionContext =
        args.sourceThreadStatus === "starting"
          ? getThreadProvisionContext(deps.db, args.threadId)
          : null;
      const isProvisionHandoff = activeProvisionContext !== null;
      if (
        !currentThread ||
        currentThread.deletedAt !== null ||
        currentThread.archivedAt !== null ||
        currentThread.status === "stopping"
      ) {
        return {
          completedProvisionSequence: null,
          disposition: "blocked",
        };
      }

      // A stop, a reconnect that found it running, or a newer request since
      // this start began each change or clear the startup request (#879).
      if (
        (isProvisionHandoff && !isPreStartThreadStatus(currentThread.status)) ||
        (activeProvisionContext?.state.provisioningId ?? null) !==
          args.provisioningId
      ) {
        return {
          completedProvisionSequence: null,
          disposition: "blocked",
        };
      }

      if (activeProvisionContext !== null) {
        tx.update(threads)
          .set({
            startupContext: sql`json_set(${threads.startupContext}, '$.kind', 'dispatched')`,
          })
          .where(
            and(
              eq(threads.id, args.threadId),
              sql`json_extract(${threads.startupContext}, '$.state.provisioningId') = ${activeProvisionContext.state.provisioningId}`,
            ),
          )
          .run();
      }
      let completedProvisionSequence: number | null = null;
      if (
        activeProvisionContext !== null &&
        activeProvisionContext.state.provisionEventSequence !== null
      ) {
        completedProvisionSequence = appendThreadProvisioningEventInTransaction(
          tx,
          {
            threadId: args.threadId,
            environmentId: args.command.environmentId,
            provisioningId: activeProvisionContext.state.provisioningId,
            status: "completed",
            entries: [],
          },
        );
      }

      return {
        completedProvisionSequence,
        disposition: "started",
      };
    },
    { behavior: "immediate" },
  );

  if (result.completedProvisionSequence !== null) {
    deps.hub.notifyThread(args.threadId, ["events-appended"], {
      eventTypes: ["system/thread-provisioning"],
    });
  }
  return result;
}

export async function requestThreadStart(
  deps: CommandResultSideEffectsDeps,
  args: ThreadStartCommandArgs,
): Promise<void> {
  await threadStartRequestDeduper.run(args.thread.id, () =>
    requestThreadStartOnce(deps, args),
  );
}

const threadStartsWaitingForHost = new Set<string>();

/**
 * Nothing is sent yet, so a host whose daemon just dropped gets the rest of
 * the grace. Provisioning runs again when it returns, or fails as offline
 * once the grace ends. The wait never blocks the caller (#879).
 */
async function isHostReadyForThreadStart(
  deps: CommandResultSideEffectsDeps,
  args: ThreadStartCommandArgs,
): Promise<boolean> {
  const { hostId } = args.environment;
  try {
    await ensureHostSessionReadyForWork(deps, {
      hostId,
      refusal: { rerun: true, step: "thread start" },
    });
    return true;
  } catch (error) {
    const waitMs =
      isHostUnavailableApiError(error) &&
      !isSuspendedHostUnavailableError(error)
        ? threadStartHostWaitMs(deps.hub, hostId)
        : null;
    // Nothing was sent: the refusal names the machine and the step (#2733).
    if (waitMs === null || waitMs === 0) throw error;
    const threadId = args.thread.id;
    if (!threadStartsWaitingForHost.has(threadId)) {
      threadStartsWaitingForHost.add(threadId);
      void deps.hub.waitForDaemonForHost(hostId, waitMs).finally(() => {
        threadStartsWaitingForHost.delete(threadId);
        scheduleThreadProvisioningAdvance(deps, threadId);
      });
    }
    return false;
  }
}

async function requestThreadStartOnce(
  deps: CommandResultSideEffectsDeps,
  args: ThreadStartCommandArgs,
): Promise<void> {
  if (hasLiveThreadStartInFlight(args.thread.id)) {
    return;
  }
  const provisioningId =
    args.thread.status === "starting"
      ? (getThreadProvisionContext(deps.db, args.thread.id)?.state
          .provisioningId ?? null)
      : null;

  // Before the build: it reads workspace files from the host.
  if (!(await isHostReadyForThreadStart(deps, args))) {
    return;
  }
  const command = await buildThreadStartCommand(deps, {
    ...args,
  });
  if (hasLiveThreadStartInFlight(args.thread.id)) {
    return;
  }

  const result = dispatchThreadStartFromRequest(deps, {
    command,
    provisioningId,
    sourceThreadStatus: args.thread.status,
    threadId: args.thread.id,
  });
  if (result.disposition === "started") {
    inFlightThreadRpcGuard.claim(args.thread.id, "thread.start");
    if (args.syncGeneratedTitle) {
      inFlightThreadRpcGuard.claim(args.thread.id, "thread.start.title-sync");
    }
    void runLiveHostCommand(deps, {
      command,
      hostId: args.environment.hostId,
      timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
    })
      .catch((error) => {
        deps.logger.warn(
          { err: error, threadId: args.thread.id },
          "Live thread start command failed",
        );
      })
      .finally(() => {
        inFlightThreadRpcGuard.release(args.thread.id, "thread.start");
        inFlightThreadRpcGuard.release(
          args.thread.id,
          "thread.start.title-sync",
        );
        if (getThreadProvisionContext(deps.db, args.thread.id) !== null) {
          scheduleThreadProvisioningAdvance(deps, args.thread.id);
        }
      });
  }
}

function requestThreadStop(
  deps: CommandResultSideEffectsDeps,
  args: RequestThreadStopArgs,
): void {
  if (!markThreadStopRequested(deps, args)) {
    return;
  }
  if (args.archived) {
    // Nobody presses Stop on an archived thread, so its stop is confirmed as Stop's is: an interrupt the host fails
    // or doesn't answer in 60 s becomes an immediate stop. Otherwise it stays stopping for hours, blocking a loop (#4186).
    void runAwaitedThreadStopCommand(deps, {
      command: buildThreadStopCommand({ ...args, intent: "interrupt" }),
      hostId: args.hostId,
      threadId: args.threadId,
    }).catch((error: unknown) =>
      deps.logger.warn(
        { err: error, threadId: args.threadId },
        "Archived thread stop failed",
      ),
    );
    return;
  }
  if (!inFlightThreadRpcGuard.claim(args.threadId, "thread.stop")) {
    return;
  }

  dispatchThreadStopCommand(deps, args);
}

function markThreadStopRequested(
  deps: CommandResultSideEffectsDeps,
  args: RequestThreadStopArgs,
): boolean {
  const notificationBuffer = new NotificationBuffer();
  deps.db.transaction(
    (tx) => {
      markThreadStoppingWithEventInTransaction(
        {
          ...deps,
          db: tx,
          hub: notificationBuffer,
        },
        {
          reason: args.interruptionReason,
          threadId: args.threadId,
          memory: args.memory,
          archived: args.archived,
        },
      );
    },
    { behavior: "immediate" },
  );
  notificationBuffer.flushInto(deps.hub);

  const currentThread = getThread(deps.db, args.threadId);
  if (currentThread?.status !== "stopping") {
    return false;
  }
  deps.pendingInteractions.cancelInFlightResolutionsForThread({
    reason:
      INTERRUPTION_POLICY[args.interruptionReason].pendingInteractionStopReason,
    threadId: args.threadId,
  });
  return true;
}

function dispatchThreadStopCommand(
  deps: CommandResultSideEffectsDeps,
  args: RequestThreadStopArgs,
): void {
  void runLiveHostCommand(deps, {
    command: buildThreadStopCommand({ ...args, intent: "interrupt" }),
    hostId: args.hostId,
    timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
  })
    .catch((error) => {
      deps.logger.warn(
        { err: error, threadId: args.threadId },
        "Live thread stop command failed",
      );
    })
    .finally(() => {
      inFlightThreadRpcGuard.release(args.threadId, "thread.stop");
    });
}

function requestPreStartThreadStop(
  deps: RequestThreadStopForCurrentStateDeps,
  thread: RequestThreadStopForCurrentStateThread,
): void {
  // Stopping a thread abandons the provisioning anything was waiting on, so
  // those waits end here. This runs outside the transaction below because
  // clearing a wait notifies, and it runs first so no row is left waiting on
  // provisioning by an early return inside it.
  requestQueuedMessageDispatch(deps, {
    kind: "provisioning-ended",
    threadId: thread.id,
  });
  const notificationBuffer = new NotificationBuffer();
  const result: RequestPreStartThreadStopResult = deps.db.transaction(
    (tx) => {
      const txDeps = {
        ...deps,
        db: tx,
        hub: notificationBuffer,
      };
      const currentThread = getThread(tx, thread.id);
      if (!currentThread) {
        return {
          abandonedProvider: false,
          cancelHostId: null,
          environmentId: null,
          finalized: true,
        };
      }

      const hasProvisioningContext =
        currentThread.status === "starting" &&
        hasActiveThreadProvisioningContext(deps, currentThread.id);
      if (
        !isPreStartThreadStatus(currentThread.status) &&
        currentThread.status !== "stopping" &&
        !hasProvisioningContext
      ) {
        return {
          abandonedProvider: false,
          cancelHostId: null,
          environmentId: currentThread.environmentId,
          finalized: false,
        };
      }

      if (currentThread.status !== "stopping") {
        markThreadStoppingWithEventInTransaction(txDeps, {
          reason: "manual-stop",
          threadId: currentThread.id,
        });
      }
      const abandonedContext = hasProvisioningContext
        ? getThreadProvisionContext(deps.db, currentThread.id)
        : null;
      const abandonedProvider =
        abandonedContext?.request.environmentIntent.type === "provider" &&
        abandonedContext.state.environmentId === null;
      if (hasProvisioningContext) {
        appendProvisioningInterruptedEventInTransaction(txDeps, currentThread);
      }
      clearThreadProvisionSchedule(currentThread.id);

      const environmentId = currentThread.environmentId;
      const environment =
        environmentId === null ? null : getEnvironment(tx, environmentId);
      const cancellation =
        environment === null
          ? "ready_to_finalize"
          : cancelEnvironmentProvisioningForThreadStopInTransaction(txDeps, {
              environmentId: environment.id,
              threadId: currentThread.id,
            });
      if (cancellation === "awaiting_host_cancel" && environment !== null) {
        return {
          abandonedProvider,
          cancelHostId: environment.hostId,
          environmentId: environment.id,
          finalized: false,
        };
      }

      finalizeStoppedThreadInTransaction(txDeps, {
        threadId: currentThread.id,
      });
      return {
        abandonedProvider,
        cancelHostId: null,
        environmentId,
        finalized: true,
      };
    },
    { behavior: "immediate" },
  );
  notificationBuffer.flushInto(deps.hub);
  if (!result.finalized) {
    deps.pendingInteractions.cancelInFlightResolutionsForThread({
      reason: INTERRUPTION_POLICY["manual-stop"].pendingInteractionStopReason,
      threadId: thread.id,
    });
  }
  if (result.abandonedProvider) {
    cancelAbandonedProviderCreations(deps, thread.id);
  }

  if (!result.finalized && result.environmentId && result.cancelHostId) {
    void advanceEnvironmentProvisioning(deps, {
      environmentId: result.environmentId,
    }).catch((error) =>
      deps.logger.warn(
        { environmentId: result.environmentId, error },
        "Environment cancellation failed",
      ),
    );
  }
}

function hasLiveThreadRuntime(
  deps: ThreadLifecycleReadDeps,
  thread: RequestThreadStopForCurrentStateThread,
): boolean {
  return (
    thread.status === "active" ||
    hasLiveThreadStartInFlight(thread.id) ||
    (thread.status === "stopping" &&
      // The in-memory check first: a retried Stop skips the turn-history read.
      (unconfirmedThreadStops.has(thread.id) ||
        getActiveTurnId(deps, thread.id) !== null))
  );
}

export function requestThreadStopForCurrentState(
  deps: RequestThreadStopForCurrentStateDeps,
  thread: RequestThreadStopForCurrentStateThread,
  environment: RequestThreadStopForCurrentStateEnvironment | null,
  interruptionReason: "manual-stop" | "memory-limit" = "manual-stop",
  memory?: SystemThreadInterruptedEventData["memory"],
): void {
  if (hasLiveThreadRuntime(deps, thread)) {
    if (environment === null) {
      return;
    }
    requestThreadStop(deps, {
      environmentId: environment.id,
      hostId: environment.hostId,
      interruptionReason,
      memory,
      threadId: thread.id,
    });
    return;
  }

  if (
    isPreStartThreadStatus(thread.status) ||
    thread.status === "stopping" ||
    hasActiveThreadProvisioningContext(deps, thread.id)
  ) {
    requestPreStartThreadStop(deps, thread);
  }
}

import { cloudroom, isCloudThread } from "../cloudroom/commands.js";
import { stopSharingDeleted } from "../cloudroom/shares.js";
import { forgetSentMessage } from "../system/first-response-telemetry.js";

export async function stopThreadForCurrentState(
  deps: RequestThreadStopForCurrentStateDeps,
  thread: RequestThreadStopForCurrentStateThread,
  environment: RequestThreadStopForCurrentStateEnvironment | null,
  options?: {
    requireStopped?: true;
    immediate?: boolean;
    releaseMidTurn?: true;
    /** `room-cli thread stop` only: an idle thread's agent tree ends too (#607). */
    endProcesses?: true;
    /** The user's Stop button: the turn ends, the agent stays up for the next message. */
    keepSession?: true;
  },
): Promise<void> {
  forgetSentMessage(thread.id);
  // Work sent after the stop begins keeps its jobs (#607).
  const release = { ...options, startsSent: countThreadStartsSent(thread.id) };
  const target = getThread(deps.db, thread.id);
  if (target && isCloudThread(target)) {
    // Like local Stop: end browser control without closing the agent's pages (#1383).
    await Promise.all([cloudroom(deps).control(thread.id, "stop"), revokeThreadDesktopBrowserControl(deps, thread.id)]);
    return;
  }
  if (options?.immediate) {
    if (!environment) throw new Error("Cannot confirm local stop without its environment");
    const args: RequestThreadStopArgs = { threadId: thread.id, environmentId: environment.id, hostId: environment.hostId, interruptionReason: "manual-stop", immediate: true };
    markThreadStopRequested(deps, args);
    await Promise.all([
      runAwaitedThreadStopCommand(deps, { threadId: thread.id, hostId: environment.hostId, requireStopped: true, command: buildThreadStopCommand({ ...args, intent: "interrupt" }) }),
      revokeThreadDesktopBrowserControl(deps, thread.id),
    ]);
    return;
  }
  await Promise.all([
    stopLocalThreadRuntime(deps, thread, environment, release),
    revokeThreadDesktopBrowserControl(deps, thread.id),
  ]);
}

async function stopLocalThreadRuntime(
  deps: RequestThreadStopForCurrentStateDeps,
  thread: RequestThreadStopForCurrentStateThread,
  environment: RequestThreadStopForCurrentStateEnvironment | null,
  release: NonNullable<Parameters<typeof stopThreadForCurrentState>[3]> & {
    startsSent: number;
  },
): Promise<void> {
  if (hasLiveThreadRuntime(deps, thread)) {
    if (environment === null) {
      return;
    }
    const args: RequestThreadStopArgs = {
      environmentId: environment.id,
      hostId: environment.hostId,
      interruptionReason: "manual-stop",
      threadId: thread.id,
    };
    if (markThreadStopRequested(deps, args)) {
      await runAwaitedThreadStopCommand(deps, {
        requireStopped: release.requireStopped,
        command: buildThreadStopCommand({
          ...args,
          intent: "interrupt",
          keepSession: release.keepSession,
        }),
        hostId: args.hostId,
        threadId: thread.id,
      });
      return;
    }
    const settledThread = getThread(deps.db, thread.id);
    if (
      settledThread === null ||
      (settledThread.status !== "idle" && settledThread.status !== "error")
    ) {
      return;
    }
    await releaseIdleThreadRuntime(deps, thread.id, environment, release);
    return;
  }

  if (
    isPreStartThreadStatus(thread.status) ||
    thread.status === "stopping" ||
    hasActiveThreadProvisioningContext(deps, thread.id)
  ) {
    requestPreStartThreadStop(deps, thread);
    return;
  }

  await releaseIdleThreadRuntime(deps, thread.id, environment, release);
}

/**
 * `releaseMidTurn` also releases a turn the host still runs but the thread no
 * longer shows (it failed or lost its host).
 */
async function releaseIdleThreadRuntime(
  deps: RequestThreadStopForCurrentStateDeps,
  threadId: string,
  environment: RequestThreadStopForCurrentStateEnvironment | null,
  options: { releaseMidTurn?: true; endProcesses?: true; startsSent: number },
): Promise<void> {
  if (environment === null) {
    return;
  }
  await runAwaitedThreadStopCommand(deps, {
    command: buildThreadStopCommand({
      environmentId: environment.id,
      hostId: environment.hostId,
      immediate: options.releaseMidTurn === true,
      intent: "release",
      threadId,
    }),
    hostId: environment.hostId,
    threadId,
  });
  if (options.endProcesses) {
    const { startsSent } = options;
    sendThreadProcessesStop(deps, { threadId, environment, startsSent });
  }
}

async function runAwaitedThreadStopCommand(
  deps: RequestThreadStopForCurrentStateDeps,
  args: {
    command: ThreadStopCommand;
    requireStopped?: boolean;
    hostId: string;
    threadId: string;
  },
): Promise<void> {
  await threadStopRequestDeduper.run(args.threadId, async () => {
    // The slow interrupt already failed on an online host; only an immediate
    // confirming stop can settle it now.
    const unconfirmed = unconfirmedThreadStops.get(args.threadId);
    if (
      args.command.intent === "interrupt" &&
      !args.requireStopped &&
      unconfirmed !== undefined &&
      unconfirmed !== "offline"
    ) {
      await confirmUnsettledThreadStop(deps, args);
      return;
    }
    inFlightThreadRpcGuard.claim(args.threadId, "thread.stop");
    try {
      await runLiveHostCommand(deps, {
        command: args.command,
        hostId: args.hostId,
        timeoutMs: AWAITED_THREAD_STOP_TIMEOUT_MS,
      });
      if (unconfirmedThreadStops.get(args.threadId) === "offline") {
        unconfirmedThreadStops.delete(args.threadId);
      }
    } catch (error) {
      deps.logger.warn(
        { err: error, intent: args.command.intent, threadId: args.threadId },
        "Awaited thread stop command failed",
      );
      if (args.requireStopped) throw error;
      if (args.command.intent === "release") {
        // An already-idle thread needs no host confirmation when offline.
        if (isHostUnavailableApiError(error)) return;
        throw error;
      }
      if (isHostUnavailableApiError(error)) {
        // Nothing reached the host; don't start an extra retry/polling loop.
        const thread = getThread(deps.db, args.threadId);
        if (thread?.status !== "stopping") return;
        if (tracksUnconfirmedStop(thread)) {
          unconfirmedThreadStops.set(args.threadId, "offline");
        }
        throw threadStopUnconfirmedError();
      }
      await confirmUnsettledThreadStop(deps, args);
    } finally {
      inFlightThreadRpcGuard.release(args.threadId, "thread.stop");
    }
  });
}

/** A late Stop result must not track a thread already archived or deleted (#2690). */
function tracksUnconfirmedStop(
  thread: Pick<Thread, "archivedAt" | "deletedAt" | "status"> | null,
): boolean {
  return (
    thread?.status === "stopping" &&
    thread.archivedAt === null &&
    thread.deletedAt === null
  );
}

function threadStopUnconfirmedError(): ApiError {
  return new ApiError(
    502,
    "thread_stop_unconfirmed",
    "The agent didn't confirm it stopped, so the thread stays Stopping and its queued messages wait. It settles by itself if the agent stops later. If it stays stuck, restart Cloudroom.",
  );
}

/**
 * A failed or timed-out interrupt leaves the agent unconfirmed, so the thread
 * stays stopping rather than going idle over a process that may still run.
 * An immediate stop either confirms it ended or the caller hears it didn't.
 * The daemon runs one stop per thread at a time, so that stop may wait out a
 * hung first one: it keeps the long timeout, and a late success still settles
 * the thread, while the caller gets an answer within seconds. Queued messages
 * and held child reports wait for the stop to land (#917).
 */
async function confirmUnsettledThreadStop(
  deps: RequestThreadStopForCurrentStateDeps,
  args: { command: ThreadStopCommand; hostId: string; threadId: string },
): Promise<void> {
  const stillStopping = () =>
    getThread(deps.db, args.threadId)?.status === "stopping";
  if (!stillStopping()) return;
  const existing = unconfirmedThreadStops.get(args.threadId);
  const confirming =
    existing instanceof Promise
      ? existing
      : startConfirmingThreadStop(deps, args);
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, THREAD_STOP_CONFIRM_WAIT_MS);
    timer.unref();
    void confirming.finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });
  if (!stillStopping()) return;
  throw threadStopUnconfirmedError();
}

function startConfirmingThreadStop(
  deps: RequestThreadStopForCurrentStateDeps,
  args: { command: ThreadStopCommand; hostId: string; threadId: string },
): Promise<void> {
  const { threadId } = args;
  const confirming: Promise<void> = runLiveHostCommand(deps, {
    command: { ...args.command, immediate: true },
    hostId: args.hostId,
    timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
  })
    .then(
      () => undefined,
      (error: unknown) =>
        deps.logger.warn(
          { err: error, threadId },
          "Thread stop could not be confirmed",
        ),
    )
    .finally(() => {
      if (unconfirmedThreadStops.get(threadId) !== confirming) return;
      // Failed but still stopping: the next Stop sends a fresh one.
      if (tracksUnconfirmedStop(getThread(deps.db, threadId))) {
        unconfirmedThreadStops.set(threadId, "immediate");
      } else unconfirmedThreadStops.delete(threadId);
    });
  unconfirmedThreadStops.set(threadId, confirming);
  return confirming;
}

export function requestActiveRuntimeThreadStopIfNeeded(
  deps: CommandResultSideEffectsDeps,
  thread: Pick<Thread, "id" | "status">,
  environment: {
    hostId: string;
    id: string;
  },
): void {
  if (thread.status !== "active" && !hasLiveThreadStartInFlight(thread.id)) {
    return;
  }
  requestThreadStop(deps, {
    environmentId: environment.id,
    hostId: environment.hostId,
    interruptionReason: "manual-stop",
    threadId: thread.id,
    archived: true,
  });
}

/**
 * A failed turn does not prove the harness stopped: Pi compacts and retries a
 * context overflow on its own while the thread shows error. So archiving a
 * failed thread releases its runtime even mid-turn, then forwards the archive.
 */
export function releaseFailedThreadRuntimeThenArchive(
  deps: CommandResultSideEffectsDeps & RequestThreadStopForCurrentStateDeps,
  threadId: string,
  environment: { hostId: string; id: string },
): void {
  void runAwaitedThreadStopCommand(deps, {
    command: buildThreadStopCommand({
      environmentId: environment.id,
      hostId: environment.hostId,
      immediate: true,
      intent: "release",
      threadId,
    }),
    hostId: environment.hostId,
    threadId,
  })
    .catch((error) =>
      deps.logger.warn(
        { err: error, threadId },
        "Archived thread runtime release failed",
      ),
    )
    .finally(() =>
      dispatchSettledArchivedThreadProviderArchiveCommand(deps, { threadId }),
    );
}

function interruptActiveTurnForThreadInTransaction(
  deps: ThreadLifecycleTransactionDeps,
  args: InterruptActiveTurnForThreadArgs,
): boolean {
  const providerThreadId = getLastProviderThreadId(deps, args.threadId);

  const appendedThreadInterruptedEvent =
    applyActiveTurnInterruptionInTransaction(deps, {
      activeTurnId: args.activeTurnId,
      environmentId: args.environmentId,
      ...(args.providerCheckpointId !== undefined
        ? { providerCheckpointId: args.providerCheckpointId }
        : {}),
      providerThreadId,
      reason: args.reason,
      threadId: args.threadId,
    });
  const eventTypes: ThreadEventType[] = ["turn/completed"];
  if (appendedThreadInterruptedEvent) {
    eventTypes.push("system/thread/interrupted");
  }
  deps.hub.notifyThread(args.threadId, ["events-appended", "status-changed"], {
    eventTypes,
  });

  return appendedThreadInterruptedEvent;
}

function interruptActiveThreads(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: InterruptActiveThreadsArgs,
): InterruptActiveThreadsResult {
  if (args.threads.length === 0) {
    return { threads: [] };
  }

  const results: InterruptedActiveThreadResult[] = [];
  const threadIds = args.threads.map((thread) => thread.threadId);
  const policy = INTERRUPTION_POLICY[args.cause ?? args.reason];
  const answered = new Set<string>();
  const settled: Thread[] = [];

  deps.db.transaction(
    (tx) => {
      const stateByThreadId = new Map(
        listThreadTurnInterruptionEventStates(tx, { threadIds }).map(
          (state) => [state.threadId, state],
        ),
      );
      const eventArgs: ThreadEventAppendArgs[] = [];

      for (const thread of args.threads) {
        const state = stateByThreadId.get(thread.threadId);
        const activeTurnId = state?.activeTurnId ?? null;
        // A stale `active` row runs nothing: failing it would retry finished work (#3460).
        if (
          activeTurnId === null &&
          latestRequestAnswered(tx, thread.threadId)
        ) {
          answered.add(thread.threadId);
          continue;
        }
        const providerThreadId = state?.latestProviderThreadId ?? null;
        const failureMessage = policy.commandFailureMessage;

        if (deps.liveStreamBuffer) {
          materializeBufferedLiveDeltasInTransaction(tx, deps.liveStreamBuffer, {
            environmentId: thread.environmentId,
            threadId: thread.threadId,
          });
          const buffer = deps.liveStreamBuffer;
          const interruptedThreadId = thread.threadId;
          runAfterTransactionCommit(tx, () => {
            buffer.clearThread(interruptedThreadId);
          });
        }

        if (activeTurnId !== null) {
          eventArgs.push({
            threadId: thread.threadId,
            environmentId: thread.environmentId,
            providerThreadId,
            type: "turn/completed",
            scope: turnScope(activeTurnId),
            data: {
              providerThreadId,
              status: "interrupted",
            },
          });
        }

        if (failureMessage !== null) {
          eventArgs.push({
            threadId: thread.threadId,
            environmentId: thread.environmentId,
            providerThreadId,
            type: "system/error",
            scope:
              activeTurnId !== null ? turnScope(activeTurnId) : threadScope(),
            data: buildSystemErrorEventData({
              code: "thread_command_failed",
              message: failureMessage,
              detail: policy.commandFailureDetail,
            }),
          });
        }

        eventArgs.push({
          threadId: thread.threadId,
          type: "system/thread/interrupted",
          scope: threadScope(),
          data: {
            reason: args.reason,
            ...(args.cause ? { cause: args.cause } : {}),
          },
        });
        results.push({
          failureEventAppended: failureMessage !== null,
          threadId: thread.threadId,
          interruptedTurnId: activeTurnId,
        });
      }

      appendThreadEventsInTransaction(tx, eventArgs);
      for (const thread of args.threads) {
        const outcome = applyLoggedThreadLifecycleEventInTransaction(
          { db: tx, hub: deps.hub, logger: deps.logger },
          {
            event: answered.has(thread.threadId)
              ? { type: "run.succeeded" }
              : policy.lifecycleEvent,
            threadId: thread.threadId,
          },
        );
        if (outcome.applied && answered.has(thread.threadId))
          settled.push(outcome.thread);
      }
    },
    { behavior: "immediate" },
  );
  for (const thread of settled)
    deps.hub.notifyThread(
      thread.id,
      ["status-changed"],
      buildThreadStatusChangeMetadata(deps, thread),
    );

  deps.pendingInteractions.interruptPendingInteractionsForThreadIds({
    threadIds: results.map((result) => result.threadId),
    reason: policy.pendingInteractionStopReason,
  });

  for (const result of results) {
    const eventTypes: ThreadEventType[] = ["system/thread/interrupted"];
    if (result.failureEventAppended) {
      eventTypes.unshift("system/error");
    }
    if (result.interruptedTurnId !== null) {
      eventTypes.unshift("turn/completed");
    }
    const thread = getThread(deps.db, result.threadId);
    deps.hub.notifyThread(
      result.threadId,
      ["events-appended", "status-changed"],
      {
        eventTypes,
        ...(thread ? buildThreadStatusChangeMetadata(deps, thread) : {}),
      },
    );
    // No daemon reports this turn's end, so the parent hears it here, once
    // per request: a revived turn the next deadline ends again stays quiet
    // (#2142). Work from before a reboot wakes nothing (ADR 20261103-233411).
    if (
      result.failureEventAppended &&
      thread?.status === "error" &&
      isParentNotifiableChildThread(thread)
    ) {
      if (
        turnStartedBeforeBoot(thread, loadFailedTurn(deps.db, thread.id)) ||
        countHostInterruptionsSinceLastRequest(deps.db, thread.id) > 1 ||
        !isFirstFailureReportSinceStatusChange(thread.id)
      ) {
        continue;
      }
      void queueChildThreadTurnNotificationBestEffort(deps, {
        childThread: thread,
        parentThreadId: thread.parentThreadId,
        ...(result.interruptedTurnId === null
          ? {}
          : { turnId: result.interruptedTurnId }),
        turnStatus: "failed",
      });
    }
  }

  return { threads: results };
}

/** Daemon losses that ended the thread's latest request, in either scope (#2142). */
export function countHostInterruptionsSinceLastRequest(
  db: DbConnection,
  threadId: string,
): number {
  return countHostInterruptionsAfter(
    db,
    threadId,
    loadFailedTurn(db, threadId)?.requestSequence ?? 0,
  );
}

/** Daemon losses after this sequence, for a caller that already read the latest request. */
export function countHostInterruptionsAfter(
  db: DbConnection,
  threadId: string,
  afterSequence: number,
): number {
  return (
    db
      .select({ count: sql<number>`count(*)` })
      .from(events)
      .where(
        and(
          eq(events.threadId, threadId),
          eq(events.type, "system/thread/interrupted"),
          sql`json_extract(${events.data}, '$.reason') = 'host-daemon-restarted'`,
          sql`${events.sequence} > ${afterSequence}`,
        ),
      )
      .get()?.count ?? 0
  );
}

/** The newest root turn started after the thread's latest request and ended as completed: that request got its
 *  answer. Cloudroom's own `interrupted` end, a steer into an older turn, or a newer turn still running keeps the
 *  retry (#3460). */
function latestRequestAnswered(
  db: DbQueryConnection,
  threadId: string,
): boolean {
  const request = getLastStoredTurnRequestEvent(db, threadId);
  if (request === null) return false;
  const newest = db
    .select({
      sequence: events.sequence,
      // Spelled out: Drizzle leaves a column in a select field unqualified, which the subquery would read as its own.
      completed: sql<number>`EXISTS (
        SELECT 1 FROM events AS completed
        WHERE completed.thread_id = events.thread_id
          AND completed.turn_id = events.turn_id
          AND completed.type = 'turn/completed'
          AND completed.parent_tool_call_id IS NULL
          AND json_extract(completed.data, '$.status') = 'completed'
      )`,
    })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        eq(events.type, "turn/started"),
        isNull(events.parentToolCallId),
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(1)
    .get();
  return (
    newest !== undefined &&
    newest.sequence > request.sequence &&
    newest.completed === 1
  );
}

export function interruptActiveThreadsForHost(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: InterruptActiveThreadsForHostArgs,
): InterruptActiveThreadsResult {
  const activeThreads = deps.db
    .select({
      environmentId: environments.id,
      threadId: threads.id,
    })
    .from(threads)
    .innerJoin(environments, eq(threads.environmentId, environments.id))
    .where(
      and(
        eq(environments.hostId, args.hostId),
        eq(threads.status, "active"),
        isNull(threads.deletedAt),
      ),
    )
    .all();

  return interruptActiveThreads(deps, {
    threads: activeThreads,
    reason: args.reason,
    ...(args.cause ? { cause: args.cause } : {}),
  });
}

export function finalizeStoppedThread(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: FinalizeStoppedThreadArgs,
): void {
  const notificationBuffer = new NotificationBuffer();
  const notice = deps.db.transaction(
    (tx) =>
      finalizeStoppedThreadInTransaction(
        {
          ...deps,
          db: tx,
          hub: notificationBuffer,
        },
        args,
      ),
    { behavior: "immediate" },
  );
  notificationBuffer.flushInto(deps.hub);
  void notice?.run(deps);
  requestQueuedMessageDispatch(deps, {
    kind: "thread-ready",
    threadId: args.threadId,
  });
  dispatchSettledArchivedThreadProviderArchiveCommand(deps, {
    threadId: args.threadId,
  });
}

export function finalizeStoppedThreadInTransaction(
  deps: FinalizeStoppedThreadTransactionDeps,
  args: FinalizeStoppedThreadArgs,
): CommandResultPostCommitAction | undefined {
  const currentThread = getThread(deps.db, args.threadId);
  if (!currentThread) {
    return;
  }
  unconfirmedThreadStops.delete(args.threadId);

  const interruptionReason =
    getLatestThreadInterruptedReason(deps.db, {
      threadId: currentThread.id,
    }) ?? "manual-stop";
  const policy = INTERRUPTION_POLICY[interruptionReason];
  let appendedThreadInterruptedEvent = false;
  const isActiveOrStopping =
    currentThread.status === "active" || currentThread.status === "stopping";
  const activeTurnId = isActiveOrStopping
    ? getActiveTurnId(deps, currentThread.id)
    : null;
  if (activeTurnId) {
    appendedThreadInterruptedEvent = interruptActiveTurnForThreadInTransaction(
      deps,
      {
        activeTurnId,
        environmentId: currentThread.environmentId,
        ...(args.providerCheckpointId !== undefined
          ? { providerCheckpointId: args.providerCheckpointId }
          : {}),
        threadId: currentThread.id,
        reason: interruptionReason,
      },
    );
  }
  if (
    (isActiveOrStopping && !appendedThreadInterruptedEvent) ||
    isPreStartThreadStatus(currentThread.status)
  ) {
    const outcome = applyLoggedThreadLifecycleEventInTransaction(deps, {
      event: policy.lifecycleEvent,
      threadId: currentThread.id,
    });
    if (outcome.applied) {
      deps.hub.notifyThread(currentThread.id, ["status-changed"]);
    }
  }

  const finalizedThread = getThread(deps.db, args.threadId);
  if (!finalizedThread) {
    return;
  }

  deps.pendingInteractions.interruptPendingInteractionsForThreadIdsInTransaction(
    deps,
    {
      threadIds: [finalizedThread.id],
      reason:
        finalizedThread.deletedAt === null
          ? policy.pendingInteractionStopReason
          : "thread-deleted",
    },
  );
  if (finalizedThread.deletedAt === null) {
    if (!appendedThreadInterruptedEvent) {
      appendThreadInterruptedEventIfMissingInTransaction(deps, {
        reason: interruptionReason,
        threadId: finalizedThread.id,
      });
    }
    // The guard can kill the provider before the daemon reports this turn's end.
    if (
      interruptionReason === "memory-limit" &&
      activeTurnId &&
      finalizedThread.status === "idle" &&
      isParentNotifiableChildThread(finalizedThread) &&
      !turnStartedBeforeBoot(finalizedThread, loadFailedTurn(deps.db, finalizedThread.id))
    ) {
      return {
        run: (deps) => queueChildThreadTurnNotificationBestEffort(deps, {
          childThread: finalizedThread,
          parentThreadId: finalizedThread.parentThreadId,
          turnId: activeTurnId,
          turnStatus: "interrupted",
        }),
      };
    }
    return;
  }

  clearThreadProvisionSchedule(finalizedThread.id);
  if (
    finalizedThread.environmentId !== null &&
    finalizedThread.storageDeletedAt === null
  )
    return;
  if (providerEnvironmentHasPendingWork(deps.db, finalizedThread.id)) return;
  deleteThread(deps.db, deps.hub, finalizedThread.id);
  if (finalizedThread.environmentId !== null)
    refreshProviderRetirement(deps, finalizedThread.environmentId);
}

/** The threads each host's daemon session reported running at its open, until its socket registers (#2880). */
const reportedRunningByHost = new Map<string, { sessionId: string; threadIds: readonly string[] }>();

/** A closed session's socket will never register: its list goes. */
export function forgetReportedRunningThreads(sessionId: string): void {
  for (const [hostId, reported] of reportedRunningByHost)
    if (reported.sessionId === sessionId) reportedRunningByHost.delete(hostId);
}

/** Archived Local threads still at work on a host whose daemon just registered its socket: a self-archive's wait
 *  for its turn (#2880) doesn't survive a restart, so stop them as archive does (an errored one gets archive's
 *  release), and end their processes as archive does. Only threads this session reported running at its open, and
 *  only once its socket can carry the stop. */
export function stopArchivedThreadsStillRunning(
  deps: CommandResultSideEffectsDeps & RequestThreadStopForCurrentStateDeps,
  hostId: string,
  sessionId: string,
): void {
  const reported = reportedRunningByHost.get(hostId);
  if (reported?.sessionId !== sessionId) return;
  reportedRunningByHost.delete(hostId);
  if (!reported.threadIds.length) return;
  const archived = deps.db
    .select({
      archivedAt: threads.archivedAt,
      environmentId: environments.id,
      id: threads.id,
      status: threads.status,
    })
    .from(threads)
    .innerJoin(environments, eq(threads.environmentId, environments.id))
    .where(
      and(
        eq(environments.hostId, hostId),
        inArray(threads.status, ["active", "stopping", "error"]),
        isNotNull(threads.archivedAt),
        isNull(threads.deletedAt),
        inArray(threads.id, [...reported.threadIds]),
      ),
    )
    .all();
  for (const thread of archived) {
    const environment = { id: thread.environmentId, hostId };
    if (thread.status === "error")
      releaseFailedThreadRuntimeThenArchive(deps, thread.id, environment);
    else
      requestThreadStop(deps, {
        environmentId: environment.id,
        hostId,
        interruptionReason: "manual-stop",
        threadId: thread.id,
        archived: true,
      });
    scheduleArchivedThreadProcessStop(deps, {
      threadId: thread.id,
      archivedAt: thread.archivedAt!,
      environment,
    });
  }
}

// A thread kept or revived at reconnect for a turn the host already ended waits this long for that end (#2636).
const TURN_END_DEADLINE_MS = 30_000;
// Each keeps the request whose turn it waits for: a message sent after a Stop starts a turn it must not fail.
const turnEndDeadlines = new Map<
  string,
  { requestSequence: number | null; timer: ReturnType<typeof setTimeout> }
>();

/** The thread's turn end, or a newer turn, was applied: no deadline ends it (#2636). */
export function clearTurnEndDeadline(threadId: string): void {
  clearTimeout(turnEndDeadlines.get(threadId)?.timer);
  turnEndDeadlines.delete(threadId);
}

function lastTurnRequestSequence(db: DbConnection, threadId: string) {
  return getLastStoredTurnRequestEvent(db, threadId)?.sequence ?? null;
}

/**
 * The end may never be applied: its post failed for good, applying it threw, or the server skips it (a host loss
 * before `turn/started` reads as a Stop). Then the turn ends as a reconnect on main ends it, and fails with its
 * "App restarted" retry (#2636).
 */
function startTurnEndDeadline(
  deps: LoggedPendingInteractionWorkSessionDeps,
  threadId: string,
): void {
  const requestSequence = lastTurnRequestSequence(deps.db, threadId);
  // The same ended turn listed again keeps its first deadline, so a flapping connection can't hold it off.
  if (turnEndDeadlines.get(threadId)?.requestSequence === requestSequence) {
    return;
  }
  clearTurnEndDeadline(threadId);
  const timer = setTimeout(() => {
    turnEndDeadlines.delete(threadId);
    try {
      const thread = getThread(deps.db, threadId);
      if (
        thread?.status !== "active" ||
        thread.environmentId === null ||
        thread.deletedAt !== null ||
        lastTurnRequestSequence(deps.db, threadId) !== requestSequence
      ) {
        return;
      }
      interruptActiveThreads(deps, {
        threads: [{ environmentId: thread.environmentId, threadId }],
        reason: "host-daemon-restarted",
        cause: "host-connection-lost",
      });
    } catch {
      // A throw here would end the server; the next reconnect settles the thread instead.
    }
  }, TURN_END_DEADLINE_MS);
  timer.unref?.();
  turnEndDeadlines.set(threadId, { requestSequence, timer });
}

export async function reconcileDaemonReportedThreads(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: ReconcileDaemonReportedThreadsArgs,
): Promise<void> {
  // A turn the host already ended keeps an active thread running and revives a failed one until its end lands,
  // but leaves nothing to stop or restart: a stopping or idle thread settles as if it weren't listed (#2636).
  const turnEnded = new Set(args.turnEndedThreadIds);
  const runningThreadIds = args.activeThreadIds.filter(
    (threadId) => !turnEnded.has(threadId),
  );
  const activeThreadIdSet = new Set(runningThreadIds);
  reportedRunningByHost.set(args.hostId, {
    sessionId: args.sessionId,
    threadIds: runningThreadIds,
  });
  // A turn runs on the host again: the deadline of the one that ended must not fail it.
  for (const threadId of runningThreadIds) clearTurnEndDeadline(threadId);

  const pendingThreads = deps.db
    .select({
      deletedAt: threads.deletedAt,
      environmentId: environments.id,
      id: threads.id,
      status: threads.status,
    })
    .from(threads)
    .innerJoin(environments, eq(threads.environmentId, environments.id))
    .where(
      and(
        eq(environments.hostId, args.hostId),
        inArray(threads.status, [
          "active",
          "idle",
          "error",
          "starting",
          "stopping",
        ]),
        or(isNotNull(threads.deletedAt), eq(threads.status, "stopping")),
      ),
    )
    .all();

  for (const thread of pendingThreads) {
    if (thread.deletedAt !== null) {
      requestThreadStorageDeletion(deps, thread, {
        hostId: args.hostId,
        id: thread.environmentId,
      });
      continue;
    }
    if (activeThreadIdSet.has(thread.id)) {
      requestThreadStop(deps, {
        environmentId: thread.environmentId,
        hostId: args.hostId,
        interruptionReason: "manual-stop",
        threadId: thread.id,
      });
      continue;
    }

    finalizeStoppedThread(deps, {
      threadId: thread.id,
    });
  }

  if (args.activeThreadIds.length > 0) {
    const erroredThreads = deps.db
      .select({ id: threads.id })
      .from(threads)
      .innerJoin(environments, eq(threads.environmentId, environments.id))
      .where(
        and(
          eq(environments.hostId, args.hostId),
          eq(threads.status, "error"),
          isNull(threads.deletedAt),
          inArray(threads.id, [...args.activeThreadIds]),
        ),
      )
      .all();

    for (const thread of erroredThreads) {
      applyLoggedThreadLifecycleEvent(deps, {
        event: { type: "run.started" },
        threadId: thread.id,
      });
    }
  }

  // Active threads the host doesn't run: missing ones fail now, ended ones wait for their turn end.
  const activeButNotRunning = deps.db
    .select({ environmentId: environments.id, id: threads.id })
    .from(threads)
    .innerJoin(environments, eq(threads.environmentId, environments.id))
    .where(
      and(
        eq(environments.hostId, args.hostId),
        eq(threads.status, "active"),
        isNull(threads.deletedAt),
        runningThreadIds.length > 0
          ? notInArray(threads.id, runningThreadIds)
          : undefined,
      ),
    )
    .all();

  interruptActiveThreads(deps, {
    threads: activeButNotRunning
      .filter((thread) => !turnEnded.has(thread.id))
      .map((thread) => ({
        environmentId: thread.environmentId,
        threadId: thread.id,
      })),
    reason: "host-daemon-restarted",
    cause: args.sameDaemonInstance ? "host-connection-lost" : undefined,
  });

  for (const thread of activeButNotRunning) {
    if (turnEnded.has(thread.id)) startTurnEndDeadline(deps, thread.id);
  }

  if (runningThreadIds.length === 0) {
    return;
  }

  const inactiveButActive = deps.db
    .select({ id: threads.id })
    .from(threads)
    .innerJoin(environments, eq(threads.environmentId, environments.id))
    .where(
      and(
        eq(environments.hostId, args.hostId),
        inArray(threads.status, ["starting", "idle"]),
        isNull(threads.deletedAt),
        inArray(threads.id, runningThreadIds),
      ),
    )
    .all();

  const blockedRevivalThreadIds = new Set(
    listThreadIdsWithLatestHostDaemonRestartInterruption(deps.db, {
      threadIds: inactiveButActive.map((thread) => thread.id),
    }),
  );

  for (const thread of inactiveButActive) {
    if (blockedRevivalThreadIds.has(thread.id)) {
      continue;
    }
    applyLoggedThreadLifecycleEvent(deps, {
      event: { type: "run.started" },
      threadId: thread.id,
    });
    clearThreadProvisionSchedule(thread.id);
  }
}
