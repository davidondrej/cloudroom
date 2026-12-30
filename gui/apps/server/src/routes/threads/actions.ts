import { isStandaloneBuiltinTeleportCommand } from "@cloudroom/domain";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../../errors.js";
import {
  assertMachinePromptInputAllowed,
  assertMachineThreadAllowed,
} from "../../machine-access-guard.js";
import { getGateAuthKind } from "../../request-context.js";
import {
  cloudExecution,
  cloudroom,
  isCloudThread,
} from "../../services/cloudroom/commands.js";
import { teleports } from "../../services/cloudroom/teleport.js";
import { teleportToLocal } from "../../services/cloudroom/teleport-local.js";
import { requirePublicThread } from "../../services/lib/entity-lookup.js";
import { adoptMovedThreadAttachments } from "../../services/projects/attachments.js";
import { requireThreadCommandEnvironment } from "../../services/threads/thread-command-environment.js";
import { editThreadMessage } from "../../services/threads/thread-edit-message.js";
import { getLastProviderThreadId } from "../../services/threads/thread-events.js";
import { continueInFreshSession } from "../../services/threads/thread-harness-switch.js";
import { installThreadMoves } from "../../services/threads/thread-move.js";
import {
  AUTOMATION_RUN_HEADER,
  readAutomationRunIdHeader,
} from "../../services/threads/repeated-message-guard.js";
import { acceptThreadSendRequest } from "../../services/threads/thread-send-request.js";
import { ensureThreadIsWritable } from "../../services/threads/thread-send.js";
import { retryFailedTurn } from "../../services/threads/turn-retry.js";
import type { AppDeps } from "../../types.js";
import { registerThreadLifecycleActionRoutes } from "./lifecycle-routes.js";
import { registerThreadQueuedMessageRoutes } from "./queued-message-routes.js";

export function registerThreadActionRoutes(app: Hono, deps: AppDeps): void {
  const router = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });
  const endpoints = publicApiRoutes.threads;

  installThreadMoves(deps);

  router.post(endpoints.send, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    assertMachinePromptInputAllowed(context, payload.input);
    // Remote hosts may only attribute notices to their own threads (#4433).
    if (payload.senderThreadId) {
      assertMachineThreadAllowed(deps, context, payload.senderThreadId);
    }

    if (isStandaloneBuiltinTeleportCommand(payload.input)) {
      if (getGateAuthKind(context) === "machine") {
        throw new ApiError(
          403,
          "machine_host_scope_forbidden",
          "Remote hosts cannot teleport threads",
        );
      }
      if (isCloudThread(thread)) {
        await teleportToLocal(deps, thread.id);
      } else {
        await teleports(deps).begin(thread.id);
      }
      return context.json({ delivery: "sent", ok: true } as const);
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
    return context.json(
      await acceptThreadSendRequest(deps, { automationRunId, payload, thread }),
    );
  });

  router.post(endpoints.editMessage, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const cloud = isCloudThread(thread);
    const execution = cloud ? cloudExecution(deps, thread.id) : "local";

    const outcome = cloud
      ? await cloudroom(deps).editMessage(thread, payload)
      : await editThreadMessage(deps, {
          environment: await requireThreadCommandEnvironment(deps, { thread }),
          payload,
          thread,
        });
    deps.telemetry.recordFeatureUsage(execution, { thread_rewind: 1 });
    return context.json(outcome);
  });

  router.post(endpoints.retry, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    ensureThreadIsWritable(thread);
    const outcome = payload.freshSession
      ? await continueInFreshSession(
          deps,
          thread.id,
          getLastProviderThreadId(deps, thread.id),
          payload,
        )
      : await retryFailedTurn(deps, { request: payload, thread });
    return context.json(outcome);
  });

  registerThreadQueuedMessageRoutes(router, deps);
  registerThreadLifecycleActionRoutes(router, deps);
}
