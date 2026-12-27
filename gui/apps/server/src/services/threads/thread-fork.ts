import { getEnvironment, getThread, getThreadSpeed } from "@cloudroom/db";
import type { EnvironmentRow } from "@cloudroom/db";
import { CLOUD_NATIVE_FORK_PROVIDERS, PERSONAL_PROJECT_ID, type PromptInput, type Thread } from "@cloudroom/domain";
import type { CreateThreadEnvironmentArgs, ForkThreadRequest } from "@cloudroom/server-contract";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { resolveExistingThreadPermissionMode } from "./thread-execution-plan.js";
import { getLastExecutionOptions } from "./thread-events.js";
import { rehydrateThreadJournalToSqlite } from "./history-timeline.js";
import { createThreadFromRequest } from "./thread-create.js";
import { cloudExecution, cloudroom, isCloudThread } from "../cloudroom/commands.js";
import { binding } from "../cloudroom/store.js";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "../environments/environment-provider-ids.js";
import { resolvePrimaryHostId } from "../hosts/primary-host.js";
import { worktreeProviderInputs } from "./thread-environment-placement.js";

type ThreadForkDeps = LoggedPendingInteractionWorkSessionDeps;

function requireForkSourceThread(
  deps: Pick<ThreadForkDeps, "db">,
  sourceThreadId: string,
): Thread {
  const sourceThread = getThread(deps.db, sourceThreadId);
  if (!sourceThread || sourceThread.deletedAt !== null) {
    throw new ApiError(404, "thread_not_found", "Source thread not found");
  }
  if (sourceThread.archivedAt !== null) {
    throw new ApiError(
      400,
      "invalid_request",
      "Cannot fork an archived source thread",
    );
  }
  return sourceThread;
}

function requireSourceEnvironment(
  deps: Pick<ThreadForkDeps, "db">,
  sourceThread: Thread,
): EnvironmentRow {
  const environment =
    sourceThread.environmentId === null
      ? null
      : getEnvironment(deps.db, sourceThread.environmentId);
  if (!environment || environment.status !== "ready" || !environment.path) {
    throw new ApiError(
      400,
      "invalid_request",
      "Source thread must have a ready environment to fork",
    );
  }
  return environment;
}

/** A Local fork defaults to a new worktree (createThreadFromRequest gives it the source's code), so the two threads
 *  never edit the same files. A side chat (ADR 0189, 0273), a personal thread, or a source on another machine keeps
 *  the source's folder. */
function defaultLocalForkEnvironment(deps: ThreadForkDeps, sourceThread: Thread, source: EnvironmentRow, fresh: boolean): CreateThreadEnvironmentArgs {
  if (fresh || sourceThread.projectId === PERSONAL_PROJECT_ID || !source.hostId || source.hostId !== resolvePrimaryHostId(deps)) {
    return { type: "reuse", environmentId: source.id };
  }
  return {
    type: "provider",
    environmentProviderId: DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree,
    machine: { type: "existing", hostId: source.hostId },
    inputs: worktreeProviderInputs({ kind: "default" }),
  };
}

/** A Cloud thread forks into a new sandbox, and its first message makes the native fork, so it needs one. */
function createCloudForkFromRequest(
  deps: ThreadForkDeps,
  sourceThread: Thread,
  request: ForkThreadRequest,
) {
  if (!request.input || request.agentContextSeed) {
    throw new ApiError(
      400,
      "invalid_request",
      "A Cloud fork needs a first message and takes no agent-only context",
    );
  }
  if (request.environment !== undefined) {
    throw new ApiError(
      400,
      "invalid_request",
      "A Cloud fork runs in a new Cloud sandbox, so environment flags don't apply.",
    );
  }
  return createThreadFromRequest(deps, {
    environment: { type: "project-default" },
    executionTarget: "cloud",
    input: request.input,
    origin: request.origin,
    originKind: "fork",
    projectId: sourceThread.projectId,
    providerId: sourceThread.providerId,
    ...(request.sourceSeqEnd === undefined
      ? {}
      : { sourceSeqEnd: request.sourceSeqEnd }),
    sourceThreadId: sourceThread.id,
    startedOnBehalfOf: null,
    ...(request.title === undefined ? {} : { title: request.title }),
    visibility: request.visibility,
  });
}

function createLocalForkOfCloudFromRequest(
  deps: ThreadForkDeps,
  sourceThread: Thread,
  request: ForkThreadRequest,
) {
  if (!request.input && request.agentContextSeed) {
    throw new ApiError(
      400,
      "invalid_request",
      "A Local fork of a Cloud thread takes agent-only context only with a first message",
    );
  }
  const model = binding(deps.db, sourceThread.id)?.model;
  return createThreadFromRequest(deps, {
    environment: request.environment ?? { type: "project-default" },
    executionTarget: "local",
    input: [...(request.agentContextSeed ?? []), ...(request.input ?? [])],
    origin: request.origin,
    originKind: "fork",
    ...(request.permissionMode === undefined
      ? {}
      : { permissionMode: request.permissionMode }),
    ...(model ? { model } : {}),
    projectId: sourceThread.projectId,
    providerId: sourceThread.providerId,
    ...(request.sourceSeqEnd === undefined
      ? {}
      : { sourceSeqEnd: request.sourceSeqEnd }),
    sourceThreadId: sourceThread.id,
    startedOnBehalfOf: null,
    ...(request.title === undefined ? {} : { title: request.title }),
    visibility: request.visibility,
  });
}

export async function createThreadForkFromRequest(
  deps: ThreadForkDeps,
  request: ForkThreadRequest,
) {
  const sourceThread = requireForkSourceThread(deps, request.sourceThreadId);
  rehydrateThreadJournalToSqlite(deps.db, sourceThread.id, deps.historyStore);
  const target =
    request.executionTarget ??
    (isCloudThread(sourceThread) && request.environment === undefined
      ? "cloud"
      : "local");
  // A fork without a first message (a side chat) stays in its source's sandbox, like a Local one (ADR 0189, 0273).
  if (target === "cloud" && isCloudThread(sourceThread) && !request.input) {
    // Only a fresh side chat, or a copy of a Claude Code or Codex session, starts without a first message.
    if (!request.fresh && !CLOUD_NATIVE_FORK_PROVIDERS.includes(sourceThread.providerId)) {
      throw new ApiError(400, "invalid_request", "A Cloud fork needs a first message");
    }
    const thread = await cloudroom(deps).sideChat(sourceThread, request);
    const execution = cloudExecution(deps, thread.id);
    if (thread.visibility === "visible") deps.telemetry.capture({ name: "thread_created", properties: { execution, is_child_thread: false, provider: thread.providerId } });
    deps.telemetry.recordFeatureUsage(execution, { thread_fork: 1 });
    return thread;
  }
  if (target === "cloud") {
    const thread = await createCloudForkFromRequest(deps, sourceThread, request);
    deps.telemetry.recordFeatureUsage(cloudExecution(deps, thread.id), { thread_fork: 1 });
    return thread;
  }
  if (isCloudThread(sourceThread)) {
    const thread = await createLocalForkOfCloudFromRequest(deps, sourceThread, request);
    deps.telemetry.recordFeatureUsage("local", { thread_fork: 1 });
    return thread;
  }
  const sourceEnvironment = requireSourceEnvironment(deps, sourceThread);
  const sourceExecution = getLastExecutionOptions(deps, sourceThread.id);
  const providerId =
    request.fresh && request.providerId
      ? request.providerId
      : sourceThread.providerId;
  const sameProvider = providerId === sourceThread.providerId;
  const model =
    (request.fresh ? request.model : undefined) ??
    (sameProvider ? sourceExecution?.model : undefined);
  const reasoningLevel =
    (request.fresh ? request.reasoningLevel : undefined) ??
    (sameProvider ? sourceExecution?.reasoningLevel : undefined);
  const serviceTier = sameProvider
    ? (getThreadSpeed(deps.db, sourceThread.id) ?? sourceExecution?.serviceTier)
    : undefined;
  const visibleInput = request.input ?? [];
  const agentContextSeed = request.agentContextSeed ?? [];
  const input: PromptInput[] = [...agentContextSeed, ...visibleInput];
  const isSeedOnlyIdleFork =
    visibleInput.length === 0 && agentContextSeed.length > 0;

  const thread = await createThreadFromRequest(
    deps,
    {
      environment: request.environment ?? defaultLocalForkEnvironment(deps, sourceThread, sourceEnvironment, request.fresh === true),
      input,
      origin: request.origin,
      ...(request.originPluginId === undefined
        ? {}
        : { originPluginId: request.originPluginId }),
      ...(request.pluginMetadata === undefined
        ? {}
        : { pluginMetadata: request.pluginMetadata }),
      originKind: "fork",
      permissionMode:
        request.permissionMode ??
        resolveExistingThreadPermissionMode(deps, sourceThread.id),
      ...(model ? { model } : {}),
      ...(reasoningLevel ? { reasoningLevel } : {}),
      ...(serviceTier ? { serviceTier } : {}),
      projectId: sourceThread.projectId,
      providerId,
      ...(request.sourceSeqEnd === undefined
        ? {}
        : { sourceSeqEnd: request.sourceSeqEnd }),
      sourceThreadId: sourceThread.id,
      startedOnBehalfOf: isSeedOnlyIdleFork
        ? { initiator: "agent", senderThreadId: sourceThread.id }
        : null,
      ...(request.title === undefined ? {} : { title: request.title }),
      visibility: request.visibility,
    },
    {
      forkSourceEnvironmentId: sourceEnvironment.id,
      ...(request.fresh ? { freshFork: true } : {}),
      ...(isSeedOnlyIdleFork ? { providerInput: [] } : {}),
    },
  );
  deps.telemetry.recordFeatureUsage("local", { thread_fork: 1 });
  return thread;
}
