import { setTimeout as sleep } from "node:timers/promises";
import { HUMAN_CLICK_THREAD_HEADER } from "@cloudroom/config/human-click";
import {
  parkEmptiedWorktree,
  refreshProviderRetirement,
  restoreParkedWorktree,
} from "../../services/environments/environment-engine.js";
import {
  createEventId,
  deleteQueuedThreadMessage,
  getEnvironment,
  getQueuedThreadMessage,
  getThread,
  listActiveVisiblePinnedThreadRootsWithPendingInteractionState,
  pinThread,
  reorderPinnedThread,
  reorderQueuedThreadMessage,
  unpinThread,
  updateQueuedThreadMessage,
  updateThread,
  type ReorderPinnedThreadResult,
  type ReorderQueuedThreadMessageResult,
} from "@cloudroom/db";
import {
  publicApiRoutes,
  typedRoutes,
  type ThreadListResponse,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import type { Hono } from "hono";
import {
  THREAD_PLAN_EXIT_OPERATION,
  createStandaloneBuiltinCompactCommandInput,
  isStandaloneBuiltinTeleportCommand,
  threadScope,
  type Thread,
  type ThreadQueuedMessage,
} from "@cloudroom/domain";
import type { AppDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { getGateAuthKind } from "../../request-context.js";
import {
  assertMachinePromptInputAllowed,
  assertMachineThreadAllowed,
} from "../../machine-access-guard.js";
import {
  emitPluginMessageCancelled,
  emitPluginThreadUnarchived,
} from "../../services/plugins/plugin-thread-events.js";
import {
  attachQueuedMessageSenderTitles,
  toListedThreadQueuedMessages,
  toThreadQueuedMessage,
} from "../../services/threads/thread-queued-messages.js";
import {
  cancelRetriesForExplicitStop,
  retryFailedTurn,
} from "../../services/threads/turn-retry.js";
import { cancelInterruptedThreadStartInput } from "../../services/threads/thread-startup-store.js";
import {
  requireConnectedHostSession,
  requirePublicThread,
} from "../../services/lib/entity-lookup.js";
import { parseSafeRelativeRoutePath } from "../relative-route-path.js";
import {
  adoptMovedThreadAttachments,
  validatePromptAttachmentReferences,
} from "../../services/projects/attachments.js";
import {
  createQueuedMessageForThread,
  drainedQueuedMessageStatus,
  isNoticeHeldByWorkflow,
  queuedMessageAwaitingAcknowledgementError,
  sendQueuedMessageNow,
} from "../../services/threads/queued-messages.js";
import {
  ensureThreadIsNotAwaitingUserInteraction,
  ensureThreadIsWritable,
  ensureThreadQueueIsWritable,
  sendThreadMessage,
} from "../../services/threads/thread-send.js";
import { acceptThreadSendRequest } from "../../services/threads/thread-send-request.js";
import { editThreadMessage } from "../../services/threads/thread-edit-message.js";
import { clearThreadContext } from "../../services/threads/thread-context-clear.js";
import { continueInFreshSession } from "../../services/threads/thread-harness-switch.js";
import {
  installThreadMoves,
  moveThreadToProject,
} from "../../services/threads/thread-move.js";
import { cancelPendingThreadTeleport } from "../../services/threads/thread-teleport.js";
import {
  cancelDirectorySwitchContinue,
  requestThreadWorktreeMove,
} from "../../services/threads/thread-worktree-move.js";
import {
  buildExecutionOptions,
  dispatchThreadUnarchiveCommand,
  prepareTurnSubmitCommandPayload,
  setThreadGoal,
} from "../../services/threads/thread-commands.js";
import {
  appendThreadEvent,
  appendThreadInterruptedEventInTransaction,
  getLastProviderThreadId,
  isManualCompactionActive,
} from "../../services/threads/thread-events.js";
import {
  hasQueuedCompaction,
  holdCompactFollowUp,
  queueFirst,
} from "../../services/threads/compact-follow-up.js";
import { stopThreadForCurrentState } from "../../services/threads/thread-lifecycle.js";
import {
  getStickyPlanTurnId,
  planModeStaysOn,
} from "../../services/providers/provider-plan-command.js";
import {
  getThreadPromptBannerActivity,
  toThreadListEntryResponses,
  toThreadResponseFromThread,
} from "../../services/threads/thread-runtime-display.js";
import { archiveThreadAndChildren, listThreadsArchivedWith, listThreadWithDescendants } from "../../services/threads/thread-archive.js";
import { unarchiveThreadKeepingOpenParent } from "../../services/threads/thread-ownership.js";
import { cloudExecution, cloudroom, isCloudThread } from "../../services/cloudroom/commands.js";
import { teleports } from "../../services/cloudroom/teleport.js";
import { binding } from "../../services/cloudroom/store.js";
import { teleportToLocal } from "../../services/cloudroom/teleport-local.js";
import {
  requireThreadCommandEnvironment,
  requireThreadHostCommandEnvironment,
  resolveThreadHostCommandEnvironment,
} from "../../services/threads/thread-command-environment.js";
import {
  LIVE_DAEMON_COMMAND_TIMEOUT_MS,
  runLiveHostCommand,
} from "../../services/hosts/live-command.js";

function toQueuedMessageOrderResponse(
  db: AppDeps["db"],
  result: ReorderQueuedThreadMessageResult,
): ThreadQueuedMessage[] {
  switch (result.kind) {
    case "reordered":
    case "unchanged":
      return toListedThreadQueuedMessages(db, result.queuedMessages);
    case "not_found":
      throw new ApiError(404, "invalid_request", "Queued message not found");
    case "claimed":
      throw new ApiError(
        409,
        "invalid_request",
        "Queued message is already being sent",
      );
    case "stale_neighbor":
      throw new ApiError(
        409,
        "invalid_request",
        "Queued message order changed",
      );
    case "invalid_neighbor_order":
      throw new ApiError(
        409,
        "invalid_request",
        "Queued message order is invalid",
      );
  }
}

// Goals run only on providers that offer /goal, today Codex (#855).
// Waits out startup registration; an unknown provider ends at settle.
async function requireGoalSupport(
  deps: AppDeps,
  thread: Thread,
): Promise<void> {
  await deps.providerRegistry.whenProviderRegistered(thread.providerId);
  const actions = deps.providerRegistry.get(thread.providerId)?.info
    .composerActions;
  if (!actions?.some((action) => action.kind === "goal")) {
    throw new ApiError(
      409,
      "invalid_request",
      `Provider "${thread.providerId}" does not support Goals. Goals work on Codex threads.`,
    );
  }
}

/**
 * `room-cli thread compact`: an idle thread compacts now, a busy one first thing after its turn, so an agent can
 * compact itself. `then` runs right after it, saying how it went (compact-follow-up.ts; Core does this for Cloud).
 */
async function compactThreadContext(
  deps: AppDeps,
  thread: Thread,
  then?: string,
): Promise<void> {
  ensureThreadIsWritable(thread);
  if (isCloudThread(thread)) return cloudroom(deps).compact(thread, then);
  if (!deps.providerRegistry.supportsManualCompaction(thread.providerId)) {
    throw new ApiError(
      409,
      "invalid_request",
      `Provider "${thread.providerId}" does not support manual context compaction`,
    );
  }
  if (!["idle", "error", "active"].includes(thread.status)) {
    throw new ApiError(409, "invalid_request", `Context can't be compacted while the thread is ${thread.status}`);
  }
  if (isManualCompactionActive(deps, thread) || hasQueuedCompaction(deps, thread.id)) {
    throw new ApiError(409, "invalid_request", "This thread is already compacting or has a compaction queued");
  }
  const input = createStandaloneBuiltinCompactCommandInput();
  const first: string[] = [];
  if (thread.status === "active") {
    const sent = await acceptThreadSendRequest(deps, { thread, payload: { input, mode: "queue-if-active" } });
    if (sent.delivery === "queued") first.push(sent.queuedMessage.id);
  } else {
    const environment = await requireThreadCommandEnvironment(deps, { thread });
    await sendThreadMessage(deps, { environment, payload: { input, mode: "start" }, thread, trigger: "user" });
  }
  if (then !== undefined) {
    const followUp = await createQueuedMessageForThread(deps, {
      thread: getThread(deps.db, thread.id) ?? thread,
      payload: { input: [{ type: "text", text: then, mentions: [] }] },
    });
    holdCompactFollowUp(thread.id, followUp.id);
    first.push(followUp.id);
  }
  queueFirst(deps, thread.id, first);
}

function buildActivePinnedThreadRootListResponse(
  deps: AppDeps,
): ThreadListResponse {
  return toThreadListEntryResponses(deps, {
    threads: listActiveVisiblePinnedThreadRootsWithPendingInteractionState(
      deps.db,
    ),
  });
}

function assertPinnedThreadOrderResult(
  db: AppDeps["db"],
  result: ReorderPinnedThreadResult,
): void {
  switch (result.kind) {
    case "reordered":
    case "unchanged":
      return;
    case "not_found":
      throw new ApiError(404, "thread_not_found", "Thread not found");
    case "not_pinned":
      throw new ApiError(409, "invalid_request", "Thread is not pinned");
    case "stale_neighbor":
      throw new ApiError(409, "invalid_request", "Pinned thread order changed");
    case "invalid_neighbor_order":
      throw new ApiError(
        409,
        "invalid_request",
        "Pinned thread order is invalid",
      );
    case "grouped_pin":
      try {
        // Name the top-level pin only if the reorder API would accept it.
        requirePublicThread(db, result.rootThreadId);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        throw new ApiError(409, "invalid_request", "Pinned thread order changed");
      }
      throw new ApiError(
        409,
        "invalid_request",
        `Pinned thread ${result.threadId} is grouped under its pinned parent ${result.parentThreadId}, so it has no top-level pin order. Reorder only top-level pins; its top-level pin is ${result.rootThreadId}.`,
      );
  }
}

export function registerThreadActionRoutes(app: Hono, deps: AppDeps): void {
  const { post, patch, del } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (msg) => new ApiError(400, "invalid_request", msg),
  });
  const routes = publicApiRoutes.threads;
  installThreadMoves(deps);

  post(routes.send, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    assertMachinePromptInputAllowed(context, payload.input);
    // A remote host may only name its own threads as sender, or their notices wake Mac threads (#4433).
    if (payload.senderThreadId)
      assertMachineThreadAllowed(deps, context, payload.senderThreadId);
    if (isStandaloneBuiltinTeleportCommand(payload.input)) {
      if (getGateAuthKind(context) === "machine") {
        throw new ApiError(
          403,
          "machine_host_scope_forbidden",
          "Remote hosts cannot teleport threads",
        );
      }
      if (isCloudThread(thread)) await teleportToLocal(deps, thread.id);
      else await teleports(deps).begin(thread.id);
      return context.json({ ok: true, delivery: "sent" } as const);
    }
    await adoptMovedThreadAttachments(deps, {
      threadId: thread.id,
      projectId: thread.projectId,
      input: payload.input,
    });
    return context.json(
      await acceptThreadSendRequest(deps, { payload, thread }),
    );
  });

  post(routes.editMessage, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const execution = isCloudThread(thread) ? cloudExecution(deps, thread.id) : "local";
    if (isCloudThread(thread)) {
      const result = await cloudroom(deps).editMessage(thread, payload);
      deps.telemetry.recordFeatureUsage(execution, { thread_rewind: 1 });
      return context.json(result);
    }
    const environment = await requireThreadCommandEnvironment(deps, {
      thread,
    });
    const result = await editThreadMessage(deps, {
      environment,
      payload,
      thread,
    });
    deps.telemetry.recordFeatureUsage(execution, { thread_rewind: 1 });
    return context.json(result);
  });

  post(routes.retry, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    ensureThreadIsWritable(thread);
    const result = payload.freshSession
      ? await continueInFreshSession(
          deps,
          thread.id,
          getLastProviderThreadId(deps, thread.id),
          payload,
        )
      : await retryFailedTurn(deps, { request: payload, thread });
    return context.json(result);
  });

  post(routes.createQueuedMessage, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    assertMachinePromptInputAllowed(context, payload.input);
    if (payload.senderThreadId)
      assertMachineThreadAllowed(deps, context, payload.senderThreadId);
    await adoptMovedThreadAttachments(deps, {
      threadId: thread.id,
      projectId: thread.projectId,
      input: payload.input,
    });
    const queuedMessage = await createQueuedMessageForThread(deps, {
      payload,
      thread,
    });
    return context.json(
      attachQueuedMessageSenderTitles(deps.db, [queuedMessage])[0]!,
      201,
    );
  });

  post(routes.sendQueuedMessage, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    ensureThreadQueueIsWritable(thread);
    // A delivered message stays "sent" even if its turn now asks the user (#1954).
    const drained = drainedQueuedMessageStatus(deps.db, {
      queuedMessageId: context.req.param("queuedMessageId"),
      threadId: thread.id,
    });
    if (drained === "sent") {
      return context.json({ ok: true, delivery: "sent" as const });
    }
    if (drained === "awaiting") throw queuedMessageAwaitingAcknowledgementError();
    ensureThreadIsNotAwaitingUserInteraction(deps, thread.id);
    const result = await sendQueuedMessageNow(deps, {
      queuedMessageId: context.req.param("queuedMessageId"),
      mode: payload.mode,
      threadId: context.req.param("id"),
    });
    return context.json({ ok: true, ...result });
  });

  patch(routes.reorderQueuedMessage, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (isCloudThread(thread)) {
      return context.json(await cloudroom(deps).reorderQueued(thread, { ...payload, queuedMessageId: context.req.param("queuedMessageId") }));
    }
    ensureThreadQueueIsWritable(thread);
    return context.json(
      toQueuedMessageOrderResponse(
        deps.db,
        reorderQueuedThreadMessage({
          db: deps.db,
          notifier: deps.hub,
          threadId: thread.id,
          queuedMessageId: context.req.param("queuedMessageId"),
          previousQueuedMessageId: payload.previousQueuedMessageId,
          nextQueuedMessageId: payload.nextQueuedMessageId,
        }),
      ),
    );
  });

  patch(routes.updateQueuedMessage, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    assertMachinePromptInputAllowed(context, payload.input);
    await adoptMovedThreadAttachments(deps, {
      threadId: thread.id,
      projectId: thread.projectId,
      input: payload.input,
    });
    if (isCloudThread(thread)) {
      return context.json(await cloudroom(deps).editQueued(thread, context.req.param("queuedMessageId"), payload));
    }
    ensureThreadQueueIsWritable(thread);
    await validatePromptAttachmentReferences({
      dataDir: deps.config.dataDir,
      input: payload.input,
      projectId: thread.projectId,
    });
    const result = updateQueuedThreadMessage(deps.db, deps.hub, {
      content: payload.input,
      expectedUpdatedAt: payload.expectedUpdatedAt,
      id: context.req.param("queuedMessageId"),
      threadId: thread.id,
    });
    if (result.kind === "not_found") {
      throw new ApiError(404, "invalid_request", "Queued message not found");
    }
    if (result.kind === "claimed") {
      throw new ApiError(
        409,
        "invalid_request",
        "Queued message is already being sent",
      );
    }
    if (result.kind === "stale") {
      throw new ApiError(
        409,
        "invalid_request",
        "Queued message changed since editing began",
      );
    }
    return context.json(
      attachQueuedMessageSenderTitles(deps.db, [
        toThreadQueuedMessage(result.queuedMessage),
      ])[0]!,
    );
  });

  del(routes.deleteQueuedMessage, async (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (isCloudThread(thread)) {
      await cloudroom(deps).cancelQueued(thread, context.req.param("queuedMessageId"));
      return context.json({ ok: true });
    }
    const queuedMessage = getQueuedThreadMessage(
      deps.db,
      context.req.param("queuedMessageId"),
    );
    if (!queuedMessage || queuedMessage.threadId !== context.req.param("id")) {
      throw new ApiError(404, "invalid_request", "Queued message not found");
    }
    const deleted = deleteQueuedThreadMessage(
      deps.db,
      deps.hub,
      context.req.param("queuedMessageId"),
    );
    if (!deleted) {
      throw new ApiError(404, "invalid_request", "Queued message not found");
    }
    emitPluginMessageCancelled(toThreadQueuedMessage(queuedMessage));
    return context.json({ ok: true });
  });

  post(routes.stop, async (context, query) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const environment = resolveThreadHostCommandEnvironment({
      db: deps.db,
      thread,
    });
    teleports(deps).abandon(thread.id);
    cancelPendingThreadTeleport(deps.db, thread.id);
    const cancelledRetries = cancelRetriesForExplicitStop(deps, thread.id);
    cancelDirectorySwitchContinue(thread.id);
    cancelInterruptedThreadStartInput(deps.db, thread.id);
    // A Stop pauses the queue only when it ends a turn, so a failed thread
    // records one, and so does an idle one whose workflow the Stop ends, or
    // its held notices would wake it (#821, #4543).
    if (
      !isCloudThread(thread) &&
      (thread.status === "error" ||
        (thread.status === "idle" && isNoticeHeldByWorkflow(deps.db, thread)))
    ) {
      deps.db.transaction((tx) =>
        appendThreadInterruptedEventInTransaction(tx, {
          threadId: thread.id,
          reason: "manual-stop",
          liveStreamBuffer: deps.liveStreamBuffer,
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
    deps.telemetry.recordFeatureUsage(isCloudThread(thread) ? cloudExecution(deps, thread.id) : "local", { thread_stop: 1 });
    return context.json({ ok: true, cancelledRetries });
  });

  post(routes.compact, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    await compactThreadContext(deps, thread, payload.then);
    return context.json({ ok: true });
  });

  post(routes.clearContext, async (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (isCloudThread(thread)) {
      await cloudroom(deps).clearContext(thread);
      return context.json({ ok: true });
    }
    const environment = await requireThreadCommandEnvironment(deps, { thread });
    await clearThreadContext(deps, { environment, thread });
    return context.json({ ok: true });
  });

  post(routes.cancelPlan, async (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (planModeStaysOn(thread.providerId)) {
      // Codex stays in Plan mode until this exit; a Stop doesn't end it (#3077).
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
        threadId: thread.id,
        type: "system/operation",
        scope: threadScope(),
        data: {
          operation: THREAD_PLAN_EXIT_OPERATION,
          operationId: createEventId(),
          status: "completed",
          message: "Exited Plan mode",
        },
      });
      return context.json({ ok: true });
    }
    const activity = getThreadPromptBannerActivity(deps, thread);
    if (activity.activePlanModeCount === 0) {
      throw new ApiError(409, "invalid_request", "Plan mode is not active");
    }
    if (activity.activePlanTurnId === null) {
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
        type: "thread.plan.cancel",
        environmentId: environment.id,
        threadId: thread.id,
        expectedTurnId: activity.activePlanTurnId,
      },
      hostId: environment.hostId,
      timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
    });
    const updatedThread = requirePublicThread(deps.db, thread.id);
    if (
      getThreadPromptBannerActivity(deps, updatedThread).activePlanModeCount > 0
    ) {
      throw new ApiError(
        409,
        "invalid_request",
        "The provider did not confirm that Plan mode exited",
      );
    }
    return context.json({ ok: true });
  });

  post(routes.clearGoal, async (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    await requireGoalSupport(deps, thread);
    if (!getThreadPromptBannerActivity(deps, thread).hasGoal) {
      throw new ApiError(409, "invalid_request", "No Goal to clear");
    }
    const environment = await requireThreadCommandEnvironment(deps, {
      thread,
    });
    requireConnectedHostSession(deps, environment.hostId);
    const execution = await buildExecutionOptions(
      deps,
      {},
      { threadId: thread.id },
    );
    const preparedRuntimeCommand = await prepareTurnSubmitCommandPayload(deps, {
      environment,
      execution,
      input: [],
      permissionEscalation: "ask",
      target: { mode: "auto", expectedTurnId: null },
      thread,
    });
    const result = await runLiveHostCommand(deps, {
      command: {
        type: "thread.goal.clear",
        environmentId: environment.id,
        threadId: thread.id,
        options: preparedRuntimeCommand.options,
        resumeContext: preparedRuntimeCommand.resumeContext,
        bridgeLaunch: preparedRuntimeCommand.bridgeLaunch,
      },
      hostId: environment.hostId,
      timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
    });
    const updatedThread = requirePublicThread(deps.db, thread.id);
    const updatedActivity = getThreadPromptBannerActivity(deps, updatedThread);
    if (updatedActivity.hasGoal && !result.cleared) {
      throw new ApiError(
        409,
        "invalid_request",
        "The provider did not clear the Goal",
      );
    }
    if (updatedActivity.hasGoal) {
      throw new ApiError(
        409,
        "invalid_request",
        "The provider did not confirm that the Goal was cleared",
      );
    }
    return context.json({ ok: true });
  });

  post(routes.setGoal, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    await requireGoalSupport(deps, thread);
    await setThreadGoal(deps, thread, payload);
    return context.json({ ok: true });
  });

  post(routes.open, (context, payload) => {
    const publicThread = requirePublicThread(deps.db, context.req.param("id"));
    if (payload.file !== null) {
      parseSafeRelativeRoutePath(payload.file.path);
    }
    const delivered = deps.hub.notifyThreadOpen(
      { projectId: publicThread.projectId, threadId: publicThread.id },
      { split: payload.split ?? "replace", file: payload.file },
    );
    return context.json({ delivered });
  });

  post(routes.paneAction, (context, payload) => {
    const publicThread = requirePublicThread(deps.db, context.req.param("id"));
    const delivered = deps.hub.notifyThreadPaneAction(
      { projectId: publicThread.projectId, threadId: publicThread.id },
      payload.action,
    );
    return context.json({ delivered });
  });

  post(routes.move, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const result = await moveThreadToProject(
      deps,
      thread.id,
      payload.projectId,
      "local",
    );
    return context.json({
      ...result,
      thread: toThreadResponseFromThread(deps, { thread: result.thread }),
    });
  });

  post(routes.worktree, (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    return context.json(
      requestThreadWorktreeMove(deps, thread.id, payload.carry ?? [], {
        self: payload.self ?? true,
      }),
    );
  });

  post(routes.pin, (context) => {
    const publicThread = requirePublicThread(deps.db, context.req.param("id"));
    const thread = pinThread(deps.db, deps.hub, {
      threadId: publicThread.id,
    });
    if (!thread) {
      throw new ApiError(404, "thread_not_found", "Thread not found");
    }
    return context.json(toThreadResponseFromThread(deps, { thread }));
  });

  post(routes.unpin, (context) => {
    const publicThread = requirePublicThread(deps.db, context.req.param("id"));
    const thread = unpinThread(deps.db, deps.hub, {
      threadId: publicThread.id,
    });
    if (!thread) {
      throw new ApiError(404, "thread_not_found", "Thread not found");
    }
    return context.json(toThreadResponseFromThread(deps, { thread }));
  });

  patch(routes.pinOrder, (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    assertPinnedThreadOrderResult(
      deps.db,
      reorderPinnedThread({
        db: deps.db,
        notifier: deps.hub,
        threadId: thread.id,
        previousThreadId: payload.previousThreadId,
        nextThreadId: payload.nextThreadId,
      }),
    );
    return context.json(buildActivePinnedThreadRootListResponse(deps));
  });

  post(routes.archiveAll, async (context, query) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const family = listThreadWithDescendants(deps, thread);
    const includeLive = query.includeLive === "true";
    // `room-cli thread archive --self` (#2880): the thread's own agent asks, so its turn may end first.
    const self = context.req.header(HUMAN_CLICK_THREAD_HEADER) === thread.id;
    if (!family.some(item => isCloudThread(item) && item.archivedAt === null)) {
      return context.json({ ok: true, ...archiveThreadAndChildren(deps, { parentThread: thread, includeLive, self }, family) });
    }
    const checkOwner = await cloudroom(deps).threadOwnerCheck();
    // A child may have joined or been archived during the account read.
    const result = archiveThreadAndChildren(deps, { parentThread: requirePublicThread(deps.db, thread.id), includeLive, self, checkOwner });
    return context.json({ ok: true, ...result });
  });

  /** Waits while a Local worktree is being removed. Returns why the thread can't come back yet, or null. */
  async function worktreeRemovalBlock(
    thread: ReturnType<typeof requirePublicThread>,
    deadline: number,
  ): Promise<string | null> {
    const environmentId = thread.environmentId;
    if (isCloudThread(thread) || environmentId === null) return null;
    const read = () => getEnvironment(deps.db, environmentId);
    let row = read();
    while (row?.teardownStatus === "running" && Date.now() < deadline) {
      await sleep(250);
      row = read();
    }
    let final = row?.teardownStatus;
    // A removal that failed with only the empty folder left parks now (#3483).
    if (row?.teardownStatus === "failed")
      final = (await parkEmptiedWorktree(deps, row))
        ? null
        : read()?.teardownStatus;
    if (final === "running")
      return "This thread's worktree is still being removed. Try again in a moment.";
    // A failed removal may have deleted the folder already; its retry parks it.
    if (final === "failed")
      return "This thread's worktree couldn't be removed. Cloudroom retries every minute, so try again after that.";
    return null;
  }

  /** One thread's restore, with everything that follows it. */
  async function unarchiveWithEffects(
    archived: ReturnType<typeof requirePublicThread>,
    keepParent: boolean,
    deadline: number,
  ): Promise<void> {
    // A worktree mid-removal would be deleted under the restored thread, so
    // wait for it to park; the restore below rebuilds it.
    const blocked = await worktreeRemovalBlock(archived, deadline);
    if (blocked !== null)
      throw new ApiError(409, "environment_removing", blocked);
    // Read again: it may have been deleted during the wait.
    const thread = requirePublicThread(deps.db, archived.id);
    const providerThreadId = getLastProviderThreadId(deps, thread.id);
    if (isCloudThread(thread)) {
      const saved = binding(deps.db, thread.id);
      if (saved) await cloudroom(deps).requireOwnThread(saved);
    }
    const unarchivedThread = unarchiveThreadKeepingOpenParent(
      deps,
      thread.id,
      keepParent,
    );
    if (unarchivedThread !== null) {
      if (isCloudThread(unarchivedThread)) void cloudroom(deps).restore(unarchivedThread.id).catch((error: unknown) => deps.logger.warn({ threadId: unarchivedThread.id, error: error instanceof Error ? error.message : String(error) }, "The thread's sandbox could not be restored"));
      // In the restore's own tick, before any wait: every list from now on, one already running too, keeps its archived parent (#2928).
      if (keepParent && isCloudThread(unarchivedThread) && unarchivedThread.parentThreadId) void cloudroom(deps).sync.keptParent(unarchivedThread.id).catch(() => {});
      if (!isCloudThread(unarchivedThread) && unarchivedThread.environmentId !== null) {
        refreshProviderRetirement(deps, unarchivedThread.environmentId);
        void restoreParkedWorktree(deps, unarchivedThread.id, unarchivedThread.environmentId).catch((error: unknown) => deps.logger.warn({ threadId: unarchivedThread.id, error: error instanceof Error ? error.message : String(error) }, "The thread's worktree could not be restored"));
      }
      emitPluginThreadUnarchived(unarchivedThread);
    }
    const environment = thread.environmentId
      ? getEnvironment(deps.db, thread.environmentId)
      : null;
    if (!isCloudThread(thread) && providerThreadId && environment) {
      dispatchThreadUnarchiveCommand(deps, {
        environment,
        providerThreadId,
        thread,
      });
    }
  }

  post(routes.unarchive, async (context, query) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const archivedWith =
      query.withChildren === "true" ? listThreadsArchivedWith(deps, thread) : [];
    // One deadline for the whole request, under the remote relay's 30 s.
    const deadline = Date.now() + 20_000;
    await unarchiveWithEffects(thread, query.keepParent === "true", deadline);
    const unarchivedThreadIds = [thread.id];
    for (const child of archivedWith) {
      // Its parent is open again, so it stays under it. One that can't come back never fails the others.
      try {
        await unarchiveWithEffects(child, true, deadline);
        unarchivedThreadIds.push(child.id);
      } catch (error) {
        deps.logger.warn({ threadId: child.id, error: error instanceof Error ? error.message : String(error) }, "A thread archived with its parent could not be restored");
      }
    }
    return context.json({ ok: true, unarchivedThreadIds });
  });

  post(routes.read, (context) => {
    requirePublicThread(deps.db, context.req.param("id"));
    const thread = updateThread(deps.db, deps.hub, context.req.param("id"), {
      lastReadAt: Date.now(),
    });
    if (!thread) {
      throw new ApiError(404, "thread_not_found", "Thread not found");
    }
    return context.json(toThreadResponseFromThread(deps, { thread }));
  });

  post(routes.unread, (context) => {
    requirePublicThread(deps.db, context.req.param("id"));
    const thread = updateThread(deps.db, deps.hub, context.req.param("id"), {
      lastReadAt: null,
    });
    if (!thread) {
      throw new ApiError(404, "thread_not_found", "Thread not found");
    }
    return context.json(toThreadResponseFromThread(deps, { thread }));
  });
}
