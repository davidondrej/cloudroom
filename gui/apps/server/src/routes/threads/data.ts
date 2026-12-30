import {
  getThreadPluginMetadata,
  listQueuedThreadMessages,
  patchThreadPluginMetadata,
} from "@cloudroom/db";
import { PROMPT_HISTORY_ENTRY_LIMIT } from "@cloudroom/domain";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../../errors.js";
import { cloudroom, isCloudThread } from "../../services/cloudroom/commands.js";
import { previewMessageFork } from "../../services/cloudroom/fork.js";
import { requirePublicThread } from "../../services/lib/entity-lookup.js";
import { parseBoundedPositiveOptionalInteger } from "../../services/lib/validation.js";
import {
  listCloudThreadPromptHistory,
  listThreadPromptHistory,
} from "../../services/prompt-history.js";
import { tryResolveExistingThreadExecutionPlan } from "../../services/threads/thread-execution-plan.js";
import { toListedThreadQueuedMessages } from "../../services/threads/thread-queued-messages.js";
import type { AppDeps } from "../../types.js";
import { registerThreadStorageAndFileRoutes } from "./storage-routes.js";
import { registerThreadTimelineDataRoutes } from "./timeline-routes.js";

export function registerThreadDataRoutes(app: Hono, deps: AppDeps): void {
  const router = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });
  const endpoints = publicApiRoutes.threads;

  registerThreadTimelineDataRoutes(router, deps);
  registerThreadStorageAndFileRoutes(router, deps);

  router.get(endpoints.pluginMetadata.get, (context, query) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const record = getThreadPluginMetadata(deps.db, thread.id, query.pluginId);
    if (record.corrupt) {
      deps.logger.warn(
        `Ignoring corrupt plugin metadata for thread ${thread.id}, plugin ${query.pluginId}`,
      );
    }
    return context.json(record.metadata);
  });

  router.patch(endpoints.pluginMetadata.update, (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const outcome = patchThreadPluginMetadata(deps.db, {
      pluginId: payload.pluginId,
      remove: payload.remove ?? [],
      set: payload.set ?? {},
      threadId: thread.id,
    });
    if (!outcome.ok) {
      throw new ApiError(
        413,
        "invalid_request",
        "pluginMetadata exceeds 256 KiB",
      );
    }
    if (outcome.replacedCorrupt) {
      deps.logger.warn(
        `Replaced corrupt plugin metadata for thread ${thread.id}, plugin ${payload.pluginId}`,
      );
    }
    return context.json(outcome.metadata);
  });

  router.get(endpoints.queuedMessages, (context) => {
    const threadId = context.req.param("id");
    const thread = requirePublicThread(deps.db, threadId);
    if (isCloudThread(thread)) {
      return context.json(
        cloudroom(deps).listedQueue(threadId, thread.providerId),
      );
    }
    return context.json(
      toListedThreadQueuedMessages(
        deps.db,
        listQueuedThreadMessages(deps.db, threadId),
      ),
    );
  });

  router.get(endpoints.promptHistory, (context, query) => {
    const threadId = context.req.param("id");
    const thread = requirePublicThread(deps.db, threadId);
    const limit = parseBoundedPositiveOptionalInteger({
      defaultValue: PROMPT_HISTORY_ENTRY_LIMIT,
      max: PROMPT_HISTORY_ENTRY_LIMIT,
      name: "limit",
      value: query.limit,
    });

    if (isCloudThread(thread)) {
      return context.json(
        listCloudThreadPromptHistory(deps, {
          limit,
          queuedMessages: cloudroom(deps).queue(threadId, thread.providerId),
          threadId,
        }),
      );
    }
    return context.json(listThreadPromptHistory(deps, { limit, threadId }));
  });

  router.get(endpoints.messageForkPoint, async (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const sequence = Number(context.req.param("sequence"));
    if (!Number.isSafeInteger(sequence) || sequence < 1) {
      throw new ApiError(400, "invalid_request", "Invalid fork sequence.");
    }
    return context.json(await previewMessageFork(deps, thread, sequence));
  });

  router.get(endpoints.defaultExecutionOptions, async (context) => {
    const threadId = context.req.param("id");
    requirePublicThread(deps.db, threadId);
    const plan = await tryResolveExistingThreadExecutionPlan(deps, {
      executionSource: "client/turn/requested",
      input: {},
      threadId,
    });
    return context.json(plan?.resolvedExecution ?? null);
  });
}
