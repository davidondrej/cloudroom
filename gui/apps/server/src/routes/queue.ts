import { listQueuedThreadMessagesForApi } from "@cloudroom/db";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { ZodError } from "zod";
import { ApiError } from "../errors.js";
import { cloudroom } from "../services/cloudroom/commands.js";
import { cloudQueueThreads } from "../services/cloudroom/store.js";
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
    const messages = toListedThreadQueuedMessages(deps.db, queued);
    if (filter.waitHolder === undefined) {
      for (const { id, providerId } of cloudQueueThreads(deps.db, filter.threadId)) {
        try {
          messages.push(...cloudroom(deps).listedQueue(id, providerId));
        } catch (error) {
          if (!(error instanceof ZodError)) throw error;
          deps.logger.warn(`Skipping invalid Cloud queue for thread ${id}`);
        }
      }
      messages.sort((a, b) => a.createdAt - b.createdAt);
    }
    return context.json(messages);
  });
}
