import { getNonDestroyedHostByLaunchKey } from "@cloudroom/db";
import { sweepProviderMachine } from "../machines/provider-orchestration.js";
import {
  cancelProviderEnvironmentCreation,
  lostWorktreeCheckout,
  WORKTREE_CHECKOUT_MISSING,
} from "../environments/environment-engine.js";
import { getPreparingEnvironment } from "@cloudroom/db";
import {
  environments,
  getThread,
  threads,
  type DbTransaction,
  type EnvironmentRow,
} from "@cloudroom/db";
import { and, eq, sql } from "drizzle-orm";
import { DAEMON_SETUP_DISCONNECT_GRACE_MS } from "../../constants.js";
import {
  type EnvironmentProviderSelection,
  type PromptInput,
  type ResolvedThreadExecutionOptions,
  type SystemMessageKind,
  type SystemMessageSubject,
  type Thread,
  type ThreadTurnInitiator,
  type TurnRequestTarget,
} from "@cloudroom/domain";
import type { StartedOnBehalfOf } from "@cloudroom/server-contract";
import type { AppDeps } from "../../types.js";
import { requestQueuedMessageDispatch } from "./queued-message-dispatch.js";
import {
  appendClientTurnEvent,
  appendPreparedClientTurnRequestedEventWithNotificationInTransaction,
  appendThreadProvisioningEvent,
  buildCwdBranchEntries,
  createClientTurnRequestId,
} from "./thread-events.js";
import {
  hasLiveThreadStartInFlight,
  requestThreadStart,
} from "./thread-lifecycle.js";
import { pendingImportFork } from "./thread-fork-history.js";
import {
  createThreadStartup,
  type ThreadForkDescriptor,
  type ThreadProvisionEnvironmentIntent,
  type ThreadProvisionContext,
} from "./thread-startup-store.js";
import {
  ensureThreadProvisionEnvironmentReady,
  ensureWorkspaceReadyEvent,
  failThreadProvisioning,
  loadActiveThreadProvisionContext,
  type ThreadProvisioningDeps,
} from "./thread-provisioning-environment.js";
import {
  clearThreadProvisionSchedule,
  getThreadProvisionContext,
  saveThreadProvisionContext,
  readThreadProvisionContext,
} from "./thread-startup-store.js";
import { applyLoggedThreadLifecycleEvent } from "./lifecycle-outcome.js";
import { runtimeErrorLogFields } from "../lib/error-log-fields.js";
import { recordAcceptedPromptHistoryEntry } from "../prompt-history.js";
import { planStampForInput } from "../providers/provider-plan-command.js";

interface RequestThreadProvisionArgs {
  environmentIntent: ThreadProvisionEnvironmentIntent;
  execution: ResolvedThreadExecutionOptions;
  fork: ThreadForkDescriptor | null;
  input: PromptInput[];
  providerInput?: PromptInput[];
  seedWithoutRun?: boolean;
  startedOnBehalfOf: StartedOnBehalfOf | null;
  thread: Thread;
  titleProvided: boolean;
}

interface RequestThreadTargetReprovisionArgs {
  beforeRequestAppendInTransaction?: (args: { tx: DbTransaction }) => void;
  environment: EnvironmentRow;
  execution: ResolvedThreadExecutionOptions;
  input: PromptInput[];
  inputGroups?: PromptInput[][];
  initiator: ThreadTurnInitiator;
  guest?: boolean;
  senderThreadId: string | null;
  systemMessageKind?: SystemMessageKind;
  systemMessageSubject?: SystemMessageSubject | null;
  provider: {
    environmentProviderId: string;
    selection: EnvironmentProviderSelection;
  };
  thread: Thread;
}

interface AdvanceThreadProvisioningArgs {
  threadId: string;
}

interface CurrentProvisioningFailureThreadArgs {
  context: ThreadProvisionContext;
  threadId: string;
}

interface EnvironmentPayloadThreadArgs {
  context: ThreadProvisionContext;
  environment: EnvironmentRow;
  thread: Thread;
}

function getCurrentProvisioningFailureThread(
  deps: Pick<AppDeps, "db">,
  args: CurrentProvisioningFailureThreadArgs,
): Thread | null {
  const currentThread = getThread(deps.db, args.threadId);
  if (!currentThread || currentThread.deletedAt !== null) {
    clearThreadProvisionSchedule(args.threadId);
    return null;
  }
  if (
    currentThread.status !== "starting" ||
    currentThread.archivedAt !== null
  ) {
    clearThreadProvisionSchedule(args.threadId);
    return null;
  }

  const activeContext = getThreadProvisionContext(deps.db, args.threadId);
  if (
    activeContext === null ||
    activeContext.state.provisioningId !== args.context.state.provisioningId
  ) {
    return null;
  }

  return currentThread;
}

async function startThreadIfEnvironmentReady(
  deps: ThreadProvisioningDeps,
  args: EnvironmentPayloadThreadArgs,
): Promise<void> {
  if (args.environment.status === "error") {
    failThreadProvisioning(deps, {
      thread: args.thread,
      environmentId: args.environment.id,
      detail: "Environment provisioning failed",
    });
    return;
  }
  if (args.environment.status === "provisioning") {
    return;
  }
  if (args.environment.status !== "ready") {
    failThreadProvisioning(deps, {
      thread: args.thread,
      environmentId: args.environment.id,
      detail: `Environment is ${args.environment.status}`,
    });
    return;
  }
  if (!args.environment.path) {
    failThreadProvisioning(deps, {
      thread: args.thread,
      environmentId: args.environment.id,
      detail: "Environment is ready without a workspace path",
    });
    return;
  }

  // Every first turn, sent or queued, passes here (#2876).
  const lost = lostWorktreeCheckout(deps, args.environment);
  if (lost !== null) {
    failThreadProvisioning(deps, {
      thread: args.thread,
      environmentId: args.environment.id,
      detail: lost,
      cause: WORKTREE_CHECKOUT_MISSING,
    });
    return;
  }

  const workspaceReady = ensureWorkspaceReadyEvent(deps, {
    threadId: args.thread.id,
    environmentId: args.environment.id,
    entries: buildCwdBranchEntries({
      path: args.environment.path,
      branchName: args.environment.branchName,
      headSha: null,
    }),
  });
  if (!workspaceReady) {
    throw new Error("Thread did not reach workspace-ready provisioning state");
  }

  // The workspace exists, so anything that queued waiting for it stops
  // waiting here rather than after the dispatch below: the wait is over at
  // this line, and the `run.succeeded` branch below returns without
  // dispatching anything. A thread with nothing queued no-ops.
  requestQueuedMessageDispatch(deps, {
    kind: "workspace-ready",
    threadId: args.thread.id,
  });

  if (
    args.context.request.fork === null &&
    (args.context.request.seedWithoutRun ||
      (args.thread.originKind === "fork" &&
        args.context.request.input.length === 0))
  ) {
    const outcome = applyLoggedThreadLifecycleEvent(deps, {
      threadId: args.thread.id,
      event: { type: "run.succeeded" },
    });
    if (!outcome.applied) {
      deps.logger.warn(
        { threadId: args.thread.id },
        "Seed-without-run thread was no longer starting; idle settle skipped",
      );
    } else if (args.context.state.provisionEventSequence !== null) {
      // No thread start will close the row this setup opened, so the timeline would call it interrupted (#3322).
      // Best effort: a failed write leaves that row as before and must not fail the settled thread.
      try {
        appendThreadProvisioningEvent(deps, {
          threadId: args.thread.id,
          environmentId: args.environment.id,
          provisioningId: args.context.state.provisioningId,
          status: "completed",
          entries: [],
        });
      } catch (error) {
        deps.logger.warn(
          { threadId: args.thread.id, ...runtimeErrorLogFields(deps.config, error) },
          "Failed to close the provisioning row of a thread settled without a run",
        );
      }
    }
    return;
  }

  await requestThreadStart(deps, {
    thread: args.thread,
    environment: {
      id: args.environment.id,
      hostId: args.environment.hostId,
      path: args.environment.path,
      status: args.environment.status,
    },
    fork:
      args.context.request.fork ?? pendingImportFork(deps.db, args.thread.id),
    input: args.context.request.input,
    ...(args.context.request.inputGroups !== undefined
      ? { inputGroups: args.context.request.inputGroups }
      : {}),
    requestId: args.context.request.clientRequestId,
    execution: args.context.request.execution,
    permissionEscalation: "ask",
    projectId: args.thread.projectId,
    providerId: args.thread.providerId,
    syncGeneratedTitle: !args.context.request.titleProvided,
  });
}

export function requestThreadProvision(
  deps: Pick<AppDeps, "db" | "hub">,
  args: RequestThreadProvisionArgs,
): ThreadProvisionContext {
  return deps.db.transaction(() => {
    const initiator: ThreadTurnInitiator =
      args.startedOnBehalfOf?.initiator ?? "user";
    const senderThreadId = args.startedOnBehalfOf?.senderThreadId ?? null;
    const target: TurnRequestTarget = { kind: "thread-start" };
    const request = appendClientTurnEvent(deps, {
      threadId: args.thread.id,
      environmentId: args.thread.environmentId,
      type: "client/turn/requested",
      input: args.input,
      ...planStampForInput(deps.db, args.thread, args.input),
      execution: args.execution,
      initiator,
      senderThreadId,
      requestMethod: "thread/start",
      source: "spawn",
      target,
    });
    recordAcceptedPromptHistoryEntry(deps, {
      thread: args.thread,
      input: args.input,
      initiator,
      target,
      requestSequence: request.sequence,
    });
    appendClientTurnEvent(deps, {
      threadId: args.thread.id,
      environmentId: args.thread.environmentId,
      type: "client/thread/start",
      initiator,
      requestMethod: "thread/start",
      source: "spawn",
    });

    const context = createThreadStartup({
      ...args,
      clientRequestId: request.requestId,
      input: args.providerInput ?? args.input,
      seedWithoutRun:
        args.seedWithoutRun === true ||
        (args.startedOnBehalfOf !== null && args.thread.originKind !== null),
    });
    saveThreadProvisionContext({
      replace: true,
      db: deps.db,
      threadId: args.thread.id,
      context,
    });
    return context;
  });
}

export function requestThreadTargetReprovision(
  deps: Pick<AppDeps, "db" | "hub">,
  args: RequestThreadTargetReprovisionArgs,
): ThreadProvisionContext {
  return deps.db.transaction(() => {
    const request = appendReprovisionTurnRequest(deps, args);
    const context = createThreadStartup({
      clientRequestId: request.requestId,
      environmentIntent:
        args.environment.status === "error" &&
        args.environment.path !== null &&
        args.environment.teardownStatus === null
          ? { type: "reuse", environmentId: args.environment.id }
          : {
              type: "provider",
              environmentProviderId: args.provider.environmentProviderId,
              machine: {
                type: "existing",
                hostId: args.environment.hostId,
              },
              inputs: args.provider.selection.inputs,
              selectionResolved: true,
            },
      execution: args.execution,
      fork: null,
      input: args.input,
      ...(args.inputGroups !== undefined
        ? { inputGroups: args.inputGroups }
        : {}),
      seedWithoutRun: false,
      titleProvided: true,
    });
    saveThreadProvisionContext({
      replace: true,
      db: deps.db,
      threadId: args.thread.id,
      context,
    });
    return context;
  });
}

function appendReprovisionTurnRequest(
  deps: Pick<AppDeps, "db" | "hub">,
  args: Omit<RequestThreadTargetReprovisionArgs, "provider">,
) {
  const requestId = createClientTurnRequestId();
  const request = deps.db.transaction(
    (tx) => {
      args.beforeRequestAppendInTransaction?.({ tx });
      const request =
        appendPreparedClientTurnRequestedEventWithNotificationInTransaction(
          tx,
          {
            threadId: args.thread.id,
            environmentId: args.environment.id,
            type: "client/turn/requested",
            input: args.input,
            ...(args.inputGroups !== undefined
              ? { inputGroups: args.inputGroups }
              : {}),
            ...planStampForInput(tx, args.thread, args.input),
            execution: args.execution,
            initiator: args.initiator,
            guest: args.guest,
            senderThreadId: args.senderThreadId,
            systemMessageKind: args.systemMessageKind,
            systemMessageSubject: args.systemMessageSubject,
            requestMethod: "turn/start",
            source: "tell",
            target: { kind: "new-turn" },
            requestId,
          },
        );
      recordAcceptedPromptHistoryEntry(
        { db: tx },
        {
          thread: args.thread,
          input: args.input,
          initiator: args.initiator,
          target: { kind: "new-turn" },
          requestSequence: request.sequence,
        },
      );
      return request;
    },
    { behavior: "immediate" },
  );
  deps.hub.notifyThread(
    args.thread.id,
    request.notificationChanges,
    request.notificationMetadata,
  );
  return request;
}

async function advanceThreadProvisioningOnce(
  deps: ThreadProvisioningDeps,
  args: AdvanceThreadProvisioningArgs,
): Promise<void> {
  const thread = getThread(deps.db, args.threadId);
  if (
    !thread ||
    thread.executionTarget === "cloud" ||
    thread.deletedAt !== null ||
    hasLiveThreadStartInFlight(thread.id)
  ) {
    return;
  }
  if (thread.status !== "starting") {
    clearThreadProvisionSchedule(thread.id);
    return;
  }
  let context = loadActiveThreadProvisionContext(deps, thread.id);
  if (!context) {
    if (isAwaitingHostReportOfSentStart(deps, thread.id)) return;
    failThreadProvisioning(deps, {
      thread,
      environmentId: thread.environmentId,
      detail: "Thread setup did not finish. Retry the thread to continue.",
    });
    return;
  }
  if (thread.archivedAt !== null) {
    return;
  }

  try {
    const ready = await ensureThreadProvisionEnvironmentReady(deps, {
      context,
      thread,
    });
    if (ready === null) {
      return;
    }
    context = ready.context;
    await startThreadIfEnvironmentReady(deps, {
      context: ready.context,
      environment: ready.environment,
      thread: ready.thread,
    });
  } catch (error) {
    const failureThread = getCurrentProvisioningFailureThread(deps, {
      context,
      threadId: thread.id,
    });
    if (!failureThread) {
      return;
    }
    const detail = error instanceof Error ? error.message : String(error);
    failThreadProvisioning(deps, {
      thread: failureThread,
      environmentId: context.state.environmentId ?? failureThread.environmentId,
      detail,
    });
  }
}

/** Sent starts waiting, once, for their host's report after a server restart (#4445). */
const sentStartHostReportWaits = new Map<string, "waiting" | "waited">();

/**
 * A restart drops a sent start's live call, and its daemon reports the threads
 * it runs only once it reconnects, after the startup sweep. So a sent start
 * whose host has no daemon waits for it once, up to the setup grace: its
 * session open marks a running thread active, and the advance after the wait
 * fails one still starting (#4445).
 */
function isAwaitingHostReportOfSentStart(
  deps: ThreadProvisioningDeps,
  threadId: string,
): boolean {
  const wait = sentStartHostReportWaits.get(threadId);
  if (wait !== undefined) return wait === "waiting";
  const sent = deps.db
    .select({ hostId: environments.hostId })
    .from(threads)
    .innerJoin(environments, eq(threads.environmentId, environments.id))
    .where(
      and(
        eq(threads.id, threadId),
        sql`json_extract(${threads.startupContext}, '$.kind') = 'dispatched'`,
      ),
    )
    .get();
  if (sent === undefined || deps.hub.hasDaemonForHost(sent.hostId))
    return false;
  sentStartHostReportWaits.set(threadId, "waiting");
  void deps.hub
    .waitForDaemonForHost(sent.hostId, DAEMON_SETUP_DISCONNECT_GRACE_MS)
    .then(() => {
      sentStartHostReportWaits.set(threadId, "waited");
      return advanceThreadProvisioning(deps, { threadId });
    })
    .catch((error: unknown) => {
      deps.logger.warn(
        { threadId, ...runtimeErrorLogFields(deps.config, error) },
        "Failed to advance thread provisioning",
      );
    })
    .finally(() => sentStartHostReportWaits.delete(threadId));
  return true;
}

export async function advanceThreadProvisioning(
  deps: ThreadProvisioningDeps,
  args: AdvanceThreadProvisioningArgs,
): Promise<void> {
  await deps.lifecycleDedupers.threadProvisionAdvance.run(args.threadId, () =>
    advanceThreadProvisioningOnce(deps, args),
  );
}

/**
 * Drives provisioning off the caller's stack. Creation returns the thread row
 * before the workspace exists, and a cold-start row whose wait cleared returns
 * to its sweep or route the same way, so neither waits on the daemon.
 */
export function scheduleThreadProvisioningAdvance(
  deps: ThreadProvisioningDeps & Pick<AppDeps, "config" | "logger">,
  threadId: string,
): void {
  void advanceThreadProvisioning(deps, {
    threadId,
  }).catch((error) => {
    deps.logger.warn(
      {
        threadId,
        ...runtimeErrorLogFields(deps.config, error),
      },
      "Failed to advance thread provisioning",
    );
  });
}

export async function restoreInterruptedThreadStartupRequest(
  deps: ThreadProvisioningDeps,
  threadId: string,
): Promise<ThreadProvisionContext["request"] | null> {
  const context = readThreadProvisionContext(deps.db, threadId);
  if (context === null) return null;
  const provisioning = getPreparingEnvironment(deps.db, threadId);
  if (provisioning !== null) {
    await cancelProviderEnvironmentCreation(deps, threadId);
  }
  const machine = getNonDestroyedHostByLaunchKey(deps.db, threadId);
  if (machine?.phase === "removing") {
    await sweepProviderMachine(deps, machine.id);
  }
  return context.request;
}
