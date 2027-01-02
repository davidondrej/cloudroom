import {
  getEnvironment,
  getLatestSessionForHost,
  getSessionById,
  getThread,
  listActiveBackgroundTaskCountsByThreadIds,
  listLatestThreadStateEventRowsByThreadIds,
  listLatestSessionsForHosts,
  listOpenTurnInputAcceptedRowsByThreadIds,
  listStoredClientTurnRequestRowsByKeys,
  type DbConnection,
  type HostDaemonSessionRow,
  type StoredEventRow,
  type ThreadClientTurnRequestKey,
  type ThreadWithPendingInteractionState,
} from "@cloudroom/db";
import { LEGACY_CODEX_GOAL_EXTENSION_KIND } from "@cloudroom/domain";
import type {
  Thread,
  ThreadActivityState,
  ThreadChangeMetadata,
  ThreadListEntry,
  ThreadQueuedWork,
  ThreadRuntimeState,
  ThreadStatus,
  ThreadWithRuntime,
} from "@cloudroom/domain";
import {
  extractThreadTimelineActivePlanTurn,
  extractThreadTimelineGoal,
  type ThreadEventWithMeta,
} from "@cloudroom/thread-view";
import type { ThreadResponse } from "@cloudroom/server-contract";
import { DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS } from "../../constants.js";
import type { NotificationHub } from "../../ws/hub.js";
import { resolveProviderPlanCommand } from "../providers/provider-plan-command.js";
import type { ProviderRegistryService } from "../providers/provider-registry.js";
import { listQueuedThreadMessageCountsByThreadIds } from "@cloudroom/db";
import { resolveEnvironmentWorkspaceDisplayKind } from "../environments/environment-response.js";
import { canThreadSpawnChild } from "./thread-parent.js";
import { toThreadEventWithMeta } from "./timeline.js";

type ThreadRuntimeDisplayHub = Pick<
  NotificationHub,
  "getDaemonSessionIdForHost"
>;

interface ThreadRuntimeDisplayDeps {
  db: DbConnection;
  hub: ThreadRuntimeDisplayHub;
}

interface ThreadPromptBannerDeps extends ThreadRuntimeDisplayDeps {
  providerRegistry: ProviderRegistryService;
}

interface ResolveThreadRuntimeStateArgs {
  environmentHostId: string | null;
  now?: number;
  status: ThreadStatus;
}

interface ResolveThreadRuntimeStateFromLatestSessionArgs {
  environmentHostId: string | null;
  hostConnected: boolean;
  latestSession: HostDaemonSessionRow | null;
  now?: number;
  status: ThreadStatus;
}

interface ToThreadResponseFromThreadArgs {
  now?: number;
  thread: Thread;
}

interface ToThreadResponseWithHostArgs extends ToThreadResponseFromThreadArgs {
  environmentHostId: string | null;
}

interface ToThreadListEntryResponsesArgs {
  now?: number;
  threads: readonly ThreadWithPendingInteractionState[];
}

interface ToThreadListEntryResponseFromLatestSessionArgs {
  activity: ThreadActivityState;
  hostConnected: boolean;
  latestSession: HostDaemonSessionRow | null;
  now?: number;
  queuedWork: ThreadQueuedWork;
  thread: ThreadWithPendingInteractionState;
}

type ThreadWithOptionalLastSender = Thread & {
  lastSenderThreadId?: string | null;
};

interface BuildThreadStatusChangeMetadataByThreadIdArgs {
  environmentHostId: string;
  threads: readonly ThreadWithOptionalLastSender[];
}

interface ToThreadStatusChangeMetadataArgs {
  activity: ThreadActivityState;
  lastSenderThreadId: string | null;
  runtime: ThreadRuntimeState;
  thread: Thread;
}

interface PromptBannerActivityState extends Pick<
  ThreadActivityState,
  "activeGoalCount" | "activePlanModeCount"
> {
  activePlanTurnId: string | null;
  /** Any Goal, including a paused or blocked one, which only the user can resume. */
  hasGoal: boolean;
}

const EMPTY_THREAD_ACTIVITY: ThreadActivityState = {
  activeBackgroundAgentCount: 0,
  activeBackgroundCommandCount: 0,
  activeGoalCount: 0,
  activePlanModeCount: 0,
  activeWorkflowCount: 0,
};

function threadStatusRuntimeState(status: ThreadStatus): ThreadRuntimeState {
  switch (status) {
    case "pending":
    case "starting":
    case "idle":
    case "active":
    case "stopping":
    case "error":
      return {
        displayStatus: status,
        hostReconnectGraceExpiresAt: null,
      };
  }
}

function getDaemonDisconnectGraceExpiresAt(
  session: HostDaemonSessionRow,
): number | null {
  if (session.status !== "closed") {
    return null;
  }
  if (session.closeReason !== "daemon-disconnect") {
    return null;
  }
  if (session.closedAt === null) {
    return null;
  }
  return session.closedAt + DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS;
}

function hasOpenDaemonSessionForHost(
  deps: ThreadRuntimeDisplayDeps,
  hostId: string,
): boolean {
  const sessionId = deps.hub.getDaemonSessionIdForHost(hostId);
  if (!sessionId) {
    return false;
  }
  const session = getSessionById(deps.db, { sessionId });
  return session?.hostId === hostId && session.status === "active";
}

function toPublicThread(thread: Thread): Thread {
  return {
    id: thread.id,
    ...(thread.executionTarget === "cloud" ? { executionTarget: "cloud" as const } : {}),
    projectId: thread.projectId,
    environmentId: thread.environmentId,
    providerId: thread.providerId,
    title: thread.title,
    titleFallback: thread.titleFallback,
    ...(thread.purpose ? { purpose: thread.purpose } : {}),
    sectionId: thread.sectionId,
    status: thread.status,
    parentThreadId: thread.parentThreadId,
    sourceThreadId: thread.sourceThreadId,
    originKind: thread.originKind,
    originPluginId: thread.originPluginId,
    visibility: thread.visibility,
    archivedAt: thread.archivedAt,
    pinnedAt: thread.pinnedAt,
    deletedAt: thread.deletedAt,
    lastReadAt: thread.lastReadAt,
    latestAttentionAt: thread.latestAttentionAt,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
  };
}

export function resolveThreadRuntimeState(
  deps: ThreadRuntimeDisplayDeps,
  args: ResolveThreadRuntimeStateArgs,
): ThreadRuntimeState {
  if (args.status !== "active" || args.environmentHostId === null) {
    return resolveThreadRuntimeStateFromLatestSession({
      environmentHostId: args.environmentHostId,
      hostConnected: false,
      latestSession: null,
      now: args.now,
      status: args.status,
    });
  }

  const hostConnected = hasOpenDaemonSessionForHost(
    deps,
    args.environmentHostId,
  );
  const latestSession = hostConnected
    ? null
    : getLatestSessionForHost(deps.db, {
        hostId: args.environmentHostId,
      });
  return resolveThreadRuntimeStateFromLatestSession({
    environmentHostId: args.environmentHostId,
    hostConnected,
    latestSession,
    now: args.now,
    status: args.status,
  });
}

function resolveThreadRuntimeStateFromLatestSession(
  args: ResolveThreadRuntimeStateFromLatestSessionArgs,
): ThreadRuntimeState {
  // A `pending` thread needs no special case: it is never `active`, so it
  // falls straight through to `threadStatusRuntimeState`, which reports it as
  // itself. This used to short-circuit to a separate `held` display status
  // derived from live dispatch holds — the holds are gone and `pending` is the
  // status, so the derivation and its second vocabulary went with them.
  if (args.status !== "active" || args.environmentHostId === null) {
    return threadStatusRuntimeState(args.status);
  }

  if (args.hostConnected) {
    return threadStatusRuntimeState("active");
  }

  const now = args.now ?? Date.now();
  const latestSession = args.latestSession;
  if (latestSession) {
    const graceExpiresAt = getDaemonDisconnectGraceExpiresAt(latestSession);
    if (graceExpiresAt !== null && graceExpiresAt > now) {
      return {
        displayStatus: "host-reconnecting",
        hostReconnectGraceExpiresAt: graceExpiresAt,
      };
    }
  }

  return {
    displayStatus: "waiting-for-host",
    hostReconnectGraceExpiresAt: null,
  };
}

function resolveThreadEnvironmentHostId(
  deps: ThreadRuntimeDisplayDeps,
  thread: Thread,
): string | null {
  if (thread.environmentId === null) {
    return null;
  }
  return getEnvironment(deps.db, thread.environmentId)?.hostId ?? null;
}

/** While the next agent takes over a failed thread, it reads as starting, so no error card flashes in between. */
const shownStatus = ({ id, status }: Pick<Thread, "id" | "status">) =>
  (status === "error" || status === "idle") && isNeverStopInFlight(id)
    ? "starting"
    : status;

export function buildThreadStatusChangeMetadata(
  deps: ThreadPromptBannerDeps,
  thread: ThreadWithOptionalLastSender,
): ThreadChangeMetadata {
  return toThreadStatusChangeMetadata({
    activity:
      buildThreadActivityStateByThreadId(deps, [thread]).get(thread.id) ??
      EMPTY_THREAD_ACTIVITY,
    runtime: resolveThreadRuntimeState(deps, {
      environmentHostId: resolveThreadEnvironmentHostId(deps, thread),
      status: shownStatus(thread),
    }),
    lastSenderThreadId:
      thread.lastSenderThreadId !== undefined
        ? thread.lastSenderThreadId
        : (getThread(deps.db, thread.id)?.lastSenderThreadId ?? null),
    thread,
  });
}

export function buildThreadStatusChangeMetadataByThreadId(
  deps: ThreadPromptBannerDeps,
  args: BuildThreadStatusChangeMetadataByThreadIdArgs,
): Map<string, ThreadChangeMetadata> {
  if (args.threads.length === 0) {
    return new Map();
  }
  const activityByThreadId = buildThreadActivityStateByThreadId(
    deps,
    args.threads,
  );
  const hostConnected = hasOpenDaemonSessionForHost(
    deps,
    args.environmentHostId,
  );
  const latestSession = hostConnected
    ? null
    : getLatestSessionForHost(deps.db, { hostId: args.environmentHostId });
  return new Map(
    args.threads.map((thread) => [
      thread.id,
      toThreadStatusChangeMetadata({
        activity: activityByThreadId.get(thread.id) ?? EMPTY_THREAD_ACTIVITY,
        lastSenderThreadId: thread.lastSenderThreadId ?? null,
        runtime: resolveThreadRuntimeStateFromLatestSession({
          environmentHostId: args.environmentHostId,
          hostConnected,
          latestSession,
          status: thread.status,
        }),
        thread,
      }),
    ]),
  );
}

function toThreadStatusChangeMetadata(
  args: ToThreadStatusChangeMetadataArgs,
): ThreadChangeMetadata {
  return {
    projectId: args.thread.projectId,
    statusChange: {
      status: args.thread.status,
      runtime: args.runtime,
      activity: args.activity,
      latestAttentionAt: args.thread.latestAttentionAt,
      updatedAt: args.thread.updatedAt,
      lastSenderThreadId: args.lastSenderThreadId,
    },
  };
}

function toThreadResponseWithHost(
  deps: ThreadRuntimeDisplayDeps,
  args: ToThreadResponseWithHostArgs,
): ThreadWithRuntime {
  const thread = toPublicThread(args.thread);
  return {
    ...thread,
    runtime: resolveThreadRuntimeState(deps, {
      environmentHostId: args.environmentHostId,
      now: args.now,
      status: shownStatus(thread),
    }),
  };
}

import { listThreadTransferProgress, localTeleports, projectCopyProgress, queuedPrompts as cloudQueuedPrompts, teleportProgress } from "../cloudroom/store.js";
import { asleepSince } from "../cloudroom/cloud-sync.js";
import { getActiveNeverStopBridge, isNeverStopInFlight, NEVER_STOP_PROVIDER_ID } from "./never-stop.js";

export function toThreadResponseFromThread(
  deps: ThreadRuntimeDisplayDeps,
  args: ToThreadResponseFromThreadArgs,
): ThreadResponse {
  const threadWithRuntime = toThreadResponseWithHost(deps, {
    ...args,
    environmentHostId: resolveThreadEnvironmentHostId(deps, args.thread),
  });
  const [background] = listActiveBackgroundTaskCountsByThreadIds(deps.db, {
    threadIds: [args.thread.id],
  });
  return {
    ...threadWithRuntime,
    ...(teleportProgress(deps.db, args.thread.id) ? { teleport: teleportProgress(deps.db, args.thread.id)! } : {}),
    ...(localTeleports.has(args.thread.id) ? { teleportLocalStep: localTeleports.get(args.thread.id)! } : {}),
    ...(projectCopyProgress(deps.db, args.thread.id) ? { projectCopy: projectCopyProgress(deps.db, args.thread.id)! } : {}),
    ...(asleepSince.has(args.thread.id) ? { asleepSince: asleepSince.get(args.thread.id)! } : {}),
    neverStopBridge:
      args.thread.providerId === NEVER_STOP_PROVIDER_ID
        ? getActiveNeverStopBridge(deps.db, args.thread)
        : null,
    activeBackgroundAgentCount: background?.activeBackgroundAgentCount ?? 0,
    activeBackgroundCommandCount: background?.activeBackgroundCommandCount ?? 0,
    activeWorkflowCount: background?.activeWorkflowCount ?? 0,
    canSpawnChild: args.thread.executionTarget !== "cloud" && canThreadSpawnChild(deps, { thread: args.thread }),
    queuedMessageCount: args.thread.executionTarget === "cloud"
      ? cloudQueuedPrompts(deps.db, args.thread.id).length
      : listQueuedThreadMessageCountsByThreadIds(deps.db, {
        threadIds: [args.thread.id],
      })[0]?.queuedMessageCount ?? 0,
  };
}

function getThreadPromptBannerActivityState(
  deps: ThreadPromptBannerDeps,
  thread: Thread,
  events: readonly ThreadEventWithMeta[],
): PromptBannerActivityState {
  const activePlanTurn = extractThreadTimelineActivePlanTurn({
    events,
    planCommand: resolveProviderPlanCommand(
      deps.providerRegistry,
      thread.providerId,
    ),
    providerId: thread.providerId,
    threadStatus: thread.status,
  });
  const goal = extractThreadTimelineGoal(events);

  return {
    activeGoalCount: goal?.status === "active" ? 1 : 0,
    activePlanModeCount: activePlanTurn === null ? 0 : 1,
    activePlanTurnId: activePlanTurn?.turnId ?? null,
    hasGoal: goal !== null,
  };
}

function canThreadShowActivePlanMode(
  deps: ThreadPromptBannerDeps,
  thread: Thread,
): boolean {
  return (
    thread.status === "active" &&
    resolveProviderPlanCommand(deps.providerRegistry, thread.providerId) !==
      null
  );
}

function listPromptBannerActivityCandidateRows(
  deps: ThreadPromptBannerDeps,
  threads: readonly Thread[],
): StoredEventRow[] {
  const latestGoalRows = listLatestThreadStateEventRowsByThreadIds(deps.db, {
    threadIds: threads.map((thread) => thread.id),
    kind: LEGACY_CODEX_GOAL_EXTENSION_KIND,
  });
  const openAcceptedRows = listOpenTurnInputAcceptedRowsByThreadIds(deps.db, {
    threadIds: threads
      .filter((thread) => canThreadShowActivePlanMode(deps, thread))
      .map((thread) => thread.id),
  });
  const openAcceptedEvents = openAcceptedRows.map(toThreadEventWithMeta);
  const requestKeys: ThreadClientTurnRequestKey[] = openAcceptedEvents.flatMap(
    ({ event }) =>
      event.type === "turn/input/accepted"
        ? [{ requestId: event.clientRequestId, threadId: event.threadId }]
        : [],
  );
  const requestRows = listStoredClientTurnRequestRowsByKeys(deps.db, {
    keys: requestKeys,
  });

  return [...latestGoalRows, ...openAcceptedRows, ...requestRows].sort(
    (left, right) =>
      left.threadId.localeCompare(right.threadId) ||
      left.sequence - right.sequence,
  );
}

function buildThreadPromptBannerActivityByThreadId(
  deps: ThreadPromptBannerDeps,
  threads: readonly Thread[],
): Map<string, PromptBannerActivityState> {
  const rows = listPromptBannerActivityCandidateRows(deps, threads);
  const eventsByThreadId = new Map<string, ThreadEventWithMeta[]>();
  for (const row of rows) {
    const threadEvents = eventsByThreadId.get(row.threadId);
    const event = toThreadEventWithMeta(row);
    if (threadEvents) {
      threadEvents.push(event);
    } else {
      eventsByThreadId.set(row.threadId, [event]);
    }
  }

  const result = new Map<string, PromptBannerActivityState>();
  for (const thread of threads) {
    const activity = getThreadPromptBannerActivityState(
      deps,
      thread,
      eventsByThreadId.get(thread.id) ?? [],
    );
    if (activity.hasGoal || activity.activePlanModeCount > 0) {
      result.set(thread.id, activity);
    }
  }
  return result;
}

export function getThreadPromptBannerActivity(
  deps: ThreadPromptBannerDeps,
  thread: Thread,
): PromptBannerActivityState {
  return (
    buildThreadPromptBannerActivityByThreadId(deps, [thread]).get(
      thread.id,
    ) ?? {
      activeGoalCount: 0,
      activePlanModeCount: 0,
      activePlanTurnId: null,
      hasGoal: false,
    }
  );
}

function buildThreadActivityStateByThreadId(
  deps: ThreadPromptBannerDeps,
  threads: readonly Thread[],
): Map<string, ThreadActivityState> {
  const backgroundTaskActivityByThreadId = new Map(
    listActiveBackgroundTaskCountsByThreadIds(deps.db, {
      threadIds: threads.map((thread) => thread.id),
    }).map((activity) => [activity.threadId, activity]),
  );
  const promptBannerActivityByThreadId =
    buildThreadPromptBannerActivityByThreadId(deps, threads);
  const result = new Map<string, ThreadActivityState>();
  for (const thread of threads) {
    const backgroundActivity = backgroundTaskActivityByThreadId.get(thread.id);
    const promptBannerActivity = promptBannerActivityByThreadId.get(thread.id);
    if (!backgroundActivity && !promptBannerActivity) {
      continue;
    }
    result.set(thread.id, {
      activeBackgroundAgentCount:
        backgroundActivity?.activeBackgroundAgentCount ??
        EMPTY_THREAD_ACTIVITY.activeBackgroundAgentCount,
      activeBackgroundCommandCount:
        backgroundActivity?.activeBackgroundCommandCount ??
        EMPTY_THREAD_ACTIVITY.activeBackgroundCommandCount,
      activeGoalCount:
        promptBannerActivity?.activeGoalCount ??
        EMPTY_THREAD_ACTIVITY.activeGoalCount,
      activePlanModeCount:
        promptBannerActivity?.activePlanModeCount ??
        EMPTY_THREAD_ACTIVITY.activePlanModeCount,
      activeWorkflowCount:
        backgroundActivity?.activeWorkflowCount ??
        EMPTY_THREAD_ACTIVITY.activeWorkflowCount,
    });
  }
  return result;
}

/**
 * Whether each thread has queued work, from one grouped count over live queued
 * rows. Threads with an empty queue are absent, so the caller fills "none".
 *
 * A failure outranks a plain wait: a row that failed to go out is the one the
 * reader has to do something about, and a thread can easily hold both.
 */
function buildThreadQueuedWorkByThreadId(
  deps: ThreadRuntimeDisplayDeps,
  threads: readonly Thread[],
): Map<string, ThreadQueuedWork> {
  const result = new Map<string, ThreadQueuedWork>();
  for (const counts of listQueuedThreadMessageCountsByThreadIds(deps.db, {
    threadIds: threads.map((thread) => thread.id),
  })) {
    if (counts.queuedMessageCount === 0) continue;
    result.set(
      counts.threadId,
      counts.failedQueuedMessageCount > 0 ? "failed" : "waiting",
    );
  }
  return result;
}

export function toThreadListEntryResponses(
  deps: ThreadPromptBannerDeps,
  args: ToThreadListEntryResponsesArgs,
): ThreadListEntry[] {
  const activityByThreadId = buildThreadActivityStateByThreadId(
    deps,
    args.threads,
  );
  const activeHostIds = [
    ...new Set(
      args.threads.flatMap((thread) =>
        thread.status === "active" && thread.environmentHostId !== null
          ? [thread.environmentHostId]
          : [],
      ),
    ),
  ];
  const connectedActiveHostIds = new Set(
    activeHostIds.filter((hostId) => hasOpenDaemonSessionForHost(deps, hostId)),
  );
  const latestSessionByHostId = new Map(
    listLatestSessionsForHosts(deps.db, {
      hostIds: activeHostIds.filter(
        (hostId) => !connectedActiveHostIds.has(hostId),
      ),
    }).map((session) => [session.hostId, session]),
  );
  const queuedWorkByThreadId = buildThreadQueuedWorkByThreadId(
    deps,
    args.threads,
  );
  const transferProgressByThreadId = listThreadTransferProgress(
    deps.db,
    args.threads.map((thread) => thread.id),
  );
  return args.threads.map((thread) => {
    const response = toThreadListEntryResponseFromLatestSession({
      activity: activityByThreadId.get(thread.id) ?? EMPTY_THREAD_ACTIVITY,
      queuedWork: queuedWorkByThreadId.get(thread.id) ?? "none",
      hostConnected:
        thread.environmentHostId !== null &&
        connectedActiveHostIds.has(thread.environmentHostId),
      latestSession:
        thread.environmentHostId === null
          ? null
          : (latestSessionByHostId.get(thread.environmentHostId) ?? null),
      now: args.now,
      thread,
    });
    const lastSenderThreadId = thread.lastSenderThreadId;
    return { ...response, ...transferProgressByThreadId.get(thread.id), ...(lastSenderThreadId ? { lastSenderThreadId } : {}) };
  });
}

function toThreadListEntryResponseFromLatestSession(
  args: ToThreadListEntryResponseFromLatestSessionArgs,
): ThreadListEntry {
  const thread = toPublicThread(args.thread);
  return {
    ...thread,
    activity: args.activity,
    queuedWork: args.queuedWork,
    pinSortKey: args.thread.pinSortKey,
    environmentBranchName: args.thread.environmentBranchName,
    environmentHostId: args.thread.environmentHostId,
    environmentName: args.thread.environmentName,
    environmentPath: args.thread.environmentPath,
    environmentProviderId: args.thread.environmentProviderId,
    environmentIsWorktree: args.thread.environmentIsWorktree,
    environmentWorkspaceDisplayKind: resolveEnvironmentWorkspaceDisplayKind({
      environmentProviderId: args.thread.environmentProviderId,
      isWorktree: args.thread.environmentIsWorktree,
    }),
    hasPendingInteraction: args.thread.hasPendingInteraction,
    runtime: resolveThreadRuntimeStateFromLatestSession({
      environmentHostId: args.thread.environmentHostId,
      hostConnected: args.hostConnected,
      latestSession: args.latestSession,
      now: args.now,
      status: shownStatus(thread),
    }),
  };
}
