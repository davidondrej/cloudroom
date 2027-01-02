import type { Thread } from "@cloudroom/domain";
import type { AppCreateThreadRequest } from "../thread/types.js";
import type { FollowUpExecutionSelection } from "./follow-up.js";

const CONTINUE_PREFIX = "Continue from ";
const CONTINUE_REST =
  ". Read that thread with room-cli first, then pick up where it left off. Its open subagents and loops are yours now. If nothing was in progress, say where things stand and wait.";
const NEW_SANDBOX =
  " You have its code, on its branch, in a new sandbox. Git-ignored files and running servers stayed behind.";

/**
 * "Fresh thread" on the context card: a new thread in the same folder (Cloud: a
 * new sandbox with a copy), with the same agent, model, name, and sidebar
 * section, whose first message points the agent at the previous thread. Null
 * until a model is known.
 */
export function buildFreshThreadRequest({
  thread,
  providerId,
  execution,
}: {
  thread: Pick<
    Thread,
    | "id"
    | "projectId"
    | "environmentId"
    | "executionTarget"
    | "title"
    | "titleFallback"
    | "sectionId"
  >;
  providerId: string;
  execution: FollowUpExecutionSelection;
}): AppCreateThreadRequest | null {
  if (execution === null || execution.model.length === 0) return null;
  const mention = `@thread:${thread.id}`;
  const cloud = thread.executionTarget === "cloud";
  const serviceTier = execution.supportsServiceTier
    ? execution.serviceTier
    : undefined;
  return {
    projectId: thread.projectId,
    continuesThreadId: thread.id,
    ...(cloud ? { executionTarget: "cloud" as const } : {}),
    providerId,
    environment:
      thread.environmentId === null
        ? { type: "project-default" }
        : { type: "reuse", environmentId: thread.environmentId },
    input: [
      {
        type: "text",
        text: `${CONTINUE_PREFIX}${mention}${CONTINUE_REST}${cloud ? NEW_SANDBOX : ""}`,
        mentions: [
          {
            start: CONTINUE_PREFIX.length,
            end: CONTINUE_PREFIX.length + mention.length,
            resource: {
              kind: "thread",
              projectId: thread.projectId,
              threadId: thread.id,
              label: thread.title ?? thread.titleFallback ?? mention,
            },
          },
        ],
      },
    ],
    ...(thread.title ? { title: thread.title } : {}),
    ...(thread.sectionId ? { sectionId: thread.sectionId } : {}),
    model: execution.model,
    reasoningLevel: execution.reasoningLevel,
    permissionMode: execution.permissionMode,
    ...(serviceTier ? { serviceTier } : {}),
    executionInputSources: {
      providerId: "explicit",
      model: "explicit",
      reasoningLevel: "explicit",
      permissionMode: "explicit",
      ...(serviceTier ? { serviceTier: "explicit" as const } : {}),
    },
  };
}
