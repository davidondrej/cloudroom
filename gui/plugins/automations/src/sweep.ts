import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import {
  claimAutomationScheduledRun,
  closeAutomationRun,
  deleteFinishedOnceAutomation,
  listDueAutomations,
  listFinishedOnceAutomations,
  retryPausedAutomations,
  parseAutomationExecution,
  parseAutomationTrigger,
  setAutomationEnabled,
  lastRunFinishedAt,
  listAutomationRuns,
  recoverableRun,
  recoverFailedRun,
  type AutomationRow,
  type AutomationRunRow,
  type Db,
} from "./data.js";
import { publishAutomationChange } from "./realtime.js";
import { deleteAutomationScriptDir } from "./script-files.js";
import { savedReports } from "./review.js";
import { computeNextScheduledTime } from "./schedule-helpers.js";
import {
  errorMessage,
  executeAgentRun,
  executeScriptRun,
  isProjectGoneError,
  type AgentRunApi,
} from "./run.js";

const DUE_AUTOMATION_BATCH_SIZE = 100;
// As long as Review shows a run.
const FINISHED_ONCE_KEEP_MS = 7 * 86_400_000;
export const SWEEP_INTERVAL_MS = 10_000;
export const OVERDUE_MS = 2 * 60_000;
export const OVERDUE_SPACING_MS = 60_000;
// Wall and monotonic time of the last overdue start: a minute on either clock frees the next one, so a wall clock that
// steps back can't hold missed loops (#1588), and a monotonic clock paused by a Linux suspend can't either.
const lastOverdueStart = new WeakMap<Db, { wall: number; mono: number }>();
export const RECOVERY_WAIT_MS = 6 * 60 * 60_000;
const busyThreadSchema = z
  .object({ status: z.enum(["starting", "active"]), archivedAt: z.null(), deletedAt: z.null() })
  .passthrough();
// A steer to an ACP agent cancels its turn, which killed the command a wake was set to check (#2877), except fx's
// (native steering) and Agent Zero's (waits for the turn: steerWaits). A loop aimed at one waits for the thread to
// go idle, then starts its own turn.
const steerCancelsThreadSchema = busyThreadSchema.extend({ providerId: z.string().regex(/^acp-(?!(fx|agent-zero)$)/) });
const idleThreadSchema = z
  .object({ status: z.literal("idle"), deletedAt: z.null() })
  .passthrough();
const liveThreadSchema = z
  .object({ archivedAt: z.null(), deletedAt: z.null(), dispatchingMessageCount: z.number().optional() })
  .passthrough();
const queuedRowsSchema = z.array(
  z
    .object({
      threadId: z.string(),
      failureReason: z.string().nullish(),
      payload: z.object({ kind: z.string(), reason: z.string().nullish() }).passthrough(),
    })
    .passthrough(),
);

const hostListSchema = z.array(
  z.object({ status: z.enum(["connected", "disconnected"]) }).passthrough(),
);
const projectListSchema = z.array(
  z
    .object({
      id: z.string(),
      name: z.string().optional(),
      deletedAt: z.number().nullish(),
    })
    .passthrough(),
);
type ProjectListApi = {
  sdk: {
    projects: {
      list(input: {
        includePersonal?: boolean;
        hidden?: boolean;
      }): Promise<unknown>;
    };
  };
};
type SweepApi = AgentRunApi &
  ProjectListApi & {
    sdk: {
      hosts: { list(): Promise<unknown> };
      projects: { get(input: { projectId: string }): Promise<unknown> };
      threads: {
        queue?: {
          list(args: Parameters<RoomPluginApi["sdk"]["threads"]["queue"]["list"]>[0]): Promise<unknown>;
        };
      };
    };
  };

export async function listLiveProjects(room: ProjectListApi) {
  const [visible, hidden] = await Promise.all([
    room.sdk.projects.list({ includePersonal: true }),
    room.sdk.projects.list({ hidden: true }),
  ]);
  return [
    ...projectListSchema.parse(visible),
    ...projectListSchema.parse(hidden),
  ].filter((project) => !project.deletedAt);
}

function buildScheduleFailureHandler(
  db: Db,
  args: {
    run: AutomationRunRow;
  },
): (error: unknown) => void {
  return (error) => {
    closeAutomationRun(db, {
      runId: args.run.id,
      status: "failed",
      error: errorMessage(error),
      now: Date.now(),
    });
  };
}

/** A run closes on its thread's first idle or failure, but the thread can work on: provider-retry (#887), a child
 *  reporting back, or a person continuing it. Until it settles, for 6 hours at most, the loop's next run waits instead
 *  of starting a second thread beside it (#1279). A failed thread that is idle again ran and finished since, maybe
 *  archiving itself: its run is recovered, not retried, unless its saved report says it failed; an unreadable report
 *  counts as none, as in Review (#1443). The website is read only for a run the local checks would recover. Any other
 *  doubt runs, as before. */
async function lastThreadHolds(
  room: SweepApi,
  db: Db,
  automation: AutomationRow,
  now: number,
  oneAgent: boolean,
): Promise<boolean> {
  const [last] = listAutomationRuns(db, {
    automationId: automation.id,
    limit: 1,
  });
  if (!last?.threadId || now - (last.finishedAt ?? 0) > RECOVERY_WAIT_MS)
    return oneAgent && (await failedStreakWorksOn(room, db, automation, now));
  const thread = await room.sdk.threads.get({ threadId: last.threadId }).catch(() => null);
  if (
    last.status === "failed" &&
    idleThreadSchema.safeParse(thread).success &&
    recoverableRun(db, last.id) !== null &&
    (await savedReports(room, [last.id], [])).runs.get(last.id)?.status !==
      "failed" &&
    recoverFailedRun(db, last.id, now)
  ) {
    publishAutomationChange(room, automation.projectId, [
      "automations-changed",
      "automation-runs-changed",
    ]);
    return true;
  }
  return (
    busyThreadSchema.safeParse(thread).success ||
    (oneAgent && (await failedStreakWorksOn(room, db, automation, now)))
  );
}

/** A failed run's thread can run the slot's work again on its own: a retry internet-watch or provider-retry queued, or
 *  one a drain is sending right now. Then the loop's retry waits instead of starting a second thread (#2454). Every
 *  failed run of the current failure streak counts, not only the last. A queued row whose send failed, or an archived
 *  or deleted thread, never sends, so it holds nothing; an unreadable thread or queue holds nothing, as before. Loops
 *  that take turns between agents, and provider-retry's limit retries, are left out: the loop's next run cancels those
 *  retries and hands off to another agent (fallback.ts), as before. */
async function failedStreakWorksOn(
  room: SweepApi,
  db: Db,
  automation: AutomationRow,
  now: number,
): Promise<boolean> {
  const runs = listAutomationRuns(db, {
    automationId: automation.id,
    limit: Math.max(automation.consecutiveFailures, 1),
  }).filter(
    (run) => run.status === "failed" && run.threadId && now - (run.finishedAt ?? 0) <= RECOVERY_WAIT_MS,
  );
  if (runs.length === 0) return false;
  const rows = queuedRowsSchema.safeParse(await room.sdk.threads.queue?.list({}).catch(() => null));
  const retrying = new Set(
    (rows.data ?? []).flatMap((row) =>
      row.payload.kind === "retry" && !row.failureReason && row.payload.reason !== "Rate limited" ? [row.threadId] : [],
    ),
  );
  for (const run of runs) {
    const thread = await room.sdk.threads.get({ threadId: run.threadId! }).catch(() => null);
    const live = liveThreadSchema.safeParse(thread);
    if (
      live.success &&
      (busyThreadSchema.safeParse(thread).success ||
        (live.data.dispatchingMessageCount ?? 0) > 0 ||
        retrying.has(run.threadId!))
    )
      return true;
  }
  return false;
}

async function processDueAutomation(
  room: SweepApi,
  db: Db,
  args: {
    pluginDataDir: string;
    automation: AutomationRow;
    now: number;
    agentHostsAvailable: boolean;
    serverUrl: string;
  },
): Promise<boolean> {
  if (args.automation.nextRunAt === null) return false;
  const expectedNextRunAt = args.automation.nextRunAt;
  let newNextRunAt: number | null;
  let execution;
  try {
    const trigger = parseAutomationTrigger(args.automation.triggerConfig);
    execution = parseAutomationExecution(args.automation.execution);
    newNextRunAt =
      trigger.triggerType !== "schedule"
        ? null
        : computeNextScheduledTime({
            cron: trigger.cron,
            now: args.now,
            timezone: trigger.timezone,
          });
  } catch (error) {
    room.log.error(
      `Skipping due automation ${args.automation.id} with invalid stored configuration: ${errorMessage(error)}`,
    );
    return false;
  }

  if (execution.mode === "agent" && !args.agentHostsAvailable) {
    return false;
  }
  if (
    execution.mode === "agent" &&
    args.automation.targetThreadId === null &&
    (await lastThreadHolds(room, db, args.automation, args.now, (execution.agents?.length ?? 0) <= 1))
  )
    return false;

  if (
    execution.mode === "agent" &&
    args.automation.targetThreadId !== null &&
    steerCancelsThreadSchema.safeParse(
      await room.sdk.threads.get({ threadId: args.automation.targetThreadId }).catch(() => null),
    ).success
  )
    return false;

  const claim = claimAutomationScheduledRun(db, {
    automationId: args.automation.id,
    expectedNextRunAt,
    newNextRunAt,
    now: args.now,
  });
  if (!claim.advanced) return false;
  publishAutomationChange(room, args.automation.projectId, [
    "automations-changed",
    "automation-runs-changed",
  ]);
  const onFailure = buildScheduleFailureHandler(db, {
    run: claim.run,
  });
  if (execution.mode === "agent") {
    await executeAgentRun(room, db, {
      automation: args.automation,
      run: claim.run,
      execution,
      onFailure,
    });
  } else {
    void executeScriptRun(room, db, {
      pluginDataDir: args.pluginDataDir,
      automation: args.automation,
      run: claim.run,
      execution,
      onFailure,
      serverUrl: args.serverUrl,
    }).catch((error: unknown) => {
      room.log.error(
        `Detached script automation ${args.automation.id} failed unexpectedly: ${errorMessage(error)}`,
      );
    });
  }
  return true;
}

async function hasConnectedHost(
  room: Pick<RoomPluginApi, "log"> & {
    sdk: { hosts: { list(): Promise<unknown> } };
  },
): Promise<boolean> {
  try {
    return hostListSchema
      .parse(await room.sdk.hosts.list())
      .some((host) => host.status === "connected");
  } catch (error) {
    room.log.warn(
      `Failed to list hosts for automation sweep: ${errorMessage(error)}`,
    );
    return false;
  }
}

// Empty when the list fails, so a failed lookup never pauses anything.
async function liveProjectIds(room: SweepApi): Promise<Set<string>> {
  try {
    return new Set((await listLiveProjects(room)).map((project) => project.id));
  } catch (error) {
    room.log.warn(
      `Failed to list projects for automation sweep: ${errorMessage(error)}`,
    );
    return new Set();
  }
}

export async function sweepDueAutomations(
  room: SweepApi,
  db: Db,
  args: {
    pluginDataDir: string;
    serverUrl: string;
    now?: number;
  },
): Promise<void> {
  const now = args.now ?? Date.now();
  const startedAt = Date.now();
  for (const projectId of retryPausedAutomations(db, now))
    publishAutomationChange(room, projectId, "automations-changed");
  // A timer or reminder that did its job leaves the list a week later.
  const before = now - FINISHED_ONCE_KEEP_MS;
  for (const finished of listFinishedOnceAutomations(db, before)) {
    if (!deleteFinishedOnceAutomation(db, { ...finished, before })) continue;
    await deleteAutomationScriptDir({
      dataDir: args.pluginDataDir,
      automationId: finished.automationId,
    }).catch(() => undefined);
    publishAutomationChange(room, finished.projectId, "automations-changed");
  }
  const due = listDueAutomations(db, {
    now,
    limit: DUE_AUTOMATION_BATCH_SIZE,
    overdueBefore: now - OVERDUE_MS,
  });
  if (due.length === 0) return;
  const projectIds = await liveProjectIds(room);
  const agentHostsAvailable = await hasConnectedHost(room);
  const last = lastOverdueStart.get(db);
  let overdueStarted =
    last !== undefined &&
    now - last.wall < OVERDUE_SPACING_MS &&
    performance.now() - last.mono < OVERDUE_SPACING_MS;
  // One lookup per missing project per sweep, shared by its due loops.
  const lookups = new Map<string, Promise<boolean>>();
  const projectGone = (projectId: string) => {
    let gone = lookups.get(projectId);
    if (!gone) {
      gone = room.sdk.projects
        .get({ projectId })
        .then(() => false, isProjectGoneError);
      lookups.set(projectId, gone);
    }
    return gone;
  };
  for (const automation of due) {
    const nextRunAt = automation.nextRunAt ?? now;
    const overdue =
      now - nextRunAt > OVERDUE_MS &&
      now - Math.max(nextRunAt, lastRunFinishedAt(db, automation.id)) >
        OVERDUE_MS;
    if (overdue && overdueStarted) continue;
    // A deleted project's automations would run unseen, so pause them. A list can miss a live project, so only a
    // direct lookup that says it's gone pauses; any other answer runs it, as a failed list does (#3279).
    if (
      projectIds.size > 0 &&
      !projectIds.has(automation.projectId) &&
      (await projectGone(automation.projectId))
    ) {
      setAutomationEnabled(db, {
        projectId: automation.projectId,
        automationId: automation.id,
        enabled: false,
        nextRunAt: null,
        lastError: "Paused because its project was deleted",
      });
      room.log.warn(
        `Paused automation ${automation.id}: project ${automation.projectId} was deleted`,
      );
      continue;
    }
    try {
      const started = await processDueAutomation(room, db, {
        pluginDataDir: args.pluginDataDir,
        automation,
        now,
        agentHostsAvailable,
        serverUrl: args.serverUrl,
      });
      if (overdue && started) {
        overdueStarted = true;
        lastOverdueStart.set(db, {
          wall: now + Date.now() - startedAt,
          mono: performance.now(),
        });
      }
    } catch (error) {
      room.log.error(
        `Failed to process due automation ${automation.id}: ${errorMessage(error)}`,
      );
    }
  }
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const settle = () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", settle);
      resolve();
    };
    const timeout = setTimeout(settle, ms);
    signal.addEventListener("abort", settle, { once: true });
  });
}
