import { HUMAN_CLICK_THREAD_HEADER } from "@cloudroom/config/human-click";
import {
  createEventId,
  getEnvironment,
  getThread,
  listActiveVisiblePinnedThreadRootsWithPendingInteractionState,
  noopNotifier,
  pinThread,
  reorderPinnedThread,
  unpinThread,
  updateThread,
  type ReorderPinnedThreadResult,
} from "@cloudroom/db";
import {
  createStandaloneBuiltinCompactCommandInput,
  THREAD_PLAN_EXIT_OPERATION,
  threadScope,
  type Thread,
} from "@cloudroom/domain";
import {
  publicApiRoutes,
  typedRoutes,
  type PinThreadRequest,
  type PublicApiSchema,
  type ThreadListResponse,
} from "@cloudroom/server-contract";
import { setTimeout as delay } from "node:timers/promises";
import { ApiError } from "../../errors.js";
import { parseSafeRelativeRoutePath } from "../relative-route-path.js";
import {
  cloudExecution,
  cloudroom,
  isCloudThread,
} from "../../services/cloudroom/commands.js";
import { binding } from "../../services/cloudroom/store.js";
import { teleports } from "../../services/cloudroom/teleport.js";
import {
  parkEmptiedWorktree,
  refreshProviderRetirement,
  restoreParkedWorktree,
} from "../../services/environments/environment-engine.js";
import {
  LIVE_DAEMON_COMMAND_TIMEOUT_MS,
  runLiveHostCommand,
} from "../../services/hosts/live-command.js";
import {
  requireConnectedHostSession,
  requirePublicThread,
} from "../../services/lib/entity-lookup.js";
import { NotificationBuffer } from "../../services/lib/notification-buffer.js";
import { emitPluginThreadUnarchived } from "../../services/plugins/plugin-thread-events.js";
import {
  getStickyPlanTurnId,
  planModeStaysOn,
} from "../../services/providers/provider-plan-command.js";
import {
  hasQueuedCompaction,
  holdCompactFollowUp,
  queueFirst,
} from "../../services/threads/compact-follow-up.js";
import { cancelNeverStopBridge } from "../../services/threads/never-stop.js";
import {
  createQueuedMessageForThread,
  isNoticeHeldByWorkflow,
} from "../../services/threads/queued-messages.js";
import {
  archiveThreadAndChildren,
  listThreadsArchivedWith,
  listThreadWithDescendants,
} from "../../services/threads/thread-archive.js";
import {
  requireThreadCommandEnvironment,
  requireThreadHostCommandEnvironment,
  resolveThreadHostCommandEnvironment,
} from "../../services/threads/thread-command-environment.js";
import {
  buildExecutionOptions,
  dispatchThreadUnarchiveCommand,
  prepareTurnSubmitCommandPayload,
  setThreadGoal,
} from "../../services/threads/thread-commands.js";
import { clearThreadContext } from "../../services/threads/thread-context-clear.js";
import {
  appendThreadEvent,
  appendThreadInterruptedEventInTransaction,
  getLastProviderThreadId,
  isManualCompactionActive,
} from "../../services/threads/thread-events.js";
import { stopThreadForCurrentState } from "../../services/threads/thread-lifecycle.js";
import { moveThreadToProject } from "../../services/threads/thread-move.js";
import {
  handleThreadOwnershipChange,
  unarchiveThreadKeepingOpenParent,
} from "../../services/threads/thread-ownership.js";
import {
  getThreadPromptBannerActivity,
  toThreadListEntryResponses,
  toThreadResponseFromThread,
} from "../../services/threads/thread-runtime-display.js";
import { acceptThreadSendRequest } from "../../services/threads/thread-send-request.js";
import {
  ensureThreadIsWritable,
  sendThreadMessage,
} from "../../services/threads/thread-send.js";
import { cancelInterruptedThreadStartInput } from "../../services/threads/thread-startup-store.js";
import { cancelPendingThreadTeleport } from "../../services/threads/thread-teleport.js";
import {
  cancelDirectorySwitchContinue,
  requestThreadWorktreeMove,
} from "../../services/threads/thread-worktree-move.js";
import { cancelRetriesForExplicitStop } from "../../services/threads/turn-retry.js";
import type { AppDeps } from "../../types.js";

const UNARCHIVE_REQUEST_BUDGET_MS = 20_000;
const WORKTREE_TEARDOWN_POLL_MS = 250;
const COMPACTABLE_STATUSES: ReadonlySet<string> = new Set([
  "idle",
  "error",
  "active",
]);

async function assertGoalSupported(
  deps: AppDeps,
  thread: Thread,
): Promise<void> {
  // Goals only apply to providers that advertise the goal composer action (#855).
  await deps.providerRegistry.whenProviderRegistered(thread.providerId);
  const composerActions = deps.providerRegistry.get(thread.providerId)?.info
    .composerActions;
  if (!composerActions?.some((action) => action.kind === "goal")) {
    throw new ApiError(
      409,
      "invalid_request",
      `Provider "${thread.providerId}" does not support Goals. Goals work on Codex threads.`,
    );
  }
}

async function runThreadCompaction(
  deps: AppDeps,
  thread: Thread,
  followUpPrompt: string | undefined,
): Promise<void> {
  ensureThreadIsWritable(thread);
  if (isCloudThread(thread)) {
    return cloudroom(deps).compact(thread, followUpPrompt);
  }
  if (!deps.providerRegistry.supportsManualCompaction(thread.providerId)) {
    throw new ApiError(
      409,
      "invalid_request",
      `Provider "${thread.providerId}" does not support manual context compaction`,
    );
  }
  if (!COMPACTABLE_STATUSES.has(thread.status)) {
    throw new ApiError(
      409,
      "invalid_request",
      `Context can't be compacted while the thread is ${thread.status}`,
    );
  }
  if (
    isManualCompactionActive(deps, thread) ||
    hasQueuedCompaction(deps, thread.id)
  ) {
    throw new ApiError(
      409,
      "invalid_request",
      "This thread is already compacting or has a compaction queued",
    );
  }

  const compactInput = createStandaloneBuiltinCompactCommandInput();
  const frontQueueIds: string[] = [];

  if (thread.status === "active") {
    const queued = await acceptThreadSendRequest(deps, {
      payload: { input: compactInput, mode: "queue-if-active" },
      thread,
    });
    if (queued.delivery === "queued") {
      frontQueueIds.push(queued.queuedMessage.id);
    }
  } else {
    const environment = await requireThreadCommandEnvironment(deps, { thread });
    await sendThreadMessage(deps, {
      environment,
      payload: { input: compactInput, mode: "start" },
      thread,
      trigger: "user",
    });
  }

  if (followUpPrompt !== undefined) {
    const followUp = await createQueuedMessageForThread(deps, {
      payload: {
        input: [{ mentions: [], text: followUpPrompt, type: "text" }],
      },
      thread: getThread(deps.db, thread.id) ?? thread,
    });
    holdCompactFollowUp(thread.id, followUp.id);
    frontQueueIds.push(followUp.id);
  }
  queueFirst(deps, thread.id, frontQueueIds);
}

function validatePinReorderOutcome(
  db: AppDeps["db"],
  outcome: ReorderPinnedThreadResult,
) {
  if (outcome.kind === "reordered" || outcome.kind === "unchanged") {
    return outcome.threads;
  }
  if (outcome.kind === "not_found") {
    throw new ApiError(404, "thread_not_found", "Thread not found");
  }
  if (outcome.kind === "not_pinned") {
    throw new ApiError(409, "invalid_request", "Thread is not pinned");
  }
  if (outcome.kind === "stale_neighbor") {
    throw new ApiError(409, "invalid_request", "Pinned thread order changed");
  }
  if (outcome.kind === "invalid_neighbor_order") {
    throw new ApiError(
      409,
      "invalid_request",
      "Pinned thread order is invalid",
    );
  }

  try {
    // Only cite rootThreadId if it is still a visible public thread.
    requirePublicThread(db, outcome.rootThreadId);
  } catch (error) {
    if (!(error instanceof ApiError)) {
      throw error;
    }
    throw new ApiError(409, "invalid_request", "Pinned thread order changed");
  }
  throw new ApiError(
    409,
    "invalid_request",
    `Pinned thread ${outcome.threadId} is grouped under its pinned parent ${outcome.parentThreadId}, so it has no top-level pin order. Reorder only top-level pins; its top-level pin is ${outcome.rootThreadId}.`,
  );
}

function commitThreadPin(
  deps: AppDeps,
  threadId: string,
  { detachFromParentId, position }: PinThreadRequest,
) {
  const notifications = new NotificationBuffer();
  const move = deps.db.transaction(
    (tx) => {
      const previousThread = requirePublicThread(deps.db, threadId);
      if (detachFromParentId) {
        if (previousThread.parentThreadId !== detachFromParentId) {
          throw new ApiError(409, "invalid_request", "Thread parent changed");
        }
        updateThread(tx, notifications, threadId, {
          parentThreadId: null,
          sectionId: getThread(tx, detachFromParentId)?.sectionId ?? null,
        });
      }
      let updatedThread = pinThread(tx, notifications, { threadId });
      if (position && updatedThread) {
        // A new pin already queued its notification.
        const notifier =
          previousThread.pinnedAt === null ? noopNotifier : notifications;
        const roots = validatePinReorderOutcome(
          deps.db,
          reorderPinnedThread({ db: tx, notifier, threadId, ...position }),
        );
        updatedThread = roots.find((row) => row.id === threadId) ?? null;
      }
      if (!updatedThread) {
        throw new ApiError(404, "thread_not_found", "Thread not found");
      }
      return { previousThread, updatedThread };
    },
    { behavior: "immediate" },
  );
  notifications.flushInto(deps.hub);
  return move;
}

async function waitForWorktreeTeardownBlocker(
  deps: AppDeps,
  thread: Thread,
  deadlineMs: number,
): Promise<string | null> {
  if (isCloudThread(thread) || thread.environmentId === null) {
    return null;
  }
  const envId = thread.environmentId;
  let env = getEnvironment(deps.db, envId);
  while (env?.teardownStatus === "running" && Date.now() < deadlineMs) {
    await delay(WORKTREE_TEARDOWN_POLL_MS);
    env = getEnvironment(deps.db, envId);
  }

  let teardownStatus = env?.teardownStatus;
  // A failed teardown that left only an empty folder can be parked immediately (#3483).
  if (env?.teardownStatus === "failed") {
    const parked = await parkEmptiedWorktree(deps, env);
    teardownStatus = parked
      ? null
      : getEnvironment(deps.db, envId)?.teardownStatus;
  }

  if (teardownStatus === "running") {
    return "This thread's worktree is still being removed. Try again in a moment.";
  }
  if (teardownStatus === "failed") {
    return "This thread's worktree couldn't be removed. Cloudroom retries every minute, so try again after that.";
  }
  return null;
}

async function restoreSingleArchivedThread(
  deps: AppDeps,
  archived: Thread,
  keepParent: boolean,
  deadlineMs: number,
): Promise<void> {
  const blocker = await waitForWorktreeTeardownBlocker(
    deps,
    archived,
    deadlineMs,
  );
  if (blocker !== null) {
    throw new ApiError(409, "environment_removing", blocker);
  }

  // Re-fetch after waiting so concurrent deletes fail cleanly.
  const current = requirePublicThread(deps.db, archived.id);
  const providerThreadId = getLastProviderThreadId(deps, current.id);
  if (isCloudThread(current)) {
    const cloudBinding = binding(deps.db, current.id);
    if (cloudBinding) {
      await cloudroom(deps).requireOwnThread(cloudBinding);
    }
  }

  const restored = unarchiveThreadKeepingOpenParent(
    deps,
    current.id,
    keepParent,
  );
  if (restored !== null) {
    if (isCloudThread(restored)) {
      void cloudroom(deps)
        .restore(restored.id)
        .catch((error: unknown) =>
          deps.logger.warn(
            {
              error: error instanceof Error ? error.message : String(error),
              threadId: restored.id,
            },
            "The thread's sandbox could not be restored",
          ),
        );
      // Notify Cloud sync immediately so archived parent association stays intact (#2928).
      if (keepParent && restored.parentThreadId) {
        void cloudroom(deps)
          .sync.keptParent(restored.id)
          .catch(() => {});
      }
    } else if (restored.environmentId !== null) {
      refreshProviderRetirement(deps, restored.environmentId);
      void restoreParkedWorktree(
        deps,
        restored.id,
        restored.environmentId,
      ).catch((error: unknown) =>
        deps.logger.warn(
          {
            error: error instanceof Error ? error.message : String(error),
            threadId: restored.id,
          },
          "The thread's worktree could not be restored",
        ),
      );
    }
    emitPluginThreadUnarchived(restored);
  }

  if (!isCloudThread(current) && providerThreadId && current.environmentId) {
    const env = getEnvironment(deps.db, current.environmentId);
    if (env) {
      dispatchThreadUnarchiveCommand(deps, {
        environment: env,
        providerThreadId,
        thread: current,
      });
    }
  }
}

export function registerThreadLifecycleActionRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
): void {
  const endpoints = publicApiRoutes.threads;

  router.post(endpoints.stop, async (context, query) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const environment = resolveThreadHostCommandEnvironment({
      db: deps.db,
      thread,
    });

    teleports(deps).abandon(thread.id);
    cancelPendingThreadTeleport(deps.db, thread.id);
    const cancelledRetries = cancelRetriesForExplicitStop(deps, thread.id);
    cancelNeverStopBridge(thread.id);
    cancelDirectorySwitchContinue(thread.id);
    cancelInterruptedThreadStartInput(deps.db, thread.id);

    // Record manual interruption for failed threads or idle threads holding workflow notices (#821, #4543).
    if (
      !isCloudThread(thread) &&
      (thread.status === "error" ||
        (thread.status === "idle" && isNoticeHeldByWorkflow(deps.db, thread)))
    ) {
      deps.db.transaction((tx) =>
        appendThreadInterruptedEventInTransaction(tx, {
          liveStreamBuffer: deps.liveStreamBuffer,
          reason: "manual-stop",
          threadId: thread.id,
        }),
      );
      deps.hub.notifyThread(thread.id, ["events-appended"], {
        eventTypes: ["system/thread/interrupted"],
      });
    }

    await stopThreadForCurrentState(
      deps,
      thread,
      environment,
      query.endProcesses === "true"
        ? { endProcesses: true }
        : { keepSession: true },
    );
    deps.telemetry.recordFeatureUsage(
      isCloudThread(thread) ? cloudExecution(deps, thread.id) : "local",
      { thread_stop: 1 },
    );
    return context.json({ cancelledRetries, ok: true });
  });

  router.post(endpoints.compact, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    await runThreadCompaction(deps, thread, payload.then);
    return context.json({ ok: true });
  });

  router.post(endpoints.clearContext, async (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (isCloudThread(thread)) {
      await cloudroom(deps).clearContext(thread);
      return context.json({ ok: true });
    }
    const environment = await requireThreadCommandEnvironment(deps, { thread });
    await clearThreadContext(deps, { environment, thread });
    return context.json({ ok: true });
  });

  router.post(endpoints.cancelPlan, async (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (planModeStaysOn(thread.providerId)) {
      // Sticky-plan providers (e.g. Codex) exit Plan mode explicitly (#3077).
      if (getStickyPlanTurnId(deps.db, thread) === null) {
        throw new ApiError(409, "invalid_request", "Plan mode is not active");
      }
      if (thread.status === "active") {
        const environment = requireThreadHostCommandEnvironment({
          db: deps.db,
          thread,
        });
        await stopThreadForCurrentState(deps, thread, environment, {
          keepSession: true,
        });
      }
      appendThreadEvent(deps, {
        data: {
          message: "Exited Plan mode",
          operation: THREAD_PLAN_EXIT_OPERATION,
          operationId: createEventId(),
          status: "completed",
        },
        scope: threadScope(),
        threadId: thread.id,
        type: "system/operation",
      });
      return context.json({ ok: true });
    }

    const bannerActivity = getThreadPromptBannerActivity(deps, thread);
    if (bannerActivity.activePlanModeCount === 0) {
      throw new ApiError(409, "invalid_request", "Plan mode is not active");
    }
    if (bannerActivity.activePlanTurnId === null) {
      throw new ApiError(
        409,
        "invalid_request",
        "The active Plan turn could not be identified",
      );
    }

    const environment = requireThreadHostCommandEnvironment({
      db: deps.db,
      thread,
    });
    await runLiveHostCommand(deps, {
      command: {
        environmentId: environment.id,
        expectedTurnId: bannerActivity.activePlanTurnId,
        threadId: thread.id,
        type: "thread.plan.cancel",
      },
      hostId: environment.hostId,
      timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
    });

    const refreshed = requirePublicThread(deps.db, thread.id);
    if (
      getThreadPromptBannerActivity(deps, refreshed).activePlanModeCount > 0
    ) {
      throw new ApiError(
        409,
        "invalid_request",
        "The provider did not confirm that Plan mode exited",
      );
    }
    return context.json({ ok: true });
  });

  router.post(endpoints.clearGoal, async (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    await assertGoalSupported(deps, thread);
    if (!getThreadPromptBannerActivity(deps, thread).hasGoal) {
      throw new ApiError(409, "invalid_request", "No Goal to clear");
    }

    const environment = await requireThreadCommandEnvironment(deps, { thread });
    requireConnectedHostSession(deps, environment.hostId);
    const execution = await buildExecutionOptions(
      deps,
      {},
      { threadId: thread.id },
    );
    const prepared = await prepareTurnSubmitCommandPayload(deps, {
      environment,
      execution,
      input: [],
      permissionEscalation: "ask",
      target: { expectedTurnId: null, mode: "auto" },
      thread,
    });

    const outcome = await runLiveHostCommand(deps, {
      command: {
        bridgeLaunch: prepared.bridgeLaunch,
        environmentId: environment.id,
        options: prepared.options,
        resumeContext: prepared.resumeContext,
        threadId: thread.id,
        type: "thread.goal.clear",
      },
      hostId: environment.hostId,
      timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
    });

    const refreshed = requirePublicThread(deps.db, thread.id);
    if (getThreadPromptBannerActivity(deps, refreshed).hasGoal) {
      throw new ApiError(
        409,
        "invalid_request",
        outcome.cleared
          ? "The provider did not confirm that the Goal was cleared"
          : "The provider did not clear the Goal",
      );
    }
    return context.json({ ok: true });
  });

  router.post(endpoints.setGoal, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    await assertGoalSupported(deps, thread);
    await setThreadGoal(deps, thread, payload);
    return context.json({ ok: true });
  });

  router.post(endpoints.open, (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (payload.file !== null) {
      parseSafeRelativeRoutePath(payload.file.path);
    }
    const delivered = deps.hub.notifyThreadOpen(
      { projectId: thread.projectId, threadId: thread.id },
      { split: payload.split ?? "replace", file: payload.file },
    );
    return context.json({ delivered });
  });

  router.post(endpoints.paneAction, (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const delivered = deps.hub.notifyThreadPaneAction(
      { projectId: thread.projectId, threadId: thread.id },
      payload.action,
    );
    return context.json({ delivered });
  });

  router.post(endpoints.move, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const moved = await moveThreadToProject(
      deps,
      thread.id,
      payload.projectId,
      "local",
    );
    return context.json({
      ...moved,
      thread: toThreadResponseFromThread(deps, { thread: moved.thread }),
    });
  });

  router.post(endpoints.worktree, (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    return context.json(
      requestThreadWorktreeMove(deps, thread.id, payload.carry ?? [], {
        self: payload.self ?? true,
      }),
    );
  });

  router.post(endpoints.pin, (context, request) => {
    const threadId = context.req.param("id");
    const move = commitThreadPin(deps, threadId, request);
    // A failed parent notice must not report a committed drop as failed.
    void handleThreadOwnershipChange(deps, move).catch((err) =>
      deps.logger.error({ err, threadId }, "Failed to notify parent after pin"),
    );
    return context.json({
      ...toThreadResponseFromThread(deps, { thread: move.updatedThread }),
      pinSortKey: move.updatedThread.pinSortKey,
    });
  });

  router.post(endpoints.unpin, (context) => {
    const existing = requirePublicThread(deps.db, context.req.param("id"));
    const updated = unpinThread(deps.db, deps.hub, { threadId: existing.id });
    if (!updated) {
      throw new ApiError(404, "thread_not_found", "Thread not found");
    }
    return context.json(toThreadResponseFromThread(deps, { thread: updated }));
  });

  router.patch(endpoints.pinOrder, (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    validatePinReorderOutcome(
      deps.db,
      reorderPinnedThread({
        db: deps.db,
        nextThreadId: payload.nextThreadId,
        notifier: deps.hub,
        previousThreadId: payload.previousThreadId,
        threadId: thread.id,
      }),
    );
    const pinnedRoots: ThreadListResponse = toThreadListEntryResponses(deps, {
      threads: listActiveVisiblePinnedThreadRootsWithPendingInteractionState(
        deps.db,
      ),
    });
    return context.json(pinnedRoots);
  });

  router.post(endpoints.archiveAll, async (context, query) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const family = listThreadWithDescendants(deps, thread);
    const includeLive = query.includeLive === "true";
    // Self-archive header lets an agent's current turn wrap up first (#2880).
    const self = context.req.header(HUMAN_CLICK_THREAD_HEADER) === thread.id;

    const hasOpenCloudMember = family.some(
      (item) => isCloudThread(item) && item.archivedAt === null,
    );
    if (!hasOpenCloudMember) {
      const outcome = archiveThreadAndChildren(
        deps,
        { includeLive, parentThread: thread, self },
        family,
      );
      return context.json({ ok: true, ...outcome });
    }

    const checkOwner = await cloudroom(deps).threadOwnerCheck();
    // Re-read root thread because descendants may have changed during async check.
    const outcome = archiveThreadAndChildren(deps, {
      checkOwner,
      includeLive,
      parentThread: requirePublicThread(deps.db, thread.id),
      self,
    });
    return context.json({ ok: true, ...outcome });
  });

  router.post(endpoints.unarchive, async (context, query) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const siblings =
      query.withChildren === "true"
        ? listThreadsArchivedWith(deps, thread)
        : [];
    // Share one 20s budget across root + children so remote relay stays under 30s.
    const deadlineMs = Date.now() + UNARCHIVE_REQUEST_BUDGET_MS;

    await restoreSingleArchivedThread(
      deps,
      thread,
      query.keepParent === "true",
      deadlineMs,
    );

    const unarchivedThreadIds = [thread.id];
    for (const child of siblings) {
      try {
        await restoreSingleArchivedThread(deps, child, true, deadlineMs);
        unarchivedThreadIds.push(child.id);
      } catch (error) {
        deps.logger.warn(
          {
            error: error instanceof Error ? error.message : String(error),
            threadId: child.id,
          },
          "A thread archived with its parent could not be restored",
        );
      }
    }
    return context.json({ ok: true, unarchivedThreadIds });
  });

  router.post(endpoints.read, (context) => {
    const threadId = context.req.param("id");
    requirePublicThread(deps.db, threadId);
    const updated = updateThread(deps.db, deps.hub, threadId, {
      lastReadAt: Date.now(),
    });
    if (!updated) {
      throw new ApiError(404, "thread_not_found", "Thread not found");
    }
    return context.json(toThreadResponseFromThread(deps, { thread: updated }));
  });

  router.post(endpoints.unread, (context) => {
    const threadId = context.req.param("id");
    requirePublicThread(deps.db, threadId);
    const updated = updateThread(deps.db, deps.hub, threadId, {
      lastReadAt: null,
    });
    if (!updated) {
      throw new ApiError(404, "thread_not_found", "Thread not found");
    }
    return context.json(toThreadResponseFromThread(deps, { thread: updated }));
  });
}
