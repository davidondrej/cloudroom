import {
  createEventId,
  getThread,
  setThreadExecutionOverride,
  updateThread,
  type UpdateThreadInput,
} from "@cloudroom/db";
import {
  isMentionableHiddenThread,
  THREAD_MODEL_SELECTION_OPERATION,
  threadScope,
  type AgentSwitch,
  type ServiceTier,
  type Thread,
} from "@cloudroom/domain";
import type { UpdateThreadRequest as ThreadUpdatePayload } from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import { cloudroom, isCloudThread } from "../../services/cloudroom/commands.js";
import { normalizeCloudProvider } from "../../services/cloudroom/events.js";
import { binding } from "../../services/cloudroom/store.js";
import {
  requireEnvironment,
  requirePublicThread,
} from "../../services/lib/entity-lookup.js";
import {
  buildManualNeverStopBridge,
  getActiveNeverStopBridge,
} from "../../services/threads/never-stop.js";
import { dispatchThreadRenameCommand } from "../../services/threads/thread-commands.js";
import { appendThreadEvent } from "../../services/threads/thread-events.js";
import { applyThreadExecutionOverride } from "../../services/threads/thread-execution-override.js";
import { tryResolveExistingThreadExecutionPlan } from "../../services/threads/thread-execution-plan.js";
import {
  requireSwitchableThread,
  switchThreadHarness,
  type HarnessSwitchResend,
} from "../../services/threads/thread-harness-switch.js";
import { cancelThreadTitleRetry } from "../../services/threads/thread-metadata-inference.js";
import { handleThreadOwnershipChange } from "../../services/threads/thread-ownership.js";
import { assertValidParentThread } from "../../services/threads/thread-parent.js";
import { cancelTitleRecheck } from "../../services/threads/title-recheck.js";
import type { AppDeps } from "../../types.js";
import { assertThreadSectionExists } from "./query-helpers.js";

async function resolveDirectorModelSwitch(
  deps: AppDeps,
  thread: Thread,
  targetProvider: string,
  targetModel: string | null,
): Promise<AgentSwitch | undefined> {
  if (targetModel === null || !isMentionableHiddenThread(thread)) {
    return undefined;
  }
  const currentPlan = await tryResolveExistingThreadExecutionPlan(deps, {
    executionSource: "client/turn/requested",
    input: {},
    threadId: thread.id,
  }).catch(() => null);
  const previousModel = currentPlan?.resolvedExecution.model;
  if (
    previousModel === undefined ||
    (previousModel === targetModel && targetProvider === thread.providerId)
  ) {
    return undefined;
  }
  return {
    from: { model: previousModel, providerId: thread.providerId },
    to: { model: targetModel, providerId: targetProvider },
  };
}

export function hasThreadExecutionPatchFields(
  payload: ThreadUpdatePayload,
): boolean {
  return (
    payload.providerId !== undefined ||
    "model" in payload ||
    "reasoningLevel" in payload ||
    payload.idleSessionOnly === true ||
    payload.resend === true ||
    payload.neverStop !== undefined
  );
}

export async function applyThreadExecutionPatch(
  deps: AppDeps,
  thread: Thread,
  payload: ThreadUpdatePayload,
): Promise<HarnessSwitchResend | null> {
  if (!hasThreadExecutionPatchFields(payload)) {
    return null;
  }
  const requestedProvider = payload.providerId ?? thread.providerId;
  const targetProvider = isCloudThread(thread)
    ? (normalizeCloudProvider(requestedProvider, payload.model) ??
      requestedProvider)
    : requestedProvider;

  const verifyIdleSameHarness = payload.idleSessionOnly
    ? () => {
        const latest = requireSwitchableThread(deps, thread.id);
        if (
          latest.providerId !== targetProvider ||
          latest.executionTarget !== thread.executionTarget
        ) {
          throw new ApiError(
            409,
            "thread_changed",
            "The thread changed. Choose a model from its current harness.",
          );
        }
      }
    : undefined;
  verifyIdleSameHarness?.();

  const nextModel = typeof payload.model === "string" ? payload.model : null;
  // Director chat records its model changes visibly (ADR 20261216-234100).
  const agentSwitch = await resolveDirectorModelSwitch(
    deps,
    thread,
    targetProvider,
    nextModel,
  );
  const cloudModelChanged =
    nextModel !== null &&
    targetProvider === thread.providerId &&
    isCloudThread(thread) &&
    nextModel !== binding(deps.db, thread.id)?.model;

  const canTryCloudInSession =
    nextModel !== null &&
    (cloudModelChanged ||
      (verifyIdleSameHarness !== undefined && isCloudThread(thread))) &&
    payload.resend !== true;
  const switchedInSession = canTryCloudInSession
    ? await cloudroom(deps).changeModel(
        thread,
        nextModel,
        payload.reasoningLevel ?? null,
        verifyIdleSameHarness,
      )
    : false;

  if (verifyIdleSameHarness && isCloudThread(thread) && !switchedInSession) {
    throw new ApiError(
      409,
      "cloudroom_unsupported",
      "This Cloud session cannot switch to that model in place.",
    );
  }

  const preserveBridge =
    payload.neverStop !== undefined && "keepBridge" in payload.neverStop;
  const existingBridge = getActiveNeverStopBridge(deps.db, thread);

  if (switchedInSession) {
    if (
      agentSwitch ||
      (nextModel !== null && (preserveBridge || existingBridge))
    ) {
      appendThreadEvent(deps, {
        data: {
          message: `Selected ${agentSwitch?.to.model ?? nextModel} for the next turn.`,
          metadata: {
            ...(agentSwitch ? { agentSwitch } : {}),
            ...(nextModel !== null ? { model: nextModel } : {}),
            ...(preserveBridge ? { neverStopKeepBridge: true } : {}),
          },
          operation: THREAD_MODEL_SELECTION_OPERATION,
          operationId: createEventId(),
          status: "completed",
        },
        environmentId: thread.environmentId,
        scope: threadScope(),
        threadId: thread.id,
        type: "system/operation",
      });
    }
    deps.hub.notifyThread(thread.id, ["execution-options-changed"], {
      projectId: thread.projectId,
    });
    return null;
  }

  if (
    nextModel !== null &&
    (targetProvider !== thread.providerId || cloudModelChanged)
  ) {
    const neverStop =
      payload.neverStop && "kind" in payload.neverStop
        ? buildManualNeverStopBridge(deps, thread, {
            auto: payload.neverStop.auto,
            limitLabel: payload.neverStop.limitLabel,
            resetsAtMs: payload.neverStop.resetsAtMs,
            toModel: nextModel,
            toProvider: targetProvider,
          })
        : preserveBridge && existingBridge
          ? { ...existingBridge, toModel: nextModel }
          : undefined;

    return switchThreadHarness(
      deps,
      thread.id,
      {
        model: nextModel,
        providerId: targetProvider,
        ...(payload.reasoningLevel !== undefined
          ? { reasoningLevel: payload.reasoningLevel }
          : {}),
      },
      {
        agentSwitch,
        neverStop,
        permissionMode: payload.permissionMode,
        resend: payload.resend === true,
      },
    );
  }

  if ("model" in payload || "reasoningLevel" in payload) {
    if (isCloudThread(thread)) {
      if ("reasoningLevel" in payload) {
        await cloudroom(deps).updateReasoningOverride(
          thread,
          payload.reasoningLevel ?? null,
        );
      }
    } else {
      await applyThreadExecutionOverride(deps, {
        agentSwitch,
        beforeSave: verifyIdleSameHarness,
        neverStopKeepBridge: preserveBridge,
        patch: {
          ...("model" in payload ? { model: payload.model } : {}),
          ...("reasoningLevel" in payload
            ? { reasoningLevel: payload.reasoningLevel }
            : {}),
        },
        recordModelSelection: nextModel !== null,
        thread,
      });
    }
    deps.hub.notifyThread(thread.id, ["execution-options-changed"], {
      projectId: thread.projectId,
    });
  }

  return null;
}

/** Fast belongs to the thread, like effort: every later turn runs at it. */
export async function applyThreadSpeed(
  deps: AppDeps,
  threadId: string,
  speed: ServiceTier,
): Promise<void> {
  const thread = requirePublicThread(deps.db, threadId);
  const provider = deps.providerRegistry.get(thread.providerId)?.info;
  if (speed !== "default" && !provider?.capabilities.supportsServiceTier) {
    throw new ApiError(400, "invalid_request", "This agent has no Fast mode.");
  }
  if (isCloudThread(thread)) await cloudroom(deps).updateSpeed(thread, speed);
  else setThreadExecutionOverride(deps.db, { threadId, serviceTierOverride: speed });
  deps.hub.notifyThread(threadId, ["execution-options-changed"], {
    projectId: thread.projectId,
  });
}

export async function applyThreadMetadataUpdate(
  deps: AppDeps,
  initialThread: Thread,
  payload: ThreadUpdatePayload,
): Promise<Thread> {
  // Re-read committed state before applying metadata patch (#2281) and
  // revalidate parent hierarchy right before committing so overlapping updates
  // cannot bypass cycle/ownership checks.
  const beforeCommit = getThread(deps.db, initialThread.id) ?? initialThread;
  const patch: UpdateThreadInput = {};
  if ("title" in payload) {
    patch.title = payload.title;
  }

  if (payload.sectionId !== undefined) {
    if (payload.sectionId !== null) {
      assertThreadSectionExists(deps, payload.sectionId);
    }
    patch.sectionId = payload.sectionId;
  } else if (
    payload.parentThreadId === null &&
    beforeCommit.parentThreadId !== null
  ) {
    patch.sectionId =
      getThread(deps.db, beforeCommit.parentThreadId)?.sectionId ?? null;
  }

  if ("parentThreadId" in payload) {
    patch.parentThreadId = payload.parentThreadId;
  }
  if ("visibility" in payload) {
    patch.visibility = payload.visibility;
  }

  if (
    payload.parentThreadId &&
    payload.parentThreadId !== beforeCommit.parentThreadId
  ) {
    assertValidParentThread(deps, {
      childThreadId: beforeCommit.id,
      cloudChild: isCloudThread(beforeCommit),
      parentThreadId: payload.parentThreadId,
    });
  }
  const updated =
    Object.keys(patch).length > 0
      ? updateThread(deps.db, deps.hub, initialThread.id, patch)
      : requirePublicThread(deps.db, initialThread.id);
  if (!updated) {
    throw new ApiError(404, "thread_not_found", "Thread not found");
  }

  if ("title" in payload) {
    cancelThreadTitleRetry(deps.db, initialThread.id);
    cancelTitleRecheck(initialThread.id);
  }

  if (
    payload.title &&
    payload.title !== initialThread.title &&
    !isCloudThread(updated) &&
    updated.environmentId
  ) {
    const env = requireEnvironment(deps.db, updated.environmentId);
    if (env.status === "ready" && env.path) {
      dispatchThreadRenameCommand(deps, {
        environment: { hostId: env.hostId, id: env.id },
        providerId: updated.providerId,
        threadId: updated.id,
        title: payload.title,
      });
    }
  }

  if ("parentThreadId" in payload) {
    await handleThreadOwnershipChange(deps, {
      previousThread: beforeCommit,
      updatedThread: updated,
    });
  }

  return updated;
}
