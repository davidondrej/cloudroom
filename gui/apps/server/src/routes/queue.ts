import { listQueuedThreadMessagesForApi } from "@cloudroom/db";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import { toListedThreadQueuedMessages } from "../services/threads/thread-queued-messages.js";
import type { AppDeps } from "../types.js";

/**
 * Workspace-wide view of pending queued messages across all threads (used by
 * queue views and plugins recovering held rows after restart).
 */
export function registerQueueRoutes(app: Hono, deps: AppDeps): void {
  const { get } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });

  get(publicApiRoutes.queue.list, (context, query) => {
    const filter: Parameters<typeof listQueuedThreadMessagesForApi>[1] = {};
    if (query.threadId !== undefined) filter.threadId = query.threadId;
    if (query.waitHolder !== undefined) filter.waitHolder = query.waitHolder;
    const queued = listQueuedThreadMessagesForApi(deps.db, filter);
    return context.json(toListedThreadQueuedMessages(deps.db, queued));
  });
}
