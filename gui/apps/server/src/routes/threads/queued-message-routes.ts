import {
  deleteQueuedThreadMessage,
  getQueuedThreadMessage,
  reorderQueuedThreadMessage,
  updateQueuedThreadMessage,
  type ReorderQueuedThreadMessageResult,
} from "@cloudroom/db";
import type { ThreadQueuedMessage } from "@cloudroom/domain";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import {
  assertMachinePromptInputAllowed,
  assertMachineThreadAllowed,
} from "../../machine-access-guard.js";
import { getGateAuthKind } from "../../request-context.js";
import { cloudroom, isCloudThread } from "../../services/cloudroom/commands.js";
import { requirePublicThread } from "../../services/lib/entity-lookup.js";
import { emitPluginMessageCancelled } from "../../services/plugins/plugin-thread-events.js";
import {
  adoptMovedThreadAttachments,
  validatePromptAttachmentReferences,
} from "../../services/projects/attachments.js";
import {
  createQueuedMessageForThread,
  drainedQueuedMessageStatus,
  queuedMessageAwaitingAcknowledgementError,
  sendQueuedMessageNow,
} from "../../services/threads/queued-messages.js";
import {
  AUTOMATION_RUN_HEADER,
  readAutomationRunIdHeader,
} from "../../services/threads/repeated-message-guard.js";
import {
  attachQueuedMessageSenderTitles,
  toListedThreadQueuedMessages,
  toThreadQueuedMessage,
} from "../../services/threads/thread-queued-messages.js";
import {
  ensureThreadIsNotAwaitingUserInteraction,
  ensureThreadQueueIsWritable,
} from "../../services/threads/thread-send.js";
import type { AppDeps } from "../../types.js";

const REORDER_ERROR_BY_KIND = {
  claimed: { message: "Queued message is already being sent", status: 409 },
  invalid_neighbor_order: {
    message: "Queued message order is invalid",
    status: 409,
  },
  not_found: { message: "Queued message not found", status: 404 },
  stale_neighbor: { message: "Queued message order changed", status: 409 },
} as const;

const UPDATE_ERROR_BY_KIND = {
  claimed: { message: "Queued message is already being sent", status: 409 },
  not_found: { message: "Queued message not found", status: 404 },
  stale: { message: "Queued message changed since editing began", status: 409 },
} as const;

function mapReorderResult(
  db: AppDeps["db"],
  result: ReorderQueuedThreadMessageResult,
): ThreadQueuedMessage[] {
  if (result.kind === "reordered" || result.kind === "unchanged") {
    return toListedThreadQueuedMessages(db, result.queuedMessages);
  }
  const spec = REORDER_ERROR_BY_KIND[result.kind];
  throw new ApiError(spec.status, "invalid_request", spec.message);
}

export function registerThreadQueuedMessageRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
): void {
  const endpoints = publicApiRoutes.threads;

  router.post(endpoints.createQueuedMessage, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    assertMachinePromptInputAllowed(context, payload.input);
    if (payload.senderThreadId) {
      assertMachineThreadAllowed(deps, context, payload.senderThreadId);
    }

    await adoptMovedThreadAttachments(deps, {
      input: payload.input,
      projectId: thread.projectId,
      threadId: thread.id,
    });
    const automationRunId =
      getGateAuthKind(context) === "machine"
        ? undefined
        : readAutomationRunIdHeader(context.req.header(AUTOMATION_RUN_HEADER));
    const created = await createQueuedMessageForThread(deps, {
      automationRunId,
      payload,
      thread,
    });
    return context.json(
      attachQueuedMessageSenderTitles(deps.db, [created])[0]!,
      201,
    );
  });

  router.post(endpoints.sendQueuedMessage, async (context, payload) => {
    const threadId = context.req.param("id");
    const queuedMessageId = context.req.param("queuedMessageId");
    const thread = requirePublicThread(deps.db, threadId);
    ensureThreadQueueIsWritable(thread);

    // A delivered row stays "sent" even if its turn now awaits user input (#1954).
    const drainedStatus = drainedQueuedMessageStatus(deps.db, {
      queuedMessageId,
      threadId: thread.id,
    });
    if (drainedStatus === "sent") {
      return context.json({ delivery: "sent" as const, ok: true });
    }
    if (drainedStatus === "awaiting") {
      throw queuedMessageAwaitingAcknowledgementError();
    }

    ensureThreadIsNotAwaitingUserInteraction(deps, thread.id);
    const outcome = await sendQueuedMessageNow(deps, {
      mode: payload.mode,
      queuedMessageId,
      threadId,
    });
    return context.json({ ok: true, ...outcome });
  });

  router.patch(endpoints.reorderQueuedMessage, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const queuedMessageId = context.req.param("queuedMessageId");

    if (isCloudThread(thread)) {
      return context.json(
        await cloudroom(deps).reorderQueued(thread, {
          ...payload,
          queuedMessageId,
        }),
      );
    }

    ensureThreadQueueIsWritable(thread);
    const outcome = reorderQueuedThreadMessage({
      db: deps.db,
      nextQueuedMessageId: payload.nextQueuedMessageId,
      notifier: deps.hub,
      previousQueuedMessageId: payload.previousQueuedMessageId,
      queuedMessageId,
      threadId: thread.id,
    });
    return context.json(mapReorderResult(deps.db, outcome));
  });

  router.patch(endpoints.updateQueuedMessage, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const queuedMessageId = context.req.param("queuedMessageId");
    assertMachinePromptInputAllowed(context, payload.input);

    await adoptMovedThreadAttachments(deps, {
      input: payload.input,
      projectId: thread.projectId,
      threadId: thread.id,
    });

    if (isCloudThread(thread)) {
      return context.json(
        await cloudroom(deps).editQueued(thread, queuedMessageId, payload),
      );
    }

    ensureThreadQueueIsWritable(thread);
    await validatePromptAttachmentReferences({
      dataDir: deps.config.dataDir,
      input: payload.input,
      projectId: thread.projectId,
    });

    const outcome = updateQueuedThreadMessage(deps.db, deps.hub, {
      content: payload.input,
      expectedUpdatedAt: payload.expectedUpdatedAt,
      id: queuedMessageId,
      threadId: thread.id,
    });
    if (outcome.kind !== "updated") {
      const spec = UPDATE_ERROR_BY_KIND[outcome.kind];
      throw new ApiError(spec.status, "invalid_request", spec.message);
    }

    return context.json(
      attachQueuedMessageSenderTitles(deps.db, [
        toThreadQueuedMessage(outcome.queuedMessage),
      ])[0]!,
    );
  });

  router.del(endpoints.deleteQueuedMessage, async (context) => {
    const threadId = context.req.param("id");
    const queuedMessageId = context.req.param("queuedMessageId");
    const thread = requirePublicThread(deps.db, threadId);

    if (isCloudThread(thread)) {
      await cloudroom(deps).cancelQueued(thread, queuedMessageId);
      return context.json({ ok: true });
    }

    const row = getQueuedThreadMessage(deps.db, queuedMessageId);
    if (!row || row.threadId !== threadId) {
      throw new ApiError(404, "invalid_request", "Queued message not found");
    }
    const deleted = deleteQueuedThreadMessage(
      deps.db,
      deps.hub,
      queuedMessageId,
    );
    if (!deleted) {
      throw new ApiError(404, "invalid_request", "Queued message not found");
    }
    emitPluginMessageCancelled(toThreadQueuedMessage(row));
    return context.json({ ok: true });
  });
}
