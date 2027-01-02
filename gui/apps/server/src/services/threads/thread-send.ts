import {
  getEnvironment,
  getThread,
  requireThreadLifecycleEventApplied,
} from "@cloudroom/db";
import type { DbConnection, DbTransaction, EnvironmentRow } from "@cloudroom/db";
import type {
  ClientTurnRequestId,
  PromptInput,
  PromptMode,
  ResolvedThreadExecutionOptions,
  Thread,
  ThreadTurnInitiator,
  TurnRequestTarget,
} from "@cloudroom/domain";
import {
  defuseInstructions,
  flattenPromptInputGroups,
  directorSenderNote,
  isStandaloneBuiltinClearCommand,
} from "@cloudroom/domain";
import type { SendMessageRequest } from "@cloudroom/server-contract";
import { renderTemplate } from "@cloudroom/templates";
import type {
  AppDeps,
  LoggedPendingInteractionWorkSessionDeps,
} from "../../types.js";
import { ApiError } from "../../errors.js";
import {
  addRequestIdToTurnSubmitCommandPayload,
  buildExecutionOptions,
  buildThreadStartCommand,
  prepareTurnSubmitCommandPayload,
} from "./thread-commands.js";
import {
  appendPreparedClientTurnRequestedEventWithNotificationInTransaction,
  type AppendedClientTurnRequestWithNotification,
  createClientTurnRequestId,
  getActiveTurnId,
  type TurnRequestRetryMarker,
} from "./thread-events.js";
import { recoverThreadModelOverride } from "./thread-execution-override.js";
import {
  ensureThreadCanStartRequest,
  prepareReadyThreadTurnCommand,
} from "./thread-lifecycle.js";
import { applyLoggedThreadLifecycleEventInTransaction } from "./lifecycle-outcome.js";
import {
  dispatchTurnDuringReprovision,
  requireReadyThreadEnvironment,
} from "./thread-turn-dispatch.js";
import {
  buildThreadStatusChangeMetadata,
  resolveThreadRuntimeState,
} from "./thread-runtime-display.js";
import { recordAcceptedPromptHistoryEntry } from "../prompt-history.js";
import { planStamp } from "../providers/provider-plan-command.js";
import { ensureHostSessionReadyForWork } from "../hosts/host-lifecycle.js";
import {
  LIVE_DAEMON_COMMAND_TIMEOUT_MS,
  startLiveHostCommand,
} from "../hosts/live-command.js";
import {
  inactiveHostUnavailableDetails,
  threadNotWritableReasonForStatus,
  throwHostUnavailable,
  throwSenderThreadInvalid,
  throwThreadNotWritable,
} from "../lib/lifecycle-api-errors.js";
import { validatePromptAttachmentReferences } from "../projects/attachments.js";
import {
  resolvePluginCommandInputs,
  resolvePluginMentionContextInputs,
} from "../plugins/plugin-mentions.js";
import { clearThreadContext } from "./thread-context-clear.js";
import { withThreadSendGuard } from "./thread-context-mutation-guard.js";
import { pendingImport } from "./thread-fork-history.js";
import {
  prependDeferredFirstTurnContext,
  requireDeferredFirstTurnContextCurrent,
  resolveDeferredFirstTurnContext,
  type GroupedPrompt,
  type PromptWithGroups,
} from "./deferred-first-turn-context.js";
import { takesInstructions } from "./custom-instructions.js";
import { firstAgentTag } from "../system/first-agent.js";
import { noteMessageSent } from "../system/first-response-telemetry.js";
import {
  worktreeRebuiltNote,
  worktreeRebuiltNoteSent,
} from "../environments/environment-engine.js";
import { currentAppSurface, type TelemetryEvent } from "../system/telemetry.js";

type SendThreadMessageMode = SendMessageRequest["mode"];
type TextPromptInput = Extract<PromptInput, { type: "text" }>;
type SendThreadMessageTrigger = "auto-dispatch" | "user";

type SendThreadMessagePayload = SendMessageRequest & {
  inputGroups?: PromptInput[][];
};

interface SendThreadMessageArgs {
  beforeAppendInTransaction?: SendThreadMessageTransactionPreflight;
  /**
   * Present only when this send re-submits a failed turn. Marks the turn event
   * as attempt N of an earlier request, which is what makes the next failure's
   * attempt number correct without a separate tally.
   */
  retryOf?: TurnRequestRetryMarker;
  queueDelivered?: string;
  guest?: boolean;
  environment: EnvironmentRow;
  historyReplacement?: {
    forkSourceProviderThreadId: string | null;
    /** The native session the edit replaces, whose Goal it keeps (#857). */
    replacesProviderThreadId?: string | null;
    onCommandSettled?: () => void | Promise<void>;
  };
  /** Hears once whether the host started the new turn (null) or refused it. */
  onStartSettled?: (error: Error | null) => void;
  payload: SendThreadMessagePayload;
  /** Pre-resolved execution tuple from the dispatch checkpoint, keeping caller `payload` sources intact. */
  resolvedExecution?: ResolvedThreadExecutionOptions;
  thread: Thread;
  trigger: SendThreadMessageTrigger;
}

interface ResolveMessageSenderArgs {
  senderThreadId?: string;
  targetThread: Thread;
}

interface FormatAgentThreadInputArgs {
  db: DbConnection;
  input: PromptInput[];
  senderThreadId: string;
}

interface BuildAgentThreadMessageTextArgs {
  messageText: string;
  senderNote: string;
  senderThreadId: string;
}

interface SendThreadMessageTransactionPreflightArgs {
  tx: DbTransaction;
  requestId?: ClientTurnRequestId;
}

interface SendThreadMessageQueueRequestArgs {
  requestEventSequence: number;
  tx: DbTransaction;
}

interface SendThreadMessageQueueRequestResult {
  activeThread: Thread | null;
}

export interface SendThreadMessageTransactionPreflight {
  (args: SendThreadMessageTransactionPreflightArgs): void;
}

interface SendThreadMessageQueueRequest {
  (
    args: SendThreadMessageQueueRequestArgs,
  ): SendThreadMessageQueueRequestResult;
}

interface AppendAndQueueSendThreadMessageArgs {
  /** Retry provenance; absent for an original dispatch. */
  retryOf?: TurnRequestRetryMarker;
  queueDelivered?: string;
  guest?: boolean;
  beforeAppendInTransaction?: SendThreadMessageTransactionPreflight;
  db: DbConnection;
  environmentId: string | null;
  execution: ResolvedThreadExecutionOptions;
  initiator: ThreadTurnInitiator;
  input: PromptInput[];
  inputGroups?: PromptInput[][];
  /** The mode the turn's command was sent in, for Codex's Plan mode (#3077). */
  promptMode?: PromptMode;
  queueInTransaction: SendThreadMessageQueueRequest;
  requestId: ClientTurnRequestId;
  senderThreadId: string | null;
  target: TurnRequestTarget;
  thread: Thread;
}

interface AppendAndQueueSendThreadMessageResult {
  activeThread: Thread | null;
  request: AppendedClientTurnRequestWithNotification;
}

export function ensureThreadIsNotAwaitingUserInteraction(
  deps: Pick<AppDeps, "pendingInteractions">,
  threadId: string,
): void {
  if (!deps.pendingInteractions.hasPendingThreadInteraction(threadId)) {
    return;
  }

  throw new ApiError(
    409,
    "awaiting_user_interaction",
    "Thread is awaiting user interaction. Resolve the pending interaction before sending another prompt.",
  );
}

export function ensureThreadIsWritable(
  thread: Thread,
  allowStopping = false,
): void {
  if (thread.archivedAt) {
    throwThreadNotWritable(
      thread,
      "archived",
      `Thread ${thread.id} is archived (since ${new Date(thread.archivedAt).toISOString()}). Check the thread ID, or unarchive it first.`,
    );
  }
  if (thread.status === "stopping" && !allowStopping) {
    throwThreadNotWritable(thread, "stopping", "Thread is stopping");
  }
  if (thread.deletedAt !== null) {
    throwThreadNotWritable(thread, "deleted", "Thread is deleted");
  }
}

/**
 * The queue's own writability, which a requested stop does not revoke.
 *
 * Everything else a stopping thread rejects is work against the run that is
 * being torn down. The queue is the opposite: it holds what the user wants to
 * happen NEXT, and the seconds a stop takes to land are exactly when they
 * reach for it. Rows still cannot dispatch mid-stop — the dispatch checkpoint
 * queues them on a `stopping` wait — but composing, editing, reordering and
 * asking for one to go first all stay available.
 */
export function ensureThreadQueueIsWritable(thread: Thread): void {
  ensureThreadIsWritable(thread, true);
}

function resolveSendMode(
  thread: Thread,
  requestedMode: SendThreadMessageMode,
): "start" | "auto" | "steer" {
  if (requestedMode === "start") {
    if (thread.status === "active") {
      throwThreadNotWritable(
        thread,
        "already_active",
        "Thread is already active",
      );
    }
    return "start";
  }
  if (requestedMode === "steer" || requestedMode === "steer-if-active") {
    if (thread.status === "active") {
      return "steer";
    }
    if (
      thread.status === "idle" ||
      (requestedMode === "steer-if-active" && thread.status === "error")
    ) {
      return "start";
    }
    throwThreadNotWritable(
      thread,
      threadNotWritableReasonForStatus(thread.status),
      "Thread is not active",
    );
  }
  if (requestedMode === "queue-if-active") {
    if (thread.status === "active") {
      throwThreadNotWritable(
        thread,
        "already_active",
        "Thread is already active",
      );
    }
    return "start";
  }
  if (thread.status === "active") {
    return "auto";
  }
  return "start";
}

function ensureRuntimeCanAcceptActiveSend(
  deps: Pick<AppDeps, "db" | "hub">,
  args: Pick<SendThreadMessageArgs, "environment" | "thread">,
): void {
  if (args.thread.status !== "active") {
    return;
  }

  const runtime = resolveThreadRuntimeState(deps, {
    environmentHostId: args.environment.hostId,
    status: args.thread.status,
  });
  if (runtime.displayStatus === "active") {
    return;
  }

  throwHostUnavailable(
    502,
    "Host daemon is not connected",
    inactiveHostUnavailableDetails(),
  );
}

export function resolveMessageSenderThreadId(
  deps: Pick<AppDeps, "db">,
  args: ResolveMessageSenderArgs,
): string | null {
  if (!args.senderThreadId || args.senderThreadId === args.targetThread.id) {
    return null;
  }

  const senderThread = getThread(deps.db, args.senderThreadId);
  if (!senderThread) {
    throwSenderThreadInvalid("not_found");
  }
  if (senderThread.deletedAt !== null) {
    throwSenderThreadInvalid("deleted");
  }

  return senderThread.id;
}

function buildAgentThreadMessageText(
  args: BuildAgentThreadMessageTextArgs,
): string {
  return renderTemplate("agentThreadMessage", {
    messageText: args.messageText,
    senderNote: args.senderNote,
    senderThreadId: args.senderThreadId,
  });
}

export function formatAgentThreadInput(
  args: FormatAgentThreadInputArgs,
): PromptInput[] {
  // Only the server names the Director, so no agent's text can claim to be it (docs/scopes/director.md).
  const senderNote = directorSenderNote(getThread(args.db, args.senderThreadId));
  const firstTextIndex = args.input.findIndex((item) => item.type === "text");
  if (firstTextIndex === -1) {
    const textItem: TextPromptInput = {
      type: "text",
      text: buildAgentThreadMessageText({
        messageText: "",
        senderNote,
        senderThreadId: args.senderThreadId,
      }),
      mentions: [],
    };
    return [textItem, ...args.input];
  }

  return args.input.map((item, index) => {
    if (index !== firstTextIndex || item.type !== "text") {
      return item;
    }
    return {
      ...item,
      text: buildAgentThreadMessageText({
        messageText: defuseInstructions(item.text),
        senderNote,
        senderThreadId: args.senderThreadId,
      }),
    };
  });
}

export function appendPluginMentionContext(
  prompt: GroupedPrompt,
  plan?: string | null,
  senderThreadId?: string | null,
): Promise<GroupedPrompt>;
export function appendPluginMentionContext(
  prompt: PromptWithGroups,
  plan?: string | null,
  senderThreadId?: string | null,
): Promise<PromptWithGroups>;
export async function appendPluginMentionContext(
  prompt: PromptWithGroups,
  plan: string | null = null,
  senderThreadId?: string | null,
): Promise<PromptWithGroups> {
  // A plugin command's rules lead the message; mention context follows it. On a paid plan a Local /swarm runs in Cloud;
  // Free and signed-out accounts keep it on this computer (David, 2026-12-26).
  const [rules, context] = await Promise.all([
    resolvePluginCommandInputs(prompt.input, plan !== null && plan !== "free", senderThreadId),
    resolvePluginMentionContextInputs(prompt.input),
  ]);
  if (rules.length + context.length === 0) return prompt;
  const groups = prompt.inputGroups;
  return {
    input: [...rules, ...prompt.input, ...context],
    ...(groups !== undefined
      ? {
          inputGroups: groups.map((group, index) => [
            ...(index === 0 ? rules : []),
            ...group,
            ...(index === groups.length - 1 ? context : []),
          ]),
        }
      : {}),
  };
}

type UserMessageSentProperties = Extract<
  TelemetryEvent,
  { name: "user_message_sent" }
>["properties"];

export function captureUserMessageSentTelemetry(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "telemetry" | "db" | "hub" | "config" | "providerRegistry">,
  args: {
    execution?: UserMessageSentProperties["execution"];
    isChildThread: boolean;
    messageSource: UserMessageSentProperties["message_source"];
    model?: string | null | undefined;
    permissionMode?: string | null | undefined;
    providerId: string;
    reasoningLevel?: string | null | undefined;
    sentAt?: number;
    serviceTier?: string | null | undefined;
    startedBy?: UserMessageSentProperties["started_by"];
    threadId: string;
  },
): void {
  if (!args.isChildThread) {
    cloudroom(deps).noteActiveDay();
    noteUserPrompt(deps);
  }
  noteMessageSent(args.threadId, {
    execution: args.execution ?? "local",
    isChildThread: args.isChildThread,
    messageSource: args.messageSource,
    provider: args.providerId,
  }, args.sentAt);
  const surface = currentAppSurface();
  const startedBy = args.startedBy ?? (surface === "api" ? "script" : surface ? "person" : undefined);
  deps.telemetry.capture({
    name: "user_message_sent",
    properties: {
      execution: args.execution ?? "local",
      is_child_thread: args.isChildThread,
      message_source: args.messageSource,
      provider: args.providerId,
      ...(args.model ? { model: args.model } : {}),
      ...(args.reasoningLevel ? { reasoning_level: args.reasoningLevel } : {}),
      ...(args.serviceTier ? { service_tier: args.serviceTier } : {}),
      ...(args.permissionMode ? { permission_mode: args.permissionMode } : {}),
      ...(startedBy ? { started_by: startedBy } : {}),
      ...firstAgentTag(deps.db, args.threadId),
    },
  });
}

function appendAndQueueSendThreadMessageInTransaction({
  retryOf,
  queueDelivered,
  guest,
  beforeAppendInTransaction,
  db,
  environmentId,
  execution,
  initiator,
  input,
  inputGroups,
  promptMode,
  queueInTransaction,
  requestId,
  senderThreadId,
  target,
  thread,
}: AppendAndQueueSendThreadMessageArgs): AppendAndQueueSendThreadMessageResult {
  let activeThread: Thread | null = null;
  const request = db.transaction(
    (tx) => {
      beforeAppendInTransaction?.({ tx, requestId });
      const appended =
        appendPreparedClientTurnRequestedEventWithNotificationInTransaction(
          tx,
          {
            threadId: thread.id,
            environmentId,
            type: "client/turn/requested",
            ...(retryOf !== undefined ? { retryOf } : {}),
            ...(queueDelivered ? { queueDelivered } : {}),
            ...(guest ? { guest: true } : {}),
            input,
            ...(inputGroups !== undefined ? { inputGroups } : {}),
            ...planStamp(thread.providerId, promptMode),
            execution,
            initiator,
            senderThreadId,
            requestMethod: "turn/start",
            source: "tell",
            target,
            requestId,
          },
        );
      recordAcceptedPromptHistoryEntry(
        { db: tx },
        {
          thread,
          input,
          initiator,
          target,
          requestSequence: appended.sequence,
        },
      );
      const queueResult = queueInTransaction({
        requestEventSequence: appended.sequence,
        tx,
      });
      activeThread = queueResult.activeThread;
      return appended;
    },
    { behavior: "immediate" },
  );
  return {
    activeThread,
    request,
  };
}

import { cloudroom } from "../cloudroom/commands.js";
import { noteUserPrompt } from "../cloudroom/star-prompt.js";
import { teleportBlocked } from "../cloudroom/store.js";
import { releaseMovedOnChildNotices } from "./queued-message-dispatch.js";

export async function sendThreadMessage(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: SendThreadMessageArgs,
): Promise<void> {
  if (teleportBlocked(deps.db, args.thread.id) || getThread(deps.db, args.thread.id)?.executionTarget === "cloud") throw new ApiError(409, "teleport_in_progress", "Local execution is blocked during or after Teleport.");
  if (isStandaloneBuiltinClearCommand(args.payload.input)) {
    // A queued /clear must consume its row like any message, or the stale-claim
    // sweep frees it and it clears the thread again every few minutes.
    const consumeQueuedRow = args.beforeAppendInTransaction;
    if (consumeQueuedRow) {
      deps.db.transaction((tx) => consumeQueuedRow({ tx }), { behavior: "immediate" });
    }
    await clearThreadContext(deps, {
      environment: args.environment,
      thread: args.thread,
    });
    return;
  }
  await withThreadSendGuard(args.thread.id, () =>
    sendThreadMessageWithoutContextClear(deps, args),
  );
  // A child given new input moved on: its parent hears a held report now (#2671).
  void releaseMovedOnChildNotices(deps, args.thread.parentThreadId).catch(
    () => undefined,
  );
}

/** Imported chats already counted as started in this app run, so a quick second send can't count one twice. */
const countedImports = new Set<string>();

async function sendThreadMessageWithoutContextClear(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: SendThreadMessageArgs,
): Promise<void> {
  const { environment, payload, thread } = args;
  ensureThreadIsWritable(thread);
  if (args.trigger === "user") {
    ensureThreadIsNotAwaitingUserInteraction(deps, thread.id);
  }
  const mode = resolveSendMode(thread, payload.mode);
  ensureRuntimeCanAcceptActiveSend(deps, args);
  if (mode === "start") {
    ensureThreadCanStartRequest(thread);
  }
  const senderThreadId = resolveMessageSenderThreadId(deps, {
    senderThreadId: payload.senderThreadId,
    targetThread: thread,
  });
  let inputGroups = payload.inputGroups
    ? payload.inputGroups.map((inputGroup) =>
        senderThreadId
          ? formatAgentThreadInput({
              db: deps.db,
              input: inputGroup,
              senderThreadId,
            })
          : inputGroup,
      )
    : undefined;
  let input =
    inputGroups !== undefined
      ? flattenPromptInputGroups(inputGroups)
      : senderThreadId
        ? formatAgentThreadInput({
            db: deps.db,
            input: payload.input,
            senderThreadId,
          })
        : payload.input;
  ({ input, inputGroups } = await appendPluginMentionContext(
    {
      input,
      ...(inputGroups !== undefined ? { inputGroups } : {}),
    },
    cloudroom(deps).sandboxes.currentPlan(),
    senderThreadId,
  ));
  const isCommand = !takesInstructions(input);
  const deferredFirstTurnContext = resolveDeferredFirstTurnContext(
    deps.db,
    thread,
    args.retryOf?.requestId,
    isCommand,
  );
  ({ input, inputGroups } = prependDeferredFirstTurnContext(
    { input, ...(inputGroups !== undefined ? { inputGroups } : {}) },
    deferredFirstTurnContext,
  ));
  // A rebuilt worktree lost its dependencies: the next real message says so.
  const rebuiltNote = isCommand ? null : worktreeRebuiltNote(environment.id);
  if (rebuiltNote !== null) {
    input = [...input, rebuiltNote];
    if (inputGroups !== undefined)
      inputGroups = [
        ...inputGroups.slice(0, -1),
        [...(inputGroups.at(-1) ?? []), rebuiltNote],
      ];
  }
  const beforeAppendInTransaction: SendThreadMessageTransactionPreflight = ({
    tx,
    requestId,
  }) => {
    args.beforeAppendInTransaction?.({ tx, requestId });
    if (deferredFirstTurnContext) {
      requireDeferredFirstTurnContextCurrent(tx, {
        command: isCommand,
        requestSequence: deferredFirstTurnContext.requestSequence,
        retryOfRequestId: args.retryOf?.requestId,
        thread,
      });
    }
    // Last, so a message refused above keeps the note for the next one.
    if (rebuiltNote !== null) worktreeRebuiltNoteSent(environment.id);
  };
  await validatePromptAttachmentReferences({
    dataDir: deps.config.dataDir,
    input,
    projectId: thread.projectId,
  });
  // Agent-originated CLI sends still appear as normal turn requests in the
  // timeline, while initiator lets policy distinguish the source. A retry is
  // `system` whatever the original was: nobody asked for it a second time, and
  // counting it as a user message would inflate every "messages sent" figure by
  // however many times the provider happened to be rate limited.
  const initiator: ThreadTurnInitiator =
    args.retryOf !== undefined ? "system" : senderThreadId ? "agent" : "user";
  const shouldCaptureUserMessageSent =
    args.trigger === "user" && initiator === "user" && input.length > 0;
  // Imports send no `thread_created`: an imported chat counts as an agent once, when the first message
  // sent to it, directly or from the queue, starts its agent.
  const startsImport =
    input.length > 0 && !countedImports.has(thread.id) && pendingImport(deps.db, thread.id) !== null;
  const expectedSteerTurnId =
    mode === "auto" || mode === "steer"
      ? getActiveTurnId(deps, thread.id)
      : null;
  const execution =
    args.resolvedExecution ??
    (await buildExecutionOptions(deps, payload, {
      threadId: thread.id,
    }));
  // A retry's model is provenance — the failed attempt's tuple, replayed —
  // not a fresh model choice, so it must not rewrite the thread's sticky
  // override the way an explicit user send's model does.
  if (
    args.trigger === "user" &&
    senderThreadId === null &&
    args.retryOf === undefined
  ) {
    await recoverThreadModelOverride(deps, {
      model: payload.model,
      modelSource:
        payload.executionInputSources === undefined
          ? "explicit"
          : payload.executionInputSources.model,
      resolvedModel: execution.model,
      reasoningLevel: payload.reasoningLevel,
      reasoningLevelSource:
        payload.executionInputSources === undefined
          ? "explicit"
          : payload.executionInputSources.reasoningLevel,
      thread,
    });
  }
  const captureSent = () => {
    const isChildThread = thread.parentThreadId !== null;
    if (startsImport && !countedImports.has(thread.id)) {
      countedImports.add(thread.id);
      if (thread.visibility === "visible") deps.telemetry.capture({ name: "thread_created", properties: { execution: "local", is_child_thread: isChildThread, provider: thread.providerId, imported: true } });
    }
    if (!shouldCaptureUserMessageSent) return;
    captureUserMessageSentTelemetry(deps, {
      isChildThread,
      messageSource: "thread_send",
      model: execution.model,
      permissionMode: execution.permissionMode,
      providerId: thread.providerId,
      reasoningLevel: execution.reasoningLevel,
      serviceTier: execution.serviceTier,
      threadId: thread.id,
    });
  };
  // No hook pass here. User messages are decided ONCE, at the dispatch
  // checkpoint in `attemptDispatch`, before they reach this function. The two
  // other callers bypass the checkpoint deliberately: a manual compaction turn
  // and an edited message's re-send are operations on the thread's existing
  // conversation, not new work a limiter admits.
  if (
    await dispatchTurnDuringReprovision({
      guest: args.guest,
      beforeRequestAppendInTransaction: beforeAppendInTransaction,
      deps,
      environment,
      execution,
      initiator,
      input,
      inputGroups,
      senderThreadId,
      thread,
    })
  ) {
    captureSent();
    return;
  }
  const readyEnvironment = requireReadyThreadEnvironment(
    deps,
    getEnvironment(deps.db, environment.id) ?? environment,
  );
  let target: TurnRequestTarget;
  if (mode === "start") {
    target = {
      kind:
        args.historyReplacement !== undefined &&
        args.historyReplacement.forkSourceProviderThreadId === null
          ? "thread-start"
          : "new-turn",
    };
  } else {
    target = {
      kind: mode,
      expectedTurnId: expectedSteerTurnId,
    };
  }

  const requestId = createClientTurnRequestId();

  if (mode === "start") {
    const commandArgs = {
      thread,
      fork: null,
      input,
      ...(inputGroups !== undefined ? { inputGroups } : {}),
      requestId,
      execution,
      permissionEscalation: "ask" as const,
      environment: {
        id: readyEnvironment.id,
        hostId: readyEnvironment.hostId,
        path: readyEnvironment.path,
        status: readyEnvironment.status,
      },
      projectId: thread.projectId,
      providerId: thread.providerId,
      syncGeneratedTitle: false,
    };
    const command = args.historyReplacement
      ? {
          command: {
            ...(await buildThreadStartCommand(deps, {
              ...commandArgs,
              fork:
                args.historyReplacement.forkSourceProviderThreadId === null
                  ? null
                  : {
                      sourceProviderThreadId:
                        args.historyReplacement.forkSourceProviderThreadId,
                    },
            })),
            ...(args.historyReplacement.replacesProviderThreadId
              ? {
                  replacesProviderThreadId:
                    args.historyReplacement.replacesProviderThreadId,
                }
              : {}),
          },
          mode: "thread.start" as const,
        }
      : await prepareReadyThreadTurnCommand(deps, commandArgs);
    const queuedRequest = appendAndQueueSendThreadMessageInTransaction({
      ...(args.retryOf !== undefined ? { retryOf: args.retryOf } : {}),
      ...(args.queueDelivered ? { queueDelivered: args.queueDelivered } : {}),
      ...(args.guest ? { guest: true } : {}),
      beforeAppendInTransaction: ({ tx, requestId }) => {
        beforeAppendInTransaction({ tx, requestId });
        ensureThreadCanStartRequest(thread);
      },
      db: deps.db,
      environmentId: thread.environmentId,
      execution,
      initiator,
      input,
      inputGroups,
      promptMode: command.command.options.promptMode,
      queueInTransaction: ({ tx }) => {
        const dispatchKind = command.mode;
        const currentThread = getThread(tx, thread.id);
        if (
          dispatchKind === "turn.submit" ||
          currentThread?.status === "error" ||
          currentThread?.status === "idle"
        ) {
          return {
            activeThread: requireThreadLifecycleEventApplied(
              applyLoggedThreadLifecycleEventInTransaction(
                { db: tx, logger: deps.logger },
                { event: { type: "run.started" }, threadId: thread.id },
              ),
            ),
          };
        }
        return { activeThread: null };
      },
      requestId,
      senderThreadId,
      target,
      thread,
    });
    deps.hub.notifyThread(
      thread.id,
      queuedRequest.request.notificationChanges,
      queuedRequest.request.notificationMetadata,
    );
    if (teleportBlocked(deps.db, thread.id) || getThread(deps.db, thread.id)?.executionTarget === "cloud") throw new ApiError(409, "teleport_in_progress", "Local execution is blocked during or after Teleport.");
    startLiveHostCommand(deps, {
      command: command.command,
      hostId: readyEnvironment.hostId,
      timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
      onSettled: async (error) => {
        await args.historyReplacement?.onCommandSettled?.();
        args.onStartSettled?.(error);
      },
      onError: ({ error }) => {
        deps.logger.warn(
          { err: error, threadId: thread.id },
          "Live ready turn command failed",
        );
      },
    });
    if (queuedRequest.activeThread) {
      deps.hub.notifyThread(
        thread.id,
        ["status-changed"],
        buildThreadStatusChangeMetadata(deps, queuedRequest.activeThread),
      );
    }
    captureSent();
    return;
  }

  await ensureHostSessionReadyForWork(deps, {
    hostId: readyEnvironment.hostId,
  });
  const preparedCommand = await prepareTurnSubmitCommandPayload(deps, {
    thread,
    input,
    ...(inputGroups !== undefined ? { inputGroups } : {}),
    execution,
    permissionEscalation: "ask",
    target: {
      mode,
      expectedTurnId: expectedSteerTurnId,
      ...(payload.fromComposer === true && !payload.senderThreadId
        ? { interrupt: true }
        : {}),
    },
    environment: {
      id: readyEnvironment.id,
      hostId: readyEnvironment.hostId,
      path: readyEnvironment.path,
      status: readyEnvironment.status,
    },
  });
  const command = addRequestIdToTurnSubmitCommandPayload({
    preparedCommand,
    requestId,
  });
  const queuedRequest = appendAndQueueSendThreadMessageInTransaction({
    ...(args.retryOf !== undefined ? { retryOf: args.retryOf } : {}),
    ...(args.queueDelivered ? { queueDelivered: args.queueDelivered } : {}),
    ...(args.guest ? { guest: true } : {}),
    beforeAppendInTransaction,
    db: deps.db,
    environmentId: thread.environmentId,
    execution,
    initiator,
    input,
    inputGroups,
    promptMode: command.options.promptMode,
    queueInTransaction: () => {
      return { activeThread: null };
    },
    requestId,
    senderThreadId,
    target,
    thread,
  });
  deps.hub.notifyThread(
    thread.id,
    queuedRequest.request.notificationChanges,
    queuedRequest.request.notificationMetadata,
  );
  if (teleportBlocked(deps.db, thread.id) || getThread(deps.db, thread.id)?.executionTarget === "cloud") throw new ApiError(409, "teleport_in_progress", "Local execution is blocked during or after Teleport.");
  startLiveHostCommand(deps, {
    command,
    hostId: readyEnvironment.hostId,
    timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
    onError: ({ error }) => {
      deps.logger.warn(
        { err: error, threadId: thread.id },
        "Live turn submit command failed",
      );
    },
  });
  captureSent();
}
