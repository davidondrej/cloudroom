import { cloudExecution, cloudroom, isCloudThread } from "../cloudroom/commands.js";
import {
  createStandaloneBuiltinClearCommandInput,
  createStandaloneBuiltinCompactCommandInput,
  isStandaloneBuiltinClearCommand,
  type Thread,
} from "@cloudroom/domain";
import type {
  SendMessageRequest,
  SendMessageResponse,
} from "@cloudroom/server-contract";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import { attemptDispatch } from "./dispatch-attempt.js";
import { maybeReturnNeverStopBridge } from "./never-stop.js";
import {
  clearRepeatedMessageStreaks,
  reserveRepeatedMessageSend,
  withRepeatedMessageGuard,
} from "./repeated-message-guard.js";
import { requireThreadCommandEnvironment } from "./thread-command-environment.js";
import { requireOfferedMessageModel } from "./thread-execution-override.js";
import { captureUserMessageSentTelemetry, sendThreadMessage } from "./thread-send.js";

interface AcceptThreadSendRequestArgs {
  automationRunId?: string;
  payload: SendMessageRequest;
  /** True for replays of already-accepted messages (e.g. Cloud child tells). */
  skipRepeatGuard?: boolean;
  thread: Thread;
  /** Local only: hears whether the host started a sent message's turn. */
  onStartSettled?: (error: Error | null) => void;
  /** Local only: throw to cancel a dispatch that hasn't happened yet. */
  beforeDispatch?: () => void;
}

export async function acceptThreadSendRequest(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: AcceptThreadSendRequestArgs,
): Promise<SendMessageResponse> {
  // A bare `/compact` or `/clear` from the CLI, a paste, or the queue has no command chip; run as the chip would (#913).
  const [only, ...rest] = args.payload.input;
  const bareText =
    only?.type === "text" && rest.length === 0 && only.mentions.length === 0
      ? only.text.trim()
      : null;
  if (
    bareText === "/compact" &&
    deps.providerRegistry.supportsManualCompaction(args.thread.providerId)
  ) {
    args = {
      ...args,
      payload: {
        ...args.payload,
        input: createStandaloneBuiltinCompactCommandInput(),
      },
    };
  } else if (bareText === "/clear") {
    args = {
      ...args,
      payload: {
        ...args.payload,
        input: createStandaloneBuiltinClearCommandInput(),
      },
    };
  }
  // An archived target refuses it below; log both IDs so the next report can be traced (#1276).
  if (args.thread.archivedAt !== null && args.payload.senderThreadId) {
    deps.logger.warn(
      {
        threadId: args.thread.id,
        senderThreadId: args.payload.senderThreadId,
        archivedAt: args.thread.archivedAt,
      },
      "Agent message sent to an archived thread",
    );
  }
  // Auto-return a Never Stop bridged thread once its original plan limit has reset.
  const returned = await maybeReturnNeverStopBridge(
    deps,
    args.thread,
    args.payload,
  );
  if (returned.returned) {
    args = { ...args, thread: returned.thread, payload: returned.payload };
  }
  const repeatArgs = {
    automationRunId: args.automationRunId,
    fromComposer: args.payload.fromComposer,
    input: args.payload.input,
    senderThreadId: args.payload.senderThreadId,
    threadId: args.thread.id,
  };
  if (isCloudThread(args.thread)) {
    const sentAt = Date.now();
    const response = await cloudroom(deps).send(
      args.thread,
      args.payload,
      args.skipRepeatGuard || args.payload.fromComposer
        ? undefined
        : { beforeEnqueue: () => reserveRepeatedMessageSend(deps.db, repeatArgs) },
    );
    if (args.payload.fromComposer) {
      clearRepeatedMessageStreaks(deps.db, args.thread.id);
    }
    if (!args.payload.senderThreadId && args.payload.input.length > 0) {
      captureUserMessageSentTelemetry(deps, {
        execution: cloudExecution(deps, args.thread.id),
        isChildThread: args.thread.parentThreadId !== null,
        messageSource: "thread_send",
        model: args.payload.model,
        permissionMode: args.payload.permissionMode,
        providerId: args.thread.providerId,
        reasoningLevel: args.payload.reasoningLevel,
        sentAt,
        serviceTier: args.payload.serviceTier,
        threadId: args.thread.id,
      });
    }
    return response;
  }
  if (isStandaloneBuiltinClearCommand(args.payload.input)) {
    const environment = await requireThreadCommandEnvironment(deps, {
      thread: args.thread,
    });
    await sendThreadMessage(deps, {
      environment,
      payload: args.payload,
      thread: args.thread,
      trigger: "user",
    });
    if (args.payload.fromComposer) {
      clearRepeatedMessageStreaks(deps.db, args.thread.id);
    }
    return { ok: true, delivery: "sent" };
  }

  args = {
    ...args,
    payload: await requireOfferedMessageModel(deps, args.thread, args.payload),
  };
  // The last attempt's request: a rolled-back one never reaches a turn.
  let requestId: string | undefined;
  const dispatch = () =>
    attemptDispatch(deps, {
      thread: args.thread,
      payload: args.payload,
      source: { kind: "inline" },
      queuePayload: args.payload.fromComposer
        ? { kind: "inline", fromComposer: true }
        : { kind: "inline" },
      pluginSubmission: args.payload.pluginSubmission ?? null,
      origin: null,
      originPluginId: null,
      startedOnBehalfOf: null,
      trigger: "user",
      onStartSettled: args.onStartSettled,
      beforeDispatch: (id) => {
        requestId = id;
        args.beforeDispatch?.();
      },
    });
  const outcome = args.skipRepeatGuard
    ? await dispatch()
    : await withRepeatedMessageGuard(deps.db, repeatArgs, dispatch);
  if (outcome.kind === "dispatched") {
    return { ok: true, delivery: "sent", ...(requestId ? { requestId } : {}) };
  }
  return {
    ok: true,
    delivery: "queued",
    queuedMessage: outcome.entry,
  };
}
