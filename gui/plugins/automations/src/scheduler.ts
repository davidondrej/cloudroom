import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import {
  claimAutomationScheduledRun,
  claimAutomationScriptTick,
  closeAutomationRun,
  deleteFinishedOnceAutomation,
  getNextWakeAt,
  listAutomationRuns,
  listDueAutomations,
  listFinishedOnceAutomations,
  parseAutomationExecution,
  parseAutomationTrigger,
  PROJECT_DELETED_ERROR,
  pruneAutomationRuns,
  recoverableRun,
  recoverFailedRun,
  retryPausedAutomations,
  setAutomationEnabled,
  type AutomationRow,
  type AutomationRunRow,
  type Db,
} from "./data.js";
import { publishAutomationChange } from "./realtime.js";
import { savedReports } from "./review.js";
import type { AutomationFailureKind } from "./rpc-types.js";
import {
  errorMessage,
  executeAgentRun,
  executeScriptRun,
  isProjectGoneError,
  threadTurns,
  type AgentRunApi,
} from "./run.js";
import { computeNextRecurringTime } from "./schedule-helpers.js";
import type { ScriptRunScope } from "./script-runner.js";

const DUE_AUTOMATION_BATCH_SIZE = 100;
// As long as Review shows a run.
const FINISHED_ONCE_KEEP_MS = 7 * 86_400_000;
export const SCHEDULER_MAX_SLEEP_MS = 60_000;
export const HELD_RECHECK_MS = 15_000;
export const HOUSEKEEPING_INTERVAL_MS = 24 * 60 * 60_000;
export const OVERDUE_MS = 2 * 60_000;
export const OVERDUE_SPACING_MS = 60_000;
// Wall and monotonic time of the last overdue start: a minute on either clock frees the next one, so a wall clock that
// steps back can't hold missed loops (#1588), and a monotonic clock paused by a Linux suspend can't either.
const lastOverdueStart = new WeakMap<Db, { wall: number; mono: number }>();
/** Why each due loop the last sweep left waiting hasn't started (#4321), for `loop list`, `loop show` and the app. In
 *  memory only: every sweep replaces it, and it shows only while the loop still waits for that run time. */
type Waiting = { projectId: string; nextRunAt: number; reason: string };
const waitingByDb = new WeakMap<Db, Map<string, Waiting>>();
const MISSED_WAIT =
  "missed its time; missed loops start one a minute, P1 first";
export const RECOVERY_WAIT_MS = 6 * 60 * 60_000;

const busyThreadSchema = z
  .object({
    status: z.enum(["starting", "active"]),
    archivedAt: z.null(),
    deletedAt: z.null(),
  })
  .passthrough();
// A steer to an ACP agent cancels its turn, which killed the command a wake was set to check (#2877), except fx's
// (native steering) and Agent Zero's (waits for the turn: steerWaits). A loop aimed at one waits for the thread to
// go idle, then starts its own turn.
const steerCancelsThreadSchema = busyThreadSchema.extend({
  providerId: z.string().regex(/^acp-(?!(fx|agent-zero)$)/),
});
const idleThreadSchema = z
  .object({ status: z.literal("idle"), deletedAt: z.null() })
  .passthrough();
const liveThreadSchema = z
  .object({
    archivedAt: z.null(),
    deletedAt: z.null(),
    dispatchingMessageCount: z.number().optional(),
  })
  .passthrough();
const queuedRowsSchema = z.array(
  z
    .object({
      id: z.string(),
      threadId: z.string(),
      failureReason: z.string().nullish(),
      pausedByStop: z.boolean().optional(),
      payload: z
        .object({
          kind: z.string(),
          reason: z.string().nullish(),
          retryOfTurnRequestId: z.string().nullish(),
        })
        .passthrough(),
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

export type SchedulerApi = AgentRunApi &
  ProjectListApi & {
    sdk: {
      hosts: { list(): Promise<unknown> };
      projects: { get(input: { projectId: string }): Promise<unknown> };
      threads: {
        queue?: {
          list(
            args: Parameters<RoomPluginApi["sdk"]["threads"]["queue"]["list"]>[0],
          ): Promise<unknown>;
        };
      };
    };
  };

export interface SweepOutcome {
  started: number;
  hasHeldWork: boolean;
  overdueWaitMs: number | null;
  hasMoreBatch: boolean;
}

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
  args: { run: AutomationRunRow },
): (error: unknown, failureKind?: AutomationFailureKind | null) => void {
  return (error, failureKind) => {
    closeAutomationRun(db, {
      runId: args.run.id,
      status: "failed",
      error: errorMessage(error),
      failureKind: failureKind ?? null,
      now: Date.now(),
    });
  };
}

/** A run closes on its thread's first idle or failure, but the thread can work on: provider-retry (#887), a child
 *  reporting back, or a person continuing it. Until it settles, for 6 hours at most, the loop's next run waits instead
 *  of starting a second thread beside it (#1279). A failed thread that is idle again ran and finished since: its run
 *  is recovered, not retried, unless its saved report says it failed (#1443). */
async function lastThreadHolds(
  room: SchedulerApi,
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
  const thread = await room.sdk.threads
    .get({ threadId: last.threadId })
    .catch(() => null);
  if (
    last.status === "failed" &&
    idleThreadSchema.safeParse(thread).success &&
    (await recovered(room, db, automation, last, now))
  )
    return true;
  return (
    busyThreadSchema.safeParse(thread).success ||
    (oneAgent && (await failedStreakWorksOn(room, db, automation, now)))
  );
}

/** Recovers a failed run whose thread did its work (#1443), unless its report says it failed: a report its run took
 *  here (#4299), so a failed website read can't undo it, or one saved on the website. */
async function recovered(
  room: SchedulerApi,
  db: Db,
  automation: AutomationRow,
  run: AutomationRunRow,
  now: number,
): Promise<boolean> {
  if (
    run.failureKind === "reported" ||
    run.failureKind === "refused" ||
    recoverableRun(db, run.id) === null ||
    (await savedReports(room, [run.id], [])).runs.get(run.id)?.status ===
      "failed" ||
    !recoverFailedRun(db, run.id, now, { onlyRetry: true })
  )
    return false;
  publishAutomationChange(room, automation.projectId, [
    "automations-changed",
    "automation-runs-changed",
  ]);
  return true;
}

/** A same-thread loop's failed run (#3488): while its thread still works on the run's own message (a turn that took it
 *  runs, or its retry or queued row waits), the loop's retry waits, for 6 hours at most. Once a turn that took it
 *  completed, the run is recovered as above. A person's own turns in that thread never count. */
async function targetThreadHolds(
  room: SchedulerApi,
  db: Db,
  automation: AutomationRow,
  threadId: string,
  thread: unknown,
  now: number,
): Promise<boolean> {
  // Healthy loops skip the run history read.
  if (automation.lastRunStatus !== "failed") return false;
  const [last] = listAutomationRuns(db, {
    automationId: automation.id,
    limit: 1,
  });
  const sentId = last?.sentId;
  const live = liveThreadSchema.safeParse(thread);
  if (
    last?.status !== "failed" ||
    !sentId ||
    last.threadId !== threadId ||
    now - (last.finishedAt ?? 0) > RECOVERY_WAIT_MS ||
    !live.success
  )
    return false;
  const { turns, sent } = await threadTurns(room, threadId);
  const mine = turns.filter((turn) => turn.ids.includes(sentId));
  if (
    mine.some((turn) => turn.ended === "completed") &&
    (await recovered(room, db, automation, last, now))
  )
    return true;
  // Its newest turn took the message, and the thread still runs it or sends its retry.
  if (
    mine[0] !== undefined &&
    mine[0] === turns[0] &&
    (busyThreadSchema.safeParse(thread).success ||
      (live.data.dispatchingMessageCount ?? 0) > 0)
  )
    return true;
  const rows = queuedRowsSchema.safeParse(
    await room.sdk.threads.queue?.list({ threadId }).catch(() => null),
  );
  // A limit's retry too: it holds the run's own work, which the thread's next agent would redo. A row Stop paused waits
  // for the user.
  return (rows.data ?? []).some(
    (row) =>
      row.threadId === threadId &&
      !row.failureReason &&
      !row.pausedByStop &&
      (row.payload.kind === "retry"
        ? sent(row.payload.retryOfTurnRequestId ?? "").includes(sentId)
        : sentId.startsWith(`${row.id}#`)),
  );
}

/** A failed run's thread can still be retrying via internet-watch or provider-retry (#2454), even under a newer skipped
 *  run, such as one skipped for sign-in, which keeps the streak (#4167). */
async function failedStreakWorksOn(
  room: SchedulerApi,
  db: Db,
  automation: AutomationRow,
  now: number,
): Promise<boolean> {
  const runs = listAutomationRuns(db, {
    automationId: automation.id,
    limit: Math.max(automation.consecutiveFailures, 1),
    unskipped: true,
  }).filter(
    (run) =>
      run.status === "failed" &&
      run.threadId &&
      now - (run.finishedAt ?? 0) <= RECOVERY_WAIT_MS,
  );
  if (runs.length === 0) return false;
  const rows = queuedRowsSchema.safeParse(
    await room.sdk.threads.queue?.list({}).catch(() => null),
  );
  const retrying = new Set(
    (rows.data ?? []).flatMap((row) =>
      row.payload.kind === "retry" &&
      !row.failureReason &&
      row.payload.reason !== "Rate limited"
        ? [row.threadId]
        : [],
    ),
  );
  for (const run of runs) {
    const thread = await room.sdk.threads
      .get({ threadId: run.threadId! })
      .catch(() => null);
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

type DispatchResult = "started" | "skipped" | { held: string };

async function processDueAutomation(
  room: SchedulerApi,
  db: Db,
  args: {
    pluginDataDir: string;
    automation: AutomationRow;
    now: number;
    agentHostsAvailable: boolean;
    serverUrl: string;
    scriptRuns?: ScriptRunScope;
    onScriptFinished?: () => void;
  },
): Promise<DispatchResult> {
  if (args.automation.nextRunAt === null) return "skipped";
  const expectedNextRunAt = args.automation.nextRunAt;
  let newNextRunAt: number | null;
  let execution;
  try {
    const trigger = parseAutomationTrigger(args.automation.triggerConfig);
    execution = parseAutomationExecution(args.automation.execution);
    newNextRunAt = computeNextRecurringTime(trigger, args.now);
  } catch (error) {
    room.log.error(
      `Skipping due automation ${args.automation.id} with invalid stored configuration: ${errorMessage(error)}`,
    );
    return "skipped";
  }

  if (execution.mode === "script" && newNextRunAt !== null) {
    const tick = claimAutomationScriptTick(db, {
      automationId: args.automation.id,
      expectedNextRunAt,
      newNextRunAt,
      now: args.now,
    });
    if (!tick) return "skipped";
    void executeScriptRun(room, db, {
      pluginDataDir: args.pluginDataDir,
      automation: args.automation,
      run: { id: tick.runId },
      execution,
      onFailure: () => undefined,
      serverUrl: args.serverUrl,
      scriptRuns: args.scriptRuns,
      deferred: true,
      ...(args.onScriptFinished ? { onFinished: args.onScriptFinished } : {}),
    }).catch((error: unknown) => {
      room.log.error(
        `Detached script automation ${args.automation.id} failed unexpectedly: ${errorMessage(error)}`,
      );
    });
    return "started";
  }

  if (execution.mode === "agent" && !args.agentHostsAvailable) {
    return { held: "no host connected" };
  }
  if (
    execution.mode === "agent" &&
    args.automation.targetThreadId === null &&
    (await lastThreadHolds(
      room,
      db,
      args.automation,
      args.now,
      (execution.agents?.length ?? 0) <= 1,
    ))
  ) {
    return { held: "its last run's thread is still working (up to 6 hours)" };
  }

  const threadId = args.automation.targetThreadId;
  if (execution.mode === "agent" && threadId !== null) {
    const thread = await room.sdk.threads.get({ threadId }).catch(() => null);
    if (steerCancelsThreadSchema.safeParse(thread).success)
      return { held: "its thread is busy" };
    if (
      await targetThreadHolds(
        room,
        db,
        args.automation,
        threadId,
        thread,
        args.now,
      )
    )
      return { held: "its thread still works on its last run" };
  }

  const claim = claimAutomationScheduledRun(db, {
    automationId: args.automation.id,
    expectedNextRunAt,
    newNextRunAt,
    now: args.now,
  });
  if (!claim.advanced) return "skipped";
  publishAutomationChange(room, args.automation.projectId, [
    "automations-changed",
    "automation-runs-changed",
  ]);
  const onFailure = buildScheduleFailureHandler(db, { run: claim.run });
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
      scriptRuns: args.scriptRuns,
      ...(args.onScriptFinished ? { onFinished: args.onScriptFinished } : {}),
    }).catch((error: unknown) => {
      room.log.error(
        `Detached script automation ${args.automation.id} failed unexpectedly: ${errorMessage(error)}`,
      );
    });
  }
  return "started";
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
async function liveProjectIds(room: SchedulerApi): Promise<Set<string>> {
  try {
    return new Set((await listLiveProjects(room)).map((project) => project.id));
  } catch (error) {
    room.log.warn(
      `Failed to list projects for automation sweep: ${errorMessage(error)}`,
    );
    return new Set();
  }
}

/** Replaces the sweep's waiting reasons and tells an open app only when a loop starts waiting. A held loop's reason
 *  can change every sweep (busy, then its minute in the catch-up, or a new error text), and each signal refetches the
 *  app and can reach the website (db-load-budget); `loop list` and `loop show` read the current one on demand. */
function setWaiting(
  room: Pick<RoomPluginApi, "realtime">,
  db: Db,
  waiting: Map<string, Waiting>,
): void {
  const before = waitingByDb.get(db);
  waitingByDb.set(db, waiting);
  const changed = new Set<string>();
  for (const [id, entry] of waiting)
    if (before?.get(id)?.nextRunAt !== entry.nextRunAt)
      changed.add(entry.projectId);
  for (const projectId of changed)
    publishAutomationChange(room, projectId, "automations-changed");
}

/** Why a due loop hasn't started yet, while the sweep that saw it wait still describes it. */
export function loopWaitingReason(
  db: Db,
  row: AutomationRow,
): string | undefined {
  const entry = waitingByDb.get(db)?.get(row.id);
  return entry !== undefined &&
    row.enabled &&
    row.pauseReason === null &&
    row.lastRunStatus !== "running" &&
    row.nextRunAt === entry.nextRunAt
    ? entry.reason
    : undefined;
}

/** Daily cleanup: removes finished one-time loops past 7 days and prunes excess historical runs. */
export function runHousekeeping(
  room: Pick<RoomPluginApi, "realtime">,
  db: Db,
  now: number,
): void {
  const before = now - FINISHED_ONCE_KEEP_MS;
  for (const finished of listFinishedOnceAutomations(db, before)) {
    if (!deleteFinishedOnceAutomation(db, { ...finished, before })) continue;
    publishAutomationChange(room, finished.projectId, "automations-changed");
  }
  pruneAutomationRuns(db, now);
}

export async function sweepDueAutomations(
  room: SchedulerApi,
  db: Db,
  args: {
    pluginDataDir: string;
    serverUrl: string;
    scriptRuns?: ScriptRunScope;
    onScriptFinished?: () => void;
    now?: number;
    housekeeping?: boolean;
    liveProjects?: () => Promise<Set<string>>;
  },
): Promise<SweepOutcome> {
  const now = args.now ?? Date.now();
  const startedAt = Date.now();
  for (const projectId of retryPausedAutomations(db, now))
    publishAutomationChange(room, projectId, "automations-changed");

  if (args.housekeeping !== false) {
    try {
      runHousekeeping(room, db, now);
    } catch (error) {
      room.log.warn(
        `Automation housekeeping failed: ${errorMessage(error)}`,
      );
    }
  }

  const due = listDueAutomations(db, {
    now,
    limit: DUE_AUTOMATION_BATCH_SIZE,
    overdueBefore: now - OVERDUE_MS,
  });
  const waiting = new Map<string, Waiting>();
  const noteWaiting = (automation: AutomationRow, reason: string) =>
    waiting.set(automation.id, {
      projectId: automation.projectId,
      nextRunAt: automation.nextRunAt ?? now,
      reason,
    });
  if (due.length === 0) {
    setWaiting(room, db, waiting);
    return {
      started: 0,
      hasHeldWork: false,
      overdueWaitMs: null,
      hasMoreBatch: false,
    };
  }
  const projectIds = await (args.liveProjects
    ? args.liveProjects()
    : liveProjectIds(room));
  const agentHostsAvailable = due.some(
    (automation) => automation.runMode === "agent",
  )
    ? await hasConnectedHost(room)
    : false;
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

  let started = 0;
  let hasHeldWork = false;
  let overdueDeferred = false;

  for (const automation of due) {
    const nextRunAt = automation.nextRunAt ?? now;
    // A one-time run, such as a wake event, has no later slot: it runs at once, never queued behind missed loops (#4321).
    const overdue =
      automation.triggerType !== "once" &&
      now - nextRunAt > OVERDUE_MS &&
      now - Math.max(nextRunAt, automation.lastFinishedAt ?? 0) > OVERDUE_MS;
    if (overdue && overdueStarted) {
      overdueDeferred = true;
      noteWaiting(automation, MISSED_WAIT);
      continue;
    }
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
        pauseReason: "project_deleted",
        lastError: PROJECT_DELETED_ERROR,
      });
      publishAutomationChange(room, automation.projectId, "automations-changed");
      room.log.warn(
        `Paused automation ${automation.id}: project ${automation.projectId} was deleted`,
      );
      continue;
    }
    try {
      const result = await processDueAutomation(room, db, {
        pluginDataDir: args.pluginDataDir,
        automation,
        now,
        agentHostsAvailable,
        serverUrl: args.serverUrl,
        scriptRuns: args.scriptRuns,
        ...(args.onScriptFinished
          ? { onScriptFinished: args.onScriptFinished }
          : {}),
      });
      if (result === "started") {
        started += 1;
        if (overdue) {
          overdueStarted = true;
          lastOverdueStart.set(db, {
            wall: now + Date.now() - startedAt,
            mono: performance.now(),
          });
        }
      } else if (result !== "skipped") {
        hasHeldWork = true;
        noteWaiting(automation, result.held);
      }
    } catch (error) {
      room.log.error(
        `Failed to process due automation ${automation.id}: ${errorMessage(error)}`,
      );
      noteWaiting(
        automation,
        `couldn't start: ${errorMessage(error).split("\n")[0]!.slice(0, 200)}`,
      );
    }
  }
  setWaiting(room, db, waiting);

  let overdueWaitMs: number | null = null;
  if (overdueDeferred) {
    const latest = lastOverdueStart.get(db);
    overdueWaitMs =
      latest === undefined
        ? OVERDUE_SPACING_MS
        : Math.max(
            250,
            Math.min(
              OVERDUE_SPACING_MS - (Date.now() - latest.wall),
              OVERDUE_SPACING_MS - (performance.now() - latest.mono),
            ),
          );
  }
  return {
    started,
    hasHeldWork,
    overdueWaitMs,
    hasMoreBatch: due.length >= DUE_AUTOMATION_BATCH_SIZE && started > 0,
  };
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

export interface AutomationScheduler {
  start(signal: AbortSignal): Promise<void>;
  nudge(): void;
}

/** Event-driven single-timer scheduler: sleeps until the next due/retry timestamp (capped at 60s for laptop
 *  sleep/wake recovery) and wakes immediately when `nudge()` is called on loop writes or thread events. */
export function createAutomationScheduler(args: {
  room: SchedulerApi;
  db: Db;
  pluginDataDir: string;
  serverUrl: string;
  scriptRuns?: ScriptRunScope;
  onStartup?: () => Promise<void>;
}): AutomationScheduler {
  let wakeWaiter: (() => void) | null = null;
  let nudgedDuringTick = false;
  let projectsCache: { at: number; ids: Set<string> } | null = null;
  const cachedLiveProjects = async () => {
    const now = Date.now();
    if (projectsCache && now - projectsCache.at < SCHEDULER_MAX_SLEEP_MS) {
      return projectsCache.ids;
    }
    const ids = await liveProjectIds(args.room);
    if (ids.size > 0) projectsCache = { at: now, ids };
    return ids;
  };

  const nudge = () => {
    if (wakeWaiter) {
      const wake = wakeWaiter;
      wakeWaiter = null;
      wake();
    } else {
      nudgedDuringTick = true;
    }
  };

  const wait = (ms: number, signal: AbortSignal): Promise<void> => {
    if (signal.aborted || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (wakeWaiter === finish) wakeWaiter = null;
        clearTimeout(timeout);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      wakeWaiter = finish;
      const timeout = setTimeout(finish, ms);
      signal.addEventListener("abort", finish, { once: true });
    });
  };

  return {
    nudge,
    async start(signal) {
      if (args.onStartup) {
        try {
          await args.onStartup();
        } catch (error) {
          args.room.log.error(
            `Automation startup reconciliation failed: ${errorMessage(error)}`,
          );
        }
      }
      let lastHousekeepingAt = 0;
      while (!signal.aborted) {
        nudgedDuringTick = false;
        const tickNow = Date.now();
        const shouldHousekeep =
          lastHousekeepingAt === 0 ||
          tickNow - lastHousekeepingAt >= HOUSEKEEPING_INTERVAL_MS;
        let outcome: SweepOutcome = {
          started: 0,
          hasHeldWork: false,
          overdueWaitMs: null,
          hasMoreBatch: false,
        };
        try {
          outcome = await sweepDueAutomations(args.room, args.db, {
            pluginDataDir: args.pluginDataDir,
            serverUrl: args.serverUrl,
            scriptRuns: args.scriptRuns,
            onScriptFinished: nudge,
            liveProjects: cachedLiveProjects,
            now: tickNow,
            housekeeping: shouldHousekeep,
          });
          if (shouldHousekeep) lastHousekeepingAt = tickNow;
        } catch (error) {
          args.room.log.error(
            `Automation sweep failed: ${errorMessage(error)}`,
          );
        }
        if (signal.aborted) break;
        if (nudgedDuringTick || outcome.hasMoreBatch) continue;

        const now = Date.now();
        let delay = SCHEDULER_MAX_SLEEP_MS;
        const nextWakeAt = getNextWakeAt(args.db, tickNow);
        if (nextWakeAt !== null) {
          delay = Math.min(delay, Math.max(0, nextWakeAt - now));
        }
        if (outcome.overdueWaitMs !== null) {
          delay = Math.min(delay, outcome.overdueWaitMs);
        }
        if (outcome.hasHeldWork) {
          delay = Math.min(delay, HELD_RECHECK_MS);
        }
        await wait(delay, signal);
      }
    },
  };
}
