// Forking a thread: who can, and the request that does it.
import type { AppCreateThreadRequest } from "../thread/types.js";

/** Router state key that carries a fork's seed to the new-thread page. */
export const FORK_THREAD_CREATE_SEED_LOCATION_STATE_KEY =
  "forkThreadCreateSeed";

type AgentChoice = Required<
  Pick<
    AppCreateThreadRequest,
    "providerId" | "model" | "reasoningLevel" | "permissionMode"
  >
> & { serviceTier: AppCreateThreadRequest["serviceTier"] };

interface ForkSource {
  projectId: string;
  sourceThreadId: string;
  /** The last message to copy. Unset copies the whole chat. */
  sourceSeqEnd: number | undefined;
}

/** What the new-thread page needs to start as a fork of a thread. */
export type ForkThreadCreateSeed = ForkSource &
  AgentChoice & { sourceThreadTitle: string; environmentId: string | null };

/**
 * Every harness can fork: the server copies the chat as text when it can't clone the session
 * (ADR 20261121-141157).
 */
export function isThreadForkable(
  thread: {
    archivedAt: number | null;
    environmentId: string | null;
    executionTarget?: "local" | "cloud";
  } | null,
): boolean {
  if (thread?.archivedAt !== null) return false;
  return thread.executionTarget === "cloud" || thread.environmentId !== null;
}

export function buildForkThreadRequest(
  fork: ForkSource &
    AgentChoice &
    Pick<
      AppCreateThreadRequest,
      | "input"
      | "environment"
      | "executionTarget"
      | "requestId"
      | "pluginSubmission"
    >,
): AppCreateThreadRequest {
  const isCloud = fork.executionTarget === "cloud";
  const request: AppCreateThreadRequest = {
    originKind: "fork",
    startedOnBehalfOf: null,
    sourceThreadId: fork.sourceThreadId,
    projectId: fork.projectId,
    input: fork.input,
    executionTarget: isCloud ? "cloud" : "local",
    environment: isCloud ? { type: "project-default" } : fork.environment,
    permissionMode: isCloud ? "full" : fork.permissionMode,
    providerId: fork.providerId,
    model: fork.model,
    reasoningLevel: fork.reasoningLevel,
  };
  // Unset fields stay out of the request, never sent as undefined.
  if (isCloud && fork.requestId) request.requestId = fork.requestId;
  if (fork.serviceTier) request.serviceTier = fork.serviceTier;
  if (fork.sourceSeqEnd !== undefined) request.sourceSeqEnd = fork.sourceSeqEnd;
  if (fork.pluginSubmission) request.pluginSubmission = fork.pluginSubmission;
  return request;
}
