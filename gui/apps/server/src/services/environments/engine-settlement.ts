import { and, eq, isNull, or, sql } from "drizzle-orm";
import {
  environments,
  events,
  getEnvironment,
  getThread,
  threads,
  type DbNotifier,
  type DbQueryConnection,
  type DbTransaction,
} from "@cloudroom/db";
import { recordProvisionedEnvironmentWorkspace } from "@cloudroom/db/internal-environment-lifecycle";
import {
  threadScope,
  type ProvisioningTranscriptEntry,
  type SystemThreadProvisioningStatus,
  type ThreadStatus,
} from "@cloudroom/domain";
import {
  emptyCommandResultSideEffects,
  type CommandResultPostCommitAction,
  type CommandResultReportForType,
  type CommandResultSideEffectsDeps,
  type CommandResultSideEffectsResult,
  type HostDaemonCommandExecutionRecord,
  type HostDaemonCommandForType,
} from "../../internal/command-result-side-effects.js";
import type { AppDeps } from "../../types.js";
import { queueChildThreadTurnNotificationBestEffort } from "../threads/child-thread-notifications.js";
import { applyLoggedThreadLifecycleEventInTransaction } from "../threads/lifecycle-outcome.js";
import {
  appendSystemErrorEventInTransaction,
  appendThreadProvisioningEventInTransaction,
  buildCwdBranchEntries,
} from "../threads/thread-events.js";
import {
  finalizeStoppedThreadInTransaction,
  requestThreadStopForCurrentState,
} from "../threads/thread-lifecycle.js";
import { isParentNotifiableChildThread } from "../threads/thread-parent.js";
import { ensureWorkspaceReadyEventInTransaction } from "../threads/thread-provisioning-environment.js";
import { advanceThreadProvisioning } from "../threads/thread-provisioning.js";
import {
  clearThreadProvisionSchedule,
  getThreadProvisionContext,
} from "../threads/thread-startup-store.js";
import { staleWorkspaceMessage } from "./engine-state.js";
import { applyLoggedEnvironmentLifecycleEventInTransaction } from "./lifecycle-outcome.js";

type AttachCommand = HostDaemonCommandForType<"environment.attach">;
type AttachReport = CommandResultReportForType<"environment.attach">;
type CancelCommand = HostDaemonCommandForType<"environment.attach.cancel">;
type CancelReport = CommandResultReportForType<"environment.attach.cancel">;

export type SettlementTxDeps = Pick<
  AppDeps,
  "config" | "logger" | "pendingInteractions"
> & { db: DbTransaction; hub: DbNotifier };

export type BoundThreadRef = Pick<
  typeof threads.$inferSelect,
  "environmentId" | "id" | "status"
>;

export function listLiveThreadsForEnvironment(
  conn: DbQueryConnection,
  envId: string,
): BoundThreadRef[] {
  const filter = and(
    eq(threads.environmentId, envId),
    isNull(threads.deletedAt),
  );
  return conn
    .select({
      environmentId: threads.environmentId,
      id: threads.id,
      status: threads.status,
    })
    .from(threads)
    .where(filter)
    .all();
}

export function listStoppingThreadsForEnvironment(
  conn: DbQueryConnection,
  envId: string,
): Array<{ id: string; status: ThreadStatus }> {
  const filter = and(
    eq(threads.environmentId, envId),
    eq(threads.status, "stopping"),
    isNull(threads.archivedAt),
    isNull(threads.deletedAt),
  );
  return conn
    .select({ id: threads.id, status: threads.status })
    .from(threads)
    .where(filter)
    .all();
}

function isCancelledTranscript(
  conn: DbQueryConnection,
  ref: BoundThreadRef,
  provisioningId: string,
): boolean {
  if (ref.status === "stopping") {
    return true;
  }
  const matchProvisionOrLatest = or(
    sql`json_extract(${events.data}, '$.provisioningId') = ${provisioningId}`,
    sql`${events.sequence} = (select max(last.sequence) from events last where last.thread_id = ${ref.id} and last.environment_id = ${ref.environmentId} and last.type = 'system/thread-provisioning')`,
  );
  const query = and(
    eq(events.threadId, ref.id),
    eq(events.type, "system/thread-provisioning"),
    sql`json_extract(${events.data}, '$.status') = 'cancelled'`,
    matchProvisionOrLatest,
  );
  return (
    conn.select({ id: events.id }).from(events).where(query).limit(1).get() !==
    undefined
  );
}

function verifyAttachPathMatch(
  cmd: AttachCommand,
  raw: AttachReport,
): AttachReport {
  // An older daemon answers a reused environment ID with its cached runtime's old, maybe deleted, folder: never
  // record that folder (#2216).
  if (!raw.ok || raw.result.path === cmd.path) {
    return raw;
  }
  return {
    ok: false,
    type: raw.type,
    executionId: raw.executionId,
    completedAt: raw.completedAt,
    errorCode: "workspace_type_mismatch",
    errorMessage: staleWorkspaceMessage(raw.result.path),
  };
}

class ProvisionSettlementTx {
  constructor(private readonly tx: SettlementTxDeps) {}

  private applyEnvEvent(
    envId: string,
    type: "provision.cancelled" | "provision.failed" | "provision.succeeded",
  ): boolean {
    const outcome = applyLoggedEnvironmentLifecycleEventInTransaction(this.tx, {
      environmentId: envId,
      event: { type },
    });
    if (outcome.applied) {
      this.tx.hub.notifyEnvironment(envId, outcome.changes);
    }
    return outcome.applied;
  }

  private pushTranscript(
    threadId: string,
    envId: string,
    provisioningId: string,
    status: SystemThreadProvisioningStatus,
    entries: ProvisioningTranscriptEntry[],
  ): void {
    appendThreadProvisioningEventInTransaction(this.tx.db, {
      entries,
      environmentId: envId,
      provisioningId,
      status,
      threadId,
    });
    this.tx.hub.notifyThread(threadId, ["events-appended"], {
      eventTypes: ["system/thread-provisioning"],
    });
  }

  private transitionThreadToFailed(
    threadId: string,
    envId: string,
    reason: string,
    postCommit?: CommandResultPostCommitAction[],
  ): void {
    clearThreadProvisionSchedule(threadId);
    appendSystemErrorEventInTransaction(this.tx, {
      code: "thread_provisioning_failed",
      detail: reason,
      environmentId: envId,
      message: "Provisioning thread failed",
      scope: threadScope(),
      threadId,
    });
    const res = applyLoggedThreadLifecycleEventInTransaction(this.tx, {
      event: { type: "run.failed" },
      threadId,
    });
    if (!res.applied) {
      return;
    }
    this.tx.hub.notifyThread(threadId, ["status-changed"]);

    // A child whose workspace setup failed never ends a turn, so tell its
    // parent here, as failThreadProvisioning does (#565, #2217).
    const child = getThread(this.tx.db, threadId);
    if (!child || !isParentNotifiableChildThread(child)) {
      return;
    }
    postCommit?.push({
      run: (deps) =>
        queueChildThreadTurnNotificationBestEffort(deps, {
          childThread: child,
          failureReason: `Workspace setup failed: ${reason}`,
          parentThreadId: child.parentThreadId,
          turnStatus: "failed",
        }),
    });
  }

  recordFailure(input: {
    envId: string;
    entry: ProvisioningTranscriptEntry;
    reason: string;
    /** Collects each failed child's parent notice, sent after commit (#2217). */
    postCommit?: CommandResultPostCommitAction[];
    provisioningId: string;
  }): boolean {
    const env = getEnvironment(this.tx.db, input.envId);
    if (!env) {
      return false;
    }

    const live = listLiveThreadsForEnvironment(this.tx.db, env.id);
    const active = live.filter(
      (t) => !isCancelledTranscript(this.tx.db, t, input.provisioningId),
    );
    if (live.length > 0 && active.length === 0) {
      if (env.status === "destroyed") {
        return false;
      }
      this.applyEnvEvent(env.id, "provision.cancelled");
      return true;
    }

    this.applyEnvEvent(env.id, "provision.failed");
    for (const item of active) {
      const ctx = getThreadProvisionContext(this.tx.db, item.id);
      const provId =
        ctx?.state.environmentId === item.environmentId
          ? ctx.state.provisioningId
          : input.provisioningId;
      this.pushTranscript(item.id, env.id, provId, "failed", [input.entry]);
      this.transitionThreadToFailed(
        item.id,
        env.id,
        input.reason,
        input.postCommit,
      );
    }
    return true;
  }

  private settleBoundThread(
    item: typeof threads.$inferSelect,
    envId: string,
    initiator: NonNullable<AttachCommand["initiator"]>,
    cwdEntries: ProvisioningTranscriptEntry[],
    postCommit: CommandResultPostCommitAction[],
  ): void {
    if (item.deletedAt !== null) {
      finalizeStoppedThreadInTransaction(this.tx, { threadId: item.id });
      return;
    }
    if (
      item.archivedAt !== null ||
      isCancelledTranscript(this.tx.db, item, initiator.provisioningId)
    ) {
      return;
    }

    const entries = item.id === initiator.threadId ? [] : cwdEntries;
    const startup = getThreadProvisionContext(this.tx.db, item.id);
    if (startup?.state.environmentId !== item.environmentId) {
      const nextStatus: SystemThreadProvisioningStatus =
        item.status === "starting" ? "active" : "completed";
      this.pushTranscript(
        item.id,
        envId,
        initiator.provisioningId,
        nextStatus,
        entries,
      );
      return;
    }

    ensureWorkspaceReadyEventInTransaction(this.tx, {
      entries,
      environmentId: envId,
      threadId: item.id,
    });
    postCommit.push({
      run: (deps) => advanceThreadProvisioning(deps, { threadId: item.id }),
    });
  }

  settleAttach(
    cmd: AttachCommand,
    exec: HostDaemonCommandExecutionRecord,
    raw: AttachReport,
  ): CommandResultSideEffectsResult {
    const report = verifyAttachPathMatch(cmd, raw);
    if (!report.ok) {
      if (!cmd.initiator) {
        this.applyEnvEvent(cmd.environmentId, "provision.failed");
        return emptyCommandResultSideEffects();
      }
      const postCommit: CommandResultPostCommitAction[] = [];
      this.recordFailure({
        envId: cmd.environmentId,
        entry: {
          key: "workspace-failed",
          metadata: { durationMs: Date.now() - exec.createdAt },
          startedAt: exec.createdAt,
          status: "failed",
          text: "Workspace setup failed",
          type: "step",
        },
        postCommit,
        provisioningId: cmd.initiator.provisioningId,
        reason: report.errorMessage,
      });
      return { postCommitActions: postCommit };
    }

    const mergeBase =
      getEnvironment(this.tx.db, cmd.environmentId)?.mergeBaseBranch ?? null;
    const bound = this.tx.db
      .select()
      .from(threads)
      .where(eq(threads.environmentId, cmd.environmentId))
      .all();

    recordProvisionedEnvironmentWorkspace(
      this.tx.db,
      this.tx.hub,
      cmd.environmentId,
      {
        branchName: report.result.branchName,
        defaultBranch: report.result.defaultBranch,
        isGitRepo: report.result.isGitRepo,
        isWorktree: report.result.isWorktree,
        path: report.result.path,
        ...(mergeBase === null
          ? {}
          : { baseBranch: null, mergeBaseBranch: mergeBase }),
      },
    );

    this.applyEnvEvent(cmd.environmentId, "provision.succeeded");
    this.tx.hub.notifyEnvironment(cmd.environmentId, ["work-status-changed"]);

    if (!cmd.initiator) {
      return emptyCommandResultSideEffects();
    }

    const postCommit: CommandResultPostCommitAction[] = [];
    const cwdEntries = buildCwdBranchEntries({
      branchName: report.result.branchName,
      headSha: null,
      path: report.result.path,
    });
    for (const item of bound) {
      this.settleBoundThread(
        item,
        cmd.environmentId,
        cmd.initiator,
        cwdEntries,
        postCommit,
      );
    }
    return { postCommitActions: postCommit };
  }

  settleAttachCancel(
    cmd: CancelCommand,
    exec: HostDaemonCommandExecutionRecord,
    report: CancelReport,
  ): CommandResultSideEffectsResult {
    const stopping = listStoppingThreadsForEnvironment(
      this.tx.db,
      cmd.environmentId,
    );

    if (report.ok) {
      this.applyEnvEvent(cmd.environmentId, "provision.cancelled");
      for (const row of stopping) {
        finalizeStoppedThreadInTransaction(this.tx, { threadId: row.id });
      }
      return emptyCommandResultSideEffects();
    }

    const env = getEnvironment(this.tx.db, cmd.environmentId);
    this.tx.logger.warn(
      {
        activeProvisionState:
          env?.status === "provisioning" ? "provisioning" : null,
        environmentId: cmd.environmentId,
        errorCode: report.errorCode,
        errorMessage: report.errorMessage,
        executionId: exec.id,
        stoppedThreadCount: stopping.length,
        stoppedThreadIds: stopping.map((row) => row.id),
      },
      "Environment provision cancel command failed",
    );

    if (!env || stopping.length === 0) {
      return emptyCommandResultSideEffects();
    }

    return {
      postCommitActions: [
        {
          run: (deps) => {
            for (const row of stopping) {
              requestThreadStopForCurrentState(
                deps,
                {
                  environmentId: cmd.environmentId,
                  id: row.id,
                  status: row.status,
                },
                { hostId: env.hostId, id: env.id },
              );
            }
          },
        },
      ],
    };
  }
}

export function settleEnvironmentProvisionCommandResult(args: {
  command: AttachCommand;
  deps: SettlementTxDeps;
  execution: HostDaemonCommandExecutionRecord;
  report: AttachReport;
}): CommandResultSideEffectsResult {
  return new ProvisionSettlementTx(args.deps).settleAttach(
    args.command,
    args.execution,
    args.report,
  );
}

export function settleEnvironmentProvisionCancelCommandResult(args: {
  command: CancelCommand;
  deps: SettlementTxDeps;
  execution: HostDaemonCommandExecutionRecord;
  report: CancelReport;
}): CommandResultSideEffectsResult {
  return new ProvisionSettlementTx(args.deps).settleAttachCancel(
    args.command,
    args.execution,
    args.report,
  );
}

type HostInterruptDeps = Pick<
  CommandResultSideEffectsDeps,
  "config" | "db" | "hub" | "logger" | "pendingInteractions"
>;

export function interruptSingleProvisioningEnvironment(
  deps: HostInterruptDeps,
  envId: string,
  reason: string,
): void {
  const row = getEnvironment(deps.db, envId);
  if (row?.status !== "provisioning") {
    return;
  }
  const ts = Date.now();
  deps.db.transaction(
    (tx) => {
      new ProvisionSettlementTx({ ...deps, db: tx }).recordFailure({
        envId: row.id,
        entry: {
          key: "workspace-failed",
          metadata: { durationMs: 0 },
          startedAt: ts,
          status: "failed",
          text: "Workspace setup interrupted",
          type: "step",
        },
        provisioningId: `env-${row.id}-interrupted`,
        reason,
      });
    },
    { behavior: "immediate" },
  );
}

export function interruptEnvironmentProvisioningForHost(
  deps: HostInterruptDeps,
  args: { hostId: string; reason: string },
): void {
  const condition = and(
    eq(environments.hostId, args.hostId),
    eq(environments.status, "provisioning"),
  );
  const active = deps.db
    .select({ id: environments.id })
    .from(environments)
    .where(condition)
    .all();

  for (const row of active) {
    interruptSingleProvisioningEnvironment(deps, row.id, args.reason);
  }
}
