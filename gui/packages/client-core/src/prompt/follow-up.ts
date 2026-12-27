// Sending a message to a thread that already exists: send, queue, steer or wait.
import type {
  PermissionMode,
  PromptInput,
  ReasoningLevel,
  ServiceTier,
  ThreadRuntimeDisplayStatus,
} from "@cloudroom/domain";
import type {
  CreateQueuedMessageRequest,
  ExistingThreadExecutionInputSources,
  SendMessageRequest,
} from "@cloudroom/server-contract";

type WithThread<T> = T & { id: string };

export type FollowUpExecutionSelection = {
  model: string;
  reasoningLevel: ReasoningLevel;
  permissionMode: PermissionMode;
  serviceTier: ServiceTier | undefined;
  supportsServiceTier: boolean;
  executionInputSources: ExistingThreadExecutionInputSources;
} | null;

export type FollowUpSubmitMode =
  | { kind: "ready" }
  | { kind: "queue"; onStop: () => void }
  // Its own mode: a run that is stopping can't be stopped again, and Enter has no turn left to steer.
  // The message is accepted and runs next.
  | { kind: "queue-while-stopping" }
  | {
      kind: "blocked";
      reason:
        | "loading-execution-options"
        | "loading-pending-interactions"
        | "pending-interaction"
        | "unavailable";
    };

const STEERABLE: readonly ThreadRuntimeDisplayStatus[] = [
  "active",
  "provisioning",
  "starting",
];
const BUSY: readonly ThreadRuntimeDisplayStatus[] = [
  ...STEERABLE,
  "host-reconnecting",
  "stopping",
  "waiting-for-host",
];

export const shouldQueueFollowUpMessage = (
  displayStatus: ThreadRuntimeDisplayStatus,
): boolean => BUSY.includes(displayStatus);

interface SubmitModeArgs {
  hasPendingInteraction: boolean;
  isDefaultExecutionOptionsLoading: boolean;
  isPendingInteractionsInitialLoading: boolean;
  isStopRequested: boolean;
  onStop: () => void;
  runtimeDisplayStatus: ThreadRuntimeDisplayStatus;
}

export function buildFollowUpSubmitMode(
  args: SubmitModeArgs,
): FollowUpSubmitMode {
  if (args.isStopRequested) return { kind: "queue-while-stopping" };
  if (args.isPendingInteractionsInitialLoading) {
    return { kind: "blocked", reason: "loading-pending-interactions" };
  }
  if (args.hasPendingInteraction)
    return { kind: "blocked", reason: "pending-interaction" };
  if (shouldQueueFollowUpMessage(args.runtimeDisplayStatus)) {
    return { kind: "queue", onStop: args.onStop };
  }
  return args.isDefaultExecutionOptionsLoading
    ? { kind: "blocked", reason: "loading-execution-options" }
    : { kind: "ready" };
}

/** Before a side chat has its thread, only its options can hold it back. */
export const buildSideChatSubmitMode = ({
  childThreadId,
  ...args
}: SubmitModeArgs & { childThreadId: string | null }): FollowUpSubmitMode =>
  buildFollowUpSubmitMode(
    childThreadId === null
      ? {
          ...args,
          hasPendingInteraction: false,
          isPendingInteractionsInitialLoading: false,
          isStopRequested: false,
          runtimeDisplayStatus: "idle",
        }
      : args,
  );

export function canSubmitFollowUpShortcut(args: {
  hasPromptDraftInput: boolean;
  isFollowUpSubmitting: boolean;
  isQueueMutationPending: boolean;
  queuedMessageCount: number;
  runtimeDisplayStatus: ThreadRuntimeDisplayStatus;
  submitModeKind: FollowUpSubmitMode["kind"];
}): boolean {
  const { runtimeDisplayStatus: status, submitModeKind } = args;
  if (args.isFollowUpSubmitting || args.isQueueMutationPending) return false;
  const canSteer = submitModeKind === "queue" && STEERABLE.includes(status);
  if (args.hasPromptDraftInput) return canSteer;
  const isReady = submitModeKind === "ready" && status === "idle";
  return args.queuedMessageCount > 0 && (canSteer || isReady);
}

export function resolveDefaultExecutionOptionsState(args: {
  hasConcreteDefaultExecutionOptions: boolean;
  hasResolvedDefaultExecutionOptions: boolean;
  isError: boolean;
}): "available" | "unavailable" | "loading" {
  if (args.hasConcreteDefaultExecutionOptions) return "available";
  return args.hasResolvedDefaultExecutionOptions || args.isError
    ? "unavailable"
    : "loading";
}

interface FollowUpArgs {
  execution: FollowUpExecutionSelection;
  input: PromptInput[];
  threadId: string;
}

/** The part every request shares, or null when there is nothing to send. */
function followUpRequest({ execution, input, threadId }: FollowUpArgs) {
  if (input.length === 0) return null;
  if (execution === null) return { id: threadId, input };
  const { supportsServiceTier, serviceTier, ...fields } = execution;
  const tier = supportsServiceTier && serviceTier ? { serviceTier } : {};
  return { id: threadId, input, ...fields, ...tier };
}

export function buildAutoFollowUpRequest(
  args: FollowUpArgs,
): WithThread<SendMessageRequest> | null {
  const request = followUpRequest(args);
  return request && { ...request, mode: "queue-if-active" };
}

export const buildCreateQueuedFollowUpRequest = (
  args: FollowUpArgs,
): WithThread<CreateQueuedMessageRequest> | null => followUpRequest(args);

/** The "send now" shortcut: steers with the draft, else with the first queued message. */
export function buildFollowUpShortcutRequest({
  queuedMessages,
  ...args
}: FollowUpArgs & { queuedMessages: readonly { id: string }[] }):
  | { kind: "draft"; request: WithThread<SendMessageRequest> }
  | {
      kind: "queued";
      request: { id: string; mode: "steer"; queuedMessageId: string };
    }
  | null {
  const request = followUpRequest(args);
  if (request)
    return {
      kind: "draft",
      request: { ...request, mode: "steer-if-active" },
    };
  const next = queuedMessages[0];
  return next
    ? {
        kind: "queued",
        request: { id: args.threadId, mode: "steer", queuedMessageId: next.id },
      }
    : null;
}
