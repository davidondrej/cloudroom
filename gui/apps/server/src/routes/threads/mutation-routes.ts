import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import {
  assertMachineThreadAllowed,
  assertMachineThreadCreateAllowed,
  assertMachineThreadForkAllowed,
} from "../../machine-access-guard.js";
import { cloudroom, isCloudThread } from "../../services/cloudroom/commands.js";
import { requirePublicThread } from "../../services/lib/entity-lookup.js";
import { noteRoomCliStart } from "../../services/system/agent-starts.js";
import { requireChildThreadsConfirmation } from "../../services/threads/child-thread-confirmation.js";
import { listThreadWithDescendants } from "../../services/threads/thread-archive.js";
import { startFreshThread } from "../../services/threads/fresh-thread.js";
import {
  createThreadOnce,
  type CreatedThread,
} from "../../services/threads/thread-create.js";
import { createThreadForkFromRequest } from "../../services/threads/thread-fork.js";
import { deleteThreadOnMac } from "../../services/threads/thread-lifecycle.js";
import { assertValidParentThread } from "../../services/threads/thread-parent.js";
import { toThreadResponseFromThread } from "../../services/threads/thread-runtime-display.js";
import type { AppDeps } from "../../types.js";
import { assertThreadSectionExists } from "./query-helpers.js";
import {
  applyThreadExecutionPatch,
  applyThreadSpeed,
  applyThreadMetadataUpdate,
  hasThreadExecutionPatchFields,
} from "./update-execution.js";

export function registerThreadMutationRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
): void {
  const endpoints = publicApiRoutes.threads;

  router.post(endpoints.create, async (context, payload) => {
    assertMachineThreadCreateAllowed(deps, context, payload);
    if (payload.sectionId) {
      assertThreadSectionExists(deps, payload.sectionId);
    }

    const request = { ...payload, origin: payload.origin };
    const created: CreatedThread = payload.continuesThreadId
      ? await startFreshThread(deps, payload.continuesThreadId, request)
      : await createThreadOnce(deps, request);
    if (payload.origin === "cli") {
      noteRoomCliStart(deps.db, created);
    }

    // Only spawn reports cloudDestination so polling reads stay cheap (#3106).
    return context.json(
      {
        ...toThreadResponseFromThread(deps, { thread: created }),
        ...(created.cloudDestination
          ? { cloudDestination: created.cloudDestination }
          : {}),
      },
      201,
    );
  });

  router.post(endpoints.fork, async (context, payload) => {
    assertMachineThreadForkAllowed(deps, context, payload);
    const forked = await createThreadForkFromRequest(deps, payload);
    if (payload.origin === "cli") {
      noteRoomCliStart(deps.db, forked);
    }
    return context.json(
      toThreadResponseFromThread(deps, { thread: forked }),
      201,
    );
  });

  router.patch(endpoints.update, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (
      payload.parentThreadId &&
      payload.parentThreadId !== thread.parentThreadId
    ) {
      assertMachineThreadAllowed(deps, context, payload.parentThreadId);
      assertValidParentThread(deps, {
        childThreadId: thread.id,
        cloudChild: isCloudThread(thread),
        parentThreadId: payload.parentThreadId,
      });
    }

    const resendOutcome = hasThreadExecutionPatchFields(payload)
      ? await applyThreadExecutionPatch(deps, thread, payload)
      : null;
    if (payload.serviceTier) {
      await applyThreadSpeed(deps, thread.id, payload.serviceTier);
    }
    const updated = await applyThreadMetadataUpdate(deps, thread, payload);

    if (resendOutcome?.delivery === "failed") {
      throw new ApiError(
        502,
        "resend_failed",
        `Switched to ${updated.providerId}, but its first turn didn't start: ${resendOutcome.error}. The conversation is kept; send a message to continue.`,
      );
    }

    return context.json({
      ...toThreadResponseFromThread(deps, { thread: updated }),
      ...(resendOutcome ? { resend: resendOutcome.delivery } : {}),
    });
  });

  router.del(endpoints.delete, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    requireChildThreadsConfirmation({
      action: "delete",
      confirmed: payload.childThreadsConfirmed,
      deps,
      thread,
    });

    for (const member of listThreadWithDescendants(deps, thread)) {
      // Remove Cloud sandbox link before local delete drops the binding row.
      if (isCloudThread(member)) {
        cloudroom(deps).remove(member.id);
      }
      deleteThreadOnMac(deps, member);
    }
    return context.json({ ok: true });
  });
}
