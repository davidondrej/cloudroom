import {
  requestQueuedMachineReadiness,
  requestQueuedMessageDispatch,
} from "./queued-message-dispatch.js";
import {
  cancelPreparingMachinePause,
  isMachineWaitingForExecution,
} from "../machines/lifecycle.js";
import {
  deleteClaimedQueuedThreadMessageInTransaction,
  deleteQueuedThreadRetries,
  getEnvironment,
  getThread,
  isThreadQueueAutoSendPaused,
  listQueuedThreadMessages,
  listRunningThreads,
  type ClaimedQueuedThreadMessageRow,
  type DbQueryConnection,
  type DbTransaction,
  type QueuedThreadMessageRow,
  type RunningThreadRow,
} from "@cloudroom/db";
import {
  isStandaloneBuiltinCompactCommand,
  promptInputSchema,
  type ClientTurnRequestId,
  type PromptInput,
  type QueuedMessagePayload,
  type QueuedMessageWaitingOn,
  type ResolvedThreadExecutionOptions,
  type Thread,
  type ThreadQueuedMessage,
} from "@cloudroom/domain";
import type {
  SendMessageRequest,
  StartedOnBehalfOf,
  ThreadCreateOrigin,
} from "@cloudroom/server-contract";
import { startedOnBehalfOfSchema } from "@cloudroom/server-contract";
import type {
  MessageDispatchHookContext,
  PluginDispatchEnvironmentIntent,
} from "@cloudroom/plugin-sdk";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import { requirePublicProject } from "../lib/entity-lookup.js";
import { isHostUnavailableApiError } from "../hosts/online-rpc.js";
import { isCommandTimeoutError } from "../lib/error-log-fields.js";
import {
  goneThreadEnvironmentDetails,
  throwThreadNotWritable,
} from "../lib/lifecycle-api-errors.js";
import { validatePromptAttachmentReferences } from "../projects/attachments.js";
import {
  dispatchEnvironmentAndHost,
  dispatchExecutionSources,
  dispatchWaitReasonForPass,
  hasMessageDispatchHooks,
  noteDispatchRequeued,
  runMessageDispatchHookPass,
  type DispatchAttemptKind,
} from "./dispatch-hooks.js";
import {
  createQueuedMessageAutoSendPausedError,
  createQueuedMessageClaimLostError,
  holdUnconfirmedQueuedMessage,
  recordQueuedMessageWait,
  settleQueueRowDispatched,
  waitsBehindHardQueue,
  waitsForScheduledStart,
  type QueuedDispatchMessage,
} from "./queue-waits.js";
import { applyLoggedThreadLifecycleEventInTransaction } from "./lifecycle-outcome.js";
import { buildExecutionOptions } from "./thread-commands.js";
import { isManualCompactionActive } from "./thread-events.js";
import { requireThreadCommandEnvironment } from "./thread-command-environment.js";
import { assertWorktreeCheckout } from "../environments/environment-engine.js";
import {
  requestThreadProvision,
  scheduleThreadProvisioningAdvance,
} from "./thread-provisioning.js";
import {
  threadForkDescriptorSchema,
  threadProvisionEnvironmentIntentSchema,
} from "./thread-startup-store.js";
import {
  readThreadProvisionContext,
  readThreadStartupContextOfKind,
} from "./thread-startup-store.js";
import {
  buildThreadStatusChangeMetadata,
  toThreadResponseFromThread,
} from "./thread-runtime-display.js";
import { toThreadQueuedMessage } from "./thread-queued-messages.js";
import { isPreStartThreadStatus } from "./thread-status.js";
import {
  ensureThreadIsWritable,
  resolveMessageSenderThreadId,
  sendThreadMessage,
  type SendThreadMessageTransactionPreflight,
} from "./thread-send.js";
import type { TurnRequestRetryMarker } from "./thread-events.js";
import { restoreInterruptedThreadStartupRequest } from "./thread-provisioning.js";
import { isHardQueueHeld } from "./thread-parent.js";
import { resolveDeferredFirstTurnContext } from "./deferred-first-turn-context.js";
import { checkRepeatedMessage } from "./repeated-message-guard.js";
import { failureHold, queuedRetryAction } from "./turn-failed.js";
import { emitPluginMessageCancelled } from "../plugins/plugin-thread-events.js";
import { NotificationBuffer } from "../lib/notification-buffer.js";

export const pendingThreadStartContextSchema = z.object({
  environmentIntent: threadProvisionEnvironmentIntentSchema,
  fork: threadForkDescriptorSchema.nullable(),
  /** Provider-facing input when it differs from the persisted start seed. */
  providerInput: z.array(promptInputSchema).optional(),
  seedWithoutRun: z.boolean().optional(),
  startedOnBehalfOf: startedOnBehalfOfSchema.nullable(),
  titleProvided: z.boolean(),
});
export type PendingThreadStartContext = z.infer<
  typeof pendingThreadStartContextSchema
>;

export function readPendingThreadStartContext(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  threadId: string,
): PendingThreadStartContext | null {
  return readThreadStartupContextOfKind(
    deps.db,
    threadId,
    "pending",
    pendingThreadStartContextSchema,
  );
}

export function hostIdForEnvironmentIntent(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  intent: PendingThreadStartContext["environmentIntent"],
): string | null {
  if (intent.type === "reuse") {
    return getEnvironment(deps.db, intent.environmentId)?.hostId ?? null;
  }
  return intent.machine.type === "existing" ? intent.machine.hostId : null;
}

function toPluginEnvironmentIntent(
  intent: PendingThreadStartContext["environmentIntent"],
): PluginDispatchEnvironmentIntent {
  switch (intent.type) {
    case "reuse":
      return { kind: "environment", environmentId: intent.environmentId };
    case "provider":
      return {
        kind: "provider",
        environmentProviderId: intent.environmentProviderId,
        machine: intent.machine,
        inputs: intent.inputs,
      };
  }
}

function intendedThreadIntent(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  threadId: string,
): PendingThreadStartContext["environmentIntent"] | null {
  return (
    readThreadProvisionContext(deps.db, threadId)?.request.environmentIntent ??
    readPendingThreadStartContext(deps, threadId)?.environmentIntent ??
    null
  );
}

export function intendedThreadEnvironmentIntent(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  thread: Pick<Thread, "id" | "environmentId">,
): PluginDispatchEnvironmentIntent | null {
  if (thread.environmentId !== null) {
    return { kind: "environment", environmentId: thread.environmentId };
  }
  const intent = intendedThreadIntent(deps, thread.id);
  return intent === null ? null : toPluginEnvironmentIntent(intent);
}

/**
 * The machine a not-yet-attached thread was admitted toward.
 *
 * Before provisioning attaches an environment, the thread's host exists only
 * in its start intent — in the pending context creation wrote, then in the
 * in-memory provisioning context once admission consumed it. Resolving it
 * here is what lets a per-host admission policy count a cold start against
 * the pool it is about to occupy instead of against no pool at all.
 */
export function intendedThreadHostId(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  threadId: string,
): string | null {
  const intent = intendedThreadIntent(deps, threadId);
  return intent === null ? null : hostIdForEnvironmentIntent(deps, intent);
}

/**
 * `listRunningThreads` with the intent-derived host filled in for rows whose
 * environment is not attached yet, so one starting cold thread and one active
 * warm one count against the same machine's pool the same way.
 */
export function listRunningThreadsWithIntendedHosts(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
): RunningThreadRow[] {
  return listRunningThreads(deps.db).map((row) =>
    row.hostId !== null
      ? row
      : { ...row, hostId: intendedThreadHostId(deps, row.id) },
  );
}

/**
 * How this attempt reached the checkpoint.
 *
 * `inline` is somebody sending right now; `drain` is a re-attempt of a row a
 * drain already claimed. The two run the SAME checkpoint — that is the whole
 * point — and differ only in what queueing does (create a row vs. hand the
 * claimed one back) and in whether a failure has a caller to report to.
 */
export type DispatchAttemptSource =
  | { kind: "inline" }
  | {
      kind: "drain";
      claimed: ClaimedQueuedThreadMessageRow;
      respectManualStopPause: boolean;
      /**
       * Send-now. Bypasses every plugin wait AND the row's own `sendAt`; core
       * waits are NOT overridable, because they guard invariants rather than
       * express a policy — a message cannot join a turn that is not running,
       * and cannot interrupt an interaction the user has not answered.
       */
      sendNow: boolean;
      /** Added only to what the agent gets, after the dispatch policy approved the message as queued (#4421). */
      sentTimeNote?: PromptInput;
    };

export interface DispatchAttemptArgs {
  thread: Thread;
  payload: SendMessageRequest & { inputGroups?: PromptInput[][] };
  source: DispatchAttemptSource;
  /**
   * The start context creation just wrote, on the attempt that is creating the
   * thread. Absent on a drain re-attempt, which reads it back off the thread.
   */
  startContext?: PendingThreadStartContext;
  /** What the queued row would carry; `retry` for a re-submitted failed turn. */
  queuePayload: QueuedMessagePayload;
  pluginSubmission: MessageDispatchHookContext["experimental_submission"];
  /** Retry provenance, when this attempt re-submits a failed turn. */
  retryOf?: TurnRequestRetryMarker;
  /** Gets the turn request's ID when this dispatch creates one. */
  beforeDispatch?: (requestId?: string, status?: Thread["status"]) => void;
  /** Throws instead of writing a queued row when the message can't start now. */
  dropIfDeferred?: true;
  origin: ThreadCreateOrigin | null;
  originPluginId: string | null;
  startedOnBehalfOf: StartedOnBehalfOf | null;
  /** Execution defaults resolved by creation, which the thread row lacks. */
  executionDefaults?: Parameters<typeof buildExecutionOptions>[2];
  /** See `sendThreadMessage`; not called when the message queues or cold-starts. */
  onStartSettled?: (error: Error | null) => void;
  trigger: "auto-dispatch" | "user";
}

export type DispatchAttemptOutcome =
  | { kind: "dispatched" }
  | { kind: "queued"; entry: ThreadQueuedMessage };

/**
 * Whether this attempt starts a turn or joins one that is already running.
 *
 * Read off the thread's live status and the message's own delivery mode, which
 * is exactly what makes "steers are hooked uniformly" implementable: the same
 * message is a `join-turn` attempt against a running thread and a `start-turn`
 * attempt against an idle one, and it is the drain firing at the right moment
 * — not a separate code path — that decides which.
 */
export function resolveDispatchAttemptKind(
  thread: Thread,
  mode: SendMessageRequest["mode"],
): DispatchAttemptKind {
  if (thread.status !== "active") return "start-turn";
  return mode === "steer" || mode === "steer-if-active" || mode === "auto"
    ? "join-turn"
    : "start-turn";
}

/**
 * THE dispatch checkpoint.
 *
 * Every message on its way to a provider passes through here exactly once per
 * attempt, whether it was just sent, was queued and became eligible again, or
 * is a retry of a turn that failed. Two named exceptions skip the plugin pass
 * by design: a user's Send-now (an explicit override of policy waits), and the
 * conversation operations — compaction, an edit's re-send — that never come
 * through here at all. The shape is the plan's three steps:
 *
 * 1. **Plugin policy.** One hook pass decides whether the submission may
 *    proceed before operational state can defer it.
 * 2. **Core waits.** Scheduling, thread, workspace, host, and interaction
 *    state queue an admitted message until it can physically run.
 * 3. **Dispatch.** A cleared first attempt moves a `pending` thread to
 *    `starting` and rides the cold-start command; every other cleared attempt
 *    sends or steers exactly as it does today.
 *
 * When nothing blocks it, no queued row is ever created and the path is the
 * one that existed before the queue did.
 */
import { requireNativeThread } from "../cloudroom/commands.js";
import { isCodexPlanInput } from "../providers/provider-plan-command.js";

export function attemptDispatch(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: DispatchAttemptArgs,
): Promise<DispatchAttemptOutcome> {
  requireNativeThread(args.thread);
  // Compaction is its own turn: joined into a running one, such as a Goal's next turn, it arrives as text (#2640).
  // So is a Codex /plan: a running Codex turn can't switch to Plan mode (#3077).
  if (
    args.payload.mode !== "start" &&
    (isStandaloneBuiltinCompactCommand(args.payload.input) ||
      isCodexPlanInput(args.thread.providerId, args.payload.input))
  ) {
    args = { ...args, payload: { ...args.payload, mode: "queue-if-active" } };
  }
  return runDispatchAttempt(deps, args, {
    thread: false,
    host: false,
    error: false,
  });
}

/**
 * Re-decisions one attempt has used: one per cause, never more. `error` is a
 * second thread change that lands on `error`, which a send restarts.
 */
interface Reattempts {
  thread: boolean;
  host: boolean;
  error: boolean;
}

import { teleportBlocked } from "../cloudroom/store.js";

function ensureLocalDispatchAllowed(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  threadId: string,
): void {
  if (
    teleportBlocked(deps.db, threadId) ||
    getThread(deps.db, threadId)?.executionTarget === "cloud"
  ) {
    throw new ApiError(
      409,
      "teleport_in_progress",
      "Local dispatch is blocked during or after Teleport.",
    );
  }
}

async function runDispatchAttempt(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: DispatchAttemptArgs,
  reattempted: Reattempts,
): Promise<DispatchAttemptOutcome> {
  const { payload, thread } = args;
  ensureLocalDispatchAllowed(deps, thread.id);
  // A stopping thread is writable HERE and nowhere upstream: the checkpoint
  // below turns it into a core wait, which is a truthful "not yet" the row can
  // recover from, rather than the 409 that used to make a stop a dead end for
  // everything the user lined up behind it.
  ensureThreadIsWritable(thread, true);
  // A queued retry whose failed turn recovered or moved on doesn't run as a retry (#2636): words the agent never got
  // go as an ordinary message, and the rest drops, as a retry asked for now is refused (`queuedRetryAction`). Every
  // re-decision comes back here, so a thread that recovers while a hook decides is caught too. Send now keeps a
  // retry a retry.
  const decideRetry = (db: DbQueryConnection) =>
    args.retryOf !== undefined &&
    args.source.kind === "drain" &&
    !args.source.sendNow
      ? queuedRetryAction(db, {
          thread,
          originalRequestId: args.retryOf.requestId,
          input: payload.input,
        })
      : "retry";
  const retryAction = decideRetry(deps.db);
  // For this attempt only: a re-decision gets `args` as they came, so it decides the retry again.
  const retryOf = retryAction === "send" ? undefined : args.retryOf;
  const queuePayload: QueuedMessagePayload =
    retryAction === "send" ? { kind: "inline" } : args.queuePayload;
  const dropRetry = (claimed: ClaimedQueuedThreadMessageRow): DispatchAttemptOutcome => {
    const dropped = deps.db.transaction(
      (tx) => deleteClaimedQueuedThreadMessageInTransaction(tx, claimed),
      { behavior: "immediate" },
    );
    if (dropped) {
      deps.hub.notifyThread(thread.id, ["queue-changed"]);
      emitPluginMessageCancelled(toThreadQueuedMessage(claimed));
      requestQueuedMessageDispatch(deps, {
        kind: "thread-ready",
        threadId: thread.id,
      });
    }
    return { kind: "dispatched" };
  };
  if (retryAction === "drop" && args.source.kind === "drain") {
    return dropRetry(args.source.claimed);
  }
  if (args.trigger === "user" && args.source.kind === "inline") {
    // Reject what can never deliver while the sender is still listening; a
    // drain has nobody to tell, and its rows were validated when they were queued.
    await validatePromptAttachmentReferences({
      dataDir: deps.config.dataDir,
      input: payload.input,
      projectId: thread.projectId,
    });
  }
  // A live caller hears now, not after a busy thread queued its message (#2876).
  const inlineEnvironment =
    args.source.kind === "inline" && thread.environmentId !== null
      ? getEnvironment(deps.db, thread.environmentId)
      : null;
  if (inlineEnvironment !== null)
    assertWorktreeCheckout(deps, inlineEnvironment);
  const senderThreadId = resolveMessageSenderThreadId(deps, {
    ...(payload.senderThreadId !== undefined
      ? { senderThreadId: payload.senderThreadId }
      : {}),
    targetThread: thread,
  });

  const interruptedStartupRequest =
    (thread.status === "error" || thread.status === "idle") &&
    thread.environmentId === null
      ? await restoreInterruptedThreadStartupRequest(deps, thread.id)
      : null;
  const firstDispatch =
    thread.status === "pending" || interruptedStartupRequest !== null;
  const retryStartContext: PendingThreadStartContext | null =
    interruptedStartupRequest === null
      ? null
      : {
          environmentIntent: interruptedStartupRequest.environmentIntent,
          fork: interruptedStartupRequest.fork,
          startedOnBehalfOf: args.startedOnBehalfOf,
          titleProvided: interruptedStartupRequest.titleProvided,
        };
  const claimed = args.source.kind === "drain" ? args.source.claimed : null;
  const sendNow = args.source.kind === "drain" && args.source.sendNow;
  const respectManualStopPause =
    args.source.kind === "drain" && args.source.respectManualStopPause;
  const attempt = resolveDispatchAttemptKind(thread, payload.mode);

  const execution = await buildExecutionOptions(
    deps,
    payload,
    args.executionDefaults ?? { threadId: thread.id },
  );
  const queuedMessage: QueuedDispatchMessage = {
    input: payload.input,
    execution,
    senderThreadId,
    payload: queuePayload,
    systemNotice: null,
  };

  const waitOn = (
    waitingOn: QueuedMessageWaitingOn,
    sendAt: number | null,
  ): DispatchAttemptOutcome => {
    if (args.dropIfDeferred) throw new Error("Dropped instead of queued");
    const entry = recordQueuedMessageWait(deps, {
      thread,
      message: queuedMessage,
      waitingOn,
      sendAt,
      claimed,
    });
    if (entry === null) {
      // The row vanished under a re-queue (the user deleted it). Nothing is
      // waiting and nothing dispatched; report it as dispatched-away so the
      // drain stops rather than looping on a row that no longer exists.
      return { kind: "dispatched" };
    }
    return { kind: "queued", entry };
  };

  // A child can't wake a parent the user stopped: its message waits with the
  // parent's held notices until the user sends or `queue send`s (#821).
  const holdChildOfStoppedParent = (): DispatchAttemptOutcome | null => {
    if (
      claimed !== null ||
      senderThreadId === null ||
      getThread(deps.db, senderThreadId)?.parentThreadId !== thread.id ||
      !isThreadQueueAutoSendPaused(deps.db, thread.id)
    ) {
      return null;
    }
    const held = waitOn({ kind: "thread-busy" }, null);
    return held.kind === "queued"
      ? { ...held, entry: { ...held.entry, pausedByStop: true } }
      : held;
  };

  // A busy thread can change again under its one re-decision (#1341): then
  // the message follows the live thread instead of failing. A sender still
  // listening restarts a failed thread, as a fresh send would.
  const reattempt = async (
    current: Thread | null,
    cause: keyof Reattempts = "thread",
  ): Promise<DispatchAttemptOutcome> => {
    if (current === null || !reattempted[cause]) {
      return reattemptDispatchForThreadChange(
        deps,
        args,
        current,
        reattempted,
        cause,
      );
    }
    ensureLocalDispatchAllowed(deps, thread.id);
    ensureThreadIsWritable(current, true);
    if (
      current.status === "error" &&
      args.source.kind === "inline" &&
      !reattempted.error
    ) {
      return reattemptDispatchForThreadChange(
        deps,
        args,
        current,
        reattempted,
        "error",
      );
    }
    if (current.status === "stopping") {
      return (
        holdChildOfStoppedParent() ??
        waitOn(
          { kind: respectManualStopPause ? "thread-busy" : "stopping" },
          null,
        )
      );
    }
    const outcome = waitOn({ kind: "thread-busy" }, null);
    if (current.status === "idle") {
      requestQueuedMessageDispatch(deps, {
        kind: "thread-ready",
        threadId: thread.id,
      });
    }
    return outcome;
  };

  // --- 1. plugin policy ---------------------------------------------------

  const admitted: { value: PendingThreadAdmission | null } = {
    value: null,
  };
  const continued: {
    outcome: DispatchAttemptOutcome | null;
    reattemptThread: Thread | null;
  } = {
    outcome: null,
    reattemptThread: null,
  };

  const continueThroughCoreWaits = async (): Promise<void> => {
    const sendAt = payload.sendAt ?? null;
    if (!sendNow && sendAt !== null && sendAt > Date.now()) {
      continued.outcome = waitOn({ kind: "time" }, sendAt);
      return;
    }

    const held = holdChildOfStoppedParent();
    if (held !== null) {
      continued.outcome = held;
      return;
    }

    // A message from another thread waits out a failed login instead of
    // starting a turn that fails the same way and wakes the parent (#2019).
    if (
      !sendNow &&
      senderThreadId !== null &&
      failureHold(deps.db, thread) === "sign-in"
    ) {
      continued.outcome = waitOn({ kind: "thread-busy" }, null);
      return;
    }

    if (thread.status === "stopping") {
      // A Stop caught this older row; it must not gain permission to resume.
      continued.outcome = waitOn(
        { kind: respectManualStopPause ? "thread-busy" : "stopping" },
        null,
      );
      return;
    }

    if (
      !sendNow &&
      claimed?.hardQueue === true &&
      isHardQueueHeld(deps.db, thread)
    ) {
      continued.outcome = waitOn({ kind: "thread-busy" }, null);
      return;
    }

    const { environment: dispatchEnvironment, host: dispatchHost } =
      dispatchEnvironmentAndHost(deps, thread.environmentId);
    if (
      dispatchHost !== null &&
      isMachineWaitingForExecution(deps, dispatchHost.id)
    ) {
      cancelPreparingMachinePause(deps, dispatchHost.id);
      continued.outcome = waitOn(
        { kind: "host-offline", hostName: dispatchHost.name },
        null,
      );
      requestQueuedMachineReadiness(deps, dispatchHost.id);
      return;
    }

    if (thread.status === "active" && attempt === "start-turn") {
      if (payload.mode === "start") {
        throwThreadNotWritable(
          thread,
          "already_active",
          "Thread is already active",
        );
      }
      continued.outcome = waitOn({ kind: "thread-busy" }, null);
      return;
    }

    if (
      dispatchEnvironment !== null &&
      goneThreadEnvironmentDetails(dispatchEnvironment) === null &&
      dispatchHost?.status === "disconnected"
    ) {
      continued.outcome = waitOn(
        { kind: "host-offline", hostName: dispatchHost.name },
        null,
      );
      return;
    }

    if (payload.mode !== "start" && isManualCompactionActive(deps, thread)) {
      continued.outcome = waitOn({ kind: "thread-busy" }, null);
      return;
    }
    const currentThread = getThread(deps.db, thread.id);
    if (currentThread === null) {
      throw new ApiError(404, "thread_not_found", "Thread not found");
    }
    if (
      currentThread.status !== thread.status ||
      currentThread.archivedAt !== thread.archivedAt ||
      currentThread.deletedAt !== thread.deletedAt
    ) {
      continued.reattemptThread = currentThread;
      return;
    }
    if (!firstDispatch && isPreStartThreadStatus(thread.status)) {
      continued.outcome = waitOn({ kind: "provisioning" }, null);
      return;
    }
    if (
      payload.mode !== "start" &&
      deps.pendingInteractions.hasPendingThreadInteraction(thread.id)
    ) {
      continued.outcome = waitOn({ kind: "interaction" }, null);
      return;
    }

    if (
      !sendNow &&
      !firstDispatch &&
      attempt === "start-turn" &&
      queuePayload.kind === "inline" &&
      !queuePayload.fromComposer
    ) {
      const repeat = checkRepeatedMessage(deps.db, {
        input: payload.input,
        senderThreadId,
        threadId: thread.id,
        // A drained row is already a card of its own, so it never joins one.
        execution: claimed === null ? execution : null,
      });
      if (repeat.kind !== "none") {
        // A looping sender parks one card, not one per call (#264).
        continued.outcome =
          repeat.kind === "join"
            ? { kind: "queued", entry: repeat.entry }
            : waitOn({ kind: "repeated-message" }, null);
        return;
      }
    }

    // A scheduled first message starts the thread, even while a drain sends it (#4040).
    if (
      !sendNow &&
      thread.status === "pending" &&
      waitsForScheduledStart(
        thread,
        claimed?.id ?? null,
        queuePayload.kind === "inline" && queuePayload.fromComposer === true,
        listQueuedThreadMessages(deps.db, thread.id, { includeClaimed: true }),
      )
    ) {
      continued.outcome = waitOn({ kind: "thread-busy" }, null);
      return;
    }

    // Later user messages wait in FIFO order behind a held Hard Queue head; Send now and steer override.
    if (
      !sendNow &&
      attempt === "start-turn" &&
      waitsBehindHardQueue(
        {
          id: claimed?.id ?? null,
          payloadKind: queuePayload.kind,
          senderThreadId,
          systemNotice: null,
        },
        listQueuedThreadMessages(deps.db, thread.id, { includeClaimed: true }),
        () => isHardQueueHeld(deps.db, thread),
      )
    ) {
      continued.outcome = waitOn({ kind: "thread-busy" }, null);
      return;
    }

    if (firstDispatch) {
      admitted.value = await admitPendingThread(deps, {
        claimed,
        execution,
        payload,
        isRetry: retryOf !== undefined,
        respectManualStopPause,
        beforeDispatch: args.beforeDispatch,
        startContext: args.startContext ?? retryStartContext,
        thread,
      });
      if (admitted.value === null) {
        const current = getThread(deps.db, thread.id);
        continued.reattemptThread = current;
      }
    }
  };

  if (!sendNow && hasMessageDispatchHooks()) {
    const outcome = await runMessageDispatchHookPass(deps, {
      thread,
      threadResponse: toThreadResponseFromThread(deps, { thread }),
      project: requirePublicProject(deps.db, thread.projectId),
      environmentId: thread.environmentId,
      intendedHostId:
        thread.environmentId !== null
          ? null
          : intendedThreadHostId(deps, thread.id),
      environmentIntent: intendedThreadEnvironmentIntent(deps, thread),
      input: payload.input,
      requestedExecution: {
        providerId: thread.providerId,
        model: execution.model,
        reasoningLevel: execution.reasoningLevel,
        serviceTier: execution.serviceTier,
        permissionMode: execution.permissionMode,
      },
      executionSources: dispatchExecutionSources(
        payload.executionInputSources ?? {},
      ),
      attempt,
      origin: args.origin,
      originPluginId: args.originPluginId,
      startedOnBehalfOf: args.startedOnBehalfOf,
      parentThreadId: thread.parentThreadId,
      senderThreadId,
      fromComposer:
        args.queuePayload.kind === "inline" &&
        args.queuePayload.fromComposer === true,
      queuedMessage:
        claimed === null ? null : toThreadQueuedMessage(claimed),
      pluginSubmission: args.pluginSubmission,
      continueAfterHooks: continueThroughCoreWaits,
    });
    if (outcome.kind === "wait") {
      if (claimed !== null) {
        noteDispatchRequeued(thread.id);
      }
      // No plugin hold may send before the sender's own time (#999). Until
      // then the row waits on the clock, which no recheck, plugin removal or
      // recovery releases; the due sweep re-asks the plugin then. A plugin
      // submission (a draft) keeps its plugin hold: the row can't store it.
      const sendAt = payload.sendAt ?? null;
      if (
        args.pluginSubmission === null &&
        sendAt !== null &&
        sendAt > Date.now()
      ) {
        return waitOn({ kind: "time" }, sendAt);
      }
      return waitOn(
        {
          kind: "plugin",
          pluginId: outcome.waiter.pluginId,
          reason: dispatchWaitReasonForPass(outcome),
        },
        outcome.waiter.sendAt,
      );
    }
  } else {
    await continueThroughCoreWaits();
  }

  if (continued.outcome !== null) {
    return continued.outcome;
  }
  if (continued.reattemptThread !== null) {
    return reattempt(continued.reattemptThread);
  }

  // --- 2. dispatch --------------------------------------------------------

  if (firstDispatch) {
    const admission = admitted.value;
    if (admission === null) {
      // The thread left `pending` underneath this attempt — a concurrent
      // attempt admitted it, or it was archived. Nothing was consumed and
      // nothing was sent, so the message is re-decided against the thread as
      // it is now: it queues behind the winner's cold start, or is refused
      // for a thread that is gone. Reporting a dispatch here would tell the
      // caller their message went when it went nowhere.
      const current = getThread(deps.db, thread.id);
      return reattempt(current);
    }
    await launchAdmittedThread(deps, admission);
    return { kind: "dispatched" };
  }

  const environment = await requireThreadCommandEnvironment(deps, {
    thread,
    waitForPathClaim: true,
  });
  const afterWait = getThread(deps.db, thread.id);
  if (
    afterWait === null ||
    afterWait.status !== thread.status ||
    afterWait.archivedAt !== thread.archivedAt ||
    afterWait.deletedAt !== thread.deletedAt ||
    afterWait.environmentId !== thread.environmentId
  ) {
    return reattempt(afterWait);
  }
  let saving = false;
  let dropAfterRollback = false;
  let savedRequestId: ClientTurnRequestId | undefined;
  try {
    const note =
      args.source.kind === "drain" ? args.source.sentTimeNote : undefined;
    await sendThreadMessage(deps, {
      environment,
      payload: note ? { ...payload, input: [...payload.input, note] } : payload,
      resolvedExecution: execution,
      thread,
      trigger: args.trigger,
      onStartSettled: (error) => {
        args.onStartSettled?.(error);
        // The computer dropped after the turn was sent: it may still have it,
        // so the consumed row comes back held, never sent by itself (#2279).
        if (
          claimed !== null &&
          savedRequestId !== undefined &&
          isHostUnavailableApiError(error)
        ) {
          holdUnconfirmedQueuedMessage(deps, {
            claimed,
            execution,
            requestId: savedRequestId,
            retryOf,
          });
        }
      },
      ...(retryOf !== undefined ? { retryOf } : {}),
      ...(claimed !== null && !sendNow ? { queueDelivered: claimed.id } : {}),
      beforeAppendInTransaction: ({ tx, requestId }) => {
        saving = true;
        savedRequestId = requestId;
        // Read once: a retry's own recheck of the thread gets it too.
        const current = getThread(tx, thread.id);
        const status = current?.status;
        args.beforeDispatch?.(requestId, status);
        // Pi can confirm delivery while the dispatch hooks are running.
        if (status === thread.status && thread.providerId === "pi" && args.retryOf !== undefined) {
          const action = decideRetry(tx);
          if (action !== retryAction) {
            dropAfterRollback = action === "drop";
            throw new DispatchThreadStatusChangedError();
          }
        }
        if (
          status !== thread.status ||
          (payload.mode !== "start" &&
            current !== null &&
            isManualCompactionActive({ db: tx }, current))
        ) {
          throw new DispatchThreadStatusChangedError();
        }
        if (claimed !== null) {
          consumeClaimedRow(
            claimed,
            thread.id,
            respectManualStopPause,
          )({ tx });
        }
      },
    });
  } catch (error) {
    // The host dropped during the send's host reads, before anything was
    // saved (#1283). Decide once more: a host still away queues the message
    // for its reconnect, and one already back gets it now. A host that only
    // timed out is still there, so reading it again would just wait again.
    const timedOut = !saving && isCommandTimeoutError(error);
    if (timedOut || (!saving && isHostUnavailableApiError(error))) {
      if (!timedOut && !reattempted.host) {
        return reattempt(getThread(deps.db, thread.id), "host");
      }
      // A drain keeps its row, so only a listening sender hears "not queued".
      if (args.source.kind !== "inline") throw error;
      // A running agent gets it after its turn, like any message queued
      // behind it: nothing was saved or sent, so it sends once (#3493). An
      // archived, deleted or teleported thread refuses it as a re-decision does.
      const current = getThread(deps.db, thread.id);
      if (current?.status === "active" && payload.mode !== "start") {
        ensureLocalDispatchAllowed(deps, thread.id);
        ensureThreadIsWritable(current, true);
        return waitOn({ kind: "thread-busy" }, null);
      }
      if (timedOut) throw error;
      const host =
        dispatchEnvironmentAndHost(deps, thread.environmentId).host?.name ??
        "the host";
      throw new ApiError(
        502,
        "host_unavailable",
        `Cloudroom couldn't reach ${host} before saving this message, so it was not sent or queued. Check that ${host} is connected, then send it again.`,
        false,
      );
    }
    if (!(error instanceof DispatchThreadStatusChangedError)) {
      throw error;
    }
    if (claimed && dropAfterRollback) return dropRetry(claimed);
    return reattempt(getThread(deps.db, thread.id));
  }
  if (claimed !== null) {
    settleQueueRowDispatched({ row: claimed });
  }
  return { kind: "dispatched" };
}

class DispatchThreadStatusChangedError extends Error {}

function reattemptDispatchForThreadChange(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: DispatchAttemptArgs,
  thread: Thread | null,
  reattempted: Reattempts,
  cause: keyof Reattempts = "thread",
): Promise<DispatchAttemptOutcome> {
  if (thread === null) {
    throw new ApiError(404, "thread_not_found", "Thread not found");
  }
  return runDispatchAttempt(
    deps,
    { ...args, thread },
    { ...reattempted, [cause]: true },
  );
}

/**
 * Consumes the row a drain claimed, inside the same transaction that appends
 * the turn request. This is the exactly-once guarantee: the claim CAS picked
 * one winner, and the delete makes the dispatch and the consumption atomic, so
 * a double drain dispatches once and the loser finds nothing to claim.
 */
function consumeClaimedRow(
  claimed: ClaimedQueuedThreadMessageRow,
  threadId: string,
  respectManualStopPause: boolean,
): SendThreadMessageTransactionPreflight {
  return ({ tx }) => {
    if (respectManualStopPause && isThreadQueueAutoSendPaused(tx, threadId)) {
      throw createQueuedMessageAutoSendPausedError();
    }
    const consumed = deleteClaimedQueuedThreadMessageInTransaction(
      tx,
      claimed,
    );
    if (!consumed) {
      throw createQueuedMessageClaimLostError();
    }
  };
}

interface AdmitPendingThreadArgs {
  claimed: ClaimedQueuedThreadMessageRow | null;
  execution: ResolvedThreadExecutionOptions;
  isRetry: boolean;
  payload: SendMessageRequest & { inputGroups?: PromptInput[][] };
  respectManualStopPause: boolean;
  beforeDispatch: (() => void) | undefined;
  /** Creation's own record; null on a re-attempt, which reads it back. */
  startContext: PendingThreadStartContext | null;
  thread: Thread;
}

interface PendingThreadAdmission {
  claimedRow: ClaimedQueuedThreadMessageRow | null;
  startingThread: Thread;
}

/**
 * The committing half of a cleared FIRST attempt: the thread leaves `pending`
 * for `starting`, and the queued row that carried the message is consumed.
 *
 * This runs INSIDE the hook evaluation lock whenever a hook pass ran, which is
 * the whole flip-before-unlock invariant — the next attempt in the queue reads
 * a database that already contains this admission, so a limiter can answer
 * from `listRunning()` instead of tracking its own in-flight `proceed`s.
 *
 * Everything that can legitimately refuse the admission therefore happens
 * before or with the flip: a missing start context and the execution tuple
 * before it, and the row consumption inside the same transaction as it, so
 * that a lost claim CAS or a lost flip leaves both the thread and the row
 * exactly as they were. Returns null when the thread moved on underneath the
 * attempt; the caller re-decides the message rather than calling it sent.
 */
class PendingThreadAdmissionLost extends Error {
  constructor() {
    super("The thread left pending under the attempt");
    this.name = "PendingThreadAdmissionLost";
  }
}

async function admitPendingThread(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: AdmitPendingThreadArgs,
): Promise<PendingThreadAdmission | null> {
  const startContext =
    args.startContext ?? readPendingThreadStartContext(deps, args.thread.id);
  if (startContext === null) {
    // Admission clears the context, so a thread that has none and is no
    // longer pending was admitted by a concurrent attempt: this one lost, and
    // the caller re-decides its message. A thread still pending with no
    // context is a broken row, not a race.
    if (getThread(deps.db, args.thread.id)?.status !== "pending") {
      return null;
    }
    throw new ApiError(
      500,
      "internal_error",
      `Thread ${args.thread.id} is pending but has no start context to dispatch`,
    );
  }
  const { execution } = args;
  let startingThread: Thread;
  let cancelledRetries: QueuedThreadMessageRow[];
  const notifications = new NotificationBuffer();
  try {
    [startingThread, cancelledRetries] = deps.db.transaction(
      (tx) => {
        // The row is consumed and the thread flipped in ONE transaction: a
        // flip that loses to a concurrent attempt rolls the consumption back,
        // so the row stays claimed for the caller to hand back rather than
        // being deleted under a message that never dispatched.
        args.beforeDispatch?.();
        if (args.claimed !== null) {
          consumeClaimedRow(
            args.claimed,
            args.thread.id,
            args.respectManualStopPause,
          )({ tx });
        }
        const undelivered = args.isRetry
          ? []
          : undeliveredStartInput(tx, args.thread.id);
        const prepared = applyLoggedThreadLifecycleEventInTransaction(
          { db: tx, logger: deps.logger },
          { threadId: args.thread.id, event: { type: "run.preparing" } },
        );
        if (!prepared.applied) {
          throw new PendingThreadAdmissionLost();
        }
        const starting = getThread(tx, args.thread.id);
        if (starting === null) throw new PendingThreadAdmissionLost();
        requestThreadProvision(deps, {
          thread: starting,
          environmentIntent: startContext.environmentIntent,
          execution,
          fork: startContext.fork,
          input: [...undelivered, ...args.payload.input],
          ...(startContext.providerInput === undefined
            ? {}
            : { providerInput: startContext.providerInput }),
          ...(startContext.seedWithoutRun ? { seedWithoutRun: true } : {}),
          startedOnBehalfOf: startContext.startedOnBehalfOf,
          titleProvided: startContext.titleProvided,
        });
        return [
          starting,
          undelivered.length > 0
            ? deleteQueuedThreadRetries(tx, notifications, starting.id)
            : [],
        ] as const;
      },
      { behavior: "immediate" },
    );
  } catch (error) {
    if (!(error instanceof PendingThreadAdmissionLost)) {
      throw error;
    }
    // Archived, deleted or already started under the attempt. The caller
    // re-decides the message against the thread as it is now.
    deps.logger.warn(
      { threadId: args.thread.id, status: args.thread.status },
      "A cleared first dispatch could not move its thread out of pending",
    );
    return null;
  }
  notifications.flushInto(deps.hub);
  for (const row of cancelledRetries) {
    emitPluginMessageCancelled(toThreadQueuedMessage(row));
  }
  deps.hub.notifyThread(
    startingThread.id,
    ["status-changed"],
    buildThreadStatusChangeMetadata(deps, startingThread),
  );
  return {
    claimedRow: args.claimed,
    startingThread,
  };
}

const UNDELIVERED_START_NOTE =
  "Cloudroom: workspace setup failed before the messages below reached you. They came first; the user's newest message follows and may repeat them.";

function undeliveredStartInput(
  tx: DbTransaction,
  threadId: string,
): PromptInput[] {
  const thread = getThread(tx, threadId);
  if (thread?.status !== "error") return [];
  const request = readThreadProvisionContext(tx, threadId)?.request;
  if (request?.carryInput !== true || request.inputCancelled) return [];
  const input = (
    request.input.length > 0
      ? request.input
      : (resolveDeferredFirstTurnContext(tx, thread)?.input ?? [])
  ).filter(
    (block) => block.type !== "text" || block.text !== UNDELIVERED_START_NOTE,
  );
  if (input.length === 0) return [];
  const note: PromptInput = {
    type: "text",
    text: UNDELIVERED_START_NOTE,
    mentions: [],
  };
  return [note, ...input].map((block) => ({
    ...block,
    visibility: "agent-only" as const,
  }));
}

async function launchAdmittedThread(
  deps: LoggedPendingInteractionWorkSessionDeps,
  admission: PendingThreadAdmission,
): Promise<void> {
  const { claimedRow, startingThread } = admission;
  if (claimedRow !== null) {
    settleQueueRowDispatched({ row: claimedRow });
  }
  scheduleThreadProvisioningAdvance(deps, startingThread.id);
}
