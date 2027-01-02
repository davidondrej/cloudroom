import { ChildProcess, spawnSync, type SpawnOptions } from "node:child_process";
import {
  access,
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { HARNESS_SWITCH_CONTINUE_TEXT } from "@cloudroom/domain";
import { PLUGIN_CLI_OUTPUT_MAX_BYTES, type PluginCliRegistration } from "@cloudroom/plugin-sdk";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  claimAutomationScheduledRun,
  claimAutomationScriptTick,
  finishAutomationScriptTick,
  closeAutomationRun,
  closeRunForSignIn,
  createAutomation,
  createManualRun,
  decodeAutomationRow,
  deleteFinishedOnceAutomation,
  getAutomation,
  getAutomationRun,
  getRunningAutomationRun,
  listAutomationsForProject,
  listDueAutomations,
  listFinishedOnceAutomations,
  listAutomationRuns,
  migrations,
  addReviewThread,
  markAutomationThread,
  releaseSignInHolds,
  setAutomationEnabled,
  setAutomationRunThread,
  updateAutomation,
  retryPausedAutomations,
  recoverFailedRun,
  AUTOMATION_RETRY_DELAYS_MS,
  getAutomationScriptSource,
  type Db,
} from "./data.js";
import { ingestLegacyImport } from "./legacy-import.js";
import {
  computeInitialNextRunAt,
  computeNextScheduledTime,
  validateOnceDefinition,
} from "./schedule-helpers.js";
import {
  roomBinaryCandidates,
  createScriptRunScope,
  executeStoredScript,
  recordScriptGroup,
  stopOrphanedRunScripts,
  isWakeAgentSuppressed,
  loopWindowsInterpreter,
  mapScriptResultToRun,
  scriptPathEnv,
} from "./script-runner.js";
import {
  closeAutomationRunForSettledThread,
  errorMessage,
  executeAgentRun,
  failedOnSignIn,
  reconcileRunningAutomationRuns,
} from "./run.js";
import {
  loopWaitingReason,
  RECOVERY_WAIT_MS,
  sweepDueAutomations,
} from "./scheduler.js";
import type { FallbackSdk } from "./fallback.js";
import { createAutomationService } from "./service.js";
import { buildReview } from "./review.js";
import type { AutomationFailureKind } from "./rpc-types.js";
import { buildFixLoopPrompt } from "../lib/paused.js";
import { forgetCloud, loopThreads, pausedCloud } from "./paused.js";
import { registerAutomationCli } from "./cli.js";
import { createRpcHandlers } from "./rpc.js";

function createTestDb(): Db {
  const db = new Database(":memory:");
  for (const migration of migrations) db.exec(migration);
  return db;
}

function createScheduledAutomation(
  db: Db,
  nextRunAt: number,
  id = "auto_test",
  cron = "* * * * *",
  agent: {
    providerId?: string;
    agents?: { providerId: string; model: string }[];
  } = {},
) {
  return createAutomation(db, {
    id,
    projectId: "proj_test",
    name: "Test",
    enabled: true,
    trigger: {
      triggerType: "schedule",
      cron,
      timezone: "UTC",
    },
    runMode: "agent",
    execution: {
      mode: "agent",
      prompt: "do it",
      providerId: "codex",
      model: "gpt-5",
      reasoningLevel: "medium",
      permissionMode: "accept-edits",
      environment: { type: "project-default" },
      ...agent,
    },
    origin: "human",
    createdByThreadId: null,
    nextRunAt,
  });
}

/** A loop's run at `slotAt` and its 1-minute retry both fail; returns the 15-minute retry's time. */
function failTwice(db: Db, slotAt: number, cron = "0 * * * *"): number {
  createScheduledAutomation(db, slotAt, "auto_test", cron);
  let due = slotAt;
  for (let failure = 1; failure <= 2; failure += 1) {
    const claim = claimAutomationScheduledRun(db, {
      automationId: "auto_test",
      expectedNextRunAt: due,
      newNextRunAt: computeNextScheduledTime({
        cron,
        timezone: "UTC",
        now: due,
      }),
      now: due,
    });
    if (!claim.advanced) throw new Error(`claim ${failure} failed`);
    closeAutomationRun(db, {
      runId: claim.run.id,
      status: "failed",
      error: "bad model",
      now: due + 1,
    });
    due = getAutomation(db, "auto_test")!.nextRunAt!;
  }
  return due;
}

function createOnceAutomation(db: Db, nextRunAt: number, id = "auto_once") {
  return createAutomation(db, {
    id,
    projectId: "proj_test",
    name: "Once",
    enabled: true,
    trigger: {
      triggerType: "once",
      runAt: nextRunAt,
    },
    runMode: "agent",
    execution: {
      mode: "agent",
      prompt: "do it once",
      providerId: "codex",
      model: "gpt-5",
      reasoningLevel: "medium",
      permissionMode: "accept-edits",
      environment: { type: "project-default" },
    },
    origin: "human",
    createdByThreadId: null,
    nextRunAt,
  });
}

function oneShotTrigger() {
  return { triggerType: "once" as const, runAt: Date.now() + 60_000 };
}

function legacyAutomationRow(
  overrides: {
    execution?: string;
    runMode?: "agent" | "script";
    targetThreadId?: string | null;
    triggerType?: "schedule" | "once";
  } = {},
) {
  return {
    id: "auto_legacy",
    projectId: "proj_test",
    targetThreadId: null,
    name: "Legacy",
    enabled: true,
    triggerType: "schedule" as const,
    triggerConfig: JSON.stringify({
      triggerType: "schedule",
      cron: "* * * * *",
      timezone: "UTC",
    }),
    runMode: "agent" as const,
    execution: JSON.stringify({
      mode: "agent",
      prompt: "legacy",
      providerId: "codex",
      model: "gpt-5",
      permissionMode: "readonly",
    }),
    environment: JSON.stringify({ type: "project-default" }),
    autoArchive: false,
    origin: "human" as const,
    createdByThreadId: null,
    nextRunAt: 1000,
    lastRunAt: null,
    runCount: 1,
    lastRunStatus: "succeeded" as const,
    lastRunThreadId: "thr_legacy",
    lastError: null,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

function createAutomationServiceRoom() {
  return {
    sdk: {
      projects: {
        get: async ({ projectId }: { projectId: string }) => ({
          id: projectId,
          kind: "standard" as const,
          name: "Test Project",
          gitRemoteUrl: null,
          createdAt: 1,
          updatedAt: 1,
          sources: [],
        }),
        list: async () => [],
      },
      providers: {
        list: async () =>
          ["codex", "claude-code"].map((id) => ({
            id,
            capabilities: {
              permissionModes: ["accept-edits", "auto", "full"],
            },
          })) as never,
      },
      threads: {
        get: async () => {
          throw new Error("not expected");
        },
        send: async () => {
          throw new Error("not expected");
        },
        spawn: async () => {
          throw new Error("not expected");
        },
      },
    },
    realtime: { publish: () => undefined },
    log: {
      debug: () => undefined,
      error: () => undefined,
      info: () => undefined,
      warn: () => undefined,
    },
  };
}

describe("data migrations", () => {
  it("migrates stored agent automations to current permission modes", () => {
    const db = createTestDb();
    const insert = db.prepare(
      `INSERT INTO automations (
         id, project_id, name, enabled, trigger_type, trigger_config,
         run_mode, execution, origin, created_at, updated_at
       ) VALUES (?, 'proj_test', ?, 1, 'schedule', ?, 'agent', ?, 'human', 1, 1)`,
    );
    const trigger = JSON.stringify({
      triggerType: "schedule",
      cron: "* * * * *",
      timezone: "UTC",
    });
    for (const mode of ["workspace-write", "readonly"]) {
      insert.run(
        `auto_${mode}`,
        mode,
        trigger,
        JSON.stringify({
          mode: "agent",
          prompt: "legacy",
          providerId: "codex",
          model: "gpt-5",
          permissionMode: mode,
          environment: { type: "project-default" },
        }),
      );
    }

    db.exec(migrations[1] ?? "");

    const modes = db
      .prepare<[], { permissionMode: string }>(
        `SELECT json_extract(execution, '$.permissionMode') AS permissionMode
         FROM automations ORDER BY id`,
      )
      .all()
      .map((row) => row.permissionMode);
    expect(modes).toEqual(["accept-edits", "accept-edits"]);
  });

  it("settles older duplicate running rows so single-flight can be introduced on history", () => {
    const db = new Database(":memory:");
    db.exec(migrations[0] ?? "");
    db.prepare(
      `INSERT INTO automations (
         id, project_id, name, trigger_type, trigger_config, run_mode,
         execution, origin, created_at, updated_at
       ) VALUES (
         'auto_once', 'proj_test', 'Once', 'once', '{}', 'agent', '{}',
         'human', 1, 1
       )`,
    ).run();
    const insertRun = db.prepare(
      `INSERT INTO automation_runs (
         id, automation_id, run_mode, status, trigger, scheduled_for, started_at
       ) VALUES (?, 'auto_once', 'agent', 'running', 'manual', 1000, ?)`,
    );
    insertRun.run("run_first", 1000);
    insertRun.run("run_second", 1001);
    insertRun.run("run_third", 1001);

    db.transaction(() => {
      db.exec(migrations[1] ?? "");
      db.exec(migrations[2] ?? "");
    })();

    const rows = db
      .prepare(
        `SELECT id, status, skip_reason AS skipReason, finished_at AS finishedAt
           FROM automation_runs ORDER BY id`,
      )
      .all() as Array<{
      id: string;
      status: string;
      skipReason: string | null;
      finishedAt: number | null;
    }>;
    expect(rows.map((row) => [row.id, row.status])).toEqual([
      ["run_first", "skipped"],
      ["run_second", "skipped"],
      ["run_third", "running"],
    ]);
    expect(rows[0]!.skipReason).toMatch(/single-flight/);
    expect(rows[0]!.finishedAt).not.toBeNull();
    expect(() => insertRun.run("run_fourth", 2000)).toThrow(/UNIQUE/);
  });
});

describe("startup reconciliation", () => {
  function reconcileRoom(threads: {
    get: (args: { threadId: string }) => Promise<unknown>;
    events?: (args: {
      threadId: string;
      types?: readonly string[];
    }) => Promise<unknown>;
  }, cloudroom?: FallbackSdk["cloudroom"]) {
    const published: unknown[] = [];
    return {
      bb: {
        sdk: {
          cloudroom,
          threads: {
            get: threads.get,
            events: { list: threads.events ?? (async () => []) },
            send: async () => {
              throw new Error("not expected");
            },
            spawn: async () => {
              throw new Error("not expected");
            },
          },
        },
        realtime: {
          publish: (...args: unknown[]) => void published.push(args),
        },
        log: {
          debug: () => undefined,
          error: () => undefined,
          info: () => undefined,
          warn: () => undefined,
        },
      },
      published,
    };
  }

  function thread(
    threadId: string,
    status: "idle" | "active" | "starting" | "stopping" | "error",
    extra: { deletedAt?: number | null; archivedAt?: number | null } = {},
  ) {
    return {
      id: threadId,
      status,
      deletedAt: extra.deletedAt ?? null,
      archivedAt: extra.archivedAt ?? null,
    };
  }

  // "r+" starts the root turn ("k+" a child turn), "r:interrupted" ends it,
  // "stop" is a manual stop and "out" is output.
  function ev(token: string) {
    const [turn, status] = token.split(":");
    const named: Record<string, string> = {
      stop: "system/thread/interrupted",
      archive: "system/thread/interrupted",
      out: "item/completed",
    };
    const type = named[token] ?? (status ? "turn/completed" : "turn/started");
    const parentToolCallId = turn === "k+" ? "c1" : undefined;
    const archived = token === "archive" || undefined;
    const data = { status, reason: "manual-stop", parentToolCallId, archived };
    return { type, createdAt: 1500, scope: { turnId: turn!.replace("+", "") }, data };
  }

  it("settles ghost script runs and threadless agent runs as interrupted", async () => {
    const db = createTestDb();
    const script = createScheduledAutomation(db, 0, "auto_script");
    const agent = createScheduledAutomation(db, 0, "auto_agent");
    const scriptRun = createManualRun(db, {
      automationId: script.id,
      runMode: "script",
      now: 1000,
    }).run;
    const agentRun = createManualRun(db, {
      automationId: agent.id,
      runMode: "agent",
      now: 1000,
    }).run;
    const { bb, published } = reconcileRoom({
      get: async () => {
        throw new Error("no thread should be asked about");
      },
    });
    await reconcileRunningAutomationRuns(bb, db);
    for (const run of [scriptRun, agentRun]) {
      const settled = listAutomationRuns(db, {
        automationId: run.automationId,
        limit: 10,
      })[0]!;
      expect(settled.status).toBe("skipped");
      expect(settled.skipReason).toMatch(/interrupted/);
      expect(settled.finishedAt).not.toBeNull();
      expect(getRunningAutomationRun(db, run.automationId)).toBeNull();
    }
    expect(published.length).toBeGreaterThan(0);
  });

  it("settles agent runs by their thread's state and leaves live threads alone", async () => {
    const db = createTestDb();
    const cases = [
      {
        id: "auto_idle",
        thread: thread("thr_idle", "idle"),
        status: "succeeded",
      },
      {
        id: "auto_error",
        thread: thread("thr_error", "error"),
        status: "failed",
      },
      {
        id: "auto_active",
        thread: thread("thr_active", "active"),
        status: "running",
      },
      {
        id: "auto_starting",
        thread: thread("thr_starting", "starting"),
        status: "running",
      },
      {
        id: "auto_archived",
        thread: thread("thr_archived", "idle", { archivedAt: 5 }),
        status: "skipped",
      },
      { id: "auto_gone", thread: null, status: "skipped" },
      { id: "auto_unreachable", thread: "boom", status: "running" },
    ] as const;
    const threads = new Map<string, unknown>();
    for (const testCase of cases) {
      const automation = createScheduledAutomation(db, 0, testCase.id);
      const run = createManualRun(db, {
        automationId: automation.id,
        runMode: "agent",
        now: 1000,
      }).run;
      const threadId = `thr_${testCase.id.slice("auto_".length)}`;
      setAutomationRunThread(db, { runId: run.id, threadId });
      threads.set(threadId, testCase.thread);
    }
    const { bb } = reconcileRoom({
      get: async ({ threadId }) => {
        const value = threads.get(threadId);
        if (value === null) {
          throw Object.assign(new Error("not found"), { status: 404 });
        }
        if (value === "boom") throw new Error("connection refused");
        return value;
      },
    });
    await reconcileRunningAutomationRuns(bb, db);
    for (const testCase of cases) {
      const run = listAutomationRuns(db, {
        automationId: testCase.id,
        limit: 10,
      })[0]!;
      expect([testCase.id, run.status]).toEqual([testCase.id, testCase.status]);
    }
    expect(getAutomation(db, "auto_error")!.consecutiveFailures).toBe(1);
    expect(getAutomation(db, "auto_gone")!.consecutiveFailures).toBe(0);
  });

  it("skips idle runs the user stopped on their own thread, and only those", async () => {
    const db = createTestDb();
    const stopped = "interrupted: manual-stop";
    // Every row starts at a failure streak of 2; a stop must leave it there.
    const cases = [
      ["done", "idle", "r+ out r:completed", "succeeded", 0],
      ["stopped", "idle", "r+ out stop r:interrupted", stopped, 2],
      ["restart", "restart", "r+ stop r:interrupted", stopped, 2],
      ["child", "idle", "r+ k+ stop r:interrupted k:completed", stopped, 2],
      ["unreadable", "idle", "boom", "outcome unavailable: boom", 2],
      ["target", "idle", "r+ stop r:interrupted", "succeeded", 0],
      ["follow_up_failed", "failed", "r+ r:failed", "failed", 3],
      // Archived after its report (#1561): succeeded. A Stop, a Stop then archive, a Stop while a self-archive waits
      // for its turn to end (#2880), a thread read over 3 s, or the startup check stays as before.
      ["archived_reported", "idle", "r+ out archive r:interrupted", "succeeded", 0],
      ["stop_reported", "idle", "r+ out stop r:interrupted", stopped, 2],
      ["stop_then_archived_reported", "idle", "r+ out stop r:interrupted", stopped, 2],
      ["archived_then_stop_reported", "idle", "r+ out stop r:interrupted", stopped, 2],
      ["archived_slow_reported", "idle", "r+ out archive r:interrupted", stopped, 2],
      ["archived_late_reported", "restart", "r+ stop r:interrupted", "interrupted: thread archived_late_reported was archived", 0],
    ] as const;
    // A loop's target thread predates its runs; a spawned thread does not.
    const createdAt = (id: string) => (id === "target" ? 0 : 1000);
    const runThread = new Map<string, string>();
    const reports = async ({ runs }: { runs: string[] }) => ({
      reports: runs
        .filter((id) => runThread.get(id)?.endsWith("_reported"))
        .map((id) => ({ request: id, thread_id: runThread.get(id)!, outcome: "done", reason: "ok" })),
    });
    const { bb } = reconcileRoom({
      // Archive's own stop comes at or after `archivedAt`; the stop events are at 1500.
      get: ({ threadId }) =>
        threadId === "archived_slow_reported"
          ? new Promise(() => {})
          : Promise.resolve({
              ...thread(threadId, "idle", {
                archivedAt: threadId.startsWith("archived") ? 1500 : threadId.startsWith("stop_then") ? 2000 : null,
              }),
              createdAt: createdAt(threadId),
            }),
      events: async ({ threadId, types }) => {
        const tokens = cases.find(([id]) => id === threadId)![2];
        if (tokens === "boom") throw new Error("boom");
        const events = tokens.split(" ").map(ev);
        return events.filter((e) => types?.includes(e.type)).reverse();
      },
    }, { automations: reports as never });
    for (const [id] of cases) {
      createScheduledAutomation(db, 0, id);
      const run = createManualRun(db, {
        automationId: id,
        runMode: "agent",
        now: 1000,
      }).run;
      setAutomationRunThread(db, { runId: run.id, threadId: id });
      runThread.set(run.id, id);
    }
    db.exec("UPDATE automations SET consecutive_failures = 2");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    for (const [threadId, status] of cases) {
      if (status === "restart") continue;
      const threadCreatedAt = createdAt(threadId);
      const args = { threadId, threadCreatedAt, status };
      const closing = closeAutomationRunForSettledThread(bb, db, args);
      await vi.advanceTimersByTimeAsync(3_000);
      await closing;
    }
    await reconcileRunningAutomationRuns(bb, db);
    const settled = cases.map(([id]) => {
      const run = listAutomationRuns(db, { automationId: id, limit: 1 })[0]!;
      const streak = getAutomation(db, id)!.consecutiveFailures;
      return [id, run.skipReason ?? run.status, streak];
    });
    expect(settled).toEqual(
      cases.map(([id, , , status, streak]) => [id, status, streak]),
    );
  });
});

describe("schedule helpers", () => {
  it("computes cron next runs with timezone", () => {
    const next = computeNextScheduledTime({
      cron: "30 9 * * *",
      timezone: "America/New_York",
      now: Date.parse("2026-01-01T13:00:00.000Z"),
    });
    expect(new Date(next).toISOString()).toBe("2026-01-01T14:30:00.000Z");
  });

  it("validates and computes once triggers", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    expect(() => validateOnceDefinition({ runAt: now, now })).toThrow(
      "One-shot run time must be in the future",
    );
    expect(
      computeInitialNextRunAt({
        trigger: { triggerType: "once", runAt: now + 1_000 },
        enabled: true,
        now,
      }),
    ).toBe(now + 1_000);
    expect(
      computeInitialNextRunAt({
        trigger: { triggerType: "once", runAt: now + 1_000 },
        enabled: false,
        now,
      }),
    ).toBeNull();
  });
});

describe("automation data access", () => {
  it("CAS claims a scheduled run only once", () => {
    const db = createTestDb();
    createScheduledAutomation(db, 1000);
    const first = claimAutomationScheduledRun(db, {
      automationId: "auto_test",
      expectedNextRunAt: 1000,
      newNextRunAt: 2000,
      now: 1000,
    });
    const second = claimAutomationScheduledRun(db, {
      automationId: "auto_test",
      expectedNextRunAt: 1000,
      newNextRunAt: 2000,
      now: 1000,
    });
    expect(first.advanced).toBe(true);
    expect(second.advanced).toBe(false);
    expect(
      listAutomationRuns(db, { automationId: "auto_test", limit: 10 }),
    ).toHaveLength(1);
  });

  it("cleans up a finished one-time loop, not one set to a later time (#3004)", () => {
    const db = createTestDb();
    for (const id of ["auto_done", "auto_again", "auto_bad", "auto_late"]) {
      createOnceAutomation(db, 1000, id);
      const claim = claimAutomationScheduledRun(db, { automationId: id, expectedNextRunAt: 1000, newNextRunAt: null, now: 1000 });
      if (!claim.advanced) throw new Error("claim failed");
      closeAutomationRun(db, { runId: claim.run.id, status: "succeeded", now: 1001 });
    }
    // Rescheduled, then paused (by hand, or by its thread's archive): its old success is not this time's.
    const reschedule = (automationId: string) =>
      updateAutomation(db, { projectId: "proj_test", automationId, patch: { trigger: { triggerType: "once", runAt: 5000 } } });
    reschedule("auto_again");
    // An unreadable trigger is kept and doesn't stop the sweep.
    db.prepare(`UPDATE automations SET trigger_config = '{bad' WHERE id = 'auto_bad'`).run();
    expect(listFinishedOnceAutomations(db, 2000).map((row) => row.automationId).sort()).toEqual(["auto_done", "auto_late"]);
    // Rescheduled after it was listed: the delete checks again.
    reschedule("auto_late");
    expect(deleteFinishedOnceAutomation(db, { automationId: "auto_late", before: 2000 })).toBe(false);
    expect(deleteFinishedOnceAutomation(db, { automationId: "auto_done", before: 2000 })).toBe(true);
    expect(getAutomation(db, "auto_late")).not.toBeNull();
    expect(listAutomationRuns(db, { automationId: "auto_done", limit: 5 })).toEqual([]);
  });

  it("backs off a scheduled automation after dispatch failure", () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000);
    const claim = claimAutomationScheduledRun(db, {
      automationId: automation.id,
      expectedNextRunAt: 1000,
      newNextRunAt: 2000,
      now: 1000,
    });
    if (!claim.advanced) throw new Error("claim failed");
    closeAutomationRun(db, {
      runId: claim.run.id,
      status: "failed",
      error: "dispatch failed",
      now: 1001,
    });
    const restored = getAutomation(db, automation.id);
    expect(restored?.nextRunAt).toBe(1001 + AUTOMATION_RETRY_DELAYS_MS[0]);
    expect(restored?.runCount).toBe(1);
    expect(restored?.consecutiveFailures).toBe(1);
    expect(restored?.lastRunStatus).toBe("failed");
  });

  it("a quiet script tick that works clears the loop's failed status (#4042)", () => {
    const db = createTestDb();
    const at = failTwice(db, Date.UTC(2026, 0, 1, 9));
    const tick = claimAutomationScriptTick(db, { automationId: "auto_test", expectedNextRunAt: at, newNextRunAt: at + 1, now: at })!;
    expect(finishAutomationScriptTick(db, { runId: tick.runId, status: "skipped", now: at }).notify).toBe(true);
    expect(getAutomation(db, "auto_test")?.lastRunStatus).toBe("skipped");
  });

  it("a run that ends the failure streak cancels the waiting retry, back to the schedule (#3793)", () => {
    const db = createTestDb();
    const slot = Date.UTC(2026, 0, 1, 11);
    const retry = failTwice(db, slot - 60 * 60_000);
    const manual = (
      db: Db,
      endAt: number,
      status: "succeeded" | "skipped" = "succeeded",
      keepFailureStreak?: boolean,
    ) => {
      const { run } = createManualRun(db, {
        automationId: "auto_test",
        runMode: "agent",
        now: endAt - 5 * 60_000,
      });
      closeAutomationRun(db, {
        runId: run.id,
        status,
        keepFailureStreak,
        now: endAt,
      });
      return getAutomation(db, "auto_test")!;
    };
    // A stopped Run now says nothing about the loop's health; one that works sends it back to its 11:00 slot.
    expect(manual(db, slot - 45 * 60_000, "skipped", true).nextRunAt).toBe(
      retry,
    );
    expect(manual(db, slot - 45 * 60_000)).toMatchObject({
      nextRunAt: slot,
      consecutiveFailures: 0,
    });
    // A time set another way, such as by a --next report, is not the retry, so it stays.
    updateAutomation(db, {
      projectId: "proj_test",
      automationId: "auto_test",
      patch: { nextRunAt: retry + 1 },
    });
    expect(manual(db, slot - 40 * 60_000).nextRunAt).toBe(retry + 1);
    // A 5-minute loop whose 11:05 slot passed during the Run now goes on at 11:15, not again at once.
    const short = createTestDb();
    failTwice(short, slot, "*/5 * * * *");
    expect(manual(short, slot + 12 * 60_000).nextRunAt).toBe(
      slot + 15 * 60_000,
    );
  });

  it("settles a running automation exactly once", () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000);
    const claim = claimAutomationScheduledRun(db, {
      automationId: automation.id,
      expectedNextRunAt: 1000,
      newNextRunAt: 2000,
      now: 1000,
    });
    if (!claim.advanced) throw new Error("claim failed");

    const first = closeAutomationRun(db, {
      runId: claim.run.id,
      status: "failed",
      error: "first failure",
      now: 1001,
    });
    const duplicate = closeAutomationRun(db, {
      runId: claim.run.id,
      status: "failed",
      error: "duplicate failure",
      now: 1002,
    });

    expect(first?.run.status).toBe("failed");
    expect(duplicate).toBeNull();
    expect(getAutomation(db, automation.id)?.consecutiveFailures).toBe(1);
    expect(getAutomation(db, automation.id)?.nextRunAt).toBe(
      1001 + AUTOMATION_RETRY_DELAYS_MS[0],
    );
    expect(first?.run.error).toBe("first failure");
  });

  it("does not re-enable a manually paused automation after failure", () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000);
    const claim = claimAutomationScheduledRun(db, {
      automationId: automation.id,
      expectedNextRunAt: 1000,
      newNextRunAt: 2000,
      now: 1000,
    });
    if (!claim.advanced) throw new Error("claim failed");
    setAutomationEnabled(db, {
      projectId: automation.projectId,
      automationId: automation.id,
      enabled: false,
      nextRunAt: null,
    });

    closeAutomationRun(db, {
      runId: claim.run.id,
      status: "failed",
      error: "failed after pause",
      now: 1001,
    });

    expect(getAutomation(db, automation.id)?.enabled).toBe(false);
    expect(getAutomation(db, automation.id)?.nextRunAt).toBeNull();
  });

  it("auto-pauses after three consecutive scheduled failures", () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000);
    let expectedNextRunAt = 1000;

    for (let failure = 1; failure <= 3; failure += 1) {
      const advancedNextRunAt = expectedNextRunAt + 60_000;
      const claim = claimAutomationScheduledRun(db, {
        automationId: automation.id,
        expectedNextRunAt,
        newNextRunAt: advancedNextRunAt,
        now: expectedNextRunAt,
      });
      if (!claim.advanced) throw new Error(`claim ${failure} failed`);
      const failedAt = expectedNextRunAt + 1;
      closeAutomationRun(db, {
        runId: claim.run.id,
        status: "failed",
        error: `dispatch failed ${failure}`,
        now: failedAt,
      });
      const current = getAutomation(db, automation.id);
      expect(current?.consecutiveFailures).toBe(failure);
      if (failure < 3) {
        expectedNextRunAt =
          failedAt + AUTOMATION_RETRY_DELAYS_MS[failure - 1]!;
        expect(current?.enabled).toBe(true);
        expect(current?.nextRunAt).toBe(expectedNextRunAt);
      } else {
        expect(current?.enabled).toBe(false);
        expect(current?.nextRunAt).toBeNull();
        expect(current?.pauseReason).toBe("failures");
        expect(current?.retryAt).toBe(failedAt + 60 * 60_000);
        expect(current?.lastError).toBe("dispatch failed 3");
      }
    }
  });

  it("a Run now that works keeps a failure pause and its retry (#4147)", () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000);
    for (let now = 1; now <= 3; now += 1) {
      const { run } = createManualRun(db, { automationId: automation.id, runMode: "script", now });
      closeAutomationRun(db, { runId: run.id, status: "failed", error: `failed ${now}`, now });
    }
    const paused = getAutomation(db, automation.id)!;
    const { run } = createManualRun(db, { automationId: automation.id, runMode: "script", now: 10 });
    closeAutomationRun(db, { runId: run.id, status: "succeeded", now: 11 });
    expect(getAutomation(db, automation.id)).toMatchObject({
      enabled: false,
      pauseReason: "failures",
      retryAt: paused.retryAt,
      consecutiveFailures: 3,
      updatedAt: paused.updatedAt,
      lastRunStatus: "succeeded",
    });
    expect(retryPausedAutomations(db, paused.retryAt!)).toEqual([paused.projectId]);
    expect(getAutomation(db, automation.id)?.enabled).toBe(true);
  });

  it("a Run now that works on a failure-paused one-time loop clears the pause, so it never runs again (#4147)", () => {
    const db = createTestDb();
    const automation = createOnceAutomation(db, 1000);
    for (let now = 1; now <= 3; now += 1) {
      const { run } = createManualRun(db, { automationId: automation.id, runMode: "agent", now });
      closeAutomationRun(db, { runId: run.id, status: "failed", error: `failed ${now}`, now });
    }
    const { retryAt } = getAutomation(db, automation.id)!;
    expect(retryAt).not.toBeNull();
    const { run } = createManualRun(db, { automationId: automation.id, runMode: "agent", now: 2000 });
    closeAutomationRun(db, { runId: run.id, status: "succeeded", now: 2001 });
    expect(getAutomation(db, automation.id)).toMatchObject({ pauseReason: null, retryAt: null });
    expect(retryPausedAutomations(db, retryAt!)).toEqual([]);
    expect(listDueAutomations(db, { now: retryAt!, limit: 10 })).toEqual([]);
  });

  it("a Run now's own writes keep a failure pause's age, so an old pause stays quiet (#4147)", async () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000);
    const execution = { ...JSON.parse(automation.execution), backoff: { maxMs: 86_400_000, streak: 3 } };
    updateAutomation(db, { projectId: "proj_test", automationId: automation.id, patch: { execution } });
    for (let now = 1; now <= 3; now += 1) {
      const { run } = createManualRun(db, { automationId: automation.id, runMode: "agent", now });
      closeAutomationRun(db, { runId: run.id, status: "failed", error: `failed ${now}`, now });
    }
    const base = createAutomationServiceRoom();
    const spawn = async () => ({ id: "thr_run", archivedAt: null, deletedAt: null, status: "active" }) as never;
    const cloudroom = { automations: async () => ({ reports: [] }), status: async () => ({ signedOut: false }) };
    const bb = { ...base, sdk: { ...base.sdk, cloudroom, threads: { ...base.sdk.threads, spawn } } } as never;
    const service = createAutomationService({ bb, db, pluginDataDir: "/tmp", serverUrl: "" });
    const { run } = await service.run({ projectId: "proj_test", automationId: automation.id });
    await vi.waitFor(() => expect(getAutomationRun(db, run.id)?.threadId).toBe("thr_run"));
    await service.report({ threadId: "thr_run", outcome: "done", confidence: "high", reason: "ok", actions: [] });
    await closeAutomationRunForSettledThread(bb, db, { threadId: "thr_run", status: "idle" });
    expect(getAutomation(db, automation.id)).toMatchObject({ enabled: false, pauseReason: "failures", updatedAt: 3 });
  });

  it("never pauses for a refused run: it fails, retries, and keeps the failure count (ADR 20261119-091500)", () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000);
    let expectedNextRunAt = 1000;
    for (const [error, failureKind] of [
      ["dispatch failed 1", null],
      ["dispatch failed 2", null],
      ["flagged", "refused"],
    ] as const) {
      const claim = claimAutomationScheduledRun(db, {
        automationId: automation.id,
        expectedNextRunAt,
        newNextRunAt: expectedNextRunAt + 60_000,
        now: expectedNextRunAt,
      });
      if (!claim.advanced) throw new Error(`claim for ${error} failed`);
      closeAutomationRun(db, {
        runId: claim.run.id,
        status: "failed",
        error,
        failureKind,
        now: expectedNextRunAt + 1,
      });
      expectedNextRunAt = getAutomation(db, automation.id)!.nextRunAt!;
    }
    const current = getAutomation(db, automation.id);
    expect(current?.consecutiveFailures).toBe(2);
    expect(current?.enabled).toBe(true);
    expect(current?.nextRunAt).not.toBeNull();
  });

  it("applies the same backoff and pause policy to settled script failures", () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000);
    let expectedNextRunAt = 1000;

    for (let failure = 1; failure <= 3; failure += 1) {
      const claim = claimAutomationScheduledRun(db, {
        automationId: automation.id,
        expectedNextRunAt,
        newNextRunAt: expectedNextRunAt + 60_000,
        now: expectedNextRunAt,
      });
      if (!claim.advanced) throw new Error(`claim ${failure} failed`);
      const failedAt = expectedNextRunAt + 1;
      closeAutomationRun(db, {
        runId: claim.run.id,
        status: "failed",
        error: `script failed ${failure}`,
        now: failedAt,
      });
      const current = getAutomation(db, automation.id);
      expect(current?.consecutiveFailures).toBe(failure);
      if (failure < 3) {
        expectedNextRunAt =
          failedAt + AUTOMATION_RETRY_DELAYS_MS[failure - 1]!;
        expect(current?.nextRunAt).toBe(expectedNextRunAt);
      } else {
        expect(current?.enabled).toBe(false);
        expect(current?.nextRunAt).toBeNull();
        expect(current?.pauseReason).toBe("failures");
        expect(current?.retryAt).toBe(failedAt + 60 * 60_000);
      }
    }
  });

  it("stays on when the script's room-cli got no answer from Cloudroom, retrying as a pause would (#2656)", async () => {
    const pluginDataDir = await mkdtemp(join(tmpdir(), "bb-auto-unavailable-"));
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000);
    let expectedNextRunAt = 1000;
    try {
      for (let failure = 1; failure <= 3; failure += 1) {
        const claim = claimAutomationScheduledRun(db, {
          automationId: automation.id,
          expectedNextRunAt,
          newNextRunAt: expectedNextRunAt + 60_000,
          now: expectedNextRunAt,
        });
        if (!claim.advanced) throw new Error(`claim ${failure} failed`);
        const result = await executeStoredScript({
          pluginDataDir,
          automationId: "auto_down",
          runId: claim.run.id,
          projectId: "proj_test",
          scriptSource: ': > "$ROOM_LOOP_UNAVAILABLE_FILE"\nexit 1\n',
          interpreter: "bash",
          timeoutMs: 5_000,
          serverUrl: "http://127.0.0.1:38886",
        });
        const { error, failureKind } = mapScriptResultToRun(result);
        expect(error).toBe("Script exited with code 1");
        expect(failureKind).toBe("unavailable");
        closeAutomationRun(db, {
          runId: claim.run.id,
          status: "failed",
          error,
          failureKind,
          now: expectedNextRunAt + 1,
        });
        const current = getAutomation(db, automation.id)!;
        expect(current.enabled).toBe(true);
        expect(current.consecutiveFailures).toBe(failure);
        if (failure < 3) {
          expect(current.nextRunAt).toBe(
            expectedNextRunAt + 1 + AUTOMATION_RETRY_DELAYS_MS[failure - 1]!,
          );
          expectedNextRunAt = current.nextRunAt!;
        } else {
          expect(current.pauseReason).toBe("outage");
          expect(current.nextRunAt).toBeNull();
          expect(current.retryAt).toBe(expectedNextRunAt + 1 + 60 * 60_000);
          expectedNextRunAt = current.retryAt!;
        }
      }
      // A second held loop, then a sweep long past both retries: like main's paused retries, both are due now, so
      // the overdue spacing holds neither back.
      const other = createScheduledAutomation(db, 1000, "auto_down2");
      for (let now = 1; now <= 3; now += 1) {
        const { run } = createManualRun(db, { automationId: other.id, runMode: "script", now });
        closeAutomationRun(db, {
          runId: run.id,
          status: "failed",
          error: "Script exited with code 1",
          failureKind: "unavailable",
          now,
        });
      }
      const late = expectedNextRunAt + 10 * 60_000;
      retryPausedAutomations(db, late);
      for (const id of [automation.id, other.id])
        expect(getAutomation(db, id)).toMatchObject({
          enabled: true,
          pauseReason: null,
          retryAt: null,
          nextRunAt: late,
          lastError: null,
        });
      // A webhook loop pauses as on main: its retries would replay the same batch.
      const hook = createScheduledAutomation(db, 1000, "auto_hook");
      db.prepare("UPDATE automations SET trigger_type = 'webhook' WHERE id = ?").run(hook.id);
      for (let now = 1; now <= 3; now += 1) {
        const { run } = createManualRun(db, { automationId: hook.id, runMode: "script", trigger: "webhook", now });
        closeAutomationRun(db, {
          runId: run.id,
          status: "failed",
          error: "Script exited with code 1",
          failureKind: "unavailable",
          now,
        });
      }
      expect(getAutomation(db, hook.id)).toMatchObject({
        enabled: false,
        pauseReason: "failures",
        consecutiveFailures: 3,
        nextRunAt: null,
        retryAt: 3 + 60 * 60_000,
      });
    } finally {
      await rm(pluginDataDir, { recursive: true, force: true });
    }
  });

  it("a host command timeout keeps a cron agent loop on and asks for its thread once more (#2965)", async () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000);
    const asked: string[] = [];
    const base = createAutomationServiceRoom();
    const fail = (name: string, code: string) => Object.assign(new Error(`HTTP 504: ${code}`), { name, status: 504, code });
    const spawn = async (input: { requestId: string }) => {
      asked.push(input.requestId);
      // The host times out, then the second ask runs past the SDK's own deadline.
      throw asked.length % 2 ? fail("RoomHttpError", "command_timeout") : fail("RoomRequestTimeoutError", "late");
    };
    const room = { ...base, sdk: { ...base.sdk, threads: { ...base.sdk.threads, spawn } } } as never;
    for (let now = 1; now <= 11; now += 1) {
      const { run } = createManualRun(db, { automationId: automation.id, runMode: "agent", now });
      const onFailure = (
        error: unknown,
        failureKind?: AutomationFailureKind | null,
      ) =>
        closeAutomationRun(db, {
          runId: run.id,
          status: "failed",
          error: errorMessage(error),
          failureKind: failureKind ?? null,
          now,
        });
      await executeAgentRun(room, db, { automation, run, execution: automation.execution as never, onFailure });
      await vi.waitFor(() => expect(getAutomationRun(db, run.id)?.status).toBe("failed"));
      // The same request ID: a create the host did take answers with its thread, not a second one.
      expect(asked.splice(0)).toEqual([run.id, run.id]);
    }
    // Past 10 outage failures it still stays on, daily, with the outage reason preserved.
    expect(getAutomation(db, automation.id)).toMatchObject({
      enabled: true,
      pauseReason: "outage",
      consecutiveFailures: 11,
      nextRunAt: null,
      retryAt: 11 + 24 * 60 * 60_000,
      lastError: "HTTP 504: command_timeout",
    });
  });

  it("enforces one running execution per automation", () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000);
    const first = claimAutomationScheduledRun(db, {
      automationId: automation.id,
      expectedNextRunAt: 1000,
      newNextRunAt: 2000,
      now: 1000,
    });
    if (!first.advanced) throw new Error("first claim failed");

    const overlapping = claimAutomationScheduledRun(db, {
      automationId: automation.id,
      expectedNextRunAt: 2000,
      newNextRunAt: 3000,
      now: 2000,
    });
    const manual = createManualRun(db, {
      automationId: automation.id,
      runMode: "agent",
      now: 2000,
    });

    expect(overlapping.advanced).toBe(false);
    expect(manual.deduped).toBe(true);
    expect(manual.run.id).toBe(first.run.id);
    expect(getRunningAutomationRun(db, automation.id)?.id).toBe(first.run.id);
  });

  it("enforces single-flight at the database boundary", () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000);
    createManualRun(db, {
      automationId: automation.id,
      runMode: "agent",
      now: 1000,
    });

    expect(() =>
      db
        .prepare(
          `INSERT INTO automation_runs (
             id, automation_id, run_mode, status, trigger,
             scheduled_for, started_at
           ) VALUES (
             'run_overlap', ?, 'agent', 'running', 'manual', 1001, 1001
           )`,
        )
        .run(automation.id),
    ).toThrow();
  });

  it("resets consecutive failures after a successful run", () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000);
    const first = claimAutomationScheduledRun(db, {
      automationId: automation.id,
      expectedNextRunAt: 1000,
      newNextRunAt: 2000,
      now: 1000,
    });
    if (!first.advanced) throw new Error("first claim failed");
    closeAutomationRun(db, {
      runId: first.run.id,
      status: "failed",
      error: "dispatch failed",
      now: 1001,
    });
    const retryAt = getAutomation(db, automation.id)?.nextRunAt;
    if (retryAt === null || retryAt === undefined) {
      throw new Error("retry was not scheduled");
    }
    const retry = claimAutomationScheduledRun(db, {
      automationId: automation.id,
      expectedNextRunAt: retryAt,
      newNextRunAt: retryAt + 60_000,
      now: retryAt,
    });
    if (!retry.advanced) throw new Error("retry claim failed");
    closeAutomationRun(db, {
      runId: retry.run.id,
      status: "succeeded",
      now: retryAt + 1,
    });

    expect(getAutomation(db, automation.id)?.consecutiveFailures).toBe(0);
  });

  it("resets consecutive failures when a scheduled tick is skipped", () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000);
    const failed = claimAutomationScheduledRun(db, {
      automationId: automation.id,
      expectedNextRunAt: 1000,
      newNextRunAt: 2000,
      now: 1000,
    });
    if (!failed.advanced) throw new Error("claim failed");
    closeAutomationRun(db, {
      runId: failed.run.id,
      status: "failed",
      error: "transient failure",
      now: 1001,
    });
    const retryAt = getAutomation(db, automation.id)?.nextRunAt;
    if (retryAt === null || retryAt === undefined) {
      throw new Error("retry was not scheduled");
    }

    const skipped = claimAutomationScheduledRun(db, {
      automationId: automation.id,
      expectedNextRunAt: retryAt,
      newNextRunAt: retryAt + 60_000,
      skipReason: "nothing to do",
      now: retryAt,
    });

    expect(skipped.advanced).toBe(true);
    expect(skipped.advanced && skipped.run.status).toBe("skipped");
    expect(getAutomation(db, automation.id)?.consecutiveFailures).toBe(0);
    expect(getAutomation(db, automation.id)?.lastError).toBeNull();
  });

  it("does not re-arm one-shot automations after dispatch failure", () => {
    const db = createTestDb();
    const automation = createOnceAutomation(db, 1000);
    const claim = claimAutomationScheduledRun(db, {
      automationId: automation.id,
      expectedNextRunAt: 1000,
      newNextRunAt: null,
      now: 1000,
    });
    if (!claim.advanced) throw new Error("claim failed");
    closeAutomationRun(db, {
      runId: claim.run.id,
      status: "failed",
      error: "dispatch failed",
      now: 1001,
    });
    const restored = getAutomation(db, automation.id);
    expect(restored?.enabled).toBe(false);
    expect(restored?.nextRunAt).toBeNull();
    expect(restored?.runCount).toBe(1);
    expect(restored?.consecutiveFailures).toBe(1);
    expect(restored?.lastRunStatus).toBe("failed");

    // A failed login of a repeating loop's own agent holds it, uncounted, until a turn of that agent works; it goes on
    // from its next slot. A one-time loop's run, or one on another agent, fails as above (#609).
    const signIn = (id: string, once: boolean, providerId = "codex") => {
      if (once) createOnceAutomation(db, 1000, id);
      else createScheduledAutomation(db, 1000, id);
      const run = claimAutomationScheduledRun(db, {
        automationId: id,
        expectedNextRunAt: 1000,
        newNextRunAt: once ? null : 60_000,
        now: 1000,
      });
      if (!run.advanced) throw new Error("claim failed");
      closeRunForSignIn(db, {
        runId: run.run.id,
        threadId: "thr_1",
        providerId,
        error: "OAuth session expired",
        now: 1001,
      });
    };
    signIn("auto_signin", true);
    signIn("auto_daily", false);
    signIn("auto_fallback", false, "claude-code");
    expect(getAutomation(db, "auto_signin")).toMatchObject({
      enabled: false,
      consecutiveFailures: 1,
      lastRunStatus: "failed",
    });
    expect(getAutomation(db, "auto_fallback")).toMatchObject({
      enabled: true,
      consecutiveFailures: 1,
      lastRunStatus: "failed",
    });
    expect(releaseSignInHolds(db, "claude-code", 1002)).toEqual([]);
    expect(getAutomation(db, "auto_daily")).toMatchObject({
      enabled: false,
      consecutiveFailures: 0,
    });
    expect(releaseSignInHolds(db, "codex", 1002)).toEqual(["proj_test"]);
    expect(getAutomation(db, "auto_daily")).toMatchObject({
      enabled: true,
      nextRunAt: 60_000,
      lastError: null,
    });
  });

  it("reads a Pi or ACP failed login from its own words only when the failure is untyped (#609)", () => {
    const pi =
      "Command thread.start failed: No API key found for anthropic.\n\nUse /login to log into a provider.";
    const start = "Command thread.start failed: ";
    const exited = `${start}ACP agent "cursor-agent" exited (code 1, signal null): `;
    const hint = (command: string) =>
      `Run \`${command}\` on the machine to sign in.`;
    // As the ACP bridge and the server report them.
    const cases: Array<[string, string, string | null, boolean]> = [
      ["pi", pi, null, true],
      ["pi", `Run '/login anthropic' to re-authenticate.`, null, true],
      [
        "acp-cursor",
        `${start}Authentication required. ${hint("cursor-agent login")}`,
        null,
        true,
      ],
      [
        "acp-grok",
        `${start}Authentication required: no auth method id provided. ${hint("grok login")}`,
        null,
        true,
      ],
      [
        "acp-cursor",
        `${start}Authentication required: run cursor-agent login`,
        null,
        true,
      ],
      // The agent exited during startup: the bridge's exit line comes first, then the agent's own stderr.
      [
        "acp-cursor",
        `${exited}Error: Authentication required. Run 'agent login'. ${hint("cursor-agent login")}`,
        null,
        true,
      ],
      [
        "acp-cursor",
        `${exited}Segfault\nAuthentication required. Run 'agent login'. ${hint("cursor-agent login")}`,
        null,
        false,
      ],
      // A proxy's or an MCP server's auth error, an agent with no login command, other words or agents, a 403.
      ["acp-cursor", `${start}407 Proxy Authentication Required`, null, false],
      // Other words after it: the server's sign-in hint isn't the agent's.
      [
        "acp-cursor",
        `${start}Authentication required for MCP server github. ${hint("cursor-agent login")}`,
        null,
        false,
      ],
      [
        "acp-cursor",
        `${start}Authentication required. Run 'claude /login'. ${hint("cursor-agent login")}`,
        null,
        false,
      ],
      [
        "acp-cursor",
        `${start}MCP server github: Authentication required. Run gh auth login. ${hint("cursor-agent login")}`,
        null,
        false,
      ],
      ["acp-opencode", `${start}Authentication required`, null, false],
      ["pi", "Command turn.submit failed: fetch failed", null, false],
      [
        "claude-code",
        `${start}Authentication required: run agent login`,
        null,
        false,
      ],
      [
        "acp-grok",
        `${start}Authentication required (403). ${hint("grok login")}`,
        null,
        false,
      ],
      // A typed failure keeps its type, 403s included.
      ["acp-grok", "403 workspace denied", "unauthorized", true],
      ["pi", pi, "rate-limit", false],
    ];
    for (const [providerId, error, category, held] of cases) {
      const errorInfo = category ? { category } : null;
      expect(
        failedOnSignIn(
          { providerId, executionTarget: "local" },
          error,
          errorInfo,
        ),
        error,
      ).toBe(held);
    }
    expect(
      failedOnSignIn({ providerId: "pi", executionTarget: "cloud" }, pi, null),
    ).toBe(false);
  });

  it("settles a failed login's run with the reads of any failed run, held or not (#609)", () => {
    const selects: string[] = [];
    const db = new Database(":memory:", {
      verbose: (sql) => {
        if (/^\s*SELECT/u.test(String(sql))) selects.push(String(sql));
      },
    });
    for (const migration of migrations) db.exec(migration);
    createOnceAutomation(db, 1000);
    for (const id of ["auto_plain", "auto_other"])
      createScheduledAutomation(db, 1000, id);
    createScheduledAutomation(db, 1000, "auto_turns", undefined, {
      agents: [
        { providerId: "codex", model: "gpt-5" },
        { providerId: "claude-code", model: "opus" },
      ],
    });
    createScheduledAutomation(db, 1000, "auto_held", undefined, {
      providerId: "acp-grok",
    });
    const reads = (id: string, signIn?: string) => {
      const claim = claimAutomationScheduledRun(db, {
        automationId: id,
        expectedNextRunAt: 1000,
        newNextRunAt: id === "auto_once" ? null : 60_000,
        now: 1000,
      });
      if (!claim.advanced) throw new Error("claim failed");
      selects.length = 0;
      closeAutomationRun(db, {
        runId: claim.run.id,
        status: "failed",
        error: "OAuth session expired",
        threadId: "thr_1",
        now: 1001,
        ...(signIn === undefined ? {} : { signIn }),
      });
      return selects.length;
    };
    const plain = reads("auto_plain");
    // One-time, take-turns and fallback runs fail as any other; the loop's own agent holds it.
    expect([
      reads("auto_once", "codex"),
      reads("auto_turns", "codex"),
      reads("auto_other", "claude-code"),
      reads("auto_held", "acp-grok"),
    ]).toEqual([plain, plain, plain, plain]);
    expect(getAutomation(db, "auto_other")).toMatchObject({
      enabled: true,
      consecutiveFailures: 1,
    });
    expect(getAutomation(db, "auto_held")).toMatchObject({
      enabled: false,
      pauseReason: "sign_in",
      consecutiveFailures: 0,
      lastError: "Sign in to Grok again. OAuth session expired",
    });
  });

  it("does not claim due agent automations when no host is connected", async () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000);
    const room = {
      sdk: {
        projects: { list: async () => [], get: async () => ({}) },
        hosts: {
          list: async () => [
            {
              id: "host_test",
              name: "host",
              status: "disconnected",
              lastSeenAt: null,
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        },
        threads: {
          get: async () => {
            throw new Error("not expected");
          },
          send: async () => {
            throw new Error("not expected");
          },
          spawn: async () => {
            throw new Error("not expected");
          },
        },
      },
      realtime: { publish: vi.fn() },
      log: {
        debug: () => undefined,
        error: () => undefined,
        info: () => undefined,
        warn: () => undefined,
      },
    };

    for (const now of [1000, 16_000])
      await sweepDueAutomations(room, db, {
        pluginDataDir: "/tmp",
        serverUrl: "http://127.0.0.1:38886",
        now,
      });

    expect(getAutomation(db, automation.id)?.runCount).toBe(0);
    expect(
      listAutomationRuns(db, { automationId: automation.id, limit: 10 }),
    ).toHaveLength(0);
    // It says why, and tells an open app once, not every sweep (#4321); a pause hides it before the next sweep.
    expect(loopWaitingReason(db, getAutomation(db, automation.id)!)).toBe(
      "no host connected",
    );
    expect(room.realtime.publish).toHaveBeenCalledTimes(1);
    setAutomationEnabled(db, {
      projectId: "proj_test",
      automationId: automation.id,
      enabled: false,
      nextRunAt: null,
    });
    expect(
      loopWaitingReason(db, getAutomation(db, automation.id)!),
    ).toBeUndefined();
  });

  it("says why a due loop it couldn't start waits, and tells an open app once, not when its reason changes (#4321)", async () => {
    const db = createTestDb();
    createAutomation(db, {
      id: "auto_a",
      projectId: "proj_test",
      name: "same thread",
      enabled: true,
      origin: "human",
      createdByThreadId: null,
      nextRunAt: 1000,
      trigger: { triggerType: "schedule", cron: "0 * * * *", timezone: "UTC" },
      runMode: "agent",
      execution: {
        mode: "agent",
        prompt: "check",
        providerId: "codex",
        model: "m",
        reasoningLevel: "medium",
        permissionMode: "full",
        environment: { type: "project-default" },
        targetThreadId: "thr_loop",
      },
    } as never);
    let reads = 0;
    let busy = false;
    const get = () => {
      if (busy)
        return Promise.resolve({
          ...{ id: "thr_loop", status: "active", providerId: "acp-cursor" },
          ...{ archivedAt: null, deletedAt: null },
        });
      throw new Error(`read ${++reads} failed\n    at stack`);
    };
    const publish = vi.fn();
    const base = createAutomationServiceRoom();
    const room = {
      ...base,
      realtime: { publish },
      sdk: {
        ...base.sdk,
        hosts: { list: async () => [{ status: "connected" }] },
        threads: { ...base.sdk.threads, get },
      },
    } as never;
    const sweep = (now: number) =>
      sweepDueAutomations(room, db, {
        pluginDataDir: "/tmp",
        serverUrl: "",
        now,
      });
    for (const now of [1000, 61_000]) await sweep(now);
    expect(loopWaitingReason(db, getAutomation(db, "auto_a")!)).toBe(
      "couldn't start: read 2 failed",
    );
    // A new reason for the same run time sends no signal: a catch-up can change it every sweep.
    busy = true;
    await sweep(121_000);
    expect(loopWaitingReason(db, getAutomation(db, "auto_a")!)).toBe(
      "its thread is busy",
    );
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("starts overdue loops one a minute without delaying on-time ones (#609)", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    onTestFinished(() => void vi.useRealTimers());
    const db = createTestDb();
    const now = 10 * 3_600_000;
    const overdue = Array.from({ length: 120 }, (_, i) => `auto_old_${i}`);
    overdue.forEach((id, i) =>
      createScheduledAutomation(db, now - 3_600_000 + i, id),
    );
    createScheduledAutomation(db, now - 1_000, "auto_on_time");
    // A missed wake runs at once, past the first 100 missed loops too, and takes no loop's minute (#4321).
    createOnceAutomation(db, now - 1_800_000, "auto_wake");
    createScheduledAutomation(db, now - 600_000, "auto_slow");
    const slowRun = createManualRun(db, {
      automationId: "auto_slow",
      runMode: "agent",
      now: now - 600_000,
    }).run;
    closeAutomationRun(db, {
      runId: slowRun.id,
      status: "succeeded",
      now: now - 5_000,
    });
    let spawned = 0;
    const notExpected = async () => {
      throw new Error("not expected");
    };
    const room = {
      sdk: {
        projects: {
          list: async () => [{ id: "proj_test" }],
          get: async () => ({}),
        },
        hosts: {
          list: async () => [
            {
              id: "host_test",
              name: "host",
              status: "connected",
              lastSeenAt: null,
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        },
        threads: {
          get: notExpected,
          send: notExpected,
          spawn: async () => ({
            id: `thr_${++spawned}`,
            status: "active",
            archivedAt: null,
            deletedAt: null,
          }),
        },
      },
      realtime: { publish: () => undefined },
      log: {
        debug: () => undefined,
        error: () => undefined,
        info: () => undefined,
        warn: () => undefined,
      },
    };
    const runs = (id: string) =>
      listAutomationRuns(db, { automationId: id, limit: 5 }).length;
    const overdueStarted = () =>
      overdue.reduce((total, id) => total + runs(id), 0);
    // The spacing counts real elapsed time, so the wall clock (`at`) can step back after a wake (#1588).
    const sweep = (at: number, elapsed: number) => {
      vi.advanceTimersByTime(elapsed);
      return sweepDueAutomations(room, db, {
        pluginDataDir: "/tmp",
        serverUrl: "http://127.0.0.1:38886",
        now: at,
      });
    };

    await sweep(now, 0);
    expect(runs("auto_on_time")).toBe(1);
    expect(runs("auto_wake")).toBe(1);
    expect(runs("auto_slow")).toBe(2);
    expect(overdueStarted()).toBe(1);
    const waits = (id: string) => loopWaitingReason(db, getAutomation(db, id)!);
    expect([waits("auto_old_0"), waits("auto_old_1")]).toEqual([
      undefined,
      expect.stringMatching(/^missed its time/),
    ]);
    for (const [at, elapsed, started] of [
      [now + 30_000, 30_000, 1],
      [now + 90_000, 60_000, 2],
      [now + 60_000, 10_000, 2],
      [now + 30_000, 50_000, 3],
      // A Linux suspend pauses the monotonic clock: the wall clock's minute still frees the next one.
      [now + 2 * 3_600_000, 0, 4],
    ] as const) {
      await sweep(at, elapsed);
      expect(overdueStarted()).toBe(started);
    }
  });

  // A failed loop thread can come back on its own: provider-retry re-runs a turn an app restart cut 5 s later (#887).
  it.each([
    ["still active", "active", 0, ["thr_1"]],
    ["active past the cap", "active", RECOVERY_WAIT_MS, ["thr_1", "thr_2"]],
    ["idle", "idle", 0, ["thr_1", "thr_2"]],
    ["error", "error", 0, ["thr_1", "thr_2"]],
    // A failed thread with a queued retry (internet-watch, provider-retry) will run again on its own (#2454).
    ["error with a queued retry", "error+retry", 0, ["thr_1"]],
    ["error with a retry mid-send", "error+sending", 0, ["thr_1"]],
    ["error with a retry whose send failed", "error+retry+failed", 0, ["thr_1", "thr_2"]],
    ["archived with a queued retry", "error+retry+archived", 0, ["thr_1", "thr_2"]],
    // A newer run skipped for sign-in hides nothing: once sign-in works, its next run still waits (#4167).
    [
      "error with a queued retry under a sign-in skip",
      "error+retry+signin",
      0,
      ["thr_1", "thr_2"],
    ],
    // Agents that take turns, or a limit retry the loop hands to the other provider: the next run goes, as before.
    ["error with a queued retry, agents taking turns", "error+retry+rotating", 0, ["thr_1", "thr_2"]],
    ["error with a limit retry", "error+retry+limit", 0, ["thr_1", "thr_2"]],
    // A finished run's thread can work on too: a child reports back or a person continues it (#1279).
    ["active after a finished run", "active", 0, ["thr_1"], "idle"],
    // A failed run's thread that came back and finished did its slot's work: a daily loop's retry would redo it (#1443).
    [
      "back after a failure, before the next slot",
      "active",
      0,
      ["thr_1"],
      "failed",
      "0 9 * * *",
    ],
    // Unless that thread reported that it failed: then its retry runs, as before (#1443).
    [
      "back after a failure it reported",
      "active",
      0,
      ["thr_1"],
      "failed",
      "0 9 * * *",
      "failed",
    ],
    // A run whose agent reported failed, here with a --next before its slot: a website read that fails or finds none
    // can't recover it (#4299).
    [
      "back after a run it reported failed, with no report from the website",
      "active",
      0,
      ["thr_1"],
      "idle",
      "0 9 * * *",
      "here",
    ],
  ] as const)(
    "a loop's next run when its last run's thread is %s (#887, #1279)",
    async (
      _name,
      status,
      wait,
      atRetry,
      ended: "idle" | "failed" = "failed",
      cron?: string,
      reported?: string,
    ) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1000);
      onTestFinished(() => void vi.useRealTimers());
      const db = createTestDb();
      const automation = createScheduledAutomation(db, 1000, "auto_test", cron);
      if (status.includes("rotating")) {
        const agents = [{ providerId: "codex", model: "gpt-5", reasoningLevel: "medium" }, { providerId: "codex", model: "gpt-6.1-sol", reasoningLevel: "medium" }];
        db.prepare("UPDATE automations SET execution = json_set(execution, '$.agents', json(?))").run(JSON.stringify(agents));
      }
      const spawned: string[] = [];
      let threadStatus: string = "active";
      const room = {
        sdk: {
          projects: {
            list: async () => [{ id: "proj_test" }],
            get: async () => ({}),
          },
          hosts: { list: async () => [{ id: "host_test", status: "connected" }] },
          threads: {
            get: async ({ threadId }: { threadId: string }) => ({
              id: threadId,
              status: threadStatus.split("+")[0],
              archivedAt: threadStatus.includes("archived") ? 1 : null,
              deletedAt: null,
              dispatchingMessageCount: threadStatus.includes("sending") ? 1 : 0,
            }),
            queue: {
              list: async () =>
                threadStatus.includes("retry")
                  ? [
                      {
                        id: "q_1",
                        threadId: "thr_1",
                        failureReason: threadStatus.includes("failed") ? "Could not send." : null,
                        payload: { kind: "retry", reason: threadStatus.includes("limit") ? "Rate limited" : "Internet dropped" },
                      },
                    ]
                  : [],
            },
            send: async () => {
              throw new Error("not expected");
            },
            spawn: async () => {
              spawned.push(`thr_${spawned.length + 1}`);
              return { id: spawned.at(-1), status: "active", archivedAt: null, deletedAt: null };
            },
          },
          cloudroom: {
            automations: async ({ runs }: { runs: string[] }) => ({
              reports:
                reported && reported !== "here"
                  ? runs.map((request) => ({
                      request,
                      thread_id: "thr_1",
                      outcome: reported,
                      reason: null,
                    }))
                  : [],
            }),
          } as never,
        },
        realtime: { publish: () => undefined },
        log: { debug: () => undefined, error: () => undefined, info: () => undefined, warn: () => undefined },
      };
      const sweep = (now: number) =>
        sweepDueAutomations(room, db, { pluginDataDir: "/tmp", serverUrl: "http://127.0.0.1:38886", now });

      await sweep(1000);
      if (reported === "here")
        await createAutomationService({
          ...{ bb: room as never, db, pluginDataDir: "/tmp", serverUrl: "" },
        }).report({
          ...{ threadId: "thr_1", outcome: "failed", confidence: "high" },
          ...{ reason: "broke", actions: [], nextMs: 3_600_000 },
        });
      await closeAutomationRunForSettledThread(room, db, {
        threadId: "thr_1",
        status: ended,
        error: "host daemon restarted",
      });
      if (status.includes("signin")) {
        threadStatus = "error";
        await sweep(getAutomation(db, automation.id)!.nextRunAt!);
        await closeAutomationRunForSettledThread(room, db, {
          threadId: "thr_2",
          status: "failed",
          error: "OAuth session expired",
          signIn: "codex",
        });
        releaseSignInHolds(db, "codex", Date.now());
      }
      threadStatus = status;
      const retryAt = getAutomation(db, automation.id)!.nextRunAt! + wait;
      const before = spawned.length;
      await sweep(retryAt);
      expect(spawned).toEqual(atRetry);
      // Held and still due, it says why (#4321).
      const held = getAutomation(db, automation.id)!;
      expect(loopWaitingReason(db, held)).toBe(
        spawned.length === before && held.nextRunAt === retryAt
          ? "its last run's thread is still working (up to 6 hours)"
          : undefined,
      );

      // Once the old thread settles, the waiting retry runs as before, unless it redoes a recovered run's slot.
      threadStatus = "idle";
      await sweep(retryAt + 10_000);
      expect(spawned).toEqual(
        cron && !reported
          ? ["thr_1"]
          : ["thr_1", "thr_2", ...(status.includes("signin") ? ["thr_3"] : [])],
      );
    },
  );

  // A same-thread loop's failed run waits while its thread still works on the run's own message, and a turn that took
  // it and completed recovers the run, so its daily slot never fires again. A person's own turns never count (#3488).
  it.each([
    ["its retry waits", "error", "", "retry req_1", 1],
    ["its limit retry waits", "error", "", "limit req_1", 1],
    ["its retry is being sent", "error+sending", "", "", 1],
    ["its retry runs", "active", "req_r", "", 1],
    ["its queued message waits", "error", "", "inline", 1],
    ["its queued message Stop paused", "error", "", "inline paused", 2],
    ["its retry completed", "idle", "req_r completed", "", 1],
    ["a person's turn completed", "idle", "req_user completed", "", 2],
    ["a person's turn runs", "active", "req_user", "", 2],
    ["a person's turn's retry waits", "error", "", "retry req_user", 2],
  ] as const)("a same-thread loop's failed run when %s (#3488)", async (_name, status, newest, queued, sends) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1000);
    onTestFinished(() => void vi.useRealTimers());
    const db = createTestDb();
    createAutomation(db, {
      id: "auto_a", projectId: "proj_test", name: "daily", enabled: true, origin: "human", createdByThreadId: null, nextRunAt: 1000,
      trigger: { triggerType: "schedule", cron: "0 6 * * *", timezone: "UTC" }, runMode: "agent",
      execution: { mode: "agent", prompt: "check", providerId: "claude-code", model: "opus", reasoningLevel: "medium", permissionMode: "full", environment: { type: "project-default" }, targetThreadId: "thr_loop" },
    } as never);
    const turn = (t: string, id: string, end?: string) => [
      ...(end ? [{ type: "turn/completed", scope: { turnId: t }, data: { status: end } }] : []),
      { type: "turn/input/accepted", scope: { turnId: t }, data: { clientRequestId: id } },
      { type: "turn/started", scope: { turnId: t }, data: {} },
    ];
    const record = (requestId: string, data = {}) => ({ type: "client/turn/requested", scope: {}, data: { requestId, input: [], ...data } });
    const [kind, of] = queued.split(" ");
    let threadStatus = "idle";
    let events: unknown[] = [];
    let sent = 0;
    const base = createAutomationServiceRoom();
    const threads = {
      ...base.sdk.threads,
      get: async () => ({ id: "thr_loop", status: threadStatus.split("+")[0], archivedAt: null, deletedAt: null, dispatchingMessageCount: threadStatus.includes("sending") ? 1 : 0 }),
      send: async () =>
        kind === "inline"
          ? (sent++, { ok: true, delivery: "queued", queuedMessage: { id: "q_b", content: [{ type: "text", text: "loop" }] } })
          : { ok: true, delivery: "sent", requestId: `req_${++sent}` },
      queue: {
        list: async () =>
          kind
            ? [{ id: kind === "inline" ? "q_b" : "q_r", threadId: "thr_loop", failureReason: null, pausedByStop: of === "paused", payload: kind === "inline" ? { kind } : { kind: "retry", retryOfTurnRequestId: of, reason: kind === "limit" ? "Rate limited" : "Provider overloaded" } }]
            : [],
      },
      events: { list: async () => events },
    };
    const room = { ...base, sdk: { ...base.sdk, hosts: { list: async () => [{ status: "connected" }] }, threads } } as never;
    const sweep = (now: number) => sweepDueAutomations(room, db, { pluginDataDir: "/tmp", serverUrl: "", now });

    await sweep(1000);
    // Its turn fails, then the thread goes on: provider-retry re-runs it, or a person sends their own message.
    events = [...turn("t1", "req_1", "failed"), record("req_1")];
    await closeAutomationRunForSettledThread(room, db, { threadId: "thr_loop", status: "failed", error: "Overloaded" });
    const [request, end] = newest.split(" ");
    if (request)
      events = [...turn("t2", request, end), record(request, request === "req_r" ? { retryOfRequestId: "req_1", queuedMessageId: "q_r" } : {}), ...events];
    threadStatus = status;
    const retryAt = getAutomation(db, "auto_a")!.nextRunAt!;
    await sweep(retryAt);
    expect(sent).toBe(sends);
    // Held, it is still due; recovered or run again, it waits for tomorrow's 6:00.
    expect(getAutomation(db, "auto_a")!.nextRunAt).toBe(sends === 1 && end !== "completed" ? retryAt : 6 * 3_600_000);
    // Held, it says why (#4321).
    expect(loopWaitingReason(db, getAutomation(db, "auto_a")!)).toBe(
      sends === 1 && end !== "completed"
        ? "its thread still works on its last run"
        : undefined,
    );
  });

  it("keeps automations of hidden or unlisted projects and pauses those of deleted ones", async () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000);
    const second = createScheduledAutomation(db, 1000, "auto_second");
    let hiddenProjects = [{ id: "proj_test" }];
    let lookup: Error | null = null;
    let gets = 0;
    const notExpected = async () => {
      throw new Error("not expected");
    };
    const room = {
      sdk: {
        projects: {
          list: async ({ hidden }: { hidden?: boolean }) =>
            hidden ? hiddenProjects : [{ id: "proj_personal" }],
          get: async ({ projectId }: { projectId: string }) => {
            gets++;
            if (lookup) throw lookup;
            return { id: projectId };
          },
        },
        hosts: { list: async () => [] },
        threads: { get: notExpected, send: notExpected, spawn: notExpected },
      },
      realtime: { publish: () => undefined },
      log: {
        debug: () => undefined,
        error: () => undefined,
        info: () => undefined,
        warn: () => undefined,
      },
    };
    const sweep = () =>
      sweepDueAutomations(room, db, {
        pluginDataDir: "/tmp",
        serverUrl: "http://127.0.0.1:38886",
        now: 1000,
      });

    await sweep();
    expect(getAutomation(db, automation.id)).toMatchObject({
      enabled: true,
      lastError: null,
    });

    // Both lists omit it, but only a lookup that says it's gone pauses (#3279): a live project or an unclear answer runs.
    hiddenProjects = [];
    await sweep();
    expect(gets).toBe(1); // One lookup for both of the project's due loops.
    lookup = Object.assign(new Error("timed out"), {
      status: 503,
      code: "unavailable",
    });
    await sweep();
    expect(getAutomation(db, automation.id)).toMatchObject({
      enabled: true,
      nextRunAt: 1000,
      lastError: null,
    });

    lookup = Object.assign(new Error("Project not found"), {
      status: 404,
      code: "project_not_found",
    });
    await sweep();
    expect(getAutomation(db, automation.id)).toMatchObject({
      enabled: false,
      lastError: "Paused because its project was deleted",
    });
    expect(getAutomation(db, second.id)).toMatchObject({ enabled: false });
    expect(gets).toBe(3);
  });

  it("does not repeatedly select degraded agent executions for sweeping", () => {
    const db = createTestDb();
    const emptyPrompt = createScheduledAutomation(db, 1000, "auto_empty");
    const invalidJson = createScheduledAutomation(db, 1000, "auto_invalid");
    const healthy = createScheduledAutomation(db, 1000, "auto_healthy");
    db.prepare("UPDATE automations SET execution = ? WHERE id = ?").run(
      JSON.stringify({
        mode: "agent",
        prompt: "",
        providerId: "codex",
        model: "gpt-5",
        reasoningLevel: "medium",
        permissionMode: "accept-edits",
        environment: { type: "project-default" },
      }),
      emptyPrompt.id,
    );
    db.prepare("UPDATE automations SET execution = ? WHERE id = ?").run(
      "not json",
      invalidJson.id,
    );

    expect(
      listDueAutomations(db, { now: 1000, limit: 100 }).map(
        (automation) => automation.id,
      ),
    ).toEqual([healthy.id]);
    expect(getAutomation(db, emptyPrompt.id)).toMatchObject({
      enabled: true,
      nextRunAt: 1000,
    });
    expect(getAutomation(db, invalidJson.id)).toMatchObject({
      enabled: true,
      nextRunAt: 1000,
    });
  });

  it("finds healthy due work after a full batch of malformed rows", () => {
    const db = createTestDb();
    const updateExecution = db.prepare(
      "UPDATE automations SET execution = ?, created_at = 1 WHERE id = ?",
    );
    for (let index = 0; index < 100; index += 1) {
      const id = `auto_invalid_${index.toString().padStart(3, "0")}`;
      createScheduledAutomation(db, 1000, id);
      updateExecution.run(
        JSON.stringify({ mode: "agent", prompt: "incomplete" }),
        id,
      );
    }
    const healthy = createScheduledAutomation(db, 1000, "auto_healthy");
    db.prepare("UPDATE automations SET created_at = 2 WHERE id = ?").run(
      healthy.id,
    );

    expect(
      listDueAutomations(db, { now: 1000, limit: 100 }).map(
        (automation) => automation.id,
      ),
    ).toEqual([healthy.id]);
  });

  it("rejects denormalized fields that disagree with stored JSON", () => {
    const mismatches = [
      "UPDATE automations SET trigger_type = 'once' WHERE id = ?",
      "UPDATE automations SET run_mode = 'script' WHERE id = ?",
      "UPDATE automations SET target_thread_id = 'thr_other' WHERE id = ?",
    ];

    for (const mismatch of mismatches) {
      const db = createTestDb();
      const automation = createScheduledAutomation(db, 1000);
      db.prepare(mismatch).run(automation.id);
      const row = getAutomation(db, automation.id);
      expect(row).not.toBeNull();
      if (row === null) throw new Error("Expected stored automation");

      expect(decodeAutomationRow(row).automation).toEqual({
        id: automation.id,
        projectId: automation.projectId,
        name: automation.name,
        problem: "invalid-stored-data",
      });
    }
  });

  it("dedupes manual runs by idempotency key", () => {
    const db = createTestDb();
    createScheduledAutomation(db, 1000);
    const first = createManualRun(db, {
      automationId: "auto_test",
      runMode: "agent",
      idempotencyKey: "same",
      now: 2000,
    });
    const second = createManualRun(db, {
      automationId: "auto_test",
      runMode: "agent",
      idempotencyKey: "same",
      now: 3000,
    });
    expect(first.deduped).toBe(false);
    expect(second.deduped).toBe(true);
    expect(second.run.id).toBe(first.run.id);
  });

  it("records skipped script close state", () => {
    const db = createTestDb();
    createScheduledAutomation(db, 1000);
    const run = createManualRun(db, {
      automationId: "auto_test",
      runMode: "script",
      now: 1000,
    }).run;
    closeAutomationRun(db, {
      runId: run.id,
      status: "skipped",
      skipReason: "empty output",
      exitCode: 0,
      now: 1001,
    });
    const [closed] = listAutomationRuns(db, {
      automationId: "auto_test",
      limit: 1,
    });
    expect(closed?.status).toBe("skipped");
    expect(closed?.skipReason).toBe("empty output");
  });
});

describe("automation service", () => {
  it("validates project availability before creating an automation", async () => {
    const db = createTestDb();
    const room = {
      sdk: {
        projects: {
          get: async () => {
            throw new Error("Project not found");
          },
          list: async () => [],
        },
        providers: {
          list: async () => [],
        },
        threadSections: {
          list: async () => [],
        },
        threads: {
          get: async () => {
            throw new Error("not expected");
          },
          send: async () => {
            throw new Error("not expected");
          },
          spawn: async () => {
            throw new Error("not expected");
          },
        },
      },
      realtime: { publish: () => undefined },
      log: {
        debug: () => undefined,
        error: () => undefined,
        info: () => undefined,
        warn: () => undefined,
      },
    };
    const service = createAutomationService({
      bb: room,
      db,
      pluginDataDir: "/tmp",
      serverUrl: "http://127.0.0.1:38886",
    });

    await expect(
      service.create({
        projectId: "proj_missing",
        name: "Missing project",
        enabled: true,
        trigger: { triggerType: "once", runAt: Date.now() + 60_000 },
        execution: {
          mode: "agent",
          prompt: "hello",
          providerId: "codex",
          model: "gpt-5",
          reasoningLevel: "medium",
          permissionMode: "accept-edits",
          environment: { type: "project-default" },
        },
        origin: "human",
      }),
    ).rejects.toThrow("Project proj_missing is not available");
    expect(listAutomationsForProject(db, "proj_missing")).toHaveLength(0);
  });

  it("returns the waiting wake when the same one is asked for again (#3497)", async () => {
    const db = createTestDb();
    const service = createAutomationService({
      bb: createAutomationServiceRoom(),
      db,
      pluginDataDir: "/tmp",
      serverUrl: "",
    });
    const runAt = Date.now() + 3_600_000;
    const wake = (
      change: {
        name?: string;
        prompt?: string;
        runAt?: number;
        thread?: string;
        priority?: number;
      } = {},
    ) =>
      service.create({
        projectId: "proj_test",
        name: change.name ?? "Wake: retry after the plan limit",
        enabled: true,
        trigger: { triggerType: "once", runAt: change.runAt ?? runAt },
        execution: {
          mode: "agent",
          prompt: change.prompt ?? "Continue.",
          providerId: "codex",
          model: "gpt-5",
          reasoningLevel: "medium",
          permissionMode: "full",
          environment: { type: "project-default" },
          targetThreadId: change.thread ?? "thr_me",
        },
        origin: "app",
        createdByThreadId: "thr_me",
        ...(change.priority === undefined ? {} : { priority: change.priority }),
      });
    const first = await wake();
    expect((await wake()).id).toBe(first.id);
    // Another time, name, prompt, thread or saved setting is another wake, and so is the same one once it ran.
    for (const change of [
      { runAt: runAt + 1 },
      { name: "Wake: other" },
      { prompt: "Other." },
      { thread: "thr_b" },
      { priority: 1 },
    ]) {
      expect((await wake(change)).id).not.toBe(first.id);
    }
    setAutomationEnabled(db, {
      projectId: "proj_test",
      automationId: first.id,
      enabled: false,
      nextRunAt: null,
    });
    expect((await wake()).id).not.toBe(first.id);
    expect(listAutomationsForProject(db, "proj_test")).toHaveLength(7);
  });

  it("refuses a new model that lacks the reasoning level the loop keeps (#4498)", async () => {
    const efforts = (...levels: string[]) => levels.map((reasoningEffort) => ({ reasoningEffort, description: "" }));
    const models = [
      { model: "claude-fable-5-2", supportedReasoningEfforts: efforts("low", "medium", "high", "xhigh", "max") },
      { model: "claude-haiku-5-5", supportedReasoningEfforts: efforts("low") },
      { model: "claude-plain", supportedReasoningEfforts: [] },
    ];
    let modelLoadError: object | null = null;
    let hold: Promise<void> | null = null;
    const base = createAutomationServiceRoom();
    const system = { config: async () => ({ generalSettings: {} }), executionOptions: async () => {
      const wait = hold;
      hold = null;
      await wait;
      return { models, selectedOnlyModels: [], modelLoadError };
    } };
    const service = createAutomationService({ bb: { ...base, sdk: { ...base.sdk, system } } as never, db: createTestDb(), pluginDataDir: "/tmp", serverUrl: "" });
    const create = async (reasoningLevel: string, name = reasoningLevel) => (await service.create({
      projectId: "proj_test", name: `Sweep ${name}`, enabled: true, origin: "agent",
      trigger: { triggerType: "schedule", cron: "0 * * * *", timezone: "UTC" },
      execution: { mode: "agent", prompt: "hi", providerId: "claude-code", model: "claude-fable-5-2", reasoningLevel, permissionMode: "full", environment: { type: "project-default" } },
    } as never)).id;
    const update = (id: string, agent: object) => service.update({ projectId: "proj_test", automationId: id, agent } as never);
    const id = await create("max");
    await expect(update(id, { providerId: "claude-code", model: "claude-haiku-5-5" })).rejects.toThrow(
      "claude-haiku-5-5 doesn't offer the max reasoning level this loop keeps from its last model. Add --reasoning with one it offers: low.",
    );
    // A failed discovery's fallback list refuses nothing.
    modelLoadError = { code: "timeout" };
    await expect(update(await create("xhigh"), { model: "claude-haiku-5-5" })).resolves.toMatchObject({ execution: { model: "claude-haiku-5-5" } });
    modelLoadError = null;
    // Its level changed while the new model's levels were read, the update held in its catalog lookup.
    const race = async (model: string, level: string) => {
      const loop = await create("low", `${model} ${modelLoadError !== null}`);
      let release = () => {};
      hold = new Promise((resolve) => (release = resolve));
      const moved = update(loop, { model });
      await vi.waitFor(() => expect(hold).toBeNull());
      await update(loop, { reasoningLevel: level });
      release();
      return { loop, moved };
    };
    // A checked level is refused, never saved as Haiku at max.
    const raced = await race("claude-haiku-5-5", "max");
    await expect(raced.moved).rejects.toThrow("The loop changed while checking its model. Run the update again.");
    expect(service.list({ projectId: "proj_test" }).find((loop) => loop.id === raced.loop)).toMatchObject({ execution: { model: "claude-fable-5-2", reasoningLevel: "max" } });
    // A skipped check (failed discovery, or a model with no levels) saves as before: the new model at the level saved meanwhile.
    modelLoadError = { code: "timeout" };
    await expect((await race("claude-haiku-5-5", "high")).moved).resolves.toMatchObject({ execution: { model: "claude-haiku-5-5", reasoningLevel: "high" } });
    modelLoadError = null;
    await expect((await race("claude-plain", "high")).moved).resolves.toMatchObject({ execution: { model: "claude-plain", reasoningLevel: "high" } });
    await expect(update(id, { model: "claude-haiku-5-5", reasoningLevel: "low" })).resolves.toMatchObject({
      execution: { model: "claude-haiku-5-5", reasoningLevel: "low" },
    });
  });

  it("refuses a new loop model its provider doesn't list, but keeps a stored one (#3815)", async () => {
    const db = createTestDb();
    const queries: unknown[] = [];
    let duringCheck = () => {};
    const room = {
      ...createAutomationServiceRoom(),
      sdk: {
        ...createAutomationServiceRoom().sdk,
        system: {
          executionOptions: async (query: unknown) => {
            queries.push(query);
            duringCheck();
            return {
              models: [{ model: "gpt-5" }, { model: "gpt-5-mini" }],
              selectedOnlyModels: [],
              modelLoadError: null,
            };
          },
        },
      },
    } as never;
    const service = createAutomationService({
      bb: room,
      db,
      pluginDataDir: "/tmp",
      serverUrl: "",
    });
    const create = (
      model: string,
      environment: object = { type: "project-default" },
    ) =>
      service.create({
        projectId: "proj_test",
        name: "Wake",
        enabled: true,
        trigger: {
          triggerType: "schedule",
          cron: "0 * * * *",
          timezone: "UTC",
        },
        execution: {
          mode: "agent",
          prompt: "Continue.",
          providerId: "codex",
          model,
          reasoningLevel: "medium",
          permissionMode: "full",
          environment,
          ifChanged: {},
        },
        origin: "agent",
      } as never);
    await expect(create("openai/gpt-5")).rejects.toThrow(
      'Did you mean "gpt-5"?',
    );
    // This listing can't read an unmanaged folder.
    const host = (workspace: object) => ({
      type: "host",
      hostId: "host_a",
      workspace,
    });
    await expect(
      create("gpt-6", host({ type: "unmanaged", path: "/elsewhere" })),
    ).resolves.toBeDefined();
    // A personal workspace lists with no project folder, as thread create does.
    queries.length = 0;
    await create("gpt-5", host({ type: "personal" }));
    expect(queries).toEqual([{ hostId: "host_a", providerId: "codex" }]);

    const { id } = await create("gpt-5");
    const update = (agent: { model?: string; prompt?: string }) =>
      service.update({ projectId: "proj_test", automationId: id, agent });
    await expect(update({ model: "gpt-6" })).rejects.toThrow(
      "not offered by codex",
    );
    // A commit a run saves during the check is kept.
    const sha = "a".repeat(40);
    duringCheck = () =>
      db
        .prepare(
          `UPDATE automations SET execution = json_set(execution, '$.ifChanged.lastSha', '${sha}') WHERE id = ?`,
        )
        .run(id);
    await update({ model: "gpt-5-mini" });
    expect(JSON.parse(getAutomation(db, id)!.execution)).toMatchObject({
      model: "gpt-5-mini",
      ifChanged: { lastSha: sha },
    });
    // A loop saved before this check keeps its model through other edits.
    db.prepare(
      "UPDATE automations SET execution = json_set(execution, '$.model', 'gpt-6')",
    ).run();
    await expect(update({ prompt: "Again." })).resolves.toMatchObject({ id });
    // A same-thread loop or wake sends without a model, so it isn't checked.
    db.prepare(
      "UPDATE automations SET target_thread_id = 'thr_loop', execution = json_set(execution, '$.targetThreadId', 'thr_loop')",
    ).run();
    await expect(update({ model: "gpt-7" })).resolves.toMatchObject({ id });
  });

  it("rejects a Personal project loop in a folder thread creation would reject", async () => {
    const db = createTestDb();
    const room = createAutomationServiceRoom();
    const getProject = room.sdk.projects.get;
    room.sdk.projects.get = async (args) => ({
      ...(await getProject(args)),
      kind: "personal" as never,
    });
    const service = createAutomationService({
      bb: room,
      db,
      pluginDataDir: "/tmp",
      serverUrl: "http://127.0.0.1:38886",
    });
    const create = (environment: never) =>
      service.create({
        projectId: "proj_personal",
        name: "Personal",
        enabled: true,
        trigger: oneShotTrigger(),
        execution: {
          mode: "agent",
          prompt: "hello",
          providerId: "codex",
          model: "gpt-5",
          reasoningLevel: "medium",
          permissionMode: "accept-edits",
          environment,
        },
        origin: "agent",
      });

    await expect(
      create({
        type: "host",
        hostId: "host_1",
        workspace: { type: "unmanaged", path: "/Users/me/app" },
      } as never),
    ).rejects.toThrow("Personal project loops must use the personal workspace");
    expect(listAutomationsForProject(db, "proj_personal")).toHaveLength(0);
    await create({ type: "project-default" } as never);
    expect(listAutomationsForProject(db, "proj_personal")).toHaveLength(1);
  });

  it("clears stored script source after switching to agent execution", async () => {
    const db = createTestDb();
    const pluginDataDir = await mkdtemp(join(tmpdir(), "bb-auto-service-"));
    const automation = createAutomation(db, {
      id: "auto_script_to_agent",
      projectId: "proj_test",
      name: "Script to agent",
      enabled: true,
      trigger: oneShotTrigger(),
      runMode: "script",
      execution: {
        mode: "script",
        script: "echo old\n",
        timeoutMs: 120_000,
      },
      origin: "human",
      createdByThreadId: null,
      nextRunAt: Date.now() + 60_000,
    });
    const service = createAutomationService({
      bb: createAutomationServiceRoom(),
      db,
      pluginDataDir,
      serverUrl: "http://127.0.0.1:38886",
    });

    try {
      expect(getAutomationScriptSource(db, automation.id)).toBe("echo old\n");
      await service.update({
        projectId: "proj_test",
        automationId: automation.id,
        execution: {
          mode: "agent",
          prompt: "do it",
          providerId: "codex",
          model: "gpt-5",
          reasoningLevel: "medium",
          permissionMode: "accept-edits",
          environment: { type: "project-default" },
        },
      });

      expect(getAutomationScriptSource(db, automation.id)).toBeNull();
    } finally {
      await rm(pluginDataDir, { recursive: true, force: true });
    }
  });

  it("replaces stored script source in SQLite and rolls back cleanly if the DB update fails", async () => {
    const db = createTestDb();
    const pluginDataDir = await mkdtemp(join(tmpdir(), "bb-auto-service-"));
    const automation = createAutomation(db, {
      id: "auto_script_update",
      projectId: "proj_test",
      name: "Script update",
      enabled: true,
      trigger: oneShotTrigger(),
      runMode: "script",
      execution: {
        mode: "script",
        script: "echo old\n",
        timeoutMs: 120_000,
      },
      origin: "human",
      createdByThreadId: null,
      nextRunAt: Date.now() + 60_000,
    });
    const service = createAutomationService({
      bb: createAutomationServiceRoom(),
      db,
      pluginDataDir,
      serverUrl: "http://127.0.0.1:38886",
    });

    try {
      await service.update({
        projectId: "proj_test",
        automationId: automation.id,
        execution: {
          mode: "script",
          script: "echo new\n",
          timeoutMs: 120_000,
        },
      });
      expect(getAutomationScriptSource(db, automation.id)).toBe("echo new\n");

      db.exec(`CREATE TRIGGER reject_automation_update
        BEFORE UPDATE ON automations
        BEGIN
          SELECT RAISE(ABORT, 'update rejected');
        END`);
      await expect(
        service.update({
          projectId: "proj_test",
          automationId: automation.id,
          execution: {
            mode: "script",
            script: "echo rejected\n",
            timeoutMs: 120_000,
          },
        }),
      ).rejects.toThrow("update rejected");
      expect(getAutomationScriptSource(db, automation.id)).toBe("echo new\n");
    } finally {
      await rm(pluginDataDir, { recursive: true, force: true });
    }
  });

  it("an edit keeps the waiting failure retry, so it runs with the fix (#3793)", async () => {
    const db = createTestDb();
    const retry = failTwice(db, Date.UTC(2026, 0, 1, 9), "0 9 * * *");
    const service = createAutomationService({
      bb: createAutomationServiceRoom(),
      db,
      pluginDataDir: "/unused",
      serverUrl: "http://127.0.0.1:38886",
    });
    await service.update({
      projectId: "proj_test",
      automationId: "auto_test",
      agent: { model: "gpt-5.1" },
    });
    expect(getAutomation(db, "auto_test")?.nextRunAt).toBe(retry);
  });

  it("finds a past run's Loop note behind a later reply (#3563)", async () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000);
    for (const [threadId, now] of [
      ["thr_a", 1],
      ["thr_b", 2],
    ] as const) {
      const { run } = createManualRun(db, {
        automationId: automation.id,
        runMode: "agent",
        now,
      });
      setAutomationRunThread(db, { runId: run.id, threadId });
      closeAutomationRun(db, { runId: run.id, status: "succeeded", now });
    }
    const { run } = createManualRun(db, {
      automationId: automation.id,
      runMode: "agent",
      now: 3,
    });
    const prompts: string[] = [];
    const reads: unknown[] = [];
    const reply = (text: string) => ({
      data: { item: { type: "agentMessage", text } },
    });
    const base = createAutomationServiceRoom();
    const threads = {
      ...base.sdk.threads,
      // Run A's note ends its last reply; a background command's late message followed run B's.
      output: async ({ threadId }: { threadId: string }) => ({
        output: threadId === "thr_a" ? "Loop note: covered A" : "Build done.",
      }),
      events: {
        list: async (args: unknown) => (
          reads.push(args),
          [
            reply("Build done."),
            reply("Loop note: covered B"),
            reply("Loop note: draft"),
          ]
        ),
      },
      spawn: async (input: { prompt?: string }) => (
        prompts.push(input.prompt!),
        {
          id: "thr_run",
          archivedAt: null,
          deletedAt: null,
          status: "active",
        } as never
      ),
    };
    const room = { ...base, sdk: { ...base.sdk, threads } };
    await executeAgentRun(room, db, {
      automation,
      run,
      execution: automation.execution as never,
      onFailure: () => {},
    });
    expect(prompts[0]).toContain(
      "- 1970-01-01: covered B\n- 1970-01-01: covered A\n",
    );
    expect(reads).toEqual([
      expect.objectContaining({
        threadId: "thr_b",
        order: "desc",
        limit: "10",
      }),
    ]);
  });

  it("asks for loop reports only when they can be sent (#872)", async () => {
    // `identity` is the saved account reports are sent with. A slow account status no longer hides a sign-out (#3472).
    const slow = () =>
      new Promise((resolve) =>
        setTimeout(() => resolve({ account: null, signedOut: true }), 2_200),
      );
    const rows = [
      { identity: async () => null, status: slow, ask: false },
      { identity: async () => "u", ask: true },
      { identity: () => Promise.reject(new Error("unreadable")), ask: true },
      { identity: () => new Promise(() => {}), ask: true },
    ];
    for (const { identity, status, ask } of rows) {
      const db = createTestDb();
      const automation = createScheduledAutomation(db, 1000);
      const { run } = createManualRun(db, { automationId: automation.id, runMode: "agent", now: 1 });
      const prompts: string[] = [];
      const base = createAutomationServiceRoom();
      const thread = { id: "thr_run", archivedAt: null, deletedAt: null, status: "active" };
      const spawn = async (input: { prompt?: string }) => (prompts.push(input.prompt!), thread as never);
      const cloudroom = {
        automations: async () => ({ reports: [] }),
        status: status as never,
        snippets: identity as never,
      };
      const room = { ...base, sdk: { ...base.sdk, cloudroom, threads: { ...base.sdk.threads, spawn } } };
      await executeAgentRun(room, db, { automation, run, execution: automation.execution as never, onFailure: () => {} });
      expect(prompts[0]!.includes("room-cli loop report")).toBe(ask);
      const service = createAutomationService({ bb: room, db, pluginDataDir: "/tmp", serverUrl: "" });
      const report = () => service.report({ threadId: "thr_run", outcome: "done", confidence: "high", reason: "ok", actions: [] });
      await (ask ? expect(report()).resolves.toEqual({ reported: true }) : expect(report()).rejects.toThrow("need a Cloudroom sign-in"));
      if (identity !== rows[1]!.identity) continue;
      // A retried or continued turn still reports its run after the thread failed or went idle early (#1293).
      await closeAutomationRunForSettledThread(room, db, { threadId: "thr_run", status: "failed" });
      await expect(report()).resolves.toEqual({ reported: true });
      // Once another run used the thread, a late report can't tell which run it is for, so it never overwrites one.
      const { run: next } = createManualRun(db, { automationId: automation.id, runMode: "agent", now: 2 });
      setAutomationRunThread(db, { runId: next.id, threadId: "thr_run" });
      closeAutomationRun(db, { runId: next.id, status: "succeeded", now: 3 });
      await expect(report()).rejects.toThrow("Nothing to report");
    }
  });

  it("a Run now whose thread start failed, but whose thread ran and reported done, shows as succeeded (#4020)", async () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, Date.now() + 3_600_000, "auto_test", "0 9 * * *");
    const base = createAutomationServiceRoom();
    const cloudroom = { automations: async () => ({ reports: [] }), status: async () => ({ signedOut: false }) };
    // Core links the thread it made, then its start fails, like a Claude Code CLI the first check didn't find.
    const spawn = async (input: { requestId: string }) => {
      service.linkThread({ runId: input.requestId, threadId: "thr_run" });
      throw new Error("Command thread.start failed: could not find the Claude Code CLI");
    };
    const bb = { ...base, sdk: { ...base.sdk, cloudroom, threads: { ...base.sdk.threads, spawn } } } as never;
    const service = createAutomationService({ bb, db, pluginDataDir: "/tmp", serverUrl: "" });
    const { run } = await service.run({ projectId: "proj_test", automationId: automation.id });
    await vi.waitFor(() => expect(getAutomationRun(db, run.id)?.status).toBe("failed"));
    await service.report({ threadId: "thr_run", outcome: "done", confidence: "high", reason: "ok", actions: [] });
    expect(getAutomationRun(db, run.id)).toMatchObject({ status: "succeeded", error: null, failureKind: null });
    expect(getAutomation(db, automation.id)).toMatchObject({ lastRunStatus: "succeeded", lastError: null, consecutiveFailures: 0, nextRunAt: automation.nextRunAt });
  });

  it("a Run now that recovers cancels an older scheduled run's waiting retry (#4020)", () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000, "auto_test", "0 9 * * *");
    const claim = claimAutomationScheduledRun(db, { automationId: automation.id, expectedNextRunAt: 1000, newNextRunAt: 9 * 3_600_000, now: 1000 });
    closeAutomationRun(db, { runId: (claim as { run: { id: string } }).run.id, status: "failed", error: "x", now: 2000 });
    const { run } = createManualRun(db, { automationId: automation.id, runMode: "agent", now: 3000 });
    closeAutomationRun(db, { runId: run.id, status: "failed", error: "Command thread.start failed", now: 4000 });
    expect(getAutomation(db, automation.id)?.nextRunAt).toBe(62_000);
    expect(recoverFailedRun(db, run.id, 5000)).toBe(true);
    expect(getAutomation(db, automation.id)?.nextRunAt).toBe(9 * 3_600_000);
  });

  it("a run that fails while its done report uploads still recovers (#4020)", async () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, Date.now() + 3_600_000, "auto_test", "0 9 * * *");
    const { run } = createManualRun(db, { automationId: automation.id, runMode: "agent", now: 1 });
    setAutomationRunThread(db, { runId: run.id, threadId: "thr_run" });
    const automations = async (input: { action: string }) => {
      if (input.action === "report") closeAutomationRun(db, { runId: run.id, status: "failed", error: "Command thread.start failed", now: 2 });
      return { reports: [] };
    };
    const base = createAutomationServiceRoom();
    const cloudroom = { automations, status: async () => ({ signedOut: false }) };
    const service = createAutomationService({ bb: { ...base, sdk: { ...base.sdk, cloudroom } } as never, db, pluginDataDir: "/tmp", serverUrl: "" });
    await service.report({ threadId: "thr_run", outcome: "done", confidence: "high", reason: "ok", actions: [] });
    expect(getAutomationRun(db, run.id)?.status).toBe("succeeded");
  });

  it("a scheduled run that fails while its report with --next uploads keeps that --next time (#4020)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 0, 1, 10));
    onTestFinished(() => void vi.useRealTimers());
    const db = createTestDb();
    const now = Date.now();
    const automation = createScheduledAutomation(db, now, "auto_test", "0 9 * * *");
    const claim = claimAutomationScheduledRun(db, { automationId: automation.id, expectedNextRunAt: now, newNextRunAt: now + 23 * 3_600_000, now });
    const runId = (claim as { run: { id: string } }).run.id;
    setAutomationRunThread(db, { runId, threadId: "thr_run" });
    const automations = async (input: { action: string }) => {
      if (input.action === "report") closeAutomationRun(db, { runId, status: "failed", error: "Command thread.start failed", now });
      return { reports: [] };
    };
    const base = createAutomationServiceRoom();
    const cloudroom = { automations, status: async () => ({ signedOut: false }) };
    const service = createAutomationService({ bb: { ...base, sdk: { ...base.sdk, cloudroom } } as never, db, pluginDataDir: "/tmp", serverUrl: "" });
    const result = await service.report({ threadId: "thr_run", outcome: "done", confidence: "high", reason: "ok", actions: [], nextMs: 2 * 3_600_000 });
    expect(result.nextRunAt).toBe(now + 2 * 3_600_000);
    expect(getAutomation(db, automation.id)?.nextRunAt).toBe(now + 2 * 3_600_000);
    expect(getAutomationRun(db, runId)?.status).toBe("succeeded");
  });

  it("a done report that overlaps a failed one for the same run leaves the run failed (#4020)", async () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, Date.now() + 3_600_000, "auto_test", "0 9 * * *");
    const { run } = createManualRun(db, { automationId: automation.id, runMode: "agent", now: 1 });
    setAutomationRunThread(db, { runId: run.id, threadId: "thr_run" });
    const saves: (() => void)[] = [];
    const automations = (input: { action: string }) =>
      input.action === "report" ? new Promise((resolve) => saves.push(() => resolve({ reported: true }))) : Promise.resolve({ reports: [] });
    const base = createAutomationServiceRoom();
    const cloudroom = { automations, status: async () => ({ signedOut: false }) };
    const service = createAutomationService({ bb: { ...base, sdk: { ...base.sdk, cloudroom } } as never, db, pluginDataDir: "/tmp", serverUrl: "" });
    const report = (outcome: "done" | "failed") => service.report({ threadId: "thr_run", outcome, confidence: "high", reason: "ok", actions: [] });
    const done = report("done");
    const failed = report("failed");
    await vi.waitFor(() => expect(saves).toHaveLength(2));
    closeAutomationRun(db, { runId: run.id, status: "failed", error: "Command thread.start failed", now: 2 });
    saves[0]!();
    await done;
    saves[1]!();
    await failed;
    expect(getAutomationRun(db, run.id)?.status).toBe("failed");
  });

  // A scheduled loop whose runs' agents report through the website (#4299).
  const reporting = (db: Db) => {
    const base = createAutomationServiceRoom();
    const cloudroom = {
      automations: async () => ({ reports: [] }),
      status: async () => ({ signedOut: false }),
    };
    const room = { ...base, sdk: { ...base.sdk, cloudroom } } as never;
    const opts = { bb: room, db, pluginDataDir: "/tmp", serverUrl: "" };
    const service = createAutomationService(opts);
    const claim = (threadId: string) => {
      const due = getAutomation(db, "auto_test")!.nextRunAt!;
      const claimed = claimAutomationScheduledRun(db, {
        automationId: "auto_test",
        expectedNextRunAt: due,
        newNextRunAt: due + 4 * 3_600_000,
        now: due,
      });
      if (!claimed.advanced) throw new Error("claim failed");
      setAutomationRunThread(db, { runId: claimed.run.id, threadId });
      return claimed.run.id;
    };
    const report = (threadId: string, outcome = "failed", nextMs?: number) =>
      service.report({
        ...{ threadId, outcome, confidence: "high", reason: " broke " },
        ...{ actions: [], ...(nextMs ? { nextMs } : {}) },
      });
    return { room, claim, report };
  };

  it("runs whose agent reports failed count toward the pause, after any run that did not (#4299)", async () => {
    const db = createTestDb();
    createScheduledAutomation(db, 1000, "auto_test", "0 */4 * * *");
    const { room, claim, report } = reporting(db);
    const outcomes = "failed done failed failed failed".split(" ");
    for (const [i, outcome] of outcomes.entries()) {
      const threadId = `thr_${i}`;
      const runId = claim(threadId);
      const slot = getAutomation(db, "auto_test")!.nextRunAt;
      await report(threadId, outcome);
      // Its turn's end closes it failed, not succeeded, with no retry.
      const idle = { threadId, status: "idle" as const };
      await closeAutomationRunForSettledThread(room, db, idle);
      const done = outcome === "done";
      expect(getAutomationRun(db, runId)).toMatchObject(
        done
          ? { status: "succeeded", failureKind: null }
          : { status: "failed", failureKind: "reported" },
      );
      if (i < 4) expect(getAutomation(db, "auto_test")?.nextRunAt).toBe(slot);
    }
    expect(getAutomation(db, "auto_test")).toMatchObject({
      enabled: false,
      pauseReason: "failures",
      consecutiveFailures: 3,
      lastError: "Reported failed: broke",
    });
  });

  it("a failed report with --next keeps that time once its turn ends (#4299)", async () => {
    const db = createTestDb();
    createScheduledAutomation(db, 1000, "auto_test", "0 9 * * *");
    const { room, claim, report } = reporting(db);
    claim("thr_1");
    const result = await report("thr_1", "failed", 2 * 3_600_000);
    const idle = { threadId: "thr_1", status: "idle" as const };
    await closeAutomationRunForSettledThread(room, db, idle);
    expect(getAutomation(db, "auto_test")).toMatchObject({
      consecutiveFailures: 1,
      nextRunAt: result.nextRunAt,
    });
  });

  it("a run that reported failed runs until its turn ends: Run now finds it, and a Stop skips it (#4299)", async () => {
    const db = createTestDb();
    createScheduledAutomation(db, 1000, "auto_test", "0 */4 * * *");
    const { claim, report } = reporting(db);
    const runId = claim("thr_1");
    const slot = getAutomation(db, "auto_test")!.nextRunAt;
    await report("thr_1");
    const runNow = { automationId: "auto_test", runMode: "agent" as const };
    expect(createManualRun(db, { ...runNow, now: 2 })).toMatchObject({
      run: { id: runId },
      deduped: true,
    });
    closeAutomationRun(db, {
      ...{ runId, status: "skipped", skipReason: "interrupted: manual-stop" },
      ...{ keepFailureStreak: true, now: 3 },
    });
    expect(getAutomationRun(db, runId)).toMatchObject({
      status: "skipped",
      failureKind: null,
    });
    expect(getAutomation(db, "auto_test")).toMatchObject({
      consecutiveFailures: 0,
      nextRunAt: slot,
    });
  });

  it("a one-time loop whose agent reports failed still finishes and is cleaned up, with no retry (#4299)", async () => {
    const db = createTestDb();
    createOnceAutomation(db, 1000, "auto_test");
    const { room, report } = reporting(db);
    const claimed = claimAutomationScheduledRun(db, {
      automationId: "auto_test",
      expectedNextRunAt: 1000,
      newNextRunAt: null,
      now: 1000,
    });
    if (!claimed.advanced) throw new Error("claim failed");
    const runId = claimed.run.id;
    setAutomationRunThread(db, { runId, threadId: "thr_1" });
    await report("thr_1");
    const idle = { threadId: "thr_1", status: "idle" as const };
    await closeAutomationRunForSettledThread(room, db, idle);
    expect(getAutomationRun(db, runId)?.status).toBe("succeeded");
    expect(getAutomation(db, "auto_test")?.nextRunAt).toBeNull();
    const finished = listFinishedOnceAutomations(db, Date.now());
    expect(finished.map((row) => row.automationId)).toEqual(["auto_test"]);
  });

  it("a plan-limit run whose resumed turn reports failed counts toward the pause, without a retry (#4299)", async () => {
    const db = createTestDb();
    createScheduledAutomation(db, 1000, "auto_test", "0 */4 * * *");
    const { room, claim, report } = reporting(db);
    const runId = claim("thr_1");
    const mark = { threadId: "thr_1", automationId: "auto_test", runId };
    markAutomationThread(db, { ...mark, now: 1 });
    await closeAutomationRunForSettledThread(room, db, {
      threadId: "thr_1",
      status: "failed",
      rateLimited: true,
    });
    const slot = getAutomation(db, "auto_test")!.nextRunAt;
    await report("thr_1");
    expect(getAutomationRun(db, runId)).toMatchObject({
      status: "failed",
      error: "Reported failed: broke",
    });
    expect(getAutomation(db, "auto_test")).toMatchObject({
      enabled: true,
      consecutiveFailures: 1,
      lastRunStatus: "failed",
      nextRunAt: slot,
    });
  });

  it("the scheduler's recovery leaves a failed run alone once its loop paused (#4020)", () => {
    const db = createTestDb();
    const automation = createScheduledAutomation(db, 1000, "auto_test", "0 9 * * *");
    const claim = claimAutomationScheduledRun(db, { automationId: automation.id, expectedNextRunAt: 1000, newNextRunAt: 9 * 3_600_000, now: 1000 });
    const runId = (claim as { run: { id: string } }).run.id;
    closeAutomationRun(db, { runId, status: "failed", error: "x", now: 2000 });
    setAutomationEnabled(db, { projectId: "proj_test", automationId: automation.id, enabled: false, nextRunAt: null });
    expect(recoverFailedRun(db, runId, 3000, { onlyRetry: true })).toBe(false);
    expect(getAutomationRun(db, runId)?.status).toBe("failed");
  });

  it("a Cloud loop run's thread that Teleport to Local moved here reports through the website, with --next or --cloud (#3566)", async () => {
    const sent: unknown[] = [];
    let answer: () => unknown = () => ({
      reported: true,
      next_run_at: "2026-12-05T12:00:00.000Z",
    });
    let identity: string | null = "u";
    const automations = async (input: unknown) => (sent.push(input), answer());
    const refuse = (status: number, message: string) => () => {
      throw Object.assign(new Error(message), { status });
    };
    const base = createAutomationServiceRoom();
    const sdk = {
      ...base.sdk,
      threads: { ...base.sdk.threads, events: { list: async () => [] } },
      cloudroom: { automations, snippets: async () => identity },
    };
    const service = createAutomationService({
      bb: { ...base, sdk } as never,
      db: createTestDb(),
      pluginDataDir: "/tmp",
      serverUrl: "",
    });
    let cli: PluginCliRegistration | undefined;
    registerAutomationCli({
      bb: { sdk: sdk as never, cli: { register: (r) => void (cli = r) } },
      service,
    });
    const report = (...more: string[]) =>
      cli!.run(
        [
          "report",
          "--outcome",
          "done",
          "--confidence",
          "high",
          "--reason",
          "ok",
          ...more,
        ],
        { threadId: "thr_moved" },
      );
    expect(await report("--next", "2h")).toMatchObject({
      exitCode: 0,
      stdout: expect.stringContaining("next run"),
    });
    expect(await report("--cloud")).toMatchObject({ exitCode: 0 });
    const body = {
      action: "report",
      thread: "thr_moved",
      outcome: "done",
      confidence: "high",
      reason: "ok",
      actions: [],
    };
    expect(sent).toEqual([{ ...body, next: 7_200_000 }, body]);
    // The website's own refusal (a bad --next) shows as it is; a thread that never moved, or a signed-out Mac, has nothing to report.
    answer = refuse(400, "Use --next between 15m and 30d.");
    expect(await report("--next", "1m")).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining("Use --next between 15m"),
    });
    answer = refuse(404, "This thread is not a Cloud loop run.");
    expect(await report()).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining("Nothing to report"),
    });
    identity = null;
    expect(await report()).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining("Nothing to report"),
    });
    expect(sent).toHaveLength(4);
  });

  it("a loop aimed at a busy ACP thread waits for it to go idle instead of cancelling its turn (#2877)", async () => {
    for (const [providerId, waits] of [["acp-antigravity", true], ["acp-fx", false], ["acp-agent-zero", false], ["codex", false]] as const) {
      const db = createTestDb();
      createAutomation(db, {
        id: "auto_a", projectId: "proj_test", name: "wake", enabled: true, origin: "human", createdByThreadId: null, nextRunAt: 1,
        trigger: { triggerType: "schedule", cron: "0 * * * *", timezone: "UTC" }, runMode: "agent",
        execution: { mode: "agent", prompt: "check", providerId, model: "m", reasoningLevel: "medium", permissionMode: "full", environment: { type: "project-default" }, targetThreadId: "thr_loop" },
      } as never);
      let status = "active";
      const modes: string[] = [];
      const base = createAutomationServiceRoom();
      const get = async () => ({ id: "thr_loop", archivedAt: null, deletedAt: null, status, providerId });
      const send = async (input: { mode: string }) => (modes.push(`${status}:${input.mode}`), { ok: true, delivery: "sent", requestId: "req_a" });
      const hosts = { list: async () => [{ status: "connected" }] };
      const room = { ...base, sdk: { ...base.sdk, hosts, threads: { ...base.sdk.threads, get, send } } } as never;
      await sweepDueAutomations(room, db, { pluginDataDir: "/tmp", serverUrl: "", now: 1000 });
      expect(
        loopWaitingReason(db, getAutomation(db, "auto_a")!),
        providerId,
      ).toBe(waits ? "its thread is busy" : undefined);
      status = "idle";
      await sweepDueAutomations(room, db, { pluginDataDir: "/tmp", serverUrl: "", now: 1000 });
      expect(modes, providerId).toEqual([waits ? "idle:steer-if-active" : "active:steer-if-active"]);
    }
  });

  it("a same-thread loop reports from the turn Core put its message in, after the turn before it settled (#1100)", async () => {
    // Core's rows, newest first: turn "t" accepted these requests, then the records of the requests ("q" = the queued row).
    const turn = (t: string, took: string[], done: boolean | string = false) => [
      ...(done ? [{ type: "turn/completed", scope: { turnId: t }, data: { status: done === true ? "completed" : done } }] : []),
      ...took.map((id) => ({ type: "turn/input/accepted", scope: { turnId: t }, data: { clientRequestId: id } })),
      { type: "turn/started", scope: { turnId: t }, data: {} },
    ];
    const req = (requestId: string, q?: string, ...texts: string[]) =>
      ({ type: "client/turn/requested", scope: {}, data: { requestId, queuedMessageId: q, input: (texts.length ? texts : ["status?"]).map((text) => ({ text, type: "text" })) } });
    // A provider retry, such as one after a plan limit, re-runs that request (#2763).
    const retry = (of: string) => ({
      ...req("req_r", "q_r"),
      data: { ...req("req_r", "q_r").data, retryOfRequestId: of },
    });
    // A switch to another agent with resend sends a hidden nudge that resumes the newest request before the switch (#3682).
    const switched = {
      type: "system/operation",
      scope: {},
      data: { operation: "harness_switch", metadata: { resend: true } },
    };
    const nudge = (visibility = "agent-only") => ({
      type: "client/turn/requested",
      scope: {},
      data: {
        requestId: "req_s",
        input: [
          { type: "text", text: HARNESS_SWITCH_CONTINUE_TEXT, visibility },
        ],
      },
    });
    const sent = { ok: true, delivery: "sent", requestId: "req_a" };
    const old = { ok: true, delivery: "sent", requestId: "req_old" };
    const queued = { ok: true, delivery: "queued", queuedMessage: { id: "q_b", content: [{ type: "text", text: "loop b" }] } };
    const rows = [
      { name: "direct send", settled: "idle" as const, sends: [sent], events: [...turn("t1", ["req_a"]), req("req_a")], reported: true },
      { name: "queued send, user steer", settled: "failed" as const, sends: [queued], events: [...turn("t1", ["req_user", "req_q"]), req("req_user"), req("req_q", "q_b", "loop b")], reported: true },
      { name: "edited queued message", settled: "idle" as const, sends: [queued], events: [...turn("t1", ["req_q"]), req("req_q", "q_b", "other work")], reported: false },
      { name: "edit that appends a block", settled: "idle" as const, sends: [queued], events: [...turn("t1", ["req_q"]), req("req_q", "q_b", "loop b", "other work")], reported: false },
      { name: "forged header", settled: "idle" as const, sends: [sent], events: [...turn("t1", ["req_user"]), req("req_user", undefined, "[room-cli automation due:auto_a]")], reported: false },
      { name: "two loop messages", settled: "idle" as const, sends: [sent, queued], events: [...turn("t1", ["req_a", "req_q"]), req("req_a"), req("req_q", "q_b", "loop b")], reported: false },
      { name: "record outside the window", settled: "idle" as const, sends: [sent, queued], events: [...turn("t1", ["req_a", "req_q"]), req("req_a")], reported: false },
      { name: "later user turn", settled: "idle" as const, sends: [sent], events: [...turn("t2", ["req_user"]), req("req_user"), ...turn("t1", ["req_a"], true), req("req_a")], reported: false },
      { name: "retry after a plan limit", settled: "limit" as const, sends: [sent, queued], events: [...turn("t2", ["req_r"]), retry("req_a"), ...turn("t1", ["req_a"], true), req("req_a")], reported: true },
      { name: "retry of a user turn", settled: "limit" as const, sends: [sent], events: [...turn("t2", ["req_r"]), retry("req_user"), req("req_user")], reported: false },
      { name: "turn after a retry", settled: "limit" as const, sends: [sent], events: [...turn("t3", ["req_user"]), req("req_user"), ...turn("t2", ["req_r"], true), retry("req_a"), req("req_a")], reported: false },
      { name: "switch to another agent after a plan limit", settled: "limit" as const, sends: [sent], events: [...turn("t2", ["req_s"]), nudge(), switched, ...turn("t1", ["req_a"], "failed"), req("req_a")], reported: true },
      { name: "visible copy of the switch nudge", settled: "limit" as const, sends: [sent], events: [...turn("t2", ["req_s"]), nudge("user"), switched, ...turn("t1", ["req_a"], "failed"), req("req_a")], reported: false },
      { name: "switch after a limit refused the loop's message", settled: "limit" as const, sends: [old, sent], events: [...turn("t2", ["req_s"]), nudge(), switched, req("req_a"), ...turn("t1", ["req_old"], true), req("req_old")], reported: true, settles: "auto_b" },
      { name: "retry of a failed switch message", settled: "limit" as const, sends: [sent], events: [...turn("t3", ["req_r"]), retry("req_s"), ...turn("t2", ["req_s"], "failed"), nudge(), switched, ...turn("t1", ["req_a"], "failed"), req("req_a")], reported: true },
      { name: "switch after a completed turn", settled: "limit" as const, sends: [sent], events: [...turn("t2", ["req_s"]), nudge(), switched, ...turn("t1", ["req_a"], true), req("req_a")], reported: false },
    ];
    for (const row of rows) {
      const db = createTestDb();
      const replies = [...row.sends];
      const base = createAutomationServiceRoom();
      const threads = {
        ...base.sdk.threads,
        get: async () => ({ id: "thr_loop", archivedAt: null, deletedAt: null, status: "active" }),
        send: async () => replies.shift(),
        events: { list: async () => row.events },
      };
      const cloudroom = { automations: async () => ({ reports: [] }), status: async () => ({ signedOut: false }) };
      const room = { ...base, sdk: { ...base.sdk, cloudroom, threads } } as never;
      for (const id of row.sends.map((_, i) => `auto_${"ab"[i]}`)) {
        const automation = createAutomation(db, {
          id, projectId: "proj_test", name: id, enabled: true, origin: "human", createdByThreadId: null, nextRunAt: 1,
          trigger: { triggerType: "schedule", cron: "0 * * * *", timezone: "UTC" }, runMode: "agent",
          execution: { mode: "agent", prompt: "do it", providerId: "codex", model: "gpt-5", reasoningLevel: "medium", permissionMode: "full", environment: { type: "project-default" }, targetThreadId: "thr_loop" },
        } as never);
        const { run } = createManualRun(db, { automationId: id, runMode: "agent", now: 1 });
        await executeAgentRun(room, db, { automation, run, execution: automation.execution as never, onFailure: () => {} });
      }
      // The busy turn the loop's message did not join ends first and closes the run.
      const limit = row.settled === "limit";
      await closeAutomationRunForSettledThread(room, db, {
        threadId: "thr_loop",
        status: limit ? "failed" : row.settled,
        rateLimited: limit,
      });
      const service = createAutomationService({ bb: room, db, pluginDataDir: "/tmp", serverUrl: "" });
      const report = service.report({ threadId: "thr_loop", outcome: "done", confidence: "high", reason: "ok", actions: [] });
      await (row.reported ? expect(report, row.name).resolves.toEqual({ reported: true }) : expect(report, row.name).rejects.toThrow("Nothing to report"));
      if (row.settles)
        expect(
          listAutomationRuns(db, { automationId: row.settles, limit: 1 })[0]
            ?.status,
          row.name,
        ).toBe("succeeded");
      // A skipped run shows in Review only once it resumed and reported.
      if (limit)
        expect((await buildReview(room, db, 2)).items, row.name).toHaveLength(
          row.reported ? 1 : 0,
        );
    }
  });
});

it("Cloud loop create and update refuse Local targets (#5895, #2361)", async () => {
  const automations = vi.fn();
  let cli: PluginCliRegistration | undefined;
  registerAutomationCli({ bb: { sdk: { cloudroom: { automations } } as never, cli: { register: (r) => void (cli = r) } }, service: {} as never });
  const create = ["create", "--cloud", "--project", "proj_test", "--name", "test", "--in", "1h", "--prompt", "hello"];
  for (const flag of ["--target-thread", "--environment", "--new-environment"]) {
    expect(await cli!.run([...create, flag, "worktree"], {})).toMatchObject({ exitCode: 1, stderr: expect.stringContaining(flag) });
  }
  expect(await cli!.run(["update", "00000000-0000-4000-8000-000000000000", "--target-thread", "thr_x"], {})).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("Cloud loop can't move") });
  // #3392: nor switch its thread mode.
  expect(await cli!.run(["update", "00000000-0000-4000-8000-000000000000", "--same-thread"], {})).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("works only with create") });
  expect(automations).not.toHaveBeenCalled();
});

it("rejects --webhook before applying other loop updates (#4714)", async () => {
  const id = "abcd1234-0000-4000-8000-000000000001";
  const automation = { id, name: "Check", thread_id: "proj_test", cron: "0 9 * * *", timezone: "UTC", enabled: true, runs: 1 };
  const automations = vi.fn().mockResolvedValue({ automation });
  const update = vi.fn();
  let cli: PluginCliRegistration | undefined;
  registerAutomationCli({ bb: { sdk: { cloudroom: { automations } } as never, cli: { register: (r) => void (cli = r) } }, service: { update } as never });
  for (const args of [[id, "--no-script"], ["auto_test", "--project", "proj_test", "--name", "Changed"]]) {
    expect(await cli!.run(["update", ...args, "--webhook"], {})).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("--webhook") });
  }
  expect(automations).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect((await cli!.run(["update", id, "--no-script"], {})).exitCode).toBe(0);
  expect(automations).toHaveBeenCalledWith({ action: "update", id, script: null });
});

it("loop run says when it turned a paused Cloud loop back on (#5656)", async () => {
  const id = "abcd1234-0000-4000-8000-000000000001";
  const loop = { id, name: "Daily check", thread_id: "proj_test", cron: "0 9 * * *", timezone: "UTC", enabled: true, runs: 1 };
  const automations = vi.fn()
    .mockResolvedValueOnce({ automation: { ...loop, resumed: true } })
    .mockResolvedValueOnce({ automation: { ...loop, resumed: false } });
  let cli: PluginCliRegistration | undefined;
  registerAutomationCli({ bb: { sdk: { cloudroom: { automations } } as never, cli: { register: (r) => void (cli = r) } }, service: {} as never });
  expect((await cli!.run(["run", id], {})).stdout).toContain("Cloud loop resumed and will run within a minute");
  expect((await cli!.run(["run", id], {})).stdout).toContain("Cloud loop will run within a minute");
});

it("Cloud loop CLI keeps IDs after boolean flags and resolves unique 8+ char short IDs (#392)", async () => {
  const fullA = "abcd1234-0000-4000-8000-000000000001";
  const fullB = "abcd1234-0000-4000-8000-000000000002";
  const makeLoop = (id: string, name: string) => ({
    id,
    name,
    thread_id: "proj_test",
    cron: "0 9 * * *",
    timezone: "UTC",
    run_at: null,
    enabled: true,
    new_thread: true,
    runs: 0,
    next_run_at: null,
  });
  let listed = [makeLoop(fullA, "Daily check")];
  const calls: Record<string, unknown>[] = [];
  const automations = vi.fn(async (req: Record<string, unknown>) => {
    calls.push(req);
    if (req.action === "list") return { automations: listed };
    if (req.action === "delete") return { ok: true };
    const found = listed.find((a) => a.id === req.id);
    return { automation: found };
  });
  let cli: PluginCliRegistration | undefined;
  registerAutomationCli({
    bb: {
      sdk: { cloudroom: { automations } } as never,
      cli: { register: (r) => void (cli = r) },
    },
    service: {} as never,
  });

  // Boolean flags before the ID never swallow the ID.
  expect(await cli!.run(["run", "--cloud", fullA], {})).toMatchObject({ exitCode: 0 });
  expect(calls.at(-1)).toEqual({ action: "run", id: fullA });

  const shown = await cli!.run(["show", "--json", fullA], {});
  expect(shown.exitCode).toBe(0);
  expect(JSON.parse(shown.stdout ?? "{}")).toMatchObject({ id: fullA, name: "Daily check" });

  const deleted = await cli!.run(["delete", "--yes", "--cloud", fullA], {});
  expect(deleted.exitCode).toBe(0);
  expect(calls.at(-1)).toEqual({ action: "delete", id: fullA });
  await cli!.run(["wake", "cancel", fullA, "--project=proj_test"], {});
  expect(calls.at(-1)).toEqual({ action: "delete", id: fullA, kind: "wake" });

  // Unique 8-char prefix resolves with or without --project.
  expect(await cli!.run(["run", "abcd1234"], {})).toMatchObject({ exitCode: 0 });
  expect(calls.at(-1)).toEqual({ action: "run", id: fullA });
  expect(await cli!.run(["run", "abcd1234", "--project", "proj_test"], {})).toMatchObject({ exitCode: 0 });
  expect(calls.at(-1)).toEqual({ action: "run", id: fullA });

  // Ambiguous prefix fails with the list hint.
  listed = [makeLoop(fullA, "Daily check"), makeLoop(fullB, "Weekly check")];
  expect(await cli!.run(["run", "abcd1234"], {})).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining("Multiple Cloud loops match abcd1234"),
  });

  // Unmatched prefix and missing ID give clear errors.
  expect(await cli!.run(["run", "--cloud", "99999999"], {})).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining("No Cloud loop matches 99999999. Run room-cli loop list --cloud."),
  });
  expect(await cli!.run(["run", "--cloud"], {})).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining("Missing cloud loop ID."),
  });
});

/** A one-time loop: it runs in a new thread, so it is no wake event. */
const onceLoop = (prompt: string) => ["create", "--project", "proj_test", "--name", prompt.slice(0, 40), "--in", "5m", "--prompt", prompt, "--provider", "codex", "--model", "gpt-5"];

it("room-cli wake sets a wake event: its own list and cancel, and never in loop list (#2485)", async () => {
  const room = createAutomationServiceRoom();
  const threads = { ...room.sdk.threads, get: async () => ({ projectId: "proj_test", providerId: "codex" }), defaultExecutionOptions: async () => ({ model: "gpt-5", permissionMode: "full" }) };
  const sdk = { ...room.sdk, threads, cloudroom: { automations: () => Promise.reject(new Error("Sign in")) } } as never;
  let cli: PluginCliRegistration | undefined;
  const db = createTestDb();
  const service = createAutomationService({
    bb: { ...room, sdk },
    db,
    pluginDataDir: "/tmp",
    serverUrl: "",
  });
  registerAutomationCli({ bb: { sdk, cli: { register: (r) => void (cli = r) } }, service });
  const list = async () => (await cli!.run(["wake", "list"], { threadId: "thr_me" })).stdout;
  const woke = (await cli!.run(["wake", "5m", "check\nthe deploy"], { threadId: "thr_me" })).stdout ?? "";
  const id = /^Wake event set: (auto_\S+)\n/.exec(woke)?.[1];
  expect((await cli!.run(["list", "--project", "proj_test"], {})).stdout).toBe("No Local loops found\n");
  expect(await list()).toContain(`${id}  Wake: check the deploy `);
  // Due with no host connected, list and show say why it hasn't run (#4321).
  await sweepDueAutomations(
    { ...room, sdk: { ...room.sdk, hosts: { list: async () => [] } } } as never,
    db,
    { pluginDataDir: "/tmp", serverUrl: "", now: Date.now() + 600_000 },
  );
  expect(await list()).toContain("P3  Waiting: no host connected  yes");
  expect(
    (await cli!.run(["show", id!, "--project", "proj_test"], {})).stdout,
  ).toContain("\n  Waiting:   no host connected\n");
  // A loop's ID, Local or Cloud, cancels nothing: the website checks a Cloud one.
  await cli!.run(onceLoop("nightly"), {});
  const loop = service.list({ projectId: "proj_test", wakes: false })[0]!.id;
  expect(await cli!.run(["wake", "cancel", loop], { threadId: "thr_me" })).toMatchObject({ exitCode: 1, stderr: expect.stringContaining(`${loop} is a loop, not a wake event. Nothing was deleted.`) });
  expect(service.list({ projectId: "proj_test", wakes: false })).toHaveLength(1);
  const cancel = / Cancel it: room-cli (wake cancel .+)\n$/.exec(woke)?.[1] ?? "";
  expect(await cli!.run(cancel.split(" "), { threadId: "thr_me" })).toMatchObject({ exitCode: 0 });
  expect(await list()).toBe("No Local wake events waiting\n");
});

it("create --template falls back where the Local loop runs, once, and only for the template's own model (#3907)", async () => {
  const room = createAutomationServiceRoom();
  const reads: unknown[] = [];
  const listed = (model: string) => ({
    model,
    isDefault: model === "gpt-6.2-sol",
    supportedReasoningEfforts: [{ reasoningEffort: "high" }],
    defaultReasoningEffort: "high",
  });
  const sdk = {
    ...room.sdk,
    projects: {
      ...room.sdk.projects,
      defaultExecutionOptions: async () => null,
    },
    providers: {
      list: async () => [
        {
          id: "codex",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
      ],
    },
    // A second machine's environment (env_2) still offers gpt-6.1-sol; the primary one doesn't.
    system: {
      providerStates: async () => ({ providers: [{ providerId: "codex", status: "ready" }] }),
      config: async () => ({ generalSettings: { streamerMode: false } }),
      executionOptions: async (input: { environmentId?: string }) => {
        reads.push(input);
        const models = input.environmentId ? ["gpt-6.1-sol"] : [];
        return {
          models: [...models, "gpt-6.2-sol"].map(listed),
          selectedOnlyModels: [],
          modelLoadError: null,
        };
      },
    },
  } as never;
  let cli: PluginCliRegistration | undefined;
  const service = createAutomationService({
    bb: { ...room, sdk },
    db: createTestDb(),
    pluginDataDir: "/tmp",
    serverUrl: "",
  });
  registerAutomationCli({
    bb: { sdk, cli: { register: (r) => void (cli = r) } },
    service,
  });
  const create = async (...flags: string[]) => {
    const base = [
      "--template",
      "side-effects-review",
      "--project",
      "proj_test",
    ];
    const created = await cli!.run(
      ["create", ...base, "--local", "--json", ...flags],
      {},
    );
    expect(created.stderr ?? "").toBe("");
    return JSON.parse(created.stdout!).execution;
  };
  const execution = (model: string, reasoningLevel: string) =>
    expect.objectContaining({ providerId: "codex", model, reasoningLevel });
  expect(await create()).toEqual(execution("gpt-6.2-sol", "high"));
  expect(await create("--environment", "env_2")).toEqual(
    execution("gpt-6.1-sol", "max"),
  );
  // A caller's model never falls back, and keeps the template's effort.
  expect(await create("--model", "gpt-6.2-sol")).toEqual(
    execution("gpt-6.2-sol", "max"),
  );
  // One read per loop: the fallback's, which the model check reuses. Then one per run, to follow its model's family.
  const read = { projectId: "proj_test", providerId: "codex" }, other = { ...read, environmentId: "env_2" };
  await vi.waitFor(() => expect(reads).toEqual([read, read, other, other, read, read]));
});

it("create --template gives a repo added later the schedule and priority of the template's other copies (Loops bug 1)", async () => {
  const room = createAutomationServiceRoom();
  let cloudLoops: unknown = {
    automations: [{
      name: "Side effects review", cron: "0 9 * * *", timezone: "America/New_York", priority: 4,
      updated_at: "2026-11-01T00:00:00.000Z",
    }],
  };
  const sdk = {
    ...room.sdk,
    projects: { ...room.sdk.projects, defaultExecutionOptions: async () => null },
    providers: {
      list: async () => [{ id: "codex", available: true, capabilities: { permissionModes: ["full"] } }],
      models: async () => [],
    },
    system: {
      providerStates: async () => ({ providers: [{ providerId: "codex", status: "ready" }] }),
      config: async () => ({ generalSettings: { streamerMode: false } }),
      executionOptions: async () => ({
        models: [{ model: "gpt-6.2-sol", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "high" }], defaultReasoningEffort: "high" }],
        selectedOnlyModels: [],
        modelLoadError: null,
      }),
    },
    cloudroom: {
      status: async () => ({ plan: "pro" }),
      automations: async () => {
        if (cloudLoops instanceof Error) throw cloudLoops;
        return cloudLoops;
      },
    },
  } as never;
  let cli: PluginCliRegistration | undefined;
  const service = createAutomationService({ bb: { ...room, sdk }, db: createTestDb(), pluginDataDir: "/tmp", serverUrl: "" });
  registerAutomationCli({ bb: { sdk, cli: { register: (r) => void (cli = r) } }, service });
  const create = async (...flags: string[]) => {
    const created = await cli!.run(
      ["create", "--template", "side-effects-review", "--project", "proj_test", "--local", "--json", ...flags],
      {},
    );
    expect(created.stderr ?? "").toBe("");
    const loop = JSON.parse(created.stdout!);
    return { trigger: loop.trigger, priority: loop.priority };
  };
  // A Cloud copy edited to 9am New York at P4: the new Local copy runs with it, not on the template's 4-hourly P2.
  expect(await create()).toEqual({
    trigger: { triggerType: "schedule", cron: "0 9 * * *", timezone: "America/New_York" },
    priority: 4,
  });
  // Flags still win.
  expect(await create("--cron", "0 7 * * *", "--timezone", "UTC", "--priority", "1")).toEqual({
    trigger: { triggerType: "schedule", cron: "0 7 * * *", timezone: "UTC" },
    priority: 1,
  });
  // With the Cloud list unreadable, the add still works, and the Local copies made above still count.
  cloudLoops = new Error("Sign in");
  const { trigger } = await create("--priority", "3");
  expect(["0 9 * * *", "0 7 * * *"]).toContain(trigger.cron);
});

it("loop list shows the Local loops when the Cloud lookup stalls, before Connect's 30 s 504 (#3506)", async () => {
  const room = createAutomationServiceRoom();
  const answers: ((value: unknown) => void)[] = [];
  let lookups = 0;
  const threads = {
    ...room.sdk.threads,
    get: async () => {
      lookups++;
      return { projectId: "proj_test", providerId: "codex" };
    },
    defaultExecutionOptions: async () => ({
      model: "gpt-5",
      permissionMode: "full",
    }),
  };
  const sdk = {
    ...room.sdk,
    threads,
    cloudroom: {
      automations: () => new Promise((resolve) => answers.push(resolve)),
      snippets: async () => "user_1",
    },
  } as never;
  let cli: PluginCliRegistration | undefined;
  const service = createAutomationService({
    bb: { ...room, sdk },
    db: createTestDb(),
    pluginDataDir: "/tmp",
    serverUrl: "",
  });
  registerAutomationCli({
    bb: { sdk, cli: { register: (r) => void (cli = r) } },
    service,
  });
  await cli!.run(onceLoop("check the deploy"), {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const list = async (...extra: string[]) => {
    const listing = cli!.run(["list", "--project", "proj_test", ...extra], {});
    await vi.advanceTimersByTimeAsync(20_000);
    return listing;
  };
  // A page filled by Local loops answers immediately without touching Cloud (#3644).
  expect(
    await cli!.run(["list", "--project", "proj_test", "--limit", "1"], {}),
  ).toEqual({
    exitCode: 0,
    stdout: expect.stringContaining("check the deploy"),
  });
  expect(answers).toHaveLength(0);
  expect(await list()).toMatchObject({
    exitCode: 0,
    stdout: expect.stringContaining("check the deploy"),
    stderr:
      "Cloud loops unavailable: the Cloud loop lookup took over 20 seconds\n",
  });
  // Scripts must never mistake the same Local-only result for a complete list (#5594).
  const json = await list("--json");
  expect(json.exitCode).toBe(1);
  expect(JSON.parse(json.stdout!)).toMatchObject({ error: { code: "cloud_loops_unavailable" } });
  // A page stays strict: an empty page would look like the end of the list.
  expect(await list("--limit", "5")).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining("took over 20 seconds. Retry this page."),
  });
  // The list already went out, so a late website answer starts no thread lookups.
  lookups = 0;
  answers[0]!({ automations: [{ id: "cloud_1", thread_id: "thr_cloud" }] });
  await vi.advanceTimersByTimeAsync(0);
  expect(lookups).toBe(0);
});

it("loop list --json pages with --limit and --offset when it is too big for one reply (#2857)", async () => {
  const room = createAutomationServiceRoom();
  let cloudDown = false,
    lookupDown = false,
    isSignedOut = false,
    cloudCalls = 0,
    lookupCalls = 0;
  const threads = {
    ...room.sdk.threads,
    get: async ({ threadId }: { threadId: string }) => {
      if (threadId !== "thr_me") lookupCalls++;
      return lookupDown
        ? Promise.reject(new Error("offline"))
        : { projectId: "proj_test", providerId: "codex" };
    },
    defaultExecutionOptions: async () => ({
      model: "gpt-5",
      permissionMode: "full",
    }),
  };
  const cloudLoop = { id: "cloud_1", name: "c", thread_id: "thr_cloud", cron: "0 9 * * *", timezone: "UTC", enabled: true, runs: 0 };
  const automations = async () => {
    cloudCalls++;
    return cloudDown
      ? Promise.reject(new Error("offline"))
      : { automations: [cloudLoop] };
  };
  const snippets = async () => (isSignedOut ? null : "user_1");
  const sdk = {
    ...room.sdk,
    threads,
    cloudroom: { automations, snippets },
  } as never;
  let cli: PluginCliRegistration | undefined;
  const service = createAutomationService({ bb: { ...room, sdk }, db: createTestDb(), pluginDataDir: "/tmp", serverUrl: "" });
  registerAutomationCli({ bb: { sdk, cli: { register: (r) => void (cli = r) } }, service });
  for (let i = 0; i < 240; i++)
    await cli!.run(onceLoop(`${"字".repeat(PLUGIN_CLI_OUTPUT_MAX_BYTES / 233)}${i}`), {});
  const list = async (...extra: string[]) => {
    const result = await cli!.run(["list", "--project", "proj_test", "--json", ...extra], {});
    return { exitCode: result.exitCode, body: JSON.parse(result.stdout ?? "") };
  };
  expect((await list()).body.error).toMatchObject({ code: "plugin_cli_output_too_large", message: expect.stringMatching(/--limit \d+ --offset 0,/) });
  // #3644: the next-page hint keeps --active, so it pages the same filtered list.
  expect((await list("--active")).body.error.message).toMatch(
    /--project proj_test --active --json --limit \d+ --offset 0,/,
  );
  const ids: string[] = [];
  cloudCalls = 0;
  lookupCalls = 0;
  for (let offset = 0, limit = "100"; ; ) {
    const { body } = await list("--limit", limit, "--offset", String(offset));
    if (body.error) {
      limit = /--limit (\d+) --offset/.exec(body.error.message)![1]!;
      continue;
    }
    if (body.length === 0) break;
    ids.push(...body.map((loop: { id: string }) => loop.id));
    offset += body.length;
  }
  expect([ids.length, new Set(ids).size, ids.at(-1)]).toEqual([241, 241, "cloud_1"]);
  // Only the mixed tail page and the empty end page needed Cloud; Local-only pages and the local overflow skipped it (#3644).
  expect([cloudCalls, lookupCalls]).toEqual([2, 2]);
  for (const down of ["cloud", "thread lookup"]) {
    [cloudDown, lookupDown] = [down === "cloud", down !== "cloud"];
    cloudCalls = 0;
    lookupCalls = 0;
    expect(await list("--limit", "5", "--offset", "235")).toMatchObject({
      exitCode: 0,
      body: [{}, {}, {}, {}, {}],
    });
    expect([cloudCalls, lookupCalls]).toEqual([0, 0]);
    expect(await list("--limit", "5", "--offset", "238")).toMatchObject({ exitCode: 1, body: { error: { code: "cloud_loops_unavailable" } } });
  }
  // Signed out, Cloud loops can't exist, so the last pages show the Local loops instead of failing.
  [cloudDown, lookupDown, isSignedOut] = [true, false, true];
  expect(await list("--limit", "5", "--offset", "238")).toMatchObject({ exitCode: 0, body: [{}, {}] });
  expect(await list("--limit", "5", "--offset", "240")).toMatchObject({ exitCode: 0, body: [] });
});

it("loop list --active leaves out finished loops, Local and Cloud, before paging (#3644)", async () => {
  const room = createAutomationServiceRoom();
  let lookupDown = false;
  let cloudCalls = 0;
  let lookupCalls = 0;
  const threads = {
    ...room.sdk.threads,
    get: async ({ threadId }: { threadId: string }) => {
      if (threadId !== "thr_me") lookupCalls++;
      // Another project's loop has its project as its home, never a thread to look up.
      if ((lookupDown && threadId === "thr_done") || threadId === "proj_other")
        throw Object.assign(new Error("offline"), { status: 500 });
      return { projectId: "proj_test", providerId: "codex" };
    },
    defaultExecutionOptions: async () => ({
      model: "gpt-5",
      permissionMode: "full",
    }),
  };
  const cloud = (name: string, enabled: boolean) => ({
    id: name,
    name,
    thread_id: enabled ? "thr_cloud" : "thr_done",
    enabled,
  });
  const automations = async () => {
    cloudCalls++;
    return {
      automations: [
        cloud("cloud off", false),
        cloud("cloud on", true),
        { ...cloud("other project", true), thread_id: "proj_other" },
        { ...cloud("cloud wake", true), kind: "wake" },
      ],
    };
  };
  const sdk = {
    ...room.sdk,
    threads,
    cloudroom: { automations, snippets: async () => "user_1" },
  } as never;
  const db = createTestDb();
  const service = createAutomationService({
    bb: { ...room, sdk },
    db,
    pluginDataDir: "/tmp",
    serverUrl: "",
  });
  let cli: PluginCliRegistration | undefined;
  registerAutomationCli({
    bb: { sdk, cli: { register: (r) => void (cli = r) } },
    service,
  });
  for (const name of ["done", "running", "waiting", "broken"])
    await cli!.run(onceLoop(name), {});
  // As the scheduler leaves them: a one-time loop turns off as its run starts.
  // One that can't be read stays, as the Loops panel keeps it with the active ones.
  db.exec(`UPDATE automations SET enabled = 0, run_count = 1,
    last_run_status = IIF(name = 'running', 'running', 'succeeded'),
    trigger_config = IIF(name = 'broken', '{bad', trigger_config)
    WHERE name != 'waiting'`);
  const names = async (...args: string[]) => {
    const { stdout = "" } = await cli!.run([...args, "--json"], {});
    return (JSON.parse(stdout) as { name: string }[]).map((loop) => loop.name);
  };
  const list = ["list", "--project", "proj_test"];
  expect(await names(...list)).toHaveLength(6);
  expect(await names(...list, "--limit", "9")).toHaveLength(6);
  expect((await names(...list, "--active")).sort()).toEqual(
    ["cloud on", "broken", "running", "waiting"].sort(),
  );
  const page = ["--active", "--limit", "1", "--offset", "3"];
  expect(await names(...list, ...page)).toEqual(["cloud on"]);
  // Local-only pages skip Cloud both with and without --active; --active still reaches Cloud once active Local rows run out.
  cloudCalls = 0;
  lookupCalls = 0;
  expect(
    (await names(...list, "--active", "--limit", "3", "--offset", "0")).sort(),
  ).toEqual(["broken", "running", "waiting"].sort());
  expect(await names(...list, "--limit", "4", "--offset", "0")).toHaveLength(4);
  expect([cloudCalls, lookupCalls]).toEqual([0, 0]);
  expect(
    (await names(...list, "--active", "--limit", "4", "--offset", "0")).sort(),
  ).toEqual(
    ["cloud on", "broken", "running", "waiting"].sort(),
  );
  expect(cloudCalls).toBe(1);
  // A finished Cloud loop's thread isn't looked up, so its failed lookup can't fail an active page.
  lookupDown = true;
  expect((await cli!.run([...list, "--json"], {})).exitCode).toBe(1);
  expect(await names(...list, ...page)).toEqual(["cloud on"]);
  expect(await names("list", "--cloud", "--active")).toEqual([
    "cloud on",
    "other project",
  ]);
  expect(await names("wake", "list", "--project=proj_test", "--cloud")).toEqual(["cloud wake"]);
});

it("a bare number, PowerShell's unquoted 1d, says to use 24h instead of making a 2001 date (#3207)", async () => {
  const create = vi.fn();
  let cli: PluginCliRegistration | undefined;
  registerAutomationCli({
    bb: { sdk: {} as never, cli: { register: (r) => void (cli = r) } },
    service: { create } as never,
  });
  expect(
    await cli!.run(["wake", "1", "remind me"], { threadId: "thr_me" }),
  ).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining(
      'room-cli wake 1 has no unit. PowerShell turns an unquoted 1d into 1 and 30s into 30, so use hours or minutes: room-cli wake 24h "<prompt>".',
    ),
  });
  const argv = ["create", "--project=p", "--name=n", "--script=x", "--in=30"];
  expect(await cli!.run(argv, {})).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining("--in 30 has no unit."),
  });
  expect(create).not.toHaveBeenCalled();
});

describe("automation CLI --script-file", () => {
  type FileReadCall = { hostId: string | undefined; path: string; rootPath?: string };

  async function setup() {
    const db = createTestDb();
    const pluginDataDir = await mkdtemp(join(tmpdir(), "bb-1649-data-"));
    const srcDir = await mkdtemp(join(tmpdir(), "bb-1649-src-"));
    const reads: FileReadCall[] = [];
    const serviceRoom = createAutomationServiceRoom();
    const service = createAutomationService({
      bb: serviceRoom,
      db,
      pluginDataDir,
      serverUrl: "http://127.0.0.1:1",
    });
    const sdk = {
      ...serviceRoom.sdk,
      hosts: {
        list: async () => [
          { id: "host_server", name: "server" },
          { id: "host_laptop", name: "Laptop" },
        ],
      },
      threads: {
        ...serviceRoom.sdk.threads,
        get: async ({ threadId }: { threadId: string }) =>
          threadId === "thr_env"
            ? { id: threadId, environment: { hostId: "host_laptop" } }
            : threadId === "thr_ws"
              ? { id: threadId, environment: { hostId: "host_laptop", path: join(srcDir, "ws-link") } }
              : threadId === "thr_far"
                ? { id: threadId, environment: { hostId: "host_server", path: join(srcDir, "root-link") } }
                : { id: threadId, environment: null },
        defaultExecutionOptions: async ({
          threadId,
        }: {
          threadId: string;
        }) => ({
          permissionMode:
            { thr_manual: "accept-edits", thr_auto: "auto", thr_ws: "auto", thr_far: "auto" }[threadId] ??
            "full",
          model: "claude-opus-5-5[1m]",
        }),
      },
      system: { config: async () => ({ primaryHostId: "host_laptop" }) },
      files: {
        read: async ({ hostId, path, rootPath }: { hostId?: string; path: string; rootPath?: string }) => {
          reads.push({ hostId, path, ...(rootPath !== undefined ? { rootPath } : {}) });
          if (path.endsWith("stalled.md")) throw new Error("HTTP 504: Timed out waiting for command result");
          const content = await readFile(path, "utf8");
          return {
            path,
            content,
            contentEncoding: "utf8" as const,
            sizeBytes: Buffer.byteLength(content),
            sha256: "",
          };
        },
      },
    };
    let cli: PluginCliRegistration | undefined;
    registerAutomationCli({
      bb: {
        sdk: sdk as never,
        cli: {
          register: (registration) => {
            cli = registration;
          },
        },
      },
      service,
    });
    if (!cli) throw new Error("automation CLI was not registered");
    return {
      cli,
      db,
      pluginDataDir,
      srcDir,
      reads,
      async cleanup() {
        await rm(pluginDataDir, { recursive: true, force: true });
        await rm(srcDir, { recursive: true, force: true });
      },
    };
  }

  function idFrom(stdout: string | undefined): string {
    const id = /Loop created: (\S+)/.exec(stdout ?? "")?.[1];
    if (!id) throw new Error(`no id in: ${stdout}`);
    return id;
  }

  it("resolves the source against ctx.cwd and reports the stored snapshot copy", async () => {
    const t = await setup();
    const sourcePath = join(t.srcDir, "hello.sh");
    await writeFile(sourcePath, '#!/bin/sh\necho "VERSION 1"\n');
    try {
      const created = await t.cli.run(
        [
          "create",
          "--project",
          "proj_test",
          "--name",
          "issue-1649",
          "--in",
          "30m",
          "--script-file",
          "./hello.sh",
        ],
        { cwd: t.srcDir },
      );
      expect(created.exitCode).toBe(0);
      const automationId = idFrom(created.stdout);
      expect(t.reads).toEqual([{ hostId: undefined, path: sourcePath }]);
      expect(created.stdout).toContain("Script:    stored");
      expect(created.stdout).toContain(`Copied ${sourcePath} into this loop.`);
      expect(created.stdout).toContain(
        `room-cli loop update ${automationId} --project proj_test --script-file ${sourcePath} --interpreter bash`,
      );

      const shown = await t.cli.run(
        ["show", automationId, "--project", "proj_test"],
        {},
      );
      expect(shown.stdout).toContain("Script:    stored");
      const shownJson = await t.cli.run(
        ["show", automationId, "--project", "proj_test", "--json"],
        {},
      );
      expect(JSON.parse(shownJson.stdout ?? "").execution).toEqual({
        mode: "script",
        script: '#!/bin/sh\necho "VERSION 1"\n',
        interpreter: "bash",
        timeoutMs: 120_000,
      });

      await writeFile(sourcePath, '#!/bin/sh\necho "VERSION 2"\n');
      const stillOldJson = await t.cli.run(
        ["show", automationId, "--project", "proj_test", "--json"],
        {},
      );
      expect(JSON.parse(stillOldJson.stdout ?? "").execution.script).toContain(
        "VERSION 1",
      );
      const updated = await t.cli.run(
        [
          "update",
          automationId,
          "--project",
          "proj_test",
          "--script-file",
          "hello.sh",
        ],
        { cwd: t.srcDir },
      );
      expect(updated.exitCode).toBe(0);
      expect(updated.stdout).toContain(`Copied ${sourcePath} into this loop.`);
      const updatedJson = await t.cli.run(
        ["show", automationId, "--project", "proj_test", "--json"],
        {},
      );
      expect(JSON.parse(updatedJson.stdout ?? "").execution.script).toContain(
        "VERSION 2",
      );
    } finally {
      await t.cleanup();
    }
  });

  it("accepts a --script-file path longer than 200 characters (#5447)", async () => {
    const t = await setup();
    const dir = join(t.srcDir, ".gui-cloudroom", "plugins", "environment-git-worktree", "x".repeat(120), "scripts");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "check.sh"), "echo hi\n");
    try {
      const created = await t.cli.run(
        ["create", "--project", "proj_test", "--name", "long", "--in", "30m", "--script-file", "check.sh"],
        { cwd: dir },
      );
      expect(join(dir, "check.sh").length).toBeGreaterThan(200);
      expect(created.stderr).toBeUndefined();
      const id = idFrom(created.stdout);
      const updated = await t.cli.run(["update", id, "--project", "proj_test", "--script-file", "check.sh"], { cwd: dir });
      expect(updated.exitCode).toBe(0);
      // Stored value must still pass older apps' 200-char check.
      const row = t.db.prepare("SELECT execution FROM automations WHERE id = ?").get(id) as { execution: string };
      const stored = JSON.parse(row.execution).scriptFile as string;
      expect(stored.length).toBeLessThanOrEqual(200);
      expect(stored.endsWith("/scripts/check.sh")).toBe(true);
    } finally {
      await t.cleanup();
    }
  });

  it("reads the file on the thread's environment host or the --host override", async () => {
    const t = await setup();
    const sourcePath = join(t.srcDir, "hello.sh");
    await writeFile(sourcePath, "echo hi\n");
    try {
      const inThread = await t.cli.run(
        [
          "create",
          "--project",
          "proj_test",
          "--name",
          "thread-host",
          "--in",
          "30m",
          "--script-file",
          sourcePath,
        ],
        { cwd: "/nonexistent", threadId: "thr_env" },
      );
      expect(inThread.exitCode).toBe(0);
      expect(t.reads.at(-1)).toEqual({
        hostId: "host_laptop",
        path: sourcePath,
      });
      expect(inThread.stdout).toContain(
        `Copied ${sourcePath} (host host_laptop)`,
      );
      expect(inThread.stdout).toContain(
        `--script-file ${sourcePath} --host host_laptop --interpreter bash`,
      );

      const byName = await t.cli.run(
        [
          "create",
          "--project",
          "proj_test",
          "--name",
          "named-host",
          "--in",
          "30m",
          "--script-file",
          sourcePath,
          "--host",
          "laptop",
        ],
        {},
      );
      expect(byName.exitCode).toBe(0);
      expect(t.reads.at(-1)).toEqual({
        hostId: "host_laptop",
        path: sourcePath,
      });

      const noEnv = await t.cli.run(
        [
          "create",
          "--project",
          "proj_test",
          "--name",
          "no-env",
          "--in",
          "30m",
          "--script-file",
          sourcePath,
        ],
        { threadId: "thr_bare" },
      );
      expect(noEnv.exitCode).toBe(0);
      expect(t.reads.at(-1)).toEqual({ hostId: undefined, path: sourcePath });

      const hostOnly = await t.cli.run(
        [
          "create",
          "--project",
          "proj_test",
          "--name",
          "host-only",
          "--in",
          "30m",
          "--script",
          "echo hi",
          "--host",
          "laptop",
        ],
        {},
      );
      expect(hostOnly.exitCode).toBe(1);
      expect(hostOnly.stderr).toContain("--host requires --script-file");

      // An agent loop's path is on the caller's host, not the list's first one (#1757).
      const agentPath =
        "create --project proj_test --name path --in 30m --prompt hi --provider codex --model gpt-5 --environment /work --json".split(
          " ",
        );
      const pathInThread = await t.cli.run(agentPath, { threadId: "thr_env" });
      expect(
        JSON.parse(pathInThread.stdout!).execution.environment.hostId,
      ).toBe("host_laptop");
      expect((await t.cli.run(agentPath, {})).stderr).toContain(
        "More than one machine is connected",
      );
    } finally {
      await t.cleanup();
    }
  });

  it("a thread with no machine here, like a Cloud thread through room-cli mac run, reads files on this machine (#3504)", async () => {
    const t = await setup();
    const file = join(t.srcDir, "p.md");
    await writeFile(file, "hi");
    const create = `create --project proj_test --name p --in 30m --prompt-file ${file} --provider codex --model gpt-5 --json`;
    const run = (argv: string, threadId = "thr_bare") =>
      t.cli.run(argv.split(" "), { threadId });
    try {
      // Two machines are connected, yet it needs no --host, as outside a thread.
      const { id } = JSON.parse((await run(create)).stdout!);
      const update = `update ${id} --project proj_test --prompt-file ${file}`;
      expect((await run(update)).exitCode).toBe(0);
      const here = { hostId: undefined, path: file };
      expect(t.reads).toEqual([here, here]);
      // A Manual or Auto thread with no machine is still refused (#2096).
      const manual = `${create} --permission-mode accept-edits`;
      expect((await run(manual, "thr_manual")).stderr).toContain(
        "must be a file in its own folder on its own machine",
      );
      expect(t.reads).toHaveLength(2);
    } finally {
      await t.cleanup();
    }
  });

  it("saves the calling thread's [1m] model only on a Claude Code loop (#3479)", async () => {
    const t = await setup();
    const loop =
      "--project proj_test --name m --in 30m --prompt hi --environment /work --json".split(
        " ",
      );
    const save = async (argv: string[]) =>
      JSON.parse(
        (
          await t.cli.run([...argv, "--model", "claude-opus-5-5"], {
            threadId: "thr_env",
          })
        ).stdout!,
      );
    try {
      for (const [provider, model] of [
        ["codex", "claude-opus-5-5"],
        ["claude-code", "claude-opus-5-5[1m]"],
      ]) {
        const created = await save([
          "create",
          ...loop,
          "--provider",
          provider!,
        ]);
        expect(created.execution.model).toBe(model);
        // An update without --provider checks the saved loop's.
        const updated = await save([
          "update",
          created.id,
          "--project",
          "proj_test",
          "--json",
        ]);
        expect(updated.execution.model).toBe(model);
      }
    } finally {
      await t.cleanup();
    }
  });

  it("--agent, repeated, saves agents that take turns; one --agent ends them", async () => {
    const t = await setup();
    const base = ["--project", "proj_test", "--json"];
    try {
      const created = await t.cli.run(
        ["create", ...base, "--name", "turns", "--in", "30m", "--prompt", "p", "--agent", "codex,gpt-5,high", "--agent", "codex,gpt-6.1-sol"],
        {},
      );
      expect(created.stderr ?? "").toBe("");
      const { id, execution } = JSON.parse(created.stdout!);
      expect(execution).toMatchObject({
        providerId: "codex",
        model: "gpt-5",
        reasoningLevel: "high",
        agents: [{ providerId: "codex", model: "gpt-5", reasoningLevel: "high" }, { providerId: "codex", model: "gpt-6.1-sol" }],
      });
      const one = await t.cli.run(["update", id, ...base, "--agent", "codex,gpt-6.1-sol,low"], {});
      expect(JSON.parse(one.stdout!).execution).toMatchObject({ model: "gpt-6.1-sol", reasoningLevel: "low" });
      expect(JSON.parse(one.stdout!).execution.agents).toBeUndefined();
      // Waiting for its agent's sign-in, an edit on that agent keeps it waiting; agents that take turns end it (#609).
      const pause = { pauseReason: "sign_in", pauseMeta: "codex" } as const;
      setAutomationEnabled(t.db, {
        projectId: "proj_test",
        automationId: id,
        enabled: false,
        nextRunAt: null,
        lastError: "Sign in to Codex again.",
        ...pause,
      });
      await t.cli.run(["update", id, ...base, "--agent", "codex,gpt-5"], {});
      expect(getAutomation(t.db, id)).toMatchObject(pause);
      const turns = ["--agent", "codex,gpt-5", "--agent", "codex,gpt-6.1-sol"];
      await t.cli.run(["update", id, ...base, ...turns], {});
      expect(getAutomation(t.db, id)).toMatchObject({
        enabled: true,
        nextRunAt: expect.any(Number),
        pauseReason: null,
        pauseMeta: null,
        lastError: null,
      });
      expect((await t.cli.run(["update", id, ...base, "--agent", "codex"], {})).stderr).toContain("use PROVIDER,MODEL[,REASONING]");
      expect((await t.cli.run(["update", id, ...base, "--agent", "codex,gpt-5", "--model", "x"], {})).stderr).toContain("not both");
    } finally {
      await t.cleanup();
    }
  });

  it("a thread below Full Access makes, changes and runs only loops within its own mode (#2093)", async () => {
    const t = await setup();
    const loop = "--project proj_test --name a --in 30m --json";
    const agent = `create ${loop} --prompt hi --provider codex --model gpt-5`;
    const script = ["create", ...loop.split(" "), "--script", "echo hi"];
    const run = (argv: string[] | string, threadId?: string) =>
      t.cli.run(
        typeof argv === "string" ? argv.split(" ") : argv,
        threadId ? { threadId } : {},
      );
    const refused = "so it can't make, change, run, pause, resume or delete this loop";
    try {
      // Auto gets an Auto loop; Manual gets one only when it asks, since it waits for approvals.
      const auto = JSON.parse((await run(agent, "thr_auto")).stdout!);
      expect(auto.execution.permissionMode).toBe("auto");
      expect((await run(agent, "thr_manual")).stderr).toContain(
        "This thread runs in Manual, so a loop it makes would run in Manual and wait for approvals.",
      );
      const manual = `${agent} --permission-mode accept-edits`;
      const capped = JSON.parse((await run(manual, "thr_manual")).stdout!);
      expect(capped.execution.permissionMode).toBe("accept-edits");
      const higher = await run(`${agent} --permission-mode full`, "thr_manual");
      expect(higher.stderr).toContain(`${refused}: it runs in Full Access.`);
      expect((await run(script, "thr_manual")).stderr).toContain(
        `${refused}: its script would run outside this thread's sandbox.`,
      );
      // The user's own and a Full Access thread's loops are unchanged, and out of a Manual thread's reach.
      const full = JSON.parse((await run(agent)).stdout!);
      expect(full.execution.permissionMode).toBe("full");
      const scripted = JSON.parse((await run(script, "thr_env")).stdout!);
      for (const id of [full.id, scripted.id]) {
        for (const command of ["run", "pause", "resume", "update --name x", "delete --yes"]) {
          const [verb, ...rest] = command.split(" ");
          const argv = `${verb} ${id} --project proj_test ${rest.join(" ")}`;
          expect((await run(argv.trim(), "thr_manual")).stderr).toContain(
            refused,
          );
        }
      }
      const own = `update ${capped.id} --project proj_test`;
      expect(
        (await run(`${own} --permission-mode full`, "thr_manual")).stderr,
      ).toContain(refused);
      expect((await run(`${own} --name y`, "thr_manual")).exitCode).toBe(0);
    } finally {
      await t.cleanup();
    }
  });

  it("an Auto thread can pause and delete its own Local loop but not broader loops (#5096)", async () => {
    const t = await setup();
    const auto = { threadId: "thr_auto" };
    const project = ["--project", "proj_test"];
    const create = ["create", ...project, "--name", "a", "--in", "30m"];
    try {
      const script = idFrom((await t.cli.run([...create, "--script", "echo hi"], {})).stdout);
      const agent = [...create, "--prompt", "hi", "--provider", "codex", "--model", "gpt-5"];
      const full = idFrom((await t.cli.run(agent, {})).stdout);
      const own = idFrom((await t.cli.run(agent, auto)).stdout);
      for (const [id, reason] of [
        [script, "its script would run outside this thread's sandbox"],
        [full, "it runs in Full Access"],
      ] as const) {
        const paused = await t.cli.run(["pause", id, ...project], auto);
        expect(paused.exitCode).toBe(1);
        expect(paused.stderr).toContain(reason);
        expect(getAutomation(t.db, id)?.enabled).toBe(true);
        const deleted = await t.cli.run(["delete", id, ...project, "--yes"], auto);
        expect(deleted.exitCode).toBe(1);
        expect(deleted.stderr).toContain(reason);
        expect(getAutomation(t.db, id)?.enabled).toBe(true);
      }
      expect((await t.cli.run(["pause", own, ...project], auto)).exitCode).toBe(0);
      expect(getAutomation(t.db, own)?.enabled).toBe(false);
      expect((await t.cli.run(["resume", own, ...project], auto)).exitCode).toBe(0);
      expect(getAutomation(t.db, own)?.enabled).toBe(true);
      expect((await t.cli.run(["delete", own, ...project, "--yes"], auto)).exitCode).toBe(0);
      expect(getAutomation(t.db, own)).toBeNull();
    } finally {
      await t.cleanup();
    }
  });

  it("a Manual or Auto thread reads --prompt-file and --script-file only in its own folder (#2096)", async () => {
    const t = await setup();
    await writeFile(join(t.srcDir, "p.md"), "hi");
    // Its folder is a symlink: the daemon gets the real folder, as it refuses a symlinked root.
    await symlink(t.srcDir, join(t.srcDir, "ws-link"));
    const create = "create --project proj_test --name p --in 30m --provider codex --model gpt-5 --permission-mode auto".split(" ");
    try {
      // The daemon refuses a path outside rootPath, after resolving symlinks.
      expect((await t.cli.run([...create, "--prompt-file", "p.md"], { cwd: t.srcDir, threadId: "thr_ws" })).exitCode).toBe(0);
      expect(t.reads).toEqual([{ hostId: "host_laptop", path: join(t.srcDir, "p.md"), rootPath: await realpath(t.srcDir) }]);
      // On another machine, a local symlink at the same path (here to /) is never followed: the stored path is sent.
      await symlink("/", join(t.srcDir, "root-link"));
      expect((await t.cli.run([...create, "--prompt-file", "p.md"], { cwd: t.srcDir, threadId: "thr_far" })).exitCode).toBe(0);
      expect(t.reads[1]).toEqual({ hostId: "host_server", path: join(t.srcDir, "p.md"), rootPath: join(t.srcDir, "root-link") });
      const cloud = ["create", "--cloud", "--project", "proj_test", "--name", "c", "--in", "30m", "--prompt", "x", "--script-file", "/etc/hosts"];
      for (const [argv, threadId] of [[[...cloud, "--host", "server"], "thr_ws"], [cloud, "thr_manual"]] as const) {
        expect((await t.cli.run([...argv], { threadId })).stderr).toContain("must be a file in its own folder on its own machine");
      }
      expect(t.reads).toHaveLength(2);
    } finally {
      await t.cleanup();
    }
  });

  it("--prompt-file keeps option-like and multiline text as the agent prompt (#974)", async () => {
    const t = await setup();
    const prompt = "--script=echo review-only\r\n---\ntitle: x\n---\n\"q\" & | ^ %PATH%\n";
    const update = "---\nsecond\n";
    await writeFile(join(t.srcDir, "p.md"), `\uFEFF${prompt}`);
    await writeFile(join(t.srcDir, "u.md"), update);
    const agent = ["--provider", "codex", "--model", "gpt-5", "--json"];
    try {
      const created = await t.cli.run(
        ["create", "--project", "proj_test", "--name", "p", "--in", "30m", "--prompt-file", "p.md", ...agent],
        { cwd: t.srcDir },
      );
      expect(created.stderr ?? "").toBe("");
      const id = JSON.parse(created.stdout!).id as string;
      expect(JSON.parse(created.stdout!).execution).toMatchObject({ mode: "agent", prompt });
      const updated = await t.cli.run(
        ["update", id, "--project", "proj_test", "--prompt-file", join(t.srcDir, "u.md"), "--json"],
        {},
      );
      expect(JSON.parse(updated.stdout!).execution).toMatchObject({ mode: "agent", prompt: update });
      // A read the host never answered names the stage and says nothing was saved (#1653).
      const stalled = await t.cli.run(
        ["update", id, "--project", "proj_test", "--prompt-file", "stalled.md"],
        { cwd: t.srcDir, threadId: "thr_env" },
      );
      expect(stalled.stderr).toBe(
        "Could not read --prompt-file on host host_laptop, so nothing was saved and a retry is safe: HTTP 504: Timed out waiting for command result\n",
      );
      const shown = await t.cli.run(["show", id, "--project", "proj_test", "--json"], {});
      expect(JSON.parse(shown.stdout!).execution).toMatchObject({ prompt: update });
      const both = await t.cli.run(
        ["update", id, "--project", "proj_test", "--prompt", "x", "--prompt-file", "u.md"],
        { cwd: t.srcDir },
      );
      expect(both.stderr).toContain("Choose only one of --prompt and --prompt-file.");
      // The 1 MB limit counts the file's bytes, BOM included, not characters.
      for (const big of ["\u00e9".repeat(786_432), `\uFEFF${"a".repeat(1024 * 1024 - 1)}`]) {
        await writeFile(join(t.srcDir, "big.md"), big);
        const tooBig = await t.cli.run(
          ["update", id, "--project", "proj_test", "--prompt-file", "big.md"],
          { cwd: t.srcDir },
        );
        expect(tooBig.stderr).toContain("--prompt-file is larger than 1 MB.");
      }
    } finally {
      await t.cleanup();
    }
  });

  it("prints a refresh command that keeps script settings and quotes the path", async () => {
    const t = await setup();
    const sourcePath = join(t.srcDir, "my check $(id).py");
    await writeFile(sourcePath, "print('hi')\n");
    try {
      const created = await t.cli.run(
        [
          "create",
          "--project",
          "proj_test",
          "--name",
          "quoted",
          "--in",
          "30m",
          "--script-file",
          sourcePath,
          "--interpreter",
          "python3",
          "--timeout",
          "5000",
          "--env-json",
          '{"CHANNEL":"qa","MSG":"it\'s"}',
        ],
        {},
      );
      expect(created.exitCode).toBe(0);
      const automationId = idFrom(created.stdout);
      expect(created.stdout).toContain(
        `room-cli loop update ${automationId} --project proj_test --script-file '${sourcePath}' --interpreter python3`,
      );
    } finally {
      await t.cleanup();
    }
  });

  it("reads --timeout units and rejects a lost or unknown unit (#4325)", async () => {
    const t = await setup();
    const base = ["--project", "proj_test", "--script", "echo hi", "--json"];
    const timeoutOf = (result: { stdout?: string }) =>
      JSON.parse(result.stdout ?? "").execution.timeoutMs;
    try {
      const created = await t.cli.run(
        ["create", ...base, "--name", "t", "--in", "30m", "--timeout", "15m"],
        {},
      );
      expect(timeoutOf(created)).toBe(900_000);
      const id = JSON.parse(created.stdout ?? "").id;
      const update = (timeout: string) =>
        t.cli.run(["update", id, ...base, "--timeout", timeout], {});
      expect(timeoutOf(await update("30s"))).toBe(30_000);
      expect(timeoutOf(await update("5000"))).toBe(5_000);
      expect((await update("30")).stderr).toContain(
        "--timeout 30 is under a second.",
      );
      expect((await update("1h")).stderr).toContain(
        "--timeout must be at most 15m.",
      );
      expect((await update("1.5")).stderr).toContain(
        "--timeout must be a duration like 30s or 5m",
      );
    } finally {
      await t.cleanup();
    }
  });
});

describe("room CLI injection for script runs", () => {
  it("prefers the env pointers over PATH and macOS install locations", () => {
    expect(
      roomBinaryCandidates({
        ROOM_CLI: "/daemon/bundle/room-cli",
        ROOM_CLI_DIR: "/other/dir",
      })[0],
    ).toBe("/daemon/bundle/room-cli");
    expect(roomBinaryCandidates({ ROOM_CLI_DIR: "/daemon/bundle" })[0]).toBe(
      "/daemon/bundle/room-cli",
    );
  });

  it("expands PATH itself so every candidate is absolute", () => {
    expect(roomBinaryCandidates({ PATH: "/usr/bin:/opt/tools" })).toEqual([
      "/usr/bin/room-cli",
      "/opt/tools/room-cli",
      "/opt/homebrew/bin/room-cli",
      "/usr/local/bin/room-cli",
    ]);
    expect(
      roomBinaryCandidates({ PATH: "/usr/bin" }).every((c) => c.startsWith("/")),
    ).toBe(true);
  });

  it("drops entries that would resolve against the wrong directory", () => {
    expect(roomBinaryCandidates({ PATH: "/usr/bin::/bin" })).toEqual([
      "/usr/bin/room-cli",
      "/bin/room-cli",
      "/opt/homebrew/bin/room-cli",
      "/usr/local/bin/room-cli",
    ]);
    expect(
      roomBinaryCandidates({ ROOM_CLI: "  ", ROOM_CLI_DIR: "", PATH: "" }),
    ).toEqual(["/opt/homebrew/bin/room-cli", "/usr/local/bin/room-cli"]);
    expect(
      roomBinaryCandidates({
        ROOM_CLI: "./room",
        ROOM_CLI_DIR: "rel/dir",
        PATH: "",
      }),
    ).toEqual(["/opt/homebrew/bin/room-cli", "/usr/local/bin/room-cli"]);
  });

  it("prepends bb's directory to PATH only when it is absolute", () => {
    expect(scriptPathEnv("/daemon/bundle/room-cli", "/usr/bin:/bin")).toBe(
      "/daemon/bundle:/usr/bin:/bin",
    );
    expect(scriptPathEnv("room-cli", "/usr/bin:/bin")).toBe("/usr/bin:/bin");
    expect(scriptPathEnv(null, "/usr/bin:/bin")).toBe("/usr/bin:/bin");
    expect(scriptPathEnv("/daemon/bundle/room-cli", undefined)).toBe(
      "/daemon/bundle",
    );
  });
});

async function isProcessRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }

  if (process.platform !== "linux") return true;
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const closingParen = stat.lastIndexOf(")");
    const state = stat.slice(closingParen + 2, closingParen + 3);
    return state !== "Z" && state !== "X";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return false;
    throw error;
  }
}

describe("script process containment", () => {
  it("terminates descendant processes when a script times out", async () => {
    const pluginDataDir = await mkdtemp(
      join(tmpdir(), "bb-auto-process-group-"),
    );

    try {
      const result = await executeStoredScript({
        pluginDataDir,
        automationId: "auto_timeout",
        runId: "run_timeout",
        projectId: "proj_test",
        scriptSource:
          "sleep 30 &\nchild_pid=$!\nprintf 'child_pid=%s\\n' \"$child_pid\"\nwait $child_pid\n",
        interpreter: "bash",
        timeoutMs: 1_000,
        serverUrl: "http://127.0.0.1:38886",
      });
      const childPidMatch = result.output.match(/^child_pid=(\d+)$/mu);
      const childPid = Number.parseInt(childPidMatch?.[1] ?? "", 10);
      expect(result.timedOut).toBe(true);
      expect(Number.isSafeInteger(childPid)).toBe(true);

      let childRunning = true;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        childRunning = await isProcessRunning(childPid);
        if (!childRunning) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(childRunning).toBe(false);
    } finally {
      await rm(pluginDataDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("finds Homebrew Node on macOS after the loop's own PATH (#5517)", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-auto-brew-"));
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    onTestFinished(async () => {
      Object.defineProperty(process, "platform", platform);
      vi.unstubAllEnvs();
      vi.doUnmock("node:child_process");
      vi.resetModules();
      await rm(root, { recursive: true, force: true });
    });
    const brew = join(root, "brew");
    await mkdir(brew);
    await symlink(process.execPath, join(brew, "node"));
    const app = join(root, "app");
    await mkdir(app);
    await writeFile(join(app, "room-cli"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(join(root, "node"), "#!/bin/sh\necho custom\n", { mode: 0o755 });
    vi.resetModules();
    vi.doMock("node:child_process", async (original) => {
      const child = await original<typeof import("node:child_process")>();
      return {
        ...child,
        spawn(command: string, args: string[], options: SpawnOptions) {
          // Map both Mac install paths to the fixture, independent of the test machine's Node.
          const env = { ...options.env };
          env.PATH = env.PATH?.replace("/opt/homebrew/bin", brew).replace("/usr/local/bin", brew);
          return child.spawn(command, args, { ...options, env });
        },
      };
    });
    const runner = await import("./script-runner.js");
    Object.defineProperty(process, "platform", { value: "darwin" });
    vi.stubEnv("ROOM_CLI", join(app, "room-cli"));
    vi.stubEnv("PATH", app);
    const run = (env?: Record<string, string>) => runner.executeStoredScript({
      pluginDataDir: root, automationId: "auto", runId: "run", projectId: "proj",
      scriptSource: "console.log('homebrew')", interpreter: "node", timeoutMs: 5_000,
      env, serverUrl: "http://127.0.0.1:38886",
    });
    expect((await run()).output).toContain("homebrew");
    expect((await run({ PATH: root })).output).toContain("custom");
  });

  it.skipIf(process.platform === "win32")(
    "uses the Mac user's Git for Keychain access and falls back to bundled Git (#331)",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "loop-git-"));
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      onTestFinished(async () => {
        Object.defineProperty(process, "platform", platform);
        vi.unstubAllEnvs();
        vi.resetModules();
        await rm(root, { recursive: true, force: true });
      });
      vi.resetModules();
      const runner = await import("./script-runner.js");
      const bundled = join(root, "Cloudroom.app/Contents/Resources/git/bin");
      const user = join(root, "bin");
      await mkdir(bundled, { recursive: true });
      await mkdir(user);
      await symlink("/bin/bash", join(user, "bash"));
      await writeFile(join(root, "room-cli"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      await writeFile(join(bundled, "git"), "#!/bin/sh\necho bundled\n", { mode: 0o755 });
      await writeFile(join(user, "git"), "#!/bin/sh\necho keychain\n", { mode: 0o755 });
      Object.defineProperty(process, "platform", { value: "darwin" });
      vi.stubEnv("ROOM_CLI", join(root, "room-cli"));
      vi.stubEnv("PATH", `${bundled}:${user}`);
      const run = () => runner.executeStoredScript({
        pluginDataDir: root, automationId: "auto", runId: "run", projectId: "proj",
        scriptSource: "git --version", interpreter: "bash", timeoutMs: 5_000,
        serverUrl: "http://127.0.0.1:38886",
      });
      expect((await run()).output).toContain("keychain");
      await rm(join(user, "git"));
      expect((await run()).output).toContain("bundled");
    },
  );

  it.skipIf(process.platform === "win32")(
    "runs the interpreter from the loop's own PATH (#2890)",
    async () => {
      const pluginDataDir = await mkdtemp(join(tmpdir(), "bb-auto-path-"));
      onTestFinished(() => rm(pluginDataDir, { recursive: true, force: true }));
      const bin = join(pluginDataDir, "bin");
      await mkdir(bin);
      await writeFile(join(bin, "python3"), "#!/bin/sh\necho loop-python\n", {
        mode: 0o755,
      });
      const result = await executeStoredScript({
        pluginDataDir,
        automationId: "auto_path",
        runId: "run_path",
        projectId: "proj_test",
        scriptSource: "print('app-python')\n",
        scriptFile: "script.py",
        interpreter: "python3",
        timeoutMs: 5_000,
        env: { PATH: ` ${bin}` },
        serverUrl: "http://127.0.0.1:38886",
      });
      expect(result.output).toContain("loop-python");

      // Windows: the loop's own folders win, in order; a venv has only python.exe.
      const files = new Set([
        "\\tools\\python.exe",
        "C:tools\\python.exe",
        "\\x\\y\\bash.exe",
        "\\\\.\\pipe\\bash.exe",
        "C:\\venv\\Scripts\\python.exe",
        "C:\\tools\\python3.exe",
        "C:\\msys\\bin\\bash.exe",
      ]);
      const isFile = (path: string) => files.has(path);
      const loopPath =
        'rel;\\tools;C:tools;\\\\/x\\y;//./pipe;"C:\\venv\\Scripts";C:\\tools;C:\\msys\\bin';
      expect(loopWindowsInterpreter("python3", loopPath, isFile)).toBe(
        "C:\\venv\\Scripts\\python.exe",
      );
      expect(loopWindowsInterpreter("bash", loopPath, isFile)).toBe(
        "C:\\msys\\bin\\bash.exe",
      );
      expect(loopWindowsInterpreter("node", loopPath, isFile)).toBeNull();
      expect(loopWindowsInterpreter("bash", undefined, isFile)).toBeNull();
      const denied = (path: string) => {
        if (path.startsWith("C:\\venv")) throw new Error("EACCES");
        return files.has(path);
      };
      expect(loopWindowsInterpreter("python3", loopPath, denied)).toBe(
        "C:\\tools\\python3.exe",
      );
      // WSL's System32\bash.exe and the Store's python3.exe alias never win.
      const system = new Set([
        "C:\\Windows\\System32\\bash.exe",
        "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\python3.exe",
      ]);
      const systemPath =
        "C:\\Windows\\System32;C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\";
      for (const name of ["bash", "python3"]) {
        expect(
          loopWindowsInterpreter(
            name,
            systemPath,
            (path) => system.has(path),
            "C:\\WINDOWS",
          ),
        ).toBeNull();
      }
    },
  );
});

describe("script environment", () => {
  it("drops the app's NODE_ENV, so npm audit sees dev dependencies, but keeps a loop's own (#2945)", async () => {
    const pluginDataDir = await mkdtemp(join(tmpdir(), "bb-auto-node-env-"));
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const run = (env?: Record<string, string>) =>
        executeStoredScript({
          pluginDataDir,
          automationId: "auto_env",
          runId: "run_env",
          projectId: "proj_test",
          scriptSource: 'printf "NODE_ENV=%s" "${NODE_ENV-unset}"\n',
          interpreter: "bash",
          timeoutMs: 5_000,
          env,
          serverUrl: "http://127.0.0.1:38886",
        });
      expect((await run()).output).toContain("NODE_ENV=unset");
      expect((await run({ NODE_ENV: "production" })).output).toContain("NODE_ENV=production");
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
      await rm(pluginDataDir, { recursive: true, force: true });
    }
  });

  it("falls back only for a broken Windows Python alias and keeps the loop's PATH first (#4827)", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-auto-python-path-"));
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    onTestFinished(async () => {
      Object.defineProperty(process, "platform", platform);
      vi.unstubAllEnvs();
      vi.doUnmock("node:fs");
      vi.doUnmock("node:child_process");
      vi.resetModules();
      await rm(root, { recursive: true, force: true });
    });
    const store = "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps";
    const installed = "C:\\Python\\python.exe";
    const venv = "\\\\server\\venv\\Scripts\\python.exe";
    const files = new Set([store + "\\python3.exe", installed, venv]);
    let storeWorks = false;
    const broken = (command: string) => command === "python3" && !storeWorks;
    const spawn = vi.fn((command: string) => {
      const child = new ChildProcess();
      queueMicrotask(() => child.emit("close", broken(command) ? 9009 : 0));
      return child;
    });
    vi.resetModules();
    vi.doMock("node:fs", async (original) => ({
      ...await original<object>(),
      statSync: (path: string) => ({ isFile: () => files.has(path) }),
    }));
    vi.doMock("node:child_process", async (original) => ({
      ...await original<object>(),
      spawn,
      execFile: (command: string, args: string[], _options: object, done: (error: unknown) => void) =>
        done(broken(command) && args[0] === "--version" ? { code: 9009 } : null),
    }));
    const runner = await import("./script-runner.js");
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.stubEnv("PATH", store + ";C:\\Python");
    vi.stubEnv("ROOM_PYTHON", "C:\\app\\python.exe");
    const run = (env?: Record<string, string>) => runner.executeStoredScript({
      pluginDataDir: root, automationId: "auto", runId: "run", projectId: "proj",
      scriptSource: "print('ready')", interpreter: "python3", timeoutMs: 5_000,
      env, serverUrl: "http://127.0.0.1:38886",
    });
    expect((await run()).exitCode).toBe(0);
    await run({ PATH: "\\\\server\\venv\\Scripts" });
    vi.stubEnv("PATH", store);
    await run();
    storeWorks = true;
    await run();
    expect(spawn.mock.calls.map(([command]) => command)).toEqual([installed, venv, "C:\\app\\python.exe", "python3"]);
  });

  it("gives Windows scripts the app's own Python, as Local threads get it (#3467)", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-auto-python-"));
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    onTestFinished(async () => {
      Object.defineProperty(process, "platform", platform);
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    });
    const python = join(
      root,
      "server",
      "dist",
      "assets",
      "python",
      "python.exe",
    );
    await mkdir(join(python, ".."), { recursive: true });
    await writeFile(python, "");
    vi.stubEnv("ROOM_CLI_DIR", join(root, "host-daemon", "dist"));
    vi.stubEnv("ROOM_PYTHON", undefined);
    Object.defineProperty(process, "platform", { value: "win32" });
    const run = (env?: Record<string, string>) =>
      executeStoredScript({
        pluginDataDir: root,
        automationId: "auto_python",
        runId: "run_python",
        projectId: "proj_test",
        scriptSource:
          "console.log(`ROOM_PYTHON=${process.env.ROOM_PYTHON}`);\n",
        interpreter: "node",
        timeoutMs: 5_000,
        env,
        serverUrl: "http://127.0.0.1:38886",
      });
    expect((await run()).output).toContain(`ROOM_PYTHON=${python}\n`);
    // A loop's own ROOM_PYTHON (a venv, or the manual workaround) is kept.
    expect(
      (await run({ ROOM_PYTHON: "C:\\venv\\python.exe" })).output,
    ).toContain("ROOM_PYTHON=C:\\venv\\python.exe\n");
    await rm(python);
    expect((await run()).output).toContain("ROOM_PYTHON=undefined");
  });
});

describe("script shutdown", () => {
  it.skipIf(process.platform === "win32")(
    "stop() waits out a script that ignores SIGTERM and skips one that exited; startup leaves this server's own (#4459)",
    async () => {
      const pluginDataDir = await mkdtemp(join(tmpdir(), "bb-auto-stop-"));
      onTestFinished(() => rm(pluginDataDir, { recursive: true, force: true }));
      const pidFile = join(pluginDataDir, "pid");
      const scriptRuns = createScriptRunScope();
      const run = executeStoredScript({
        pluginDataDir,
        automationId: "auto_stop",
        runId: "run_stop",
        projectId: "proj_test",
        scriptSource: `trap '' TERM\necho $$ > "${pidFile}"\nwhile true; do sleep 0.1; done\n`,
        interpreter: "bash",
        timeoutMs: 60_000,
        serverUrl: "http://127.0.0.1:38886",
        scriptRuns,
      });
      // A second script exits on SIGTERM; the SIGKILL pass must skip its (possibly reused) group.
      const quitFile = join(pluginDataDir, "quit");
      const quits = executeStoredScript({
        pluginDataDir,
        automationId: "auto_quit",
        runId: "run_quit",
        projectId: "proj_test",
        scriptSource: `echo $$ > "${quitFile}"\nsleep 30\n`,
        interpreter: "bash",
        timeoutMs: 60_000,
        serverUrl: "http://127.0.0.1:38886",
        scriptRuns,
      });
      await vi.waitFor(() => readFile(pidFile, "utf8"));
      const quitPid = Number(
        await vi.waitFor(() => readFile(quitFile, "utf8")),
      );
      expect(await stopOrphanedRunScripts(pluginDataDir)).toBe(0);
      const kill = vi.spyOn(process, "kill");
      onTestFinished(() => kill.mockRestore());
      expect(await scriptRuns.stop()).toBe(0);
      expect(kill).not.toHaveBeenCalledWith(-quitPid, "SIGKILL");
      await quits;
      const settled = await Promise.race([
        run.then(() => "exited"),
        new Promise((resolve) => setTimeout(() => resolve("running"), 300)),
      ]);
      expect(settled).toBe("exited");
    },
  );
  it.skipIf(process.platform === "win32")(
    "startup stops only a recorded orphan group whose leader is unchanged and marked, even after exec (#4459)",
    async () => {
      const pluginDataDir = await mkdtemp(join(tmpdir(), "bb-auto-orphan-"));
      onTestFinished(() => rm(pluginDataDir, { recursive: true, force: true }));
      const runTmp = join(pluginDataDir, "run-tmp");
      await mkdir(runTmp, { recursive: true });
      await writeFile(join(runTmp, "run_other.sh"), "");
      // Orphans in their own groups, as after a server crash: a marked script that execs, and an unmarked tail.
      const { stdout } = spawnSync(
        "bash",
        [
          "-c",
          'set -m; CLOUDROOM_LOOP_RUN=m1 bash -c "sleep 0.2; exec sleep 30" >/dev/null 2>&1 & echo $!; tail -f "$1" >/dev/null 2>&1 & echo $!',
          "_",
          join(runTmp, "run_other.sh"),
        ],
        { encoding: "utf8" },
      );
      const [script, unrelated] = stdout.trim().split("\n").map(Number);
      onTestFinished(() => {
        for (const pid of [script!, unrelated!]) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      });
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      await recordScriptGroup(join(runTmp, "run_a.sh.pgid"), script!, "m1");
      await recordScriptGroup(join(runTmp, "run_b.sh.pgid"), unrelated!, "m1");
      await new Promise((resolve) => setTimeout(resolve, 400)); // past its exec
      expect(await stopOrphanedRunScripts(pluginDataDir)).toBe(1);
      await vi.waitFor(() => expect(alive(script!)).toBe(false));
      expect(alive(unrelated!)).toBe(true);
    },
  );
});

describe("script wake gate", () => {
  it("suppresses only a trailing wakeAgent false object", () => {
    expect(isWakeAgentSuppressed('hello\n{"wakeAgent": false}\n')).toBe(true);
    expect(isWakeAgentSuppressed('{"wakeAgent": true}\n')).toBe(false);
    expect(isWakeAgentSuppressed("not json\n")).toBe(false);
  });

  it("maps silent successful scripts to skipped runs", () => {
    expect(
      mapScriptResultToRun({ exitCode: 0, output: "", timedOut: false }),
    ).toMatchObject({ status: "skipped", skipReason: "empty output" });
    expect(
      mapScriptResultToRun({
        exitCode: 0,
        output: 'nothing\n{"wakeAgent": false}',
        timedOut: false,
      }),
    ).toMatchObject({ status: "skipped", skipReason: "wakeAgent false" });
    expect(
      mapScriptResultToRun({ exitCode: 2, output: "bad", timedOut: false }),
    ).toMatchObject({ status: "failed", error: "bad (exit 2)" });
    expect(
      mapScriptResultToRun({ exitCode: 2, output: "", timedOut: false }),
    ).toMatchObject({ status: "failed", error: "Script exited with code 2" });
    expect(
      mapScriptResultToRun({
        exitCode: 1,
        output:
          'Traceback (most recent call last):\n  File "report.py", line 76, in payload\n    cell["c"] += b["eventType"]["slug"]\n                 ~~~~~~~~~~~~~~^^^^^^^^\nTypeError: \'NoneType\' object is not subscriptable\n',
        stderr: "",
        timedOut: false,
      }),
    ).toMatchObject({
      status: "failed",
      error: "TypeError: 'NoneType' object is not subscriptable (exit 1)",
    });
    expect(
      mapScriptResultToRun({
        exitCode: 1,
        output: "Fetching data...\nError: ENOENT\n",
        stderr:
          "\x1b[31mError: ENOENT: no such file\x1b[0m\n    at Object.openSync (node:fs:562:18)\n    at main (file:///app/check.mjs:2:4) {\n  errno: -2,\n  code: 'ENOENT'\n}\n\nNode.js v22.14.0\n",
        timedOut: false,
      }),
    ).toMatchObject({
      status: "failed",
      error: "Error: ENOENT: no such file (exit 1)",
    });
  });
});

describe("legacy import", () => {
  it("ingests legacy rows, moves environment into agent execution, and imports scripts once", async () => {
    const db = createTestDb();
    const pluginDataDir = await mkdtemp(join(tmpdir(), "bb-auto-plugin-"));
    await mkdir(join(pluginDataDir, "import"), { recursive: true });
    await writeFile(
      join(pluginDataDir, "import", "legacy-automations.json"),
      JSON.stringify({
        automations: [legacyAutomationRow()],
        runs: [
          {
            id: "arun_legacy",
            automationId: "auto_legacy",
            runMode: "agent",
            threadId: "thr_legacy",
            status: "succeeded",
            trigger: "schedule",
            skipReason: null,
            error: null,
            output: null,
            exitCode: null,
            idempotencyKey: null,
            scheduledFor: 1000,
            startedAt: 1000,
            finishedAt: 1001,
          },
        ],
        scripts: {
          auto_legacy: { fileName: "script.sh", content: "echo ok\n" },
        },
      }),
    );
    const kv = new Map<string, unknown>();
    const room = {
      storage: {
        kv: {
          get: async <T>(key: string) => kv.get(key) as T | undefined,
          set: async (key: string, value: unknown) => {
            kv.set(key, value);
          },
        },
      },
      log: { info: () => undefined },
    };

    await ingestLegacyImport({ bb: room, db, pluginDataDir });
    await ingestLegacyImport({ bb: room, db, pluginDataDir });

    const imported = getAutomation(db, "auto_legacy");
    expect(imported).not.toBeNull();
    expect(JSON.parse(imported?.execution ?? "{}")).toMatchObject({
      mode: "agent",
      permissionMode: "accept-edits",
      environment: { type: "project-default" },
    });
    expect(
      listAutomationRuns(db, { automationId: "auto_legacy", limit: 10 }),
    ).toHaveLength(1);
    expect(kv.get("legacy-import-done")).toBe(true);
  });

  it("rejects legacy rows with inconsistent execution metadata", async () => {
    const cases = [
      {
        name: "run mode",
        row: legacyAutomationRow({ runMode: "script" }),
      },
      {
        name: "target thread",
        row: legacyAutomationRow({
          targetThreadId: "thr_row",
          execution: JSON.stringify({
            mode: "agent",
            prompt: "legacy",
            providerId: "codex",
            model: "gpt-5",
            permissionMode: "readonly",
            targetThreadId: "thr_execution",
          }),
        }),
      },
    ];

    for (const testCase of cases) {
      const db = createTestDb();
      const pluginDataDir = await mkdtemp(join(tmpdir(), "bb-auto-plugin-"));
      try {
        await mkdir(join(pluginDataDir, "import"), { recursive: true });
        await writeFile(
          join(pluginDataDir, "import", "legacy-automations.json"),
          JSON.stringify({
            automations: [testCase.row],
            runs: [],
            scripts: {},
          }),
        );
        const kv = new Map<string, unknown>();
        const room = {
          storage: {
            kv: {
              get: async <T>(key: string) => kv.get(key) as T | undefined,
              set: async (key: string, value: unknown) => {
                kv.set(key, value);
              },
            },
          },
          log: { info: () => undefined },
        };

        await expect(
          ingestLegacyImport({ bb: room, db, pluginDataDir }),
          testCase.name,
        ).rejects.toThrow(/does not match/u);
      } finally {
        await rm(pluginDataDir, { recursive: true, force: true });
      }
    }
  });
});

describe("loop fallback", () => {
  // fallback.ts caches usage per provider for the whole process: a fresh copy keeps other tests' mocks out.
  let loopAgent: typeof import("./fallback.js").loopAgent;
  let passOver: typeof import("./fallback.js").passOver;
  beforeEach(async () => {
    vi.resetModules();
    ({ loopAgent, passOver } = await import("./fallback.js"));
  });
  it("uses the quota of the login that runs each Local loop (#6046)", async () => {
    const { executeAgentRun } = await import("./run.js");
    const db = createTestDb();
    const spawn = vi.fn(async () => ({ id: "thr_run", status: "active", archivedAt: null, deletedAt: null }));
    let picked = false;
    const sdk = {
      threads: { spawn },
      plugins: { callRpc: async () => [{ id: picked ? "work" : "local", inUse: true, remoteReady: picked }] },
      environments: { get: async () => ({ hostId: "other" }) },
      cloudroom: { automations: async () => ({ agents: [
        { provider: "codex", model: "gpt-6.3-astra" },
        { provider: "acp-antigravity", model: "gemini-4-neon" },
      ] }) },
      system: {
        config: async () => ({ primaryHostId: "main" }),
        usageLimits: async ({ hostId, providerId }: { hostId?: string; providerId: string }) => {
          const full = hostId === "other" || (!hostId && picked)
            ? ["claude-code", "codex"]
            : hostId === "remote" ? ["claude-code"] : [];
          const usedPercent = full.includes(providerId) ? 100 : 20;
          return { [providerId]: { status: "ok", windows: [{ label: "Weekly", usedPercent }] } };
        },
        providerStates: async ({ providerId }: { providerId: string }) => ({ providers: [{ providerId, status: "ready" }] }),
      },
    };
    for (const [environment, expected, useAccount] of [
      [{ type: "host", hostId: "remote", workspace: { type: "personal" } }, "codex"],
      [{ type: "reuse", environmentId: "env_other" }, "acp-antigravity"],
      [{ type: "host", hostId: "main", workspace: { type: "personal" } }, "claude-code"],
      [{ type: "project-default" }, "claude-code"],
      [{ type: "host", hostId: "laptop", workspace: { type: "personal" } }, "acp-antigravity", true],
    ] as const) {
      picked = useAccount === true;
      const execution = {
        mode: "agent", prompt: "check", providerId: "claude-code", model: "claude-opus-5-5",
        reasoningLevel: "high", permissionMode: "full", environment,
      } as const;
      const automation = createScheduledAutomation(db, 1, `auto_${spawn.mock.calls.length}`, undefined, execution);
      passOver(automation.id, execution.providerId, "limit");
      const { run } = createManualRun(db, { automationId: automation.id, runMode: "agent", now: 2 });
      await executeAgentRun({ ...createAutomationServiceRoom(), sdk } as never, db, {
        automation: { ...automation, lastRunStatus: "failed" }, run, execution, onFailure: (error) => { throw error; },
      });
      expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: expected }));
    }
  });

  // Codex usage shows on a Mac with only a Cloud login and no CLI, so usage alone can't pick it.
  it("switches to the other agent only when it is ready on the loop's machine", async () => {
    let codexHealth = "not_installed";
    const providerStates = vi.fn(async (_args: { signal: AbortSignal }) => ({
      providers: [{ providerId: "codex", status: codexHealth }],
    }));
    const sdk = {
      system: {
        usageLimits: async ({ providerId }: { providerId: string }) => ({
          [providerId]: {
            status: "ok",
            windows: [
              {
                label: "Weekly limit",
                usedPercent: providerId === "claude-code" ? 100 : 40,
                resetsAt: null,
              },
            ],
          },
        }),
        providerStates,
      },
      cloudroom: { automations: async () => ({ fallback: true, agents: [{ provider: "codex", model: "gpt-6-astra", reasoning: "high" }] }) },
      threads: {},
    } as unknown as FallbackSdk;
    const automation = {
      lastRunStatus: "failed",
      lastRunThreadId: null,
    } as unknown as Parameters<typeof loopAgent>[2];
    const execution = {
      mode: "agent",
      providerId: "claude-code",
      model: "claude-fable-5-1",
      reasoningLevel: "high",
      environment: {
        type: "host",
        hostId: "host-mac",
        workspace: { type: "personal" },
      },
    } as unknown as Parameters<typeof loopAgent>[3];
    // A plan limit skips the run (ADR 0344), and only that skip checks usage like a failed run (#1807).
    const db = createTestDb();
    const skipped = {
      ...createScheduledAutomation(db, 1),
      lastRunStatus: "skipped",
    } as typeof automation;
    const skip = (now: number, skipReason: string) =>
      closeAutomationRun(db, {
        runId: createManualRun(db, {
          automationId: skipped.id,
          runMode: "agent",
          now,
        }).run.id,
        status: "skipped",
        skipReason,
        now,
      });
    skip(1, "stopped");
    const usageLimits = vi.spyOn(sdk.system!, "usageLimits");
    expect(await loopAgent(sdk, db, skipped, execution)).toMatchObject({
      providerId: "claude-code",
    });
    expect(usageLimits).not.toHaveBeenCalled();
    skip(2, "plan limit: weekly");

    expect(await loopAgent(sdk, db, skipped, execution)).toMatchObject({
      providerId: "claude-code",
    });
    // Only Codex is checked, with a bounded wait, so an unrelated slow agent can't hold the loop.
    expect(providerStates).toHaveBeenCalledWith({
      hostId: "host-mac",
      providerId: "codex",
      signal: expect.any(AbortSignal),
    });
    codexHealth = "ready";
    // A check that doesn't answer within its 5 s bound counts as not ready.
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(AbortSignal.abort());
    providerStates.mockImplementationOnce(
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    expect(await loopAgent(sdk, db, automation, execution)).toMatchObject({
      providerId: "claude-code",
    });
    expect(timeout).toHaveBeenCalledWith(5_000);
    timeout.mockRestore();
    // Switching Stops the last run's idle or failed thread, cancelling its retries, as after a failed run.
    let status = "active";
    sdk.threads.get = async () => ({ status, dispatchingMessageCount: 0 });
    const stop = vi.fn(async () => ({}));
    sdk.threads.stop = stop;
    const last = { ...automation, lastRunThreadId: "thr_last" };
    // A busy thread may already run a retry, so the loop keeps its agent this run.
    expect(await loopAgent(sdk, db, last, execution)).toMatchObject({
      providerId: "claude-code",
    });
    status = "error";
    // A webhook run's retry holds its own events, so the switch leaves it.
    const webhook = { ...last, triggerType: "webhook" as const };
    expect(await loopAgent(sdk, db, webhook, execution)).toMatchObject({
      providerId: "codex",
    });
    expect(stop).not.toHaveBeenCalled();
    expect(await loopAgent(sdk, db, last, execution)).toMatchObject({
      providerId: "codex",
      model: "gpt-6-astra",
    });
    expect(stop).toHaveBeenCalledWith({ threadId: "thr_last" });
    // An unknown reset ends the 10-minute memory, but a loop that switched keeps checking, so it doesn't go back (#1807).
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 3_600_000);
    const succeeded = { ...automation, lastRunStatus: "succeeded" as const };
    expect(await loopAgent(sdk, db, succeeded, execution)).toMatchObject({
      providerId: "codex",
    });
    // Turning fallback off applies within 10 minutes, to a loop that already switched too.
    sdk.cloudroom = { automations: async () => ({ fallback: false }) } as never;
    vi.setSystemTime(Date.now() + 600_000);
    expect(await loopAgent(sdk, db, succeeded, execution)).toMatchObject({
      providerId: "claude-code",
    });
    vi.useRealTimers();
  });

  it.each([
    ["auto", "full", { type: "project-default" }, "codex"],
    ["full", "full", { type: "project-default" }, "acp-antigravity"],
    ["auto", "accept-edits", { type: "project-default" }, "acp-antigravity"],
    ["auto", "full", { type: "host", hostId: "other", workspace: { type: "personal" } }, "acp-antigravity"],
    ["auto", "full", { type: "reuse", environmentId: "env_other" }, "acp-antigravity"],
  ] as const)(
    "spawns the first fallback for %s with primary limit %s in %j (#4971)",
    async (permissionMode, primaryLimit, environment, expected) => {
      const { executeAgentRun } = await import("./run.js");
      const db = createTestDb();
      const execution = {
        mode: "agent", prompt: "check", providerId: "claude-code", model: "claude-opus-5-5",
        reasoningLevel: "high", permissionMode, environment,
      } as const;
      const automation = createScheduledAutomation(db, 1, "auto_mode", undefined, execution);
      const { run } = createManualRun(db, { automationId: automation.id, runMode: "agent", now: 2 });
      const modes = (id: string) => id === "acp-antigravity" ? ["accept-edits", "full"] : ["accept-edits", "auto", "full"];
      const spawn = vi.fn(async ({ providerId, permissionMode }: { providerId: string; permissionMode: string }) => {
        const effective = environment.type === "project-default" && primaryLimit === "full" ? permissionMode : "accept-edits";
        if (!modes(providerId).includes(effective)) throw Object.assign(new Error("Unsupported permission mode"), { status: 400, code: "invalid_request" });
        return { id: "thr_fallback", status: "active", archivedAt: null, deletedAt: null };
      });
      const sdk = {
        cloudroom: { automations: async () => ({ agents: [{ provider: "acp-antigravity", model: "gemini-4-neon" }, { provider: "codex", model: "gpt-6.3-astra" }] }) },
        providers: { list: async ({ providerId: id }: { providerId: string }) => [{ id, capabilities: { permissionModes: modes(id) } }] },
        hosts: { list: async () => [{ id: "other", maxPermissionMode: "accept-edits" }, { id: "main", maxPermissionMode: primaryLimit }] },
        environments: { get: async () => ({ hostId: "other" }) },
        system: {
          config: async () => ({ primaryHostId: "main" }),
          usageLimits: async () => ({ "claude-code": { status: "ok", windows: [{ label: "Weekly", usedPercent: 100 }] } }),
          providerStates: async ({ providerId }: { providerId: string }) => ({ providers: [{ providerId, status: "ready" }] }),
        },
        threads: { spawn },
      };
      await executeAgentRun({ ...createAutomationServiceRoom(), sdk } as never, db, {
        automation: { ...automation, lastRunStatus: "failed" }, run, execution, onFailure: (error) => { throw error; },
      });
      expect(spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: expected, permissionMode }));
    },
  );

  it("runs a loop at its limit on the account's first free agent: Neon, Opus, Astra at high unless changed (David, 2026-12-16)", async () => {
    let settings: unknown = null;
    let claudeFull = true;
    let antigravity: unknown = { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 40, resetsAt: null }, { label: "Weekly · 3P", usedPercent: 100, resetsAt: null }] };
    const sdk = {
      // Signed out, the app falls back to the same preset.
      cloudroom: { automations: async () => settings ?? Promise.reject(new Error("signed out")), snippets: async () => null },
      system: {
        executionOptions: async () => ({ models: [{ model: "gpt-6.3-astra", isDefault: true }] }),
        // Usage that can't be read counts as free.
        usageLimits: async ({ providerId }: { providerId: string }) => ({
          [providerId]: providerId === "acp-antigravity"
            ? antigravity
            : { status: "ok", windows: [{ label: "Weekly limit", usedPercent: providerId === "claude-code" && claudeFull ? 100 : 40, resetsAt: null }] },
        }),
        providerStates: async ({ providerId }: { providerId: string }) => ({ providers: [{ providerId, status: "ready" }] }),
      },
      threads: {},
    } as unknown as FallbackSdk;
    const db = createTestDb();
    const automation = { id: "auto_new", lastRunStatus: "failed", lastRunThreadId: null } as unknown as Parameters<typeof loopAgent>[2];
    const execution = {
      mode: "agent",
      prompt: "check",
      providerId: "claude-code",
      model: "claude-opus-5-5[1m]",
      reasoningLevel: "max",
      permissionMode: "full",
      environment: { type: "host", hostId: "host-mac", workspace: { type: "personal" } },
    } as unknown as Parameters<typeof loopAgent>[3];
    // Its full window for other makers' models doesn't stop a Gemini.
    expect(await loopAgent(sdk, db, automation, execution)).toEqual({ providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high" });
    // One whose run there failed gives way to the next (#3977). The loop's own provider is never its fallback.
    passOver("auto_new", "acp-antigravity", "failed");
    expect(await loopAgent(sdk, db, automation, execution)).toEqual({ providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high" });
    // A limit this Mac can't read is known from the run it stopped.
    antigravity = { status: "ok", windows: [] };
    const neon = { ...execution, providerId: "acp-antigravity", model: "gemini-4-neon" } as typeof execution;
    expect(await loopAgent(sdk, db, automation, neon)).toMatchObject({ providerId: "acp-antigravity" });
    passOver("auto_new", "acp-antigravity", "limit");
    expect(await loopAgent(sdk, db, automation, neon)).toMatchObject({ providerId: "codex" });
    expect(await loopAgent(sdk, db, automation, { ...execution, fallback: false })).toMatchObject({ providerId: "claude-code" });
    settings = { fallback: true, agents: [{ provider: "acp-antigravity", model: "gemini-4-neon", reasoning: "low" }, { provider: "codex", model: "gpt-6-luna", reasoning: "medium" }] };
    expect(await loopAgent(sdk, db, automation, execution)).toEqual({ providerId: "codex", model: "gpt-6-luna", reasoningLevel: "medium" });

    // A repeating same-thread loop moves its thread instead, past an agent that can't start, and back once its own is free.
    const thread = { id: "thr_home", status: "idle", archivedAt: null, deletedAt: null, providerId: "claude-code", model: "claude-opus-5-5[1m]", reasoningLevel: "max" };
    const moves: string[] = [];
    const texts: string[] = [];
    sdk.threads = {
      get: async () => ({ ...thread }),
      defaultExecutionOptions: async () => ({ ...thread }),
      update: async ({ threadId: _threadId, ...agent }: { threadId: string; providerId: string }) => {
        moves.push(agent.providerId);
        if (agent.providerId === "acp-antigravity") throw new Error("Antigravity is signed out.");
        return Object.assign(thread, agent);
      },
      send: async ({ input }: { input: { text: string }[] }) => void texts.push(input[0]!.text),
    } as never;
    const { executeAgentRun } = await import("./run.js");
    const room = { ...createAutomationServiceRoom(), sdk } as never;
    createAutomation(db, {
      id: "auto_home", projectId: "proj_test", name: "Inbox", enabled: true, origin: "human", createdByThreadId: null, nextRunAt: 1,
      trigger: { triggerType: "schedule", cron: "0 * * * *", timezone: "UTC" }, runMode: "agent", execution: { ...execution, targetThreadId: thread.id },
    } as never);
    let now = Date.now();
    const run = async (skipReason?: string) => {
      const { run } = createManualRun(db, { automationId: "auto_home", runMode: "agent", now: ++now });
      const loop = getAutomation(db, "auto_home")!;
      await executeAgentRun(room, db, { automation: loop, run, execution: JSON.parse(loop.execution), onFailure: () => undefined });
      closeAutomationRun(db, { runId: run.id, status: skipReason ? "skipped" : "succeeded", ...(skipReason ? { skipReason } : {}), now: ++now });
      return thread.providerId;
    };
    expect([await run(), await run(), moves]).toEqual(["codex", "codex", ["acp-antigravity", "codex"]]);
    expect(texts[1]).toContain("this run is on Codex · gpt-6-luna instead of this loop's own Claude Code · claude-opus-5-5[1m], because Claude Code is at its plan limit");
    // Healing the fallback model must still bring this thread back to Claude after the reset (#5091).
    await run("model unavailable: model_rejected");
    expect([await run(), thread.model]).toEqual(["codex", "gpt-6.3-astra"]);
    expect(texts.at(-1)).toContain("instead of this loop's own Claude Code");
    // Usage is read again after its one-minute cache.
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => void vi.useRealTimers());
    vi.setSystemTime(Date.now() + 120_000);
    claudeFull = false;
    expect([await run(), thread.model, thread.reasoningLevel, texts.at(-1)!.includes("Note from Cloudroom")]).toEqual(["claude-code", "claude-opus-5-5[1m]", "max", false]);
    // Moved again, then switched by hand: the thread is the user's, so it never goes back.
    await run("plan limit: weekly");
    claudeFull = true;
    expect(await run()).toBe("codex");
    thread.providerId = "acp-cursor";
    claudeFull = false;
    vi.setSystemTime(Date.now() + 120_000);
    expect(await run()).toBe("acp-cursor");
  });

  it("runs a fallback agent the loop doesn't save on its newest model without a write, and saves its own (#5222)", async () => {
    const db = createTestDb();
    // Only updateAutomation sets trigger_config.
    db.exec(
      "CREATE TEMP TABLE writes (id TEXT); CREATE TEMP TRIGGER w AFTER UPDATE OF trigger_config ON automations BEGIN INSERT INTO writes VALUES (new.id); END",
    );
    const listed: Record<string, string> = {
      "claude-code": "claude-opus-5-6",
      codex: "gpt-6.3-astra",
    };
    const spawned: { model: string }[] = [];
    const sdk = {
      cloudroom: {
        automations: async () => ({
          fallback: true,
          agents: [
            {
              provider: "claude-code",
              model: "claude-opus-5-5",
              reasoning: "high",
            },
          ],
        }),
      },
      system: {
        usageLimits: async ({ providerId }: { providerId: string }) => ({
          [providerId]: {
            status: "ok",
            windows: [
              {
                label: "Weekly",
                usedPercent: providerId === "codex" ? 100 : 10,
                resetsAt: null,
              },
            ],
          },
        }),
        providerStates: async ({ providerId }: { providerId: string }) => ({
          providers: [{ providerId, status: "ready" }],
        }),
        executionOptions: async ({ providerId }: { providerId: string }) => ({
          models: [
            {
              model: listed[providerId],
              supportedReasoningEfforts: [{ reasoningEffort: "high" }],
            },
          ],
          selectedOnlyModels: [],
          modelLoadError: null,
        }),
      },
      threads: {
        spawn: async (args: { model: string }) => (
          spawned.push(args),
          {
            id: `thr_${spawned.length}`,
            status: "active",
            archivedAt: null,
            deletedAt: null,
          }
        ),
      },
    } as unknown as FallbackSdk;
    const { executeAgentRun } = await import("./run.js");
    const room = { ...createAutomationServiceRoom(), sdk } as never;
    const run = async (id: string, providerId: string, model: string) => {
      createAutomation(db, {
        id,
        projectId: "proj_test",
        name: id,
        enabled: true,
        origin: "human",
        createdByThreadId: null,
        nextRunAt: 1,
        trigger: {
          triggerType: "schedule",
          cron: "0 * * * *",
          timezone: "UTC",
        },
        runMode: "agent",
        execution: {
          mode: "agent",
          prompt: "check",
          providerId,
          model,
          reasoningLevel: "high",
          permissionMode: "full",
          environment: {
            type: "host",
            hostId: "host-mac",
            workspace: { type: "personal" },
          },
        },
      } as never);
      const { run } = createManualRun(db, {
        automationId: id,
        runMode: "agent",
        now: Date.now(),
      });
      const loop = getAutomation(db, id)!;
      // Its last run failed, so it checks its agent's limit.
      await executeAgentRun(room, db, {
        automation: { ...loop, lastRunStatus: "failed" },
        run,
        execution: JSON.parse(loop.execution),
        onFailure: () => undefined,
      });
      return [
        spawned.at(-1)!.model,
        JSON.parse(getAutomation(db, id)!.execution).model,
      ];
    };
    // Codex is at its limit: the default Claude Code fallback runs Opus 5.6, and the loop keeps Codex.
    expect(await run("auto_codex", "codex", "gpt-6.3-astra")).toEqual([
      "claude-opus-5-6",
      "gpt-6.3-astra",
    ]);
    expect(await run("auto_opus", "claude-code", "claude-opus-5-5")).toEqual([
      "claude-opus-5-6",
      "claude-opus-5-6",
    ]);
    expect(db.prepare("SELECT id FROM writes").pluck().all()).toEqual([
      "auto_opus",
    ]);
  });

  it("auto-heals retired Local loop models (fresh and same-thread) and updates same-thread agents directly", async () => {
    const db = createTestDb();
    let claudeModels = [
      { model: "claude-opus-5-5", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
    ];
    const spawned: Record<string, unknown>[] = [];
    const thread = {
      id: "thr_local_dead",
      status: "idle",
      archivedAt: null,
      deletedAt: null,
      providerId: "claude-code",
      model: "monaka-lune",
      reasoningLevel: "high",
    };
    const threadUpdates: Record<string, unknown>[] = [];
    let switchFails = false;
    const sdk = {
      cloudroom: {
        automations: async () => ({
          fallback: true,
          agents: [{ provider: "codex", model: "gpt-6.3-astra", reasoning: "high" }],
        }),
      },
      projects: {
        get: async () => ({ id: "proj_test", name: "Test", deletedAt: null, archivedAt: null }),
      },
      providers: {
        list: async () => [
          { id: "claude-code", available: true, capabilities: { permissionModes: ["full", "auto"] } },
          { id: "codex", available: true, capabilities: { permissionModes: ["full", "auto"] } },
        ],
      },
      system: {
        usageLimits: async ({ providerId }: { providerId: string }) => ({
          [providerId]: { status: "ok", windows: [{ label: "Weekly", usedPercent: 10, resetsAt: null }] },
        }),
        providerStates: async ({ providerId }: { providerId: string }) => ({
          providers: [{ providerId, status: "ready" }],
        }),
        executionOptions: async ({ providerId }: { providerId: string }) => ({
          models: providerId === "claude-code" ? claudeModels : [{ model: "gpt-6.3-astra", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "high" }] }],
          selectedOnlyModels: [],
          modelLoadError: null,
        }),
      },
      threads: {
        get: async () => ({ ...thread, dispatchingMessageCount: 0 }),
        stop: async () => ({}),
        defaultExecutionOptions: async () => ({ ...thread }),
        update: async (args: Record<string, unknown>) => {
          if (switchFails) return null;
          threadUpdates.push(args);
          Object.assign(thread, {
            ...(args.providerId ? { providerId: args.providerId } : {}),
            ...(args.model ? { model: args.model } : {}),
            ...(args.reasoningLevel ? { reasoningLevel: args.reasoningLevel } : {}),
          });
          return { ...thread };
        },
        send: async () => ({ requestId: "req_sent" }),
        spawn: async (args: Record<string, unknown>) => {
          spawned.push(args);
          return { id: `thr_spawn_${spawned.length}`, status: "active", archivedAt: null, deletedAt: null };
        },
      },
    } as unknown as FallbackSdk;
    const { executeAgentRun, closeAutomationRunForSettledThread } = await import("./run.js");
    const { isModelUnavailableError } = await import("./fallback.js");
    const room = { ...createAutomationServiceRoom(), sdk } as never;

    // 0. False-positive text never matches model-unavailable detection.
    expect(isModelUnavailableError("The model tried to read a file that does not exist")).toBe(false);
    expect(isModelUnavailableError("MCP server for model context not found")).toBe(false);
    expect(isModelUnavailableError("Reasoning effort 'xhigh' for model 'gpt-5' is not supported")).toBe(false);
    expect(isModelUnavailableError("The model `monaka-lune` does not exist")).toBe(true);

    // 1. Fresh-thread Local loop keeps uncataloged models until a real failure, then Step A -> Step B -> pauses cleanly.
    createAutomation(db, {
      id: "auto_fresh_dead",
      projectId: "proj_test",
      name: "Fresh dead",
      enabled: true,
      origin: "human",
      createdByThreadId: null,
      nextRunAt: 1,
      trigger: { triggerType: "schedule", cron: "0 * * * *", timezone: "UTC" },
      runMode: "agent",
      execution: {
        mode: "agent",
        prompt: "check",
        providerId: "claude-code",
        model: "monaka-lune",
        reasoningLevel: "high",
        permissionMode: "full",
        environment: { type: "host", hostId: "host-mac", workspace: { type: "personal" } },
      },
    } as never);
    let now = Date.now();
    const runFresh = async () => {
      const { run } = createManualRun(db, { automationId: "auto_fresh_dead", runMode: "agent", now: ++now });
      const loop = getAutomation(db, "auto_fresh_dead")!;
      await executeAgentRun(room, db, { automation: loop, run, execution: JSON.parse(loop.execution), onFailure: () => undefined });
      return run.id;
    };
    await runFresh();
    expect(spawned[0]!.model).toBe("monaka-lune");

    // Real model failure -> Step A heals saved model to claude-opus-5-5 and skips (#1, 0 failures).
    await closeAutomationRunForSettledThread(room, db, {
      threadId: "thr_spawn_1",
      status: "failed",
      error: "There's an issue with the selected model (monaka-lune). It may not exist or you may not have access to it.",
      modelUnavailable: true,
      provider: "claude-code",
    });
    expect(getAutomation(db, "auto_fresh_dead")!.consecutiveFailures).toBe(0);
    await runFresh();
    expect(spawned[1]!.providerId).toBe("claude-code");
    expect(spawned[1]!.model).toBe("claude-opus-5-5");

    // If healed flagship ALSO fails -> Step B holds claude-code for 24h, skips (#2, 0 failures), and falls back to Codex.
    await closeAutomationRunForSettledThread(room, db, {
      threadId: "thr_spawn_2",
      status: "failed",
      error: "There's an issue with the selected model (claude-opus-5-5). It may not exist or you may not have access to it.",
      modelUnavailable: true,
      provider: "claude-code",
    });
    expect(getAutomation(db, "auto_fresh_dead")!.consecutiveFailures).toBe(0);
    await runFresh();
    expect(spawned[2]!.providerId).toBe("codex");
    expect(spawned[2]!.model).toBe("gpt-6.3-astra");
    expect(String(spawned[2]!.prompt)).toContain("wasn't available");

    // If ALL models fail beyond the 2-skip cap, failures accumulate and the loop pauses cleanly after 3 failures.
    for (let i = 3; i <= 5; i++) {
      const targetThread = `thr_spawn_${i}`;
      await closeAutomationRunForSettledThread(room, db, {
        threadId: targetThread,
        status: "failed",
        error: "There's an issue with the selected model (gpt-6.3-astra). It may not exist or you may not have access to it.",
        modelUnavailable: true,
        provider: String(spawned[i - 1]!.providerId),
      });
      if (i < 5) await runFresh();
    }
    const pausedFresh = getAutomation(db, "auto_fresh_dead")!;
    expect(pausedFresh.consecutiveFailures).toBe(3);
    expect(pausedFresh.enabled).toBe(false);
    expect(pausedFresh.pauseReason).toBe("failures");

    // Editing the loop's agent clears its 24h model hold immediately instead of falling back to Codex.
    const { createAutomationService } = await import("./service.js");
    const service = createAutomationService({
      bb: room,
      db,
      pluginDataDir: "/tmp/automations-test",
      serverUrl: "http://127.0.0.1:1",
    });
    service.resume({ projectId: "proj_test", automationId: "auto_fresh_dead" });
    await service.update({
      projectId: "proj_test",
      automationId: "auto_fresh_dead",
      agent: { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
    });
    await runFresh();
    expect(spawned.at(-1)!.providerId).toBe("claude-code");
    expect(spawned.at(-1)!.model).toBe("claude-opus-5-5");

    // 2. Same-thread Local loop: Step A heals monaka-lune -> claude-opus-5-5, then Step B moves to Codex if flagship also fails.
    createAutomation(db, {
      id: "auto_same_dead",
      projectId: "proj_test",
      name: "Same dead",
      enabled: true,
      origin: "human",
      createdByThreadId: null,
      nextRunAt: 1,
      trigger: { triggerType: "schedule", cron: "0 * * * *", timezone: "UTC" },
      runMode: "agent",
      execution: {
        mode: "agent",
        prompt: "check",
        providerId: "claude-code",
        model: "monaka-lune",
        reasoningLevel: "high",
        permissionMode: "full",
        targetThreadId: thread.id,
        environment: { type: "host", hostId: "host-mac", workspace: { type: "personal" } },
      },
    } as never);
    const runSame = async (failModel = false) => {
      const { run } = createManualRun(db, { automationId: "auto_same_dead", runMode: "agent", now: ++now });
      const loop = getAutomation(db, "auto_same_dead")!;
      await executeAgentRun(room, db, { automation: loop, run, execution: JSON.parse(loop.execution), onFailure: () => undefined });
      if (failModel) {
        await closeAutomationRunForSettledThread(room, db, {
          threadId: thread.id,
          status: "failed",
          error: `There's an issue with the selected model (${thread.model}). It may not exist or you may not have access to it.`,
          modelUnavailable: true,
          provider: thread.providerId,
        });
      }
    };
    await runSame(true);
    expect(getAutomation(db, "auto_same_dead")!.consecutiveFailures).toBe(0);
    await runSame(true);
    expect(thread.providerId).toBe("claude-code");
    expect(thread.model).toBe("claude-opus-5-5");
    await runSame(false);
    expect(thread.providerId).toBe("codex");
    expect(thread.model).toBe("gpt-6.3-astra");
    expect(claudeModels.length).toBe(1);

    // 3. Part 3: service.update on a Local same-thread loop switches targetThreadId directly.
    await service.update({
      projectId: "proj_test",
      automationId: "auto_same_dead",
      agent: { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
    });
    expect(thread.providerId).toBe("claude-code");
    expect(thread.model).toBe("claude-opus-5-5");
    expect(threadUpdates.at(-1)).toMatchObject({ threadId: "thr_local_dead", providerId: "claude-code", model: "claude-opus-5-5" });
    // One --agent switches the thread too. A wait for sign-in ends only once it did, and never by an edit of a webhook loop (#609).
    const hold = { pauseReason: "sign_in", pauseMeta: "claude-code" } as const;
    const held = (automationId: string) =>
      setAutomationEnabled(db, {
        projectId: "proj_test",
        automationId,
        enabled: false,
        nextRunAt: null,
        ...hold,
      });
    const toCodex = (automationId: string) =>
      service.update({
        projectId: "proj_test",
        automationId,
        agent: {
          agents: [
            {
              providerId: "codex",
              model: "gpt-6.3-astra",
              reasoningLevel: "high",
            },
          ],
        },
      });
    held("auto_same_dead");
    switchFails = true;
    await toCodex("auto_same_dead");
    expect(getAutomation(db, "auto_same_dead")).toMatchObject(hold);
    switchFails = false;
    await toCodex("auto_same_dead");
    expect(thread.providerId).toBe("codex");
    expect(getAutomation(db, "auto_same_dead")).toMatchObject({
      enabled: true,
      pauseReason: null,
    });
    createAutomation(db, {
      id: "auto_hook",
      projectId: "proj_test",
      name: "Hook",
      enabled: true,
      origin: "human",
      createdByThreadId: null,
      nextRunAt: null,
      trigger: { triggerType: "webhook" },
      runMode: "agent",
      execution: {
        mode: "agent",
        prompt: "check",
        providerId: "claude-code",
        model: "claude-opus-5-5",
        reasoningLevel: "high",
        permissionMode: "full",
        environment: {
          type: "host",
          hostId: "host-mac",
          workspace: { type: "personal" },
        },
      },
    });
    held("auto_hook");
    await toCodex("auto_hook");
    expect(getAutomation(db, "auto_hook")).toMatchObject(hold);
  });

  it("gates Local Uncensored soft-refusal fallback on eligible+accepted, backs off after failure, and treats Cloudroom 402 as a limit", async () => {
    const { canRunSoftRefusalTarget, noteSoftRefusal } = await import("./fallback.js");
    const { closeAutomationRunForSettledThread } = await import("./run.js");
    let uncensoredStatus = { eligible: false, accepted: false };
    const sdk = {
      cloudroom: {
        automations: async () => ({ fallback: true, agents: [], refusal_fallback: "uncensored" }),
        uncensored: async () => uncensoredStatus,
      },
      system: {
        usageLimits: async () => ({}),
        providerStates: async ({ providerId }: { providerId: string }) => ({ providers: [{ providerId, status: "ready" }] }),
      },
      threads: {},
    } as unknown as FallbackSdk;
    const db = createTestDb();
    const env = { type: "host", hostId: "host-mac", workspace: { type: "personal" } } as const;
    const execution = {
      mode: "agent",
      prompt: "audit",
      providerId: "claude-code",
      model: "claude-opus-5-5",
      reasoningLevel: "high",
      permissionMode: "full",
      environment: env,
    } as unknown as Parameters<typeof loopAgent>[3];
    const auto = createAutomation(db, {
      id: "auto_local_guards",
      projectId: "proj_test",
      name: "Local guards",
      enabled: true,
      origin: "human",
      createdByThreadId: null,
      nextRunAt: 10_000,
      trigger: { triggerType: "schedule", cron: "0 * * * *", timezone: "UTC" },
      runMode: "agent",
      execution,
    } as never);
    // Provider says "ready", but ineligible / unaccepted account must NOT run Uncensored or send text to Jev.
    expect(await canRunSoftRefusalTarget(sdk, "uncensored", env)).toBe(false);
    noteSoftRefusal(auto.id, "claude-code", "uncensored");
    expect(await loopAgent(sdk, db, auto, execution)).toMatchObject({ providerId: "claude-code" });
    // Once eligible + accepted, soft refusal switches to Uncensored; a failed Uncensored run backs off for 1h.
    uncensoredStatus = { eligible: true, accepted: true };
    expect(await canRunSoftRefusalTarget(sdk, "uncensored", env)).toBe(true);
    expect(await loopAgent(sdk, db, auto, execution)).toMatchObject({ providerId: "uncensored" });
    passOver(auto.id, "uncensored", "failed");
    expect(await loopAgent(sdk, db, auto, execution)).toMatchObject({ providerId: "claude-code" });

    // Local Cloudroom 402 credit / free-cap errors close as skipped plan-limit (0 failures) and pass over cloudroom-agent.
    const { run } = createManualRun(db, { automationId: auto.id, runMode: "agent", now: 100 });
    db.prepare("UPDATE automation_runs SET thread_id = ? WHERE id = ?").run("thr_cr402", run.id);
    await closeAutomationRunForSettledThread({ ...createAutomationServiceRoom(), sdk } as never, db, {
      threadId: "thr_cr402",
      status: "failed",
      error: "You're out of Cloud Credits. Add credits in Settings → Plan & billing to keep going with Cloudroom.",
      provider: "cloudroom-agent",
    });
    expect(getAutomationRun(db, run.id)).toMatchObject({ status: "skipped", skipReason: expect.stringContaining("plan limit:") });
    expect(getAutomation(db, auto.id)!.consecutiveFailures).toBe(0);
  });

  it("gives each run the next of a loop's agents, past one at its plan limit or not ready", async () => {
    const fable = { providerId: "claude-code", model: "claude-fable-5-2", reasoningLevel: "xhigh" as const };
    const gemini = { providerId: "acp-cursor", model: "gemini-4-carbon", reasoningLevel: "high" as const };
    let claudeFull = false;
    const sdk = {
      system: {
        usageLimits: async ({ providerId }: { providerId: string }) => ({
          [providerId]: {
            status: "ok",
            windows: [{ label: "Weekly limit", usedPercent: providerId === "claude-code" && claudeFull ? 100 : 10, resetsAt: null }],
          },
        }),
        providerStates: async ({ providerId }: { providerId: string }) => ({ providers: [{ providerId, status: "ready" }] }),
      },
      threads: {},
    } as unknown as FallbackSdk;
    const execution = {
      mode: "agent",
      providerId: "claude-code",
      model: "claude-fable-5-2",
      reasoningLevel: "xhigh",
      agents: [fable, gemini],
      environment: { type: "host", hostId: "host-mac", workspace: { type: "personal" } },
    } as unknown as Parameters<typeof loopAgent>[3];
    const db = createTestDb();
    // Runs get the loop as it was before they count, so the first run sees 0.
    const run = (runCount: number) =>
      loopAgent(sdk, db, { runCount, lastRunStatus: "succeeded" } as Parameters<typeof loopAgent>[2], execution);
    expect([await run(0), await run(1), await run(2)]).toEqual([fable, gemini, fable]);
    // A failed last run is stopped before the next agent takes over, so its retries never redo the work.
    let stopped = true;
    const stop = vi.fn(async () => (stopped ? {} : Promise.reject(new Error("busy"))));
    sdk.threads = { get: async () => ({ status: "error", dispatchingMessageCount: 0 }), stop } as never;
    const afterFailure = { runCount: 1, lastRunStatus: "failed", lastRunThreadId: "thr_last", triggerType: "schedule" } as Parameters<typeof loopAgent>[2];
    expect(await loopAgent(sdk, db, afterFailure, execution)).toEqual(gemini);
    expect(stop).toHaveBeenCalledWith({ threadId: "thr_last" });
    // If it can't be stopped, this run stays on the last run's agent.
    stopped = false;
    expect(await loopAgent(sdk, db, afterFailure, execution)).toEqual(fable);
    // A failed login fails the run as any other, never holding the loop: the next agent takes over (#609).
    stopped = true;
    createScheduledAutomation(db, 1000, "auto_turns");
    db.prepare(
      `UPDATE automations SET execution = json_set(execution, '$.providerId', 'claude-code', '$.agents', json(?))`,
    ).run(JSON.stringify([fable, gemini]));
    const claim = claimAutomationScheduledRun(db, {
      automationId: "auto_turns",
      expectedNextRunAt: 1000,
      newNextRunAt: 60_000,
      now: 1000,
    });
    if (!claim.advanced) throw new Error("claim failed");
    closeRunForSignIn(db, {
      runId: claim.run.id,
      threadId: "thr_last",
      providerId: "claude-code",
      error: "OAuth session expired",
      now: 1001,
    });
    const turns = getAutomation(db, "auto_turns")!;
    expect(turns).toMatchObject({ enabled: true, lastRunStatus: "failed" });
    expect(await loopAgent(sdk, db, turns, execution)).toEqual(gemini);
    // Usage is read again after its one-minute cache.
    claudeFull = true;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 120_000);
    expect(await run(0)).toEqual(gemini);
    vi.useRealTimers();
  });
});

describe("loop review", () => {
  it("names the loops that started or wake each thread, for the purpose cards (#1136)", async () => {
    const now = Date.now();
    const db = createTestDb();
    createScheduledAutomation(db, now + 60_000);
    // Only the open threads the sidebar shows are looked up: an archived run thread gets nothing.
    for (const threadId of ["thr_run", "thr_archived"])
      markAutomationThread(db, {
        threadId,
        automationId: "auto_test",
        runId: `run_${threadId}`,
        now,
      });
    for (const [id, name] of [
      ["auto_a", "Nightly tests"],
      ["auto_b", "Dependency audit"],
    ] as const) {
      createScheduledAutomation(db, now + 60_000, id);
      db.prepare(
        "UPDATE automations SET name = ?, target_thread_id = 'thr_target' WHERE id = ?",
      ).run(name, id);
    }
    addReviewThread(db, {
      threadId: "thr_cloud_run",
      automationId: null,
      runId: null,
      loopName: "PR loop",
      createdAt: now - 1_000,
    });
    // A one-time loop that ran is turned off and wakes nothing, Local or Cloud. A child's Cloud loop names the
    // sandbox's root thread; it wakes the thread its session belongs to.
    createOnceAutomation(db, now - 60_000);
    db.prepare(
      "UPDATE automations SET target_thread_id = 'thr_reminded', enabled = 0 WHERE id = 'auto_once'",
    ).run();
    const cloudLoop = {
      last_error: null,
      last_run_at: null,
      created_at: "2026-11-01T00:00:00Z",
    };
    forgetCloud();
    const website = {
      automations: vi.fn(async () => ({
        automations: [
          {
            ...cloudLoop,
            id: "c1",
            thread_id: "thr_root",
            session_id: "ses_target",
            session_thread_id: "thr_target",
            name: "Cloud check",
            enabled: true,
            run_at: null,
          },
          // A child whose session isn't synced here yet: marks nothing, never the sandbox's root.
          {
            ...cloudLoop,
            id: "c3",
            thread_id: "thr_root",
            session_id: "ses_unsynced",
            name: "Child check",
            enabled: true,
            run_at: null,
          },
          {
            ...cloudLoop,
            id: "c2",
            thread_id: "thr_reminded",
            name: "Check back",
            enabled: false,
            run_at: "2026-11-12T10:00:00Z",
          },
        ],
      })),
    };
    // A read while the first waits on the website (the sidebar's threads arrived) gets its answer, not an empty one.
    const [, cloud] = await Promise.all([
      pausedCloud(website as never, now),
      pausedCloud(website as never, now),
    ]);
    expect(website.automations).toHaveBeenCalledTimes(1);
    const open = ["thr_run", "thr_target", "thr_cloud_run", "thr_reminded", "thr_root"];
    expect(loopThreads(db, cloud.woken, open, now)).toEqual({
      thr_run: "Started by loop: Test",
      thr_target:
        "Woken by loops: Nightly tests, Dependency audit, Cloud check",
      thr_cloud_run: "Started by loop: PR loop",
    });
  });

  it("keeps wake events out of the panel and Review, asks them for no report, and gives their thread the waiting ones", async () => {
    const db = createTestDb(), at = Date.now() + 600_000, texts: string[] = [];
    const add = (id: string, name: string, trigger: object, nextRunAt: number) =>
      createAutomation(db, {
        id, projectId: "proj_test", name, enabled: true, origin: "agent", createdByThreadId: null, nextRunAt, trigger, runMode: "agent",
        execution: { mode: "agent", prompt: "Check the deploy and tell me if it's healthy. Be short.", providerId: "codex", model: "gpt-5", reasoningLevel: "medium", permissionMode: "full", environment: { type: "project-default" }, targetThreadId: "thr_me" },
      } as never);
    add("auto_named", "Nudge", { triggerType: "once", runAt: at + 1 }, at + 1);
    add("auto_wake", "Wake: Check the deploy and", { triggerType: "once", runAt: at }, at);
    add("auto_loop", "Daily", { triggerType: "schedule", cron: "0 9 * * *", timezone: "UTC" }, at);
    const cloud = { enabled: true, thread_id: "thr_me", prompt: "CI is done.", run_at: new Date(at).toISOString() };
    const automations = async () => ({ automations: [
      { ...cloud, id: "c1", kind: "wake", name: "Wait: CI acme/app#12" },
      { ...cloud, id: "c2", kind: "wake", name: "Resume after Claude plan limit · cr_thr_me" },
      { ...cloud, id: "done", kind: "wake", name: "Wake: old", enabled: false },
      { ...cloud, id: "sent", kind: "wake", name: "Wake: sent", fired: true },
      { ...cloud, id: "child", kind: "wake", name: "Wake: child", session_thread_id: "thr_child" },
      { ...cloud, id: "new child", kind: "wake", name: "Wake: new child", session_id: "cr_child_1" },
      { ...cloud, id: "loop", kind: "loop", name: "Hourly" },
    ] });
    const thread = { id: "thr_me", projectId: "proj_test", title: null, titleFallback: null, status: "idle", archivedAt: null, deletedAt: null, createdAt: 1, providerId: "codex", executionTarget: "cloud" };
    const base = createAutomationServiceRoom();
    const sdk = { ...base.sdk, cloudroom: { automations }, threads: { ...base.sdk.threads, get: async () => thread, defaultExecutionOptions: async () => ({ model: "gpt-5" }), send: async ({ input }: { input: { text: string }[] }) => void texts.push(input[0]!.text) } } as never;
    const room = { ...base, sdk } as never;
    const service = createAutomationService({ bb: room, db, pluginDataDir: "/tmp", serverUrl: "" });
    const rpc = createRpcHandlers(service, sdk, db);

    expect((await service.overview()).automations.map((row) => row.automation.id)).toEqual(["auto_loop"]);
    expect(await rpc.cloud_automations({ action: "list" })).toMatchObject({ automations: [{ id: "loop" }] });
    expect(await rpc.wake_events({ threadId: "thr_me" })).toEqual([
      { id: "auto_wake", projectId: "proj_test", at, text: "Check the deploy and tell me if it's healthy" },
      { id: "auto_named", projectId: "proj_test", at: at + 1, text: "Nudge" },
      { id: "c1", projectId: null, at: null, text: "CI acme/app#12" },
      { id: "c2", projectId: null, at, text: "Resume after Claude plan limit" },
    ]);

    const { executeAgentRun } = await import("./run.js");
    for (const id of ["auto_named", "auto_loop"]) {
      const { run } = createManualRun(db, { automationId: id, runMode: "agent", now: Date.now() });
      const automation = getAutomation(db, id)!;
      await executeAgentRun(room, db, { automation, run, execution: JSON.parse(automation.execution), onFailure: () => undefined });
      closeAutomationRun(db, { runId: run.id, status: "succeeded", now: Date.now() });
    }
    expect(texts.map((text) => [text.split("\n")[0], text.includes("room-cli loop report")])).toEqual([
      ['[room-cli automation due:auto_named "Wake: Nudge"]', false],
      ['[room-cli automation due:auto_loop "Daily"]', true],
    ]);
    expect((await buildReview(room, db)).items.map((item) => item.loop.id)).toEqual(["auto_loop"]);
  });

  it("a wake event in a loop's thread reports for that loop run, also after it reported (#3126)", async () => {
    const db = createTestDb(), texts: string[] = [], saved: { action: string; local?: string; run?: string; outcome?: string }[] = [];
    const loop = createScheduledAutomation(db, Date.now() + 3_600_000, "auto_loop", "0 9 * * *");
    const { run } = createManualRun(db, { automationId: loop.id, runMode: "agent", now: 1 });
    setAutomationRunThread(db, { runId: run.id, threadId: "thr_run" });
    markAutomationThread(db, { threadId: "thr_run", automationId: loop.id, runId: run.id, now: 1 });
    const automations = async (input: (typeof saved)[number]) =>
      input.action === "report" ? (saved.push(input), { reported: true }) : { reports: saved.filter((row) => row.run === run.id).slice(-1).map(({ outcome }) => ({ request: run.id, thread_id: "thr_run", outcome, reason: "ok" })) };
    const base = createAutomationServiceRoom();
    const thread = { id: "thr_run", projectId: "proj_test", status: "idle", archivedAt: null, deletedAt: null };
    const threads = { ...base.sdk.threads, get: async () => thread, defaultExecutionOptions: async () => ({ model: "gpt-5" }), send: async ({ input }: { input: { text: string }[] }) => void texts.push(input[0]!.text) };
    const room = { ...base, sdk: { ...base.sdk, cloudroom: { automations, status: async () => ({ signedOut: false }) }, threads } } as never;
    const service = createAutomationService({ bb: room, db, pluginDataDir: "/tmp", serverUrl: "" });
    const report = (outcome = "done") => service.report({ threadId: "thr_run", outcome, confidence: "high", reason: "ok", actions: [] });
    await report();
    closeAutomationRun(db, { runId: run.id, status: "succeeded", now: 2 });
    await expect(report()).rejects.toThrow("already reported");

    const execution = { mode: "agent", prompt: "Check CI.", providerId: "codex", model: "gpt-5", reasoningLevel: "medium", permissionMode: "full", environment: { type: "project-default" }, targetThreadId: "thr_run" };
    const wake = createAutomation(db, { id: "auto_wake", projectId: "proj_test", name: "Wake: CI", enabled: true, origin: "agent", createdByThreadId: "thr_run", nextRunAt: 3, trigger: { triggerType: "once", runAt: 3 }, runMode: "agent", execution } as never);
    const { run: woken } = createManualRun(db, { automationId: wake.id, runMode: "agent", now: 3 });
    const { executeAgentRun } = await import("./run.js");
    await executeAgentRun(room, db, { automation: wake, run: woken, execution: execution as never, onFailure: () => undefined });
    expect(texts[0]).toContain("room-cli loop report");
    // Its "needs you" replaces the loop's "done"; its later "done" doesn't hide that and stays on its own run.
    await report("needs_you");
    await report();
    expect(saved.map(({ run, outcome }) => [run, outcome])).toEqual([[run.id, "done"], [run.id, "needs_you"], [woken.id, "done"]]);
  });

  it("shows each run's saved report over its thread's summary (#1078)", async () => {
    const now = Date.now();
    const db = createTestDb();
    createScheduledAutomation(db, now + 60_000);
    const { run } = createManualRun(db, { automationId: "auto_test", runMode: "agent", now: now - 4_000 });
    setAutomationRunThread(db, { runId: run.id, threadId: "thr_local" });
    closeAutomationRun(db, { runId: run.id, status: "succeeded", now: now - 3_000 });
    for (const [threadId, at] of [["thr_cloud", 1], ["thr_busy", 2], ["thr_quiet", 3]] as const)
      addReviewThread(db, { threadId, automationId: null, runId: null, loopName: "PR loop", createdAt: now - at * 1_000 });
    const thread = (id: string) => ({
      id, projectId: "proj_test", title: id, titleFallback: "Loop run", purpose: { text: "Work has not started" },
      status: id === "thr_busy" ? "active" : "idle", archivedAt: null, deletedAt: null, createdAt: now - 5_000, executionTarget: "cloud",
    });
    // The website's rows. This app's server swaps each Cloud thread for the request that started it, and the website
    // answers only the requested runs: a same-thread run on a child session or a Local run sharing the thread never matches.
    const starts: Record<string, string> = { thr_cloud: "auto_c_1", thr_busy: "auto_b_1", thr_quiet: "auto_q_1" };
    const rows = [
      { request: "auto_child_9", thread_id: "thr_cloud", outcome: "done", reason: "A child session's same-thread run" },
      { request: "arun_other", thread_id: "thr_cloud", outcome: "acted", reason: "A Local run on this thread" },
      { request: "auto_c_1", thread_id: "thr_cloud", outcome: "needs_you", reason: "PR #12 needs a decision" },
      { request: "auto_b_1", thread_id: "thr_busy", outcome: "done", reason: "Merged #13" },
      { request: run.id, thread_id: "thr_local", outcome: "failed", reason: "Tests broke" },
    ];
    const website = (extra: object[]) => async (input: { runs?: string[]; threads?: string[] }) => {
      const asked = [...(input.runs ?? []), ...(input.threads ?? []).map((id) => starts[id])];
      return { reports: [...rows.filter((row) => asked.includes(row.request)), ...extra] };
    };
    const stale = { status: "needs-you", report: "Work has not started" };
    const before = {
      "thread:thr_cloud": stale,
      "thread:thr_busy": { status: "running", report: "Work has not started" },
      "thread:thr_quiet": stale,
      [`run:${run.id}`]: stale,
    };
    for (const [answer, expected] of [
      [website([]), {
        "thread:thr_cloud": { status: "needs-you", report: "PR #12 needs a decision" },
        "thread:thr_busy": { status: "running", report: "Merged #13" },
        "thread:thr_quiet": stale,
        [`run:${run.id}`]: { status: "failed", report: "Tests broke" },
      }],
      // One unexpected row, or an older website that refuses the lookup: Review shows what the threads say, as before.
      [website([{ request: "auto_q_1", thread_id: "thr_quiet", outcome: "skipped", reason: null }]), before],
      [async () => { throw new Error("Invalid automation request."); }, before],
    ] as const) {
      const automations = vi.fn(answer);
      const review = await buildReview({
        log: { warn: vi.fn() } as never,
        sdk: { threads: { get: async ({ threadId }) => thread(threadId) as never }, projects: { list: async () => [] }, cloudroom: { automations } as never },
      }, db, now);
      expect(Object.fromEntries(review.items.map((item) => [item.id, { status: item.status, report: item.report }]))).toEqual(expected);
      expect(automations).toHaveBeenCalledWith({ action: "reports", runs: [run.id], threads: ["thr_cloud", "thr_busy", "thr_quiet"] });
    }
  });
});

it("scans_start leads with Codex's default model when the account doesn't list gpt-6.1-sol (#3907)", async () => {
  const spawned: unknown[] = [];
  const models = [
    {
      model: "gpt-6.2-sol",
      isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: "xhigh" }],
      defaultReasoningEffort: "high",
    },
  ];
  const sdk = {
    cloudroom: {
      status: async () => ({ plan: "pro" }),
      claudeAuth: async () => null,
      codexAuth: async () => ({ state: "connected" }),
    },
    system: {
      executionOptions: async () => ({
        models,
        selectedOnlyModels: [],
        modelLoadError: null,
      }),
    },
    threads: {
      spawn: async (input: unknown) => {
        spawned.push(input);
        return { id: "thr_scan" };
      },
      pin: async () => null,
    },
  };
  await createRpcHandlers({} as never, sdk as never).scans_start({
    kind: "workflow",
  });
  expect(spawned[0]).toMatchObject({
    providerId: "codex",
    model: "gpt-6.2-sol",
    reasoningLevel: "xhigh",
  });
});

it("cloud_keys asks the website for the keys where the loop's runs start, and never turns a bad answer into none (#5425)", async () => {
  const automations = vi.fn(
    async (_input: unknown): Promise<{ names?: string[] }> => ({
      names: ["A_KEY"],
    }),
  );
  const rpc = createRpcHandlers(
    {} as never,
    { cloudroom: { automations } } as never,
  );
  expect(await rpc.cloud_keys({ id: "loop_1" })).toEqual({ names: ["A_KEY"] });
  expect(automations).toHaveBeenCalledWith({
    action: "loop_keys",
    id: "loop_1",
  });
  automations.mockResolvedValueOnce({});
  await expect(rpc.cloud_keys({ id: "loop_1" })).rejects.toThrow(
    "API keys are unavailable.",
  );
});

describe("scans_start on the Free plan (#2645)", () => {
  async function start(planUsage: Record<string, unknown>, kind: "workflow" | "cyber" = "workflow", blockedAgo: number | false = false, ...vps: Record<string, unknown>[]) {
    const spawned: { prompt: string; pluginMetadata: unknown }[] = [];
    const saved = new Map<string, unknown>();
    const sdk = {
      cloudroom: {
        status: async () => ({ plan: "free", planUsage, cloudQueue: blockedAgo === false ? null : { position: 0, total: 0, regionBlocked: true }, cloudQueueAt: Date.now() - (blockedAgo || 0) }),
        vps: async () => ({ connected: vps.length > 0, useForCloud: vps.length > 0, busy: null, ...vps.shift() }),
        claudeAuth: async () => null,
        codexAuth: async () => null,
      },
      threads: {
        spawn: async (input: { prompt: string; pluginMetadata: unknown }) => { spawned.push(input); return { id: "thr_scan" }; },
        pin: async () => null,
      },
    };
    const kv = { get: async (key: string) => saved.get(key), set: async (key: string, value: unknown) => { saved.set(key, value); } };
    const rpc = createRpcHandlers({} as never, sdk as never, undefined, () => {}, { kv: kv as never, pluginId: "automations" });
    const result = await rpc.scans_start({ kind }).catch((e: Error) => e);
    return { error: result instanceof Error ? result : null, result, spawned, saved };
  }

  it("keeps the free scan unused when no Cloud threads are left", async () => {
    const { error, spawned, saved } = await start({ threadsLeft: 0, threadsHourLeft: 5, resetsAt: "2026-12-24T12:00:00.000Z" });
    expect(error?.message).toMatch(/still unused: try again after Dec 24/);
    expect(spawned).toHaveLength(0);
    expect(saved.size).toBe(0);
  });

  it("fits its readers in the threads left this month and hour", async () => {
    const { error, spawned } = await start({ threadsLeft: 7, threadsHourLeft: 2 });
    expect(error).toBeNull();
    expect(spawned[0]?.prompt).toContain("Free plan: at most 2 readers, and Local loops.");
    expect(spawned[0]?.pluginMetadata).toEqual({ workflowScan: { stage: "finding", maxReaders: 2 } });
  });

  it("gives a Cyber scan no Cloud readers in a blocked region, unless the user's VPS is ready for them (#3208)", async () => {
    const computerChecks = process.platform === "darwin";
    // No VPS, busy, and an older website's answer without `state` or a health report: none of them takes readers.
    for (const vps of [[], [{ state: "busy" }], [{}]]) {
      const blocked = await start({ threadsLeft: 7, threadsHourLeft: 5 }, "cyber", 0, ...vps);
      expect(blocked.result).toEqual({ threadId: "thr_scan", readersReason: "region" });
      expect(blocked.spawned[0]?.pluginMetadata).toEqual({ workflowScan: { stage: "finding", kind: "cyber", computerChecks, maxReaders: 0, readersReason: "region" } });
    }
    // Online on the one read it makes, though a second read would say busy and unpaired: uncapped, no reason.
    const ready = await start({ threadsLeft: 7, threadsHourLeft: 5 }, "cyber", 0, { state: "online" }, { state: "busy", connected: false });
    expect(ready.result).toEqual({ threadId: "thr_scan" });
    expect(ready.spawned[0]?.pluginMetadata).toEqual({ workflowScan: { stage: "finding", kind: "cyber", computerChecks } });
    // A region answer over 10 minutes old keeps the usual Free cap.
    const stale = await start({ threadsLeft: 7, threadsHourLeft: 5 }, "cyber", 11 * 60_000);
    expect(stale.spawned[0]?.pluginMetadata).toEqual({ workflowScan: { stage: "finding", kind: "cyber", computerChecks, maxReaders: 3 } });
  });

  it("tells the Cyber card and progress metadata that computer checks run on macOS only (#3758)", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    onTestFinished(
      () => void Object.defineProperty(process, "platform", platform),
    );
    for (const [os, computerChecks] of [
      ["darwin", true],
      ["win32", false],
      ["linux", false],
    ] as const) {
      Object.defineProperty(process, "platform", { value: os });
      expect(
        (await createRpcHandlers({} as never, undefined).scans_state())
          .computerChecks,
      ).toBe(computerChecks);
      const started = await start(
        { threadsLeft: 7, threadsHourLeft: 5 },
        "cyber",
      );
      expect(started.spawned[0]?.pluginMetadata).toEqual({
        workflowScan: {
          stage: "finding",
          kind: "cyber",
          computerChecks,
          maxReaders: 3,
        },
      });
      expect(started.spawned[0]?.prompt).toContain(
        computerChecks
          ? "cyber scan of my computer and active repos."
          : "cyber scan of my active repos.",
      );
    }
    // scan-progress accepts `computerChecks` from collect.py and keeps it across later stage updates.
    let metadata: Record<string, unknown> = {
      workflowScan: { stage: "finding", kind: "cyber" },
    };
    let cli: PluginCliRegistration | undefined;
    registerAutomationCli({
      bb: {
        sdk: {
          threads: {
            getPluginMetadata: async () => metadata,
            updatePluginMetadata: async ({
              set,
            }: {
              set: Record<string, unknown>;
            }) => {
              metadata = { ...metadata, ...set };
            },
          },
        } as never,
        cli: { register: (r) => void (cli = r) },
      },
      service: {} as never,
    });
    await cli!.run(
      [
        "scan-progress",
        "--data",
        JSON.stringify({ chats: 0, computerChecks: false }),
      ],
      { threadId: "thr_scan" } as never,
    );
    await cli!.run(
      ["scan-progress", "--data", JSON.stringify({ stage: "patterns" })],
      { threadId: "thr_scan" } as never,
    );
    expect(metadata.workflowScan).toEqual({
      stage: "patterns",
      kind: "cyber",
      chats: 0,
      computerChecks: false,
    });
    // report.py's "done" once the report is posted (#4220).
    await cli!.run(
      ["scan-progress", "--data", JSON.stringify({ stage: "done" })],
      { threadId: "thr_scan" } as never,
    );
    expect(metadata.workflowScan).toMatchObject({ stage: "done", chats: 0 });
  });
});

describe("workflow scan chat redaction", () => {
  it("handles repeated unclosed noise tags in linear time", () => {
    const result = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        "import sys; sys.path.insert(0, sys.argv[1]); import extract; print(extract.clean(sys.stdin.read()), end='')",
        join(import.meta.dirname, "../skills/workflow-scan"),
      ],
      { encoding: "utf8", input: "<system-reminder>a".repeat(10_000), timeout: 2_000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("<system-reminder>a".repeat(10_000));
  });

  it("masks short prefixed keys and Telegram bot tokens, keeps lookalike words, in linear time (#5340)", () => {
    // Made-up tokens, built from pieces.
    const body = "Xq7Rt2Lm9Kw4Zs8Vn3Bc6Hy1Pd5FgHjKl";
    const keys = [
      `dap${"i_p-"}${body.slice(0, 30)}`,
      `h${"f_"}${body.replace(/\d/g, "a").slice(0, 34)}`,
      `tvl${"y-dev-"}${body.slice(0, 32)}`,
      `f${"c-"}${"3f9a1c7e5b2d8a4f".repeat(2)}`,
      `glpa${"t-"}${body.slice(0, 20)}`,
      `gs${"k_"}${body.slice(0, 30)}`,
      `密钥是h${"f_"}${body.slice(0, 32)}`,
      `api.telegram.org/bot${"7012345678"}:A${"A"}${body}/sendMessage`,
    ];
    const kept =
      "fc-barcelona-highlights-video hf_hub_download_with_retry dapi_client_wrapper_module ports 8080:8080";
    const result = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        "import sys, time; sys.path.insert(0, sys.argv[1]); import extract; t = time.time(); extract.clean('密fc-1 hf_ dapi_9 tvly- 12345:AA ' * 3300); print(round(time.time() - t, 1)); print(extract.clean(sys.stdin.read()), end='')",
        join(import.meta.dirname, "../skills/workflow-scan"),
      ],
      { encoding: "utf8", input: [...keys, kept].join(" "), timeout: 5_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    const [seconds, cleaned] = result.stdout.split("\n");
    expect(Number(seconds)).toBeLessThan(1);
    expect(cleaned).toBe(
      `${"[masked] ".repeat(6)}密钥是[masked] api.telegram.org/bot[masked]/sendMessage ${kept}`,
    );
  });
});

describe("scan readers drop invented chat IDs", () => {
  it("wait drops shortened, overlong and uppercased chat IDs, not names like A-1234 or v-2026.12.27 (#5536)", () => {
    const out = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `import sys; sys.path.insert(0, sys.argv[1]); import readers
print(readers.drop_invented(sys.argv[2], {"c-1a2b3c4d", "c-abcdefab"}))`,
        join(import.meta.dirname, "../skills/workflow-scan"),
        "c-1a2b3c4d | x-face, v-2026.12.27, CVE-2024-1234 | docs\nc-1a2b3c | short\nC-1A2B3C4D | upper\nc-1a2b3c4d9 | long\nPatterns:\nA-1234 | follow-ups — 2 chats — c-1a2b3c4d, c-abcdefab\nA-1234 follow-ups — 3 chats — c-abcdefab, c-1a2b3",
      ],
      { encoding: "utf8" },
    );
    expect(out.stdout.trim()).toBe(
      "('c-1a2b3c4d | x-face, v-2026.12.27, CVE-2024-1234 | docs\\nPatterns:\\nA-1234 | follow-ups — 2 chats — c-1a2b3c4d, c-abcdefab\\nA-1234 follow-ups — 3 chats — c-abcdefab', 4)",
    );
  });
});

describe("workflow scan credential masking (#2823)", () => {
  const key = ["fk7Qa92L", "mZx81TrPw"].join(""); // made up, split for the secret scan
  const fence = "```";
  const python = (script: string, ...args: string[]) => {
    const run = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `import json, os, sys, time; sys.path.insert(0, sys.argv[1]); import extract, readers\n${script}`,
        join(import.meta.dirname, "../skills/workflow-scan"),
        ...args,
      ],
      { encoding: "utf8", timeout: 20_000 },
    );
    expect(run.stderr).toBe("");
    return JSON.parse(run.stdout);
  };

  it("hides a labeled value and keeps ordinary text", () => {
    const cases: [string, string][] = [
      [
        "The password is Bluebird!42. Please log in",
        "The password is [masked]",
      ],
      [
        `my API key is ${key}. Build an app`,
        "my API key is [masked]. Build an app",
      ],
      [`API key: ${key}`, "API key: [masked]"],
      [
        `here is the Acme API key ${key} use it`,
        "here is the Acme API key [masked] use it",
      ],
      [
        `Here is my API key:\n${key}\nThanks`,
        "Here is my API key: [masked] Thanks",
      ],
      [`${key} is my Acme key`, "[masked] is my Acme key"],
      [`${key} is my API key`, "[masked] is my API key"],
      ["I changed my password to orchid", "I changed my password to [masked]"],
      [
        "Your password has been reset to Maple!42",
        "Your password has been reset to [masked]",
      ],
      ["Password: Maple!42&orchid", "Password: [masked]"],
      [
        "**Database password:** `Maple2584!`",
        "**Database password:** `[masked]",
      ],
      ["Password\nMaple2584!", "Password [masked]"],
      [
        `The password:\n${fence}\nMaple2584!\n${fence}\nThanks`,
        "The password: [masked] Thanks",
      ],
      ["| **Password** | x |", "| **Password** [masked]"],
      [
        "| User | Password |\n|---|---|\n| bob | maple |",
        "| User | Password | |---|---| [masked]",
      ],
      [
        "User | Password\n--- | ---\nbob | orchid",
        "User | Password --- | --- [masked]",
      ],
      [
        "Name | API Tokens\n--- | ---\nci | qz81Lmx92Kpa",
        "Name | API Tokens --- | --- [masked]",
      ],
      [
        "| Host | Pwd |\n|---|---|\n| db1 | orchid |",
        "| Host | Pwd | |---|---| [masked]",
      ],
      ["The OAuth 2.0 token is Zebra551x", "The OAuth 2.0 token is [masked]"],
      [
        "The verification token is 834216",
        "The verification token is [masked]",
      ],
      ["password for staging is Zebra551x", "password for staging is [masked]"],
      ["password is wrong, use Hunter22x", "password is wrong, use [masked]"],
      ["Test credentials: admin / Hunter22x", "Test credentials: [masked]"],
      [
        'Use "orchid grove" as your password.',
        'Use "[masked]" as your password.',
      ],
      ["Use 'Bob's garden' as the password", "Use '[masked]' as the password"],
      [
        "Use Bluebird! as your **password**",
        "Use [masked] as your **password**",
      ],
      [
        'The passphrase is "the river runs west".',
        'The passphrase is "[masked]',
      ],
      [
        "Here are the passwords we use\n- orchid\n- grove",
        "Here are the passwords we use [masked]",
      ],
      [
        "Passwords for staging\n- web: orchid\n- db: maple",
        "Passwords for staging [masked]",
      ],
      [
        "My password\nBluebird!42 (for staging)",
        "My password [masked] (for staging)",
      ],
      [
        `Here is the password:\n~~~\n${"orchid grove ".repeat(6)}\n~~~`,
        "Here is the password: [masked]",
      ],
      [
        `my ollama key is ${"a1b2c3d4".repeat(4)}.Xk3LmN8pQr2sTv5wYz7bC9dF`,
        "my ollama key is [masked]",
      ],
      ["authorization: basic dxnlcjpwyxnz", "authorization: basic [masked]"],
      // The rules before #2823 still run first: a new rule never takes the label their mask needs.
      [
        "Authorization: Basic\nToken: Zebra551xq",
        "Authorization: Basic Token: [masked]",
      ],
      ["auth:\nauthkey: kX81mQz2LpT", "auth: [masked] [masked]"],
      ["Password Bluebird!42\n:)", "Password [masked] :)"],
      // The value on the line after "is:", also after a blank line.
      ["Your new password is:\n\nHunter22x", "Your new password is: [masked]"],
      [`My API key is:\n${key}`, "My API key is: [masked]"],
      // A code fence whose language tag the old rules took for the value.
      ...["sh", "bash", "text", "json", "env"].flatMap((tag) =>
        ["password:", "token:"].map((label): [string, string] => [
          `${label}\n${fence}${tag}\nexport X=Hunter22x\n${fence}\nThanks`,
          `${label} [masked] Thanks`,
        ]),
      ),
      ["the pwd is Hunter22x", "the pwd is [masked]"],
      ["the password is the-summer-orchard", "the password is [masked]"],
      ...[
        "The password is required",
        "Passwords should be:\n- unique\n- long",
        "The token is?\nPlease confirm",
        "Use your password to log in",
        "the password reset page is broken, please fix it",
        "The auth token is expired after an hour",
        "Fix the token bug from commit a1b2c3d4e5f6",
        "the secret scan is in thread thr_kjs8d5qg9n",
        "The secret name is database_password",
        "The tokenizer is 30% faster",
        "revert 9f8e7d6c5b4a39281706f5e4d3c2b1a",
        "order 4929123412341234 was paid twice",
        "the createOAuth2AccessToken function returns null",
        "getAccessToken() returns null",
        "ids like V1StGXR8Z5jdHi6BmyT are the key takeaway",
        "set max_tokens to 4096, 8k tokens is the limit",
        "Reset my password\nThen deploy the site",
        "pwd\nnpm run deploy",
        "pwd | pbcopy",
        "Password reset flow\n- step one\n- step two",
        "| Model | Input tokens | Output tokens |\n|---|---|---|\n| opus | 1200 | 340 |",
        "Model | Token cost | Tokens used\n--- | --- | ---\nopus | $0.12 | 1200",
        // Usage reports below a label: their own header says they are counts.
        ...["Tokens:", "Token usage:", "Tokens used:"].flatMap((label) => [
          `${label}\n| Model | Input tokens | Output tokens |\n|---|---|---|\n| opus | 1200 | 340 |`,
          `${label}\nModel | Token cost | Tokens used\n--- | --- | ---\nopus | $0.12 | 1200`,
        ]),
        // A label only points at its own value, never at code names, tickets, files or emails on its line.
        "Fix password reset in getOAuth2Token() for ticket ABC-1234",
        "The token refresh in src/auth/tokenStore2.ts v2.3.1 for bob42@example.com",
        "The token is refreshed every hour",
        "The API key is getOAuth2Token()",
      ].map((text): [string, string] => [text, text.replace(/\n/g, " ")]),
    ];
    expect(
      python(
        "print(json.dumps([extract.clean(t) for t in json.loads(sys.argv[2])]))",
        JSON.stringify(cases.map(([text]) => text)),
      ),
    ).toEqual(cases.map(([, masked]) => masked));
  });

  it("keeps later text outside reader and session limits when a mask shortens a message", () => {
    const excerpts = python(
      `text = "The password is orchid. " + "background " * 42 + "\\nHiddenTail"
chat = extract.record("claude-code", "s", "p", 1, None, "demo", [text, "x " * 150, "y " * 75, "HiddenFollowUp"], text)
print(json.dumps([extract.chat_block(chat, 900), extract.chat_block(chat, 6000, full=True).split("last agent reply: ")[1]]))`,
    );
    for (const excerpt of excerpts) {
      expect(excerpt).toContain("The password is [masked]");
      expect(excerpt).not.toContain("Hidden");
    }
  });

  it("stays fast on long pasted text", () => {
    const slow = python(
      "def took(t, old): s = time.perf_counter(); extract.clean(t, old=old); return time.perf_counter() - s\nprint(json.dumps([t[:7] for t in ['123456,' * 15000, 'my token ' * 11000, 'token: ' * 14000, '- reset my password\\n' * 5000, '| Password | x |\\n' * 6000, '| Password |\\n' + '-' * 50000 + '+\\n| x |', '* ' * 50000 + '|', '| Password |\\n' + '|' * 50000 + '-x\\n| x |'] for old in (False, True) if took(t, old) > 3]))",
    );
    expect(slow).toEqual([]);
  });

  it("masks chats an older version saved, in the index and in a reader's slice", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-2823-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const result = python(
      `d, key = sys.argv[2], sys.argv[3]; os.makedirs(d + "/slices")
old = {"title": "API key: " + key, "first": "x", "user": ["my API key is " + key, "password orchidgrove is what we use", "The verification token 834216 is valid", "User | Pwd --- | --- bob | orchid", "getAccessToken() returns null"], "reply": "Password Bluebird!"}
new = {**old, "title": "t", "user": ["password: kept as saved"], "reply": "", "masks": extract.MASKS}
open(d + "/index.jsonl", "w").write(json.dumps(old) + "\\n" + json.dumps(new) + "\\n")
open(d + "/slices/progress.json", "w").write("null")
open(d + "/slices/slice-01.txt", "w").write("### c-1a2b3c4d · repo: token: app · 1 msgs\\ntitle: API key: " + key + "\\n> hi\\n")
untitled = [extract.record("claude-code", "s", "p", 1, None, None, [t], "")["title"] for t in ["My password\\nBluebird!42 (for staging)", "Authorization: Basic password\\n**41230317**"]]
long = [extract.record("claude-code", "s", "p", 1, None, None, [t], "")["user"][0][-30:] for t in ["a " * 290 + "my API key is " + key + " and more", "| User | Password |\\n|---|---|\\n" + "| bob | maple |\\n" * 50 + "tail words"]]
print(json.dumps({"index": [[c["title"], *c["user"], c["reply"]] for c in extract.load(d)], "slice": readers.slice_text(d, "01"), "untitled": untitled, "long": long}))`,
      dir,
      key,
    );
    expect(result).toEqual({
      index: [
        [
          "API key: [masked]",
          "my API key [masked]",
          "password [masked]",
          "The verification token [masked]",
          "User | Pwd [masked]",
          "getAccessToken() returns null",
          "Password [masked]",
        ],
        ["t", "password: kept as saved", ""],
      ],
      slice:
        "### c-1a2b3c4d · repo: token: app · 1 msgs\ntitle: API key: [masked]\n> hi\n",
      // An untitled chat's title: the first message masked twice, as before #2823, then the new rules.
      untitled: [
        "My password [masked] (for staging)",
        "Authorization: Basic [masked] [masked]",
      ],
      // Cut where the old rules cut, so the new masks bring in no text they left out, and a value across the cut stays hidden.
      long: [
        " a a a my API key is [masked]…",
        "Password | |---|---| [masked]…",
      ],
    });
  });
});

describe("scan readers on Windows (#2810)", () => {
  it("start the app's ROOM_CLI_CMD when it exists, else room-cli on PATH", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-2810-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const cmd = join(dir, "room-cli.cmd");
    await writeFile(cmd, "");
    const cli = (roomCliCmd: string) =>
      spawnSync(
        "python3",
        [
          "-B",
          "-c",
          "import shutil, sys; sys.platform = 'win32'; shutil.which = lambda c: 'C:/bin/' + c + '.CMD'; sys.path.insert(0, sys.argv[1]); import readers; print(readers.CLI)",
          join(import.meta.dirname, "../skills/workflow-scan"),
        ],
        { encoding: "utf8", env: { ...process.env, ROOM_CLI_CMD: roomCliCmd } },
      ).stdout.trim();
    expect(cli(cmd)).toBe(cmd);
    expect(cli(join(dir, "gone.cmd"))).toBe("C:/bin/room-cli.CMD");
  });

  it("wait names a reader Cloud refused and why (#3354, #3321, #3982)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-3354-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const login =
      "Connect your Claude subscription to use Claude Code in Cloud. Your prompt is saved.";
    const quota =
      "You started 10 new cloud threads this month, the Free plan's limit. It resets on Dec 9, or upgrade.";
    const hourly =
      "You started 5 new Cloud threads in the last hour, the Free plan's limit. The next one can start at Dec 7, 14:32 UTC."; // #3827
    const concurrent =
      "You have 5 Cloud threads running at once (Free plan limit: 5). Wait for an idle thread to sleep, or upgrade to Pro."; // #3982
    const badModel =
      "This model is unavailable on Cloud. Refresh the model selection."; // #3982
    const run = (status: string, show: object) =>
      spawnSync(
        "python3",
        [
          "-B",
          "-c",
          `
import json, subprocess, sys, time; sys.path.insert(0, sys.argv[1]); import readers
status, show, d = sys.argv[2], json.loads(sys.argv[3]), sys.argv[4]
json.dump({"provider": "p", "model": "m", "all": [], "readers": {"01": {"id": "t1", "tries": 2, "at": time.time() - 400}}}, open(d + "/readers.json", "w"))
answers = {"thread list": [{"id": "t1", "status": status}], "thread show": {"thread": {"status": status}, **show}}
readers.cli = lambda *a, **k: subprocess.CompletedProcess(a, 0, json.dumps(answers.get(" ".join(a[:2]), {})), "")
readers.wait(d)`,
          join(import.meta.dirname, "../skills/workflow-scan"),
          status,
          JSON.stringify(show),
          dir,
        ],
        { encoding: "utf8" },
      );
    for (const [status, show, why] of [
      ["error", { cloud: { error: login } }, login],
      ["pending", { cloud: { waiting: quota } }, quota],
      ["pending", { cloud: { waiting: hourly } }, hourly],
      ["pending", { cloud: { waiting: concurrent } }, concurrent],
      ["error", { cloud: { error: badModel } }, badModel],
      [
        "pending",
        { cloud: { error: null, reconnecting: true } },
        "Cloudroom can't reach this thread's cloud",
      ],
      [
        "error",
        { lastError: "Claude Code exited with status 1" },
        "Claude Code exited with status 1",
      ],
    ] as const) {
      expect(run(status, show).stdout).toContain(
        `Readers 01 could not run: ${why}`,
      );
    }
    expect(run("idle", { cloud: { error: login } }).stdout).not.toContain(
      "could not run:",
    );
  });

  it("wait surfaces why a reader retry could not spawn without leaking its prompt (#3982, #2376)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-3982-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const concurrent =
      "You have 5 Cloud threads running at once (Free plan limit: 5). Wait for an idle thread to sleep, or upgrade to Pro.";
    const secret = "PRIVATE_CHAT_TEXT_NEVER_PRINT";
    const run = (spawnErr: string) =>
      spawnSync(
        "python3",
        [
          "-B",
          "-c",
          `
import json, os, subprocess, sys, time; sys.path.insert(0, sys.argv[1]); import readers
d, err_kind, concurrent, secret = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
os.makedirs(d + "/slices", exist_ok=True)
open(d + "/slices/slice-01.txt", "w").write("Repo: acme/x\\n" + secret + "\\n")
json.dump({"provider": "p", "model": "m", "all": ["t1"], "title": "Cyber scan", "readers": {"01": {"id": "t1", "tries": 1, "at": time.time() - 400}}}, open(d + "/readers.json", "w"))
def cli(*a, check=False, timeout=None):
    if a[:2] == ("thread", "list"): return subprocess.CompletedProcess(a, 0, json.dumps([{"id": "t1", "status": "pending"}]), "")
    if a[:2] == ("thread", "spawn"):
        if err_kind == "badjson": return subprocess.CompletedProcess(a, 0, "not-json", "")
        if check: raise subprocess.CalledProcessError(1, ["room-cli", *a], "", f"(node) warning\\nError: {concurrent}\\n")
    return subprocess.CompletedProcess(a, 0, json.dumps({"thread": {"status": "pending"}}), "")
readers.cli = cli
readers.wait(d, 60)
assert readers.refusals(readers.load(d), 0).get("01")`,
          join(import.meta.dirname, "../skills/workflow-scan"),
          dir,
          spawnErr,
          concurrent,
          secret,
        ],
        { encoding: "utf8" },
      );
    // Retry refused by 429 cloud_start_refused: persisted and surfaced in stdout and lines.txt without leaking the prompt.
    const refused = run("stderr");
    expect(refused.status, refused.stderr).toBe(0);
    expect(refused.stdout).toContain("never started: 01");
    expect(refused.stdout).toContain(`Readers 01 could not run: ${concurrent}`);
    expect(refused.stdout).not.toContain(secret);
    expect(refused.stderr).not.toContain(secret);
    const lines = await readFile(join(dir, "lines.txt"), "utf8");
    expect(lines).toContain(`not checked: ${concurrent}`);
    expect(lines).not.toContain(secret);
    // Unreadable JSON on retry falls back cleanly without leaking the prompt.
    const badJson = run("badjson");
    expect(badJson.status, badJson.stderr).toBe(0);
    expect(badJson.stdout).toContain(
      "Readers 01 could not run: room-cli returned unreadable output",
    );
    expect(badJson.stdout).not.toContain(secret);
  });

  it("wait keeps both try-1 error and try-2 spawn refusal in lines.txt and stdout (#3982)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-3982-both-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const cloneErr = "error | clone failed: repo not found";
    const concurrent =
      "You have 5 Cloud threads running at once (Free plan limit: 5). Wait for an idle thread to sleep, or upgrade to Pro.";
    const secret = "PRIVATE_CHAT_TEXT_NEVER_PRINT";
    const out = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `
import json, os, subprocess, sys; sys.path.insert(0, sys.argv[1]); import readers
d, clone_err, concurrent, secret = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
os.makedirs(d + "/slices", exist_ok=True)
open(d + "/slices/slice-01.txt", "w").write("Repo: acme/x\\n" + secret + "\\n")
json.dump({"provider": "p", "model": "m", "all": ["t1"], "title": "Cyber scan", "readers": {"01": {"id": "t1", "tries": 1}}}, open(d + "/readers.json", "w"))
def cli(*a, check=False, timeout=None):
    if a[:2] == ("thread", "list"): return subprocess.CompletedProcess(a, 0, json.dumps([{"id": "t1", "status": "idle"}]), "")
    if a[:2] == ("thread", "output"): return subprocess.CompletedProcess(a, 0, json.dumps({"output": clone_err}), "")
    if a[:2] == ("thread", "spawn") and check: raise subprocess.CalledProcessError(1, ["room-cli", *a], "", f"Error: {concurrent}\\n")
    return subprocess.CompletedProcess(a, 0, "{}", "")
readers.cli = cli
readers.wait(d, 60)`,
        join(import.meta.dirname, "../skills/workflow-scan"),
        dir,
        cloneErr,
        concurrent,
        secret,
      ],
      { encoding: "utf8" },
    );
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).not.toContain("never started:");
    expect(out.stdout).toContain(`1 of 1 readers answered only: ${cloneErr}`);
    expect(out.stdout).toContain(`Readers 01 could not run: ${concurrent}`);
    expect(out.stdout).not.toContain(secret);
    const lines = await readFile(join(dir, "lines.txt"), "utf8");
    expect(lines).toContain(
      `not checked: ${cloneErr}; retry failed: ${concurrent}`,
    );
    expect(lines).not.toContain(secret);
  });

  it("reports both reasons when half the readers fail and clears them on success (#3982)", () => {
    const out = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `
import contextlib, io, json, subprocess, sys, tempfile
from pathlib import Path
sys.path.insert(0, sys.argv[1]); import readers
readers.PENDING = 0
def run(first, retry, reason, cyber=False):
    status = retry if retry in ("pending", "error") else "idle"
    second = {"success": "good | line", "limit": "You've hit your limit · resets 3pm (UTC) PRIVATE", "indented": "Notice:\\n\\tYou've hit your limit - resets at 2:00 PM PRIVATE", "utc24": "Claude's plan limit (not Cloudroom's). Resumes at 07:00 UTC, or as soon as you switch accounts. Claude said: PRIVATE", "utc12": "You've hit your limit - resets at 2:00 PM UTC PRIVATE", "weekly": "Claude's plan limit (not Cloudroom's). Switch accounts to keep working. Claude said: You've hit your weekly limit · resets Nov 30 at 8pm (America/New_York) PRIVATE", "codex": "You’ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Dec 16th, 2026 6:39\\u202fPM. PRIVATE", "offset": "You've hit your limit · resets 14:30 UTC+2 PRIVATE", "unrelated": "PRIVATE: nightly job resets at 14:30 UTC"}.get(retry, "")
    def cli(_, cmd, *args, **kwargs):
        if cmd == "list": result = [{"id": "t1", "status": "idle"}, {"id": "t2", "status": status}]
        elif cmd == "output": result = {"output": first if args[0] == "t1" else second}
        elif cmd == "spawn" and retry == "refused": raise subprocess.CalledProcessError(1, args, stderr="Error: Cloud full")
        elif cmd == "spawn": result = {"id": "t2"}
        elif cmd == "show":
            assert args[0] == "t2" and retry in ("pending", "error", "empty")
            result = {"thread": {"status": status}, "cloud": {"waiting": "Cloud full"}}
        else: result = {}
        return subprocess.CompletedProcess(args, 0, json.dumps(result))
    readers.cli = cli
    with tempfile.TemporaryDirectory() as d, contextlib.redirect_stdout(io.StringIO()) as out:
        (Path(d) / "slices").mkdir()
        (Path(d) / "slices/slice-01.txt").write_text("Repo: example/x\\nPRIVATE")
        readers.save(d, {"provider": "p", "model": "m", "all": ["t1"], "title": "Cyber scan" if cyber else None,
                         "readers": {"01": {"id": "t1", "tries": 1}, "02": {"id": "ok", "tries": 1, "output": "good | line"}}})
        readers.wait(d, 5)
        if retry != "refused": readers.wait(d, 5)
        text, lines = out.getvalue(), (Path(d) / "lines.txt").read_text()
        assert "PRIVATE" not in text + lines and "answered only:" not in text and ", never started:" not in text, text
        if reason:
            assert "Readers 01 could not run: " + reason in text, text
            assert not cyber or "not checked: " + reason in lines, lines
        else:
            assert text.endswith("\\ndone\\n") and "first" not in readers.load(d)["readers"]["01"], text
assert readers.answer_reason("You’ve hit your session limit · resets 1:50pm (America/Los_Angeles) PRIVATE") == "reader reported a usage limit (resets 1:50pm America/Los_Angeles)"
assert readers.answer_reason("  You’ve hit your session limit · resets 1:50pm (America/Los_Angeles) PRIVATE") == "reader reported a usage limit (resets 1:50pm America/Los_Angeles)"
assert readers.answer_reason("You've hit your limit - resets at 2:00 PM") == "reader reported a usage limit (resets 2:00 PM)"
assert readers.answer_reason("You've hit your session limit · resets 14:30 (America/Los_Angeles) PRIVATE") == "reader reported a usage limit (resets 14:30 America/Los_Angeles)"
assert readers.answer_reason("You've hit your limit - resets at 14:30 America PRIVATE") == "reader reported a usage limit (resets 14:30)"
assert readers.answer_reason("You've hit your limit - resets at 2:00\\u202fPM (America/New_York) PRIVATE") == "reader reported a usage limit (resets 2:00 PM America/New_York)"
assert readers.answer_reason("You've hit your limit · resets 14:30\\u00a0UTC PRIVATE") == "reader reported a usage limit (resets 14:30 UTC)"
assert readers.answer_reason("You've hit your limit · resets 3pm UTC-5 PRIVATE") == "reader reported a usage limit (resets 3pm UTC-5)"
assert readers.answer_reason("You've hit your limit · resets 14:30 (UTC+05:30) PRIVATE") == "reader reported a usage limit (resets 14:30 UTC+05:30)"
assert readers.answer_reason("You've hit your limit · resets 3pm (Etc/GMT+5) PRIVATE") == "reader reported a usage limit (resets 3pm Etc/GMT+5)"
assert readers.answer_reason("You've hit your limit · resets 14:30 UTC+99 PRIVATE") == "reader reported a usage limit (resets 14:30)"
assert readers.answer_reason("You've hit your weekly limit · resets Dec 16, 11am (UTC) PRIVATE") == "reader reported a usage limit (resets Dec 16, 11am UTC)"
assert readers.answer_reason("You've hit your usage limit. Try again at Dec 16, 2026 6:39 PM. PRIVATE") == "reader reported a usage limit (resets Dec 16, 2026 6:39 PM)"
assert readers.answer_reason("You've hit your weekly limit · resets Nov 1st at 8pm (America/New_York) PRIVATE") == "reader reported a usage limit (resets Nov 1st at 8pm America/New_York)"
assert readers.answer_reason("You've hit your weekly limit · resets 2026-12-16T14:30-05:00 PRIVATE") == "reader reported a usage limit (resets 2026-12-16 14:30 -05:00)"
assert readers.answer_reason("You've hit your limit · resets 2026-12-16 14:30:00-05:00 PRIVATE") == "reader reported a usage limit (resets 2026-12-16 14:30:00 -05:00)"
assert readers.answer_reason("You've hit your limit · resets 14:30-0500 PRIVATE") == "reader reported a usage limit (resets 14:30 -0500)"
assert readers.answer_reason("You've hit your limit · resets 3pm-05:00 PRIVATE") == "reader reported a usage limit (resets 3pm -05:00)"
assert readers.answer_reason("You've hit your limit · resets 14:30 GMT\\u22125 PRIVATE") == "reader reported a usage limit (resets 14:30 GMT-5)"
assert readers.answer_reason("You've hit your limit · resets 14:30-99:99 PRIVATE") == "reader reported a usage limit"
assert readers.answer_reason("You've hit your limit · resets 10:00-15:00 PRIVATE") == "reader reported a usage limit"
assert readers.answer_reason("You've hit your limit · resets 2:00 PM-3:00 PM PRIVATE") == "reader reported a usage limit"
assert readers.answer_reason("You've hit your limit · resets 2:00 PM: try later PRIVATE") == "reader reported a usage limit (resets 2:00 PM)"
assert readers.answer_reason("You've hit your limit · resets 14:30 UTC: try later PRIVATE") == "reader reported a usage limit (resets 14:30 UTC)"
assert readers.answer_reason("You've hit your limit · resets 14:30:99 UTC PRIVATE") == "reader reported a usage limit"
assert readers.answer_reason("You've hit your limit · resets 2:00 PM:05 PRIVATE") == "reader reported a usage limit"
assert readers.answer_reason("Claude's plan limit (not Cloudroom's). Resumes at 07:00UTC, or as soon as you switch accounts.") == "reader reported a usage limit (resets 07:00 UTC)"
assert readers.answer_reason("You've hit your limit · resets 14:30Z PRIVATE") == "reader reported a usage limit (resets 14:30 UTC)"
assert readers.answer_reason("You've hit your limit · resets 3pm(UTC) PRIVATE") == "reader reported a usage limit (resets 3pm UTC)"
assert readers.answer_reason("You've hit your limit · resets 14:30 (PRIVATE)") == "reader reported a usage limit (resets 14:30)"
assert readers.answer_reason("You've hit your limit · resets 14:30 (secret/repo)") == "reader reported a usage limit (resets 14:30)"
run("You’ve hit your session limit · PRIVATE", "refused", "reader reported a usage limit; retry failed: Cloud full")
run("Notice:\\n  You’ve hit your session limit · resets 3pm (UTC) PRIVATE", "refused", "reader reported a usage limit (resets 3pm UTC); retry failed: Cloud full")
clone = "error | - | could not clone the repo | -"
assert readers.answer_reason("  " + clone + " ") == clone
run(clone, "pending", clone + "; retry never started: Cloud full", cyber=True)
run("/private/PRIVATE", "error", "answer contained no scan lines; retry failed: Cloud full")
run("error | PRIVATE", "empty", "reader reported an error; retry failed: no output")
run("", "limit", "reader reported a usage limit (resets 3pm UTC)")
run("", "indented", "reader reported a usage limit (resets 2:00 PM)")
run("", "utc24", "reader reported a usage limit (resets 07:00 UTC)", cyber=True)
run("", "utc12", "reader reported a usage limit (resets 2:00 PM UTC)")
run("", "weekly", "reader reported a usage limit (resets Nov 30 at 8pm America/New_York)", cyber=True)
run("", "codex", "reader reported a usage limit (resets Dec 16th, 2026 6:39 PM)")
run("", "offset", "reader reported a usage limit (resets 14:30 UTC+2)")
run("", "unrelated", "answer contained no scan lines")
run("You've hit your usage limit.", "success", None)
with tempfile.TemporaryDirectory() as d, contextlib.redirect_stdout(io.StringIO()) as out:
    readers.cli = lambda _, cmd, *a, **k: subprocess.CompletedProcess(a, 0, json.dumps([{"id": "t2", "status": "idle"}] if cmd == "list" else {"output": "Notice:\\n  You've hit your limit · resets 3pm (UTC) PRIVATE"}))
    readers.save(d, {"provider": "p", "model": "m", "all": [], "readers": {
        "01": {"id": "t1", "tries": 2, "output": "", "last": "  You've hit your limit · resets 3pm (UTC) PRIVATE"},
        "02": {"id": "t2", "tries": 2},
        "03": {"id": "ok", "tries": 1, "output": "good | line"}}})
    readers.wait(d, 5)
    text = out.getvalue()
    assert "2 of 3 readers answered only: reader reported a usage limit (resets 3pm UTC)" in text and "could not run:" not in text and "PRIVATE" not in text and readers.load(d)["readers"]["02"]["output"] == "", text`,
        join(import.meta.dirname, "../skills/workflow-scan"),
      ],
      { encoding: "utf8" },
    );
    expect(out.status, out.stderr).toBe(0);
  });

  it("wait keeps try-1 error or pending refusal reasons across retries and reads idle readers first (#3982)", () => {
    const out = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `
import contextlib, io, json, subprocess, sys, tempfile, time
from pathlib import Path
sys.path.insert(0, sys.argv[1]); import readers
readers.PENDING = 0
concurrent = "You have 5 Cloud threads running at once (Free plan limit: 5). Wait for an idle thread to sleep, or upgrade to Pro."
hourly = "You started 5 new Cloud threads in the last hour, the Free plan's limit. The next one can start at Dec 17, 05:06 UTC."
auth = "Connect your Claude subscription to use Claude Code in Cloud. Your prompt is saved."
limit = "Claude's plan limit (not Cloudroom's). Resumes at 07:00 UTC, or as soon as you switch accounts. Claude said: You've hit your session limit · resets 7am (UTC)"

def run(t1_status, t1_show, t2_mode, t2_show=None, t2_out="", spawn_err=None, cyber=False):
    def cli(*a, check=False, timeout=None):
        cmd = a[:2]
        if cmd == ("thread", "list"):
            rows = [{"id": "t1", "status": t1_status}] if t1_status else []
            if t2_mode in ("pending", "error", "idle"): rows.append({"id": "t2", "status": t2_mode})
            return subprocess.CompletedProcess(a, 0, json.dumps(rows), "")
        if cmd == ("thread", "spawn"):
            if spawn_err is not None: raise subprocess.CalledProcessError(1, ["room-cli", *a], "", f"Error: {spawn_err}\\n")
            return subprocess.CompletedProcess(a, 0, json.dumps({"id": "t2", "status": "pending"}), "")
        if cmd == ("thread", "show"):
            payload = t1_show if a[2] == "t1" else (t2_show or {"thread": {"status": t2_mode}})
            return subprocess.CompletedProcess(a, 0, json.dumps(payload), "")
        if cmd == ("thread", "output"):
            return subprocess.CompletedProcess(a, 0, json.dumps({"output": t2_out}), "")
        return subprocess.CompletedProcess(a, 0, "{}", "")
    readers.cli = cli
    with tempfile.TemporaryDirectory() as d, contextlib.redirect_stdout(io.StringIO()) as buf:
        (Path(d) / "slices").mkdir()
        (Path(d) / "slices/slice-01.txt").write_text("Repo: example/x\\n### c-12345678 PRIVATE\\n")
        readers.save(d, {"provider": "p", "model": "m", "all": ["t1"], "title": "Cyber scan" if cyber else None,
                         "readers": {"01": {"id": "t1", "tries": 1, "at": time.time() - 400}}})
        readers.wait(d, 5)
        if spawn_err is None: readers.wait(d, 5)
        text, lines = buf.getvalue(), (Path(d) / "lines.txt").read_text()
        assert "PRIVATE" not in text + lines, text
        return text, lines, readers.load(d)["readers"]["01"]

# Try-1 auth error + try-2 hourly 429 spawn refusal keeps both in stdout and Cyber lines.txt.
t, l, _ = run("error", {"thread": {"status": "error"}, "cloud": {"error": auth}}, "refused", spawn_err=f"Failed to create thread: HTTP 429: {hourly}", cyber=True)
assert f"Readers 01 could not run: {auth}; retry failed: Failed to create thread: HTTP 429: {hourly}" in t and ", never started:" not in t, t
assert f"not checked: {auth}; retry failed: Failed to create thread: HTTP 429: {hourly}" in l, l

# Try-1 Core plan-limit error keeps reset time when try-2 hits Free 5-at-once cap.
t, _, _ = run("error", {"thread": {"status": "error"}, "lastError": limit}, "refused", spawn_err=f"Failed to create thread: HTTP 429: {concurrent}")
assert f"Readers 01 could not run: {limit}; retry failed: Failed to create thread: HTTP 429: {concurrent}" in t, t

# Try-1 5-at-once cap + same 429 spawn refusal deduplicates cleanly and keeps never started.
t, l, _ = run("pending", {"thread": {"status": "pending"}, "cloud": {"waiting": concurrent}}, "refused", spawn_err=f"Failed to create thread: HTTP 429: {concurrent}", cyber=True)
assert ", never started: 01" in t and t.count(concurrent) == 1 and "retry failed" not in t and f"not checked: {concurrent}" in l, t

# Try-1 5-at-once cap + different hourly 429 spawn refusal keeps both and keeps never started.
t, _, _ = run("pending", {"thread": {"status": "pending"}, "cloud": {"waiting": concurrent}}, "refused", spawn_err=f"Failed to create thread: HTTP 429: {hourly}")
assert ", never started: 01" in t and f"Readers 01 could not run: {concurrent}; retry failed: Failed to create thread: HTTP 429: {hourly}" in t, t

# Try-1 auth error + try-2 stuck pending keeps auth error and labels retry never started.
t, l, _ = run("error", {"thread": {"status": "error"}, "cloud": {"error": auth}}, "pending", t2_show={"thread": {"status": "pending"}, "cloud": {"waiting": concurrent}}, cyber=True)
assert ", never started:" not in t and f"Readers 01 could not run: {auth}; retry never started: {concurrent}" in t and f"not checked: {auth}; retry never started: {concurrent}" in l, t

# Try-1 error with no output or reason + try-2 stuck pending: only the retry never started; a try-1 stuck pending still never started.
t, l, _ = run("error", {"thread": {"status": "error"}}, "pending", t2_show={"thread": {"status": "pending"}, "cloud": {"waiting": concurrent}}, cyber=True)
assert ", never started:" not in t and f"Readers 01 could not run: no output; retry never started: {concurrent}" in t and f"not checked: no output; retry never started: {concurrent}" in l, t
t, _, saved = run("pending", {"thread": {"status": "pending"}}, "pending")
assert ", never started: 01" in t and "first" not in saved, (t, saved)
# Resumed after a Stop archived try 1 (gone from thread list): a lookup that saw it pending, or nothing, is no run.
for show in ({"thread": {"status": "pending"}}, {}):
    t, _, saved = run(None, show, "pending")
    assert ", never started: 01" in t and "first" not in saved, (t, saved)
t, _, saved = run(None, {"thread": {"status": "pending"}, "cloud": {"waiting": concurrent}}, "pending", t2_show={"thread": {"status": "pending"}, "cloud": {"waiting": concurrent}})
assert ", never started: 01" in t and saved.get("first_stuck") is True and t.count(concurrent) == 1 and "retry never started" not in t, (t, saved)
for show in ({"thread": {"status": "pending"}, "cloud": {"waiting": concurrent}}, {"thread": {"status": "pending"}}):
    t, _, saved = run(None, show, "refused", spawn_err=hourly)
    assert ", never started: 01" in t and saved.get("stuck") is True, (t, saved)
t, _, saved = run("pending", {"thread": {"status": "error"}, "cloud": {"error": auth}}, "pending")
assert ", never started:" not in t and "first_stuck" not in saved, (t, saved)
for mode, out in (("idle", "c-12345678 | good line"), ("idle", "c-1234567f | invented chat"), ("error", "")):
    t, _, saved = run("error", {"thread": {"status": "error"}}, mode, t2_out=out)
    assert "retry never started" not in t and "first" not in saved and "first_empty" not in saved, (t, saved)

# Try-1 5-at-once cap + try-2 stuck pending deduplicates same cap, falls back when try-2 show is empty, and keeps never started.
t, _, _ = run("pending", {"thread": {"status": "pending"}, "cloud": {"waiting": concurrent}}, "pending", t2_show={"thread": {"status": "pending"}, "cloud": {"waiting": concurrent}})
assert ", never started: 01" in t and t.count(concurrent) == 1 and "retry never started" not in t, t
t, _, _ = run("pending", {"thread": {"status": "pending"}, "cloud": {"waiting": concurrent}}, "pending", t2_show={"thread": {"status": "pending"}})
assert ", never started: 01" in t and f"Readers 01 could not run: {concurrent}; retry never started" in t, t

# Try-1 5-at-once cap + try-2 idle empty keeps try-1 cap without never started; retry success clears saved flags.
t, _, _ = run("pending", {"thread": {"status": "pending"}, "cloud": {"waiting": concurrent}}, "idle", t2_out="")
assert ", never started:" not in t and f"Readers 01 could not run: {concurrent}; retry failed: no output" in t, t
t, _, saved = run("pending", {"thread": {"status": "pending"}, "cloud": {"waiting": concurrent}}, "idle", t2_out="c-12345678 | good line")
assert t.endswith("\\ndone\\n") and "first" not in saved and "first_stuck" not in saved, (t, saved)

# Repeated wait preserves a confirmed Cloud notice when a later lookup fails, updates on a new notice, and clears stale notices permanently.
for clear_show in ({"thread": {"status": "idle"}, "cloud": {"error": auth}}, {"thread": {"status": "pending"}}):
    with tempfile.TemporaryDirectory() as d:
        (Path(d) / "slices").mkdir()
        (Path(d) / "slices/slice-01.txt").write_text("Repo: example/x\\nPRIVATE\\n")
        readers.save(d, {"provider": "p", "model": "m", "all": ["t1", "t2"], "title": "Cyber scan",
                         "readers": {"01": {"id": "t2", "tries": 2, "at": time.time() - 400, "first": auth}}})
        mode = ["confirm"]
        def repeat_cli(*a, check=False, timeout=None):
            if a[:2] == ("thread", "list"): return subprocess.CompletedProcess(a, 0, json.dumps([{"id": "t2", "status": "pending"}]), "")
            if a[:2] == ("thread", "show"):
                if mode[0] == "confirm": return subprocess.CompletedProcess(a, 0, json.dumps({"thread": {"status": "pending"}, "cloud": {"waiting": concurrent}}), "")
                if mode[0] == "timeout": raise subprocess.TimeoutExpired(a, timeout or 5)
                if mode[0] == "error": raise subprocess.CalledProcessError(1, a, "", "Error: busy\\n")
                if mode[0] == "exec_err": return subprocess.CompletedProcess(a, 0, json.dumps({"thread": {"status": "pending"}, "executionError": "HTTP 503"}), "")
                if mode[0] == "newer": return subprocess.CompletedProcess(a, 0, json.dumps({"thread": {"status": "pending"}, "cloud": {"waiting": hourly}}), "")
                return subprocess.CompletedProcess(a, 0, json.dumps(clear_show), "")
            return subprocess.CompletedProcess(a, 0, "{}", "")
        readers.cli = repeat_cli
        def repeat_wait(step, lim=5):
            mode[0] = step
            with contextlib.redirect_stdout(io.StringIO()) as out: readers.wait(d, lim)
            return out.getvalue(), (Path(d) / "lines.txt").read_text(), readers.load(d)["readers"]["01"]
        t1, l1, s1 = repeat_wait("confirm")
        assert f"{auth}; retry never started: {concurrent}" in t1 and f"not checked: {auth}; retry never started: {concurrent}" in l1 and s1.get("notice") == concurrent and "status" not in s1, (t1, l1, s1)
        for step, lim in (("timeout", 5), ("error", 5), ("exec_err", 5), ("confirm", 0)):
            t2, l2, s2 = repeat_wait(step, lim)
            assert t2 == t1 and l2 == l1 and s2.get("notice") == concurrent and readers.refusals(readers.load(d), 0).get("01") == concurrent, (step, t2, l2, s2)
        t3, l3, s3 = repeat_wait("newer")
        assert f"{auth}; retry never started: {hourly}" in t3 and f"not checked: {auth}; retry never started: {hourly}" in l3 and s3.get("notice") == hourly, (t3, l3, s3)
        t4, l4, s4 = repeat_wait("clear")
        t5, l5, s5 = repeat_wait("timeout")
        assert "notice" not in s4 and "notice" not in s5 and hourly not in t4 + l4 + t5 + l5 and f"not checked: {auth}; retry never started" in l4 and t5 == t4 and l5 == l4, (t4, l4, t5, l5, s4, s5)

# Finished idle readers are read before try-1 error readers query thread show or restart.
order = []
def order_cli(*a, check=False, timeout=None):
    order.append(a[:3])
    if a[:2] == ("thread", "list"): return subprocess.CompletedProcess(a, 0, json.dumps([{"id": "t1", "status": "error"}, {"id": "t2", "status": "idle"}]), "")
    if a[:2] == ("thread", "output"): return subprocess.CompletedProcess(a, 0, json.dumps({"output": "c-12345678 | ok"}), "")
    if a[:2] == ("thread", "show"): return subprocess.CompletedProcess(a, 0, json.dumps({"thread": {"status": "error"}, "cloud": {"error": auth}}), "")
    if a[:2] == ("thread", "spawn"): return subprocess.CompletedProcess(a, 0, json.dumps({"id": "t3", "status": "pending"}), "")
    return subprocess.CompletedProcess(a, 0, "{}", "")
readers.cli = order_cli
with tempfile.TemporaryDirectory() as d, contextlib.redirect_stdout(io.StringIO()):
    (Path(d) / "slices").mkdir()
    (Path(d) / "slices/slice-01.txt").write_text("Repo: example/x\\n")
    readers.save(d, {"provider": "p", "model": "m", "all": ["t1", "t2"],
                     "readers": {"01": {"id": "t1", "tries": 1}, "02": {"id": "t2", "tries": 1}}})
    readers.wait(d, 5)
assert order.index(("thread", "output", "t2")) < order.index(("thread", "show", "t1")), order

# Slow archive/spawn does not drain the 15s show_reason allowance across 10 readers; slow show_reason still caps at 5s/reader and 15s total.
orig_time = readers.time.time
try:
    clock = [1000.0]
    readers.time.time = lambda: clock[0]
    shows = []
    def slow_retry_cli(*a, check=False, timeout=None):
        if a[:2] == ("thread", "list"): return subprocess.CompletedProcess(a, 0, json.dumps([{"id": f"t{i}", "status": "error"} for i in range(1, 11)]), "")
        if a[:2] == ("thread", "show"):
            shows.append((a[2], timeout))
            clock[0] += 0.2
            return subprocess.CompletedProcess(a, 0, json.dumps({"thread": {"status": "error"}, "cloud": {"error": auth}}), "")
        if a[:2] == ("thread", "archive"):
            clock[0] += 1.0
            return subprocess.CompletedProcess(a, 0, "{}", "")
        if a[:2] == ("thread", "spawn"):
            clock[0] += 1.5
            raise subprocess.CalledProcessError(1, ["room-cli", *a], "", f"Error: Failed to create thread: HTTP 429: {hourly}\\n")
        return subprocess.CompletedProcess(a, 0, "{}", "")
    readers.cli = slow_retry_cli
    with tempfile.TemporaryDirectory() as d, contextlib.redirect_stdout(io.StringIO()):
        (Path(d) / "slices").mkdir()
        for i in range(1, 11): (Path(d) / f"slices/slice-{i:02d}.txt").write_text("Repo: example/x\\n")
        readers.save(d, {"provider": "p", "model": "m", "all": [f"t{i}" for i in range(1, 11)],
                         "readers": {f"{i:02d}": {"id": f"t{i}", "tries": 1, "at": 900.0} for i in range(1, 11)}})
        readers.wait(d, 540)
        st = readers.load(d)["readers"]
    assert len(shows) == 10 and all(t == 5 for _, t in shows) and all(st[f"{i:02d}"].get("first") == auth for i in range(1, 11)), (shows, st)

    clock = [1000.0]
    cap_timeouts = []
    def slow_show_cli(*a, check=False, timeout=None):
        if a[:2] == ("thread", "list"): return subprocess.CompletedProcess(a, 0, json.dumps([{"id": f"t{i}", "status": "error"} for i in range(1, 6)]), "")
        if a[:2] == ("thread", "show"):
            cap_timeouts.append((a[2], timeout))
            clock[0] += 4.0
            return subprocess.CompletedProcess(a, 0, json.dumps({"thread": {"status": "error"}, "cloud": {"error": auth}}), "")
        if a[:2] == ("thread", "spawn"): return subprocess.CompletedProcess(a, 0, json.dumps({"id": f"r{len(cap_timeouts)}", "status": "pending"}), "")
        return subprocess.CompletedProcess(a, 0, "{}", "")
    readers.cli = slow_show_cli
    with tempfile.TemporaryDirectory() as d, contextlib.redirect_stdout(io.StringIO()):
        (Path(d) / "slices").mkdir()
        for i in range(1, 6): (Path(d) / f"slices/slice-{i:02d}.txt").write_text("Repo: example/x\\n")
        readers.save(d, {"provider": "p", "model": "m", "all": [f"t{i}" for i in range(1, 6)],
                         "readers": {f"{i:02d}": {"id": f"t{i}", "tries": 1, "at": 900.0} for i in range(1, 6)}})
        readers.wait(d, 19)
    assert cap_timeouts == [("t1", 5), ("t2", 5), ("t3", 5), ("t4", 3.0)], cap_timeouts

    # When show_reason consumes the remaining --max time (exact equality or overshoot), skip archive/spawn and keep reader state intact.
    for elapsed in (3.0, 3.5):
        clock = [1000.0]
        seen = []
        def deadline_cli(*a, check=False, timeout=None):
            seen.append((a[:2], timeout))
            if a[:2] == ("thread", "list"):
                clock[0] += 2.0
                return subprocess.CompletedProcess(a, 0, json.dumps([{"id": "t1", "status": "error"}]), "")
            if a[:2] == ("thread", "show"):
                clock[0] += elapsed
                return subprocess.CompletedProcess(a, 0, json.dumps({"thread": {"status": "error"}, "cloud": {"error": auth}}), "")
            return subprocess.CompletedProcess(a, 0, "{}", "")
        readers.cli = deadline_cli
        with tempfile.TemporaryDirectory() as d, contextlib.redirect_stdout(io.StringIO()) as buf:
            (Path(d) / "slices").mkdir()
            (Path(d) / "slices/slice-01.txt").write_text("Repo: example/x\\n")
            readers.save(d, {"provider": "p", "model": "m", "all": ["t1"],
                             "readers": {"01": {"id": "t1", "tries": 1, "at": 900.0}}})
            readers.wait(d, 5)
            kept = readers.load(d)["readers"]["01"]
        assert [t for c, t in seen if c == ("thread", "show")] == [3.0], seen
        assert not any(c in (("thread", "archive"), ("thread", "spawn")) for c, _ in seen), seen
        assert kept == {"id": "t1", "tries": 1, "at": 900.0} and buf.getvalue().strip().startswith("running:"), (kept, buf.getvalue())

    # A slow idle output read that reaches --max (equality or overshoot) never archives or retries the failed reader.
    for elapsed in (3.0, 3.5):
        clock = [1000.0]
        seen = []
        def idle_deadline_cli(*a, check=False, timeout=None):
            seen.append(a[:2])
            if a[:2] == ("thread", "list"):
                clock[0] += 2.0
                return subprocess.CompletedProcess(a, 0, json.dumps([{"id": "t1", "status": "idle"}]), "")
            if a[:2] == ("thread", "output"):
                clock[0] += elapsed
                return subprocess.CompletedProcess(a, 0, json.dumps({"output": limit}), "")
            return subprocess.CompletedProcess(a, 0, json.dumps({"id": "t2"}), "")
        readers.cli = idle_deadline_cli
        with tempfile.TemporaryDirectory() as d, contextlib.redirect_stdout(io.StringIO()) as buf:
            (Path(d) / "slices").mkdir()
            (Path(d) / "slices/slice-01.txt").write_text("Repo: example/x\\n")
            readers.save(d, {"provider": "p", "model": "m", "all": ["t1"],
                             "readers": {"01": {"id": "t1", "tries": 1, "at": 900.0}}})
            readers.wait(d, 5)
            kept = readers.load(d)["readers"]["01"]
        assert ("thread", "archive") not in seen and ("thread", "spawn") not in seen, seen
        assert kept == {"id": "t1", "tries": 1, "at": 900.0} and buf.getvalue().strip().startswith("running:"), (kept, buf.getvalue())
finally:
    readers.time.time = orig_time`,
        join(import.meta.dirname, "../skills/workflow-scan"),
      ],
      { encoding: "utf8" },
    );
    expect(out.status, out.stderr).toBe(0);
  });

  it("wait names an idle reader's failed turn and skips a retry only for a refusal in that error, never in an answer (#5181)", () => {
    const out = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `
import contextlib, io, json, os, subprocess, sys, tempfile; sys.path.insert(0, sys.argv[1]); import readers
readers.time.sleep = lambda s: None
def run(answer, error, title=None, status="idle", show=None, first=None):
    spawned, shows = [], []
    def cli(*a, check=False, timeout=None):
        if a[:2] == ("thread", "list"): result = [{"id": t, "status": status} for t in ("t1", "t2")]
        elif a[:2] == ("thread", "output"): result = {"output": answer, "error": error}
        elif a[:2] == ("thread", "spawn"): spawned.append(a); result = {"id": "t2"}
        elif a[:2] == ("thread", "show"): shows.append(a); result = show or {}
        else: result = {}
        return subprocess.CompletedProcess(a, 0, json.dumps(result), "")
    readers.cli = cli
    with tempfile.TemporaryDirectory() as d, contextlib.redirect_stdout(io.StringIO()) as out:
        os.mkdir(d + "/slices"); open(d + "/slices/slice-01.txt", "w").write("Repo: acme/x\\n")
        readers.save(d, {"provider": "p", "model": "m", "all": ["t1"], "title": title, "readers": {"01": {"id": "t1", "tries": 2 if first else 1, "first": first}}})
        readers.wait(d, 60)
    print(json.dumps([len(spawned), out.getvalue(), len(shows)]))
run(None, '403: {"message":"Uncensored requires a paid Cloudroom plan.","type":"authentication_error"}\\ndetail')
run(None, "The model \`gpt-6.1-terra\` does not exist or you do not have access to it.")  # Codex modelNotFound
run(None, 'unexpected status 403 Forbidden: [HTML page "Just a moment..." omitted], request id: req_1')  # Codex's Cloudflare challenge (#2601)
run("There's an issue with the selected model. GitHub authentication is not available in Cloud.", None, "Cyber scan")
run("You've hit your limit · resets 3pm (UTC)", "Claude's plan limit (not Cloudroom's). Resumes at 15:00 UTC")
claude = "There's an issue with the selected model (claude-haiku-5-5). Run /model to pick a different model."
run(claude, claude)  # Claude says its model refusal as its answer and as the turn's error
run(None, None, status="error", show={"thread": {"status": "error"}, "cloud": {"error": "This model is unavailable on Cloud. Refresh the model selection."}})
run(None, "Confirm the one-time Uncensored notice in the harness picker before sending a message.")
run(claude, claude, first="Start failed")`,
        join(import.meta.dirname, "../skills/workflow-scan"),
      ],
      { encoding: "utf8" },
    );
    expect(out.status, out.stderr).toBe(0);
    const [denied, model, flaky, answered, limit, claude, errored, notice, retry] = out.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as [number, string, number]);
    expect(denied).toEqual([
      0,
      'done, no output from readers 01\nReaders 01 could not run: 403: {"message":"Uncensored requires a paid Cloudroom plan.","type":"authentication_error"}\n',
      0,
    ]);
    expect(model![0]).toBe(0);
    expect(notice![0]).toBe(0);
    expect(retry![1]).toContain("Start failed; retry failed: There's an issue with the selected model");
    expect(model![1]).toContain("could not run: The model `gpt-6.1-terra`");
    // A retry can change other errors, a 403 included; the retry's own reason is kept.
    expect(flaky).toEqual([
      1,
      'done, no output from readers 01\nReaders 01 could not run: unexpected status 403 Forbidden: [HTML page "Just a moment..." omitted], request id: req_1\n',
      0,
    ]);
    // An answer is never read as a refusal (#3982's Cyber reader), and a usage-limit answer still wins.
    expect(answered![0]).toBe(1);
    expect(limit).toEqual([
      1,
      expect.stringContaining(
        "1 of 1 readers answered only: reader reported a usage limit (resets 3pm UTC)",
      ),
      0,
    ]);
    // A refusal that skips the retry is the reader's reason, next to main's "answered only" line.
    expect(claude).toEqual([
      0,
      `done, no output from readers 01\n1 of 1 readers answered only: answer contained no scan lines\nReaders 01 could not run: ${"There's an issue with the selected model (claude-haiku-5-5). Run /model to pick a different model."}\n`,
      0,
    ]);
    // An errored reader's saved refusal needs no second lookup at "done".
    expect(errored).toEqual([
      0,
      "done, no output from readers 01\nReaders 01 could not run: This model is unavailable on Cloud. Refresh the model selection.\n",
      1,
    ]);
  });

  it("wait restarts a reader with its skill's reader.md after an app restart moved the skills folder (#3494)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-3494-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const skills = join(import.meta.dirname, "../skills");
    const out = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `
import json, os, subprocess, sys; sys.path.insert(0, sys.argv[1] + "/workflow-scan"); import readers
d = sys.argv[2]; os.mkdir(d + "/slices"); open(d + "/slices/slice-01.txt", "w").write("Repo: acme/x\\n")
json.dump({"provider": "p", "model": "m", "all": [], "prompt": d + "/old-skills/cyber-scan/reader.md", "readers": {"01": {"id": "t1", "tries": 1}}}, open(d + "/readers.json", "w"))
def cli(*a, **k):
    if a[:2] == ("thread", "spawn"): print(a[a.index("--prompt") + 1] if "--prompt" in a else open(a[a.index("--prompt-file") + 1], encoding="utf-8").read(), end="", file=sys.stderr)  # Windows: --prompt-file
    return subprocess.CompletedProcess(a, 0, json.dumps([{"id": "t1", "status": "error"}] if a[:2] == ("thread", "list") else {"id": "t2"}), "")
readers.cli = cli
readers.wait(d, 20)`,
        skills,
        dir,
      ],
      { encoding: "utf8" },
    );
    expect(out.stderr).toBe(
      (await readFile(join(skills, "cyber-scan/reader.md"), "utf8")) +
        "Repo: acme/x\n",
    );
  });

  it("spawn and wait name a reader prompt gone from both places instead of crashing (#3494)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-3494-gone-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const gone = join(dir, "old-skills/no-such-skill/reader.md");
    const out = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `
import json, os, subprocess, sys; sys.path.insert(0, sys.argv[1]); import readers
d, gone = sys.argv[2], sys.argv[3]; os.mkdir(d + "/slices"); open(d + "/slices/slice-01.txt", "w").write("Repo: acme/x\\n")
readers.cli = lambda *a, **k: subprocess.CompletedProcess(a, 0, json.dumps([{"id": "t1", "status": "error"}] if a[:2] == ("thread", "list") else {}), "")
os.environ["SCAN_READER_PROMPT"] = gone
try: readers.spawn(d, "p", "m")
except SystemExit as e: print(e)
json.dump({"provider": "p", "model": "m", "all": [], "title": "Cyber scan", "prompt": gone, "readers": {"01": {"id": "t1", "tries": 1}}}, open(d + "/readers.json", "w"))
readers.wait(d, 20)`,
        join(import.meta.dirname, "../skills/workflow-scan"),
        dir,
        gone,
      ],
      { encoding: "utf8" },
    );
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain(
      `Reader 01 could not start: No such file or directory: ${gone}`,
    );
    expect(out.stdout).toContain(
      `Readers 01 could not run: No such file or directory: ${gone}`,
    );
    expect(await readFile(join(dir, "lines.txt"), "utf8")).toContain(
      `not checked: No such file or directory: ${gone}`,
    );
  });

  it("spawn starts no Uncensored reader on an account that can't use it (#5181)", () => {
    const out = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `
import json, os, subprocess, sys, tempfile; sys.path.insert(0, sys.argv[1]); import readers
for status in ("not-eligible", "not-accepted", "ready", "fails", "unknown"):
    spawned = []
    def cli(*a, check=False, timeout=None):
        if a[:3] == ("cloud", "uncensored", "status"):
            if status == "fails": raise subprocess.CalledProcessError(1, a, "", "Error: Cloud unavailable")
            message = {"not-eligible": "Uncensored needs a paid plan.", "not-accepted": "Confirm the notice."}.get(status)
            return subprocess.CompletedProcess(a, 0, json.dumps({"state": status, "message": message}), "")
        if a[:2] == ("thread", "spawn"): spawned.append(a)
        return subprocess.CompletedProcess(a, 0, json.dumps({"id": "t1", "status": "pending"}), "")
    readers.cli = cli
    with tempfile.TemporaryDirectory() as d:
        os.mkdir(d + "/slices"); open(d + "/slices/slice-01.txt", "w").write("### c-0123abcd x\\n")
        try: readers.spawn(d, "uncensored", "uncensored/deepseek-v4-1-flash-1214-uncensored")
        except SystemExit as e: print(status, "exit:", str(e).splitlines()[0])
    print(status, "spawned:", len(spawned))`,
        join(import.meta.dirname, "../skills/workflow-scan"),
      ],
      { encoding: "utf8" },
    );
    expect(out.status, out.stderr).toBe(0);
    // Only confirmed access should spend Cloud threads.
    expect(
      out.stdout
        .split("\n")
        .filter((line) => !line.includes("reader threads created")),
    ).toEqual([
      "not-eligible exit: Uncensored needs a paid plan.",
      "not-eligible spawned: 0",
      "not-accepted exit: Confirm the notice.",
      "not-accepted spawned: 0",
      "ready spawned: 1",
      "fails exit: Could not verify Uncensored access. Retry room-cli cloud uncensored status.",
      "fails spawned: 0",
      "unknown exit: Could not verify Uncensored access. Retry room-cli cloud uncensored status.",
      "unknown spawned: 0",
      "",
    ]);
  });

  it("spawn and wait's retry start every reader with --secrets none, and without it only on own Core's refusal (#5340)", () => {
    const out = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `
import json, os, subprocess, sys, tempfile; sys.path.insert(0, sys.argv[1]); import readers
# The app's answer to --secrets at spawn, then at wait: only own Core's code may start a reader without it.
codes = {"own core": "cloudroom_own_core", "vm": "cloudroom_unsupported", "unknown": None}
for name, at_spawn, at_wait in [("cloud", "cloud", "cloud"), ("own core", "own core", "own core"), ("vm", "vm", None), ("unknown", "unknown", None), ("switched", "own core", "cloud")]:
    now, tried = [at_spawn], []
    def cli(*a, check=False, timeout=None):
        if a[:2] == ("thread", "spawn"):
            tried.append("none" if "--secrets" in a else "all")
            if "--secrets" in a and now[0] != "cloud":
                code = codes[now[0]]
                raise subprocess.CalledProcessError(1, a, json.dumps({"ok": False, "code": code}) if code else "", "Error: refused")
        return subprocess.CompletedProcess(a, 0, json.dumps([{"id": "t1", "status": "error"}] if a[:2] == ("thread", "list") else {"id": "t1", "status": "pending"}), "")
    readers.cli = cli
    with tempfile.TemporaryDirectory() as d:
        os.mkdir(d + "/slices"); open(d + "/slices/slice-01.txt", "w").write("### c-0123abcd x\\n")
        try:
            readers.spawn(d, "p", "m")
        except SystemExit as e:
            print(name, "spawn", tried, str(e).splitlines()[0])
            continue
        print(name, "spawn", tried)
        now[0], tried[:] = at_wait, []
        readers.wait(d, 1)
        print(name, "wait", tried)`,
        join(import.meta.dirname, "../skills/workflow-scan"),
      ],
      { encoding: "utf8" },
    );
    expect(out.status, out.stderr).toBe(0);
    expect(
      out.stdout.split("\n").filter((line) => / (spawn|wait) \[/.test(line)),
    ).toEqual([
      "cloud spawn ['none']",
      "cloud wait ['none']",
      "own core spawn ['none', 'all']",
      "own core wait ['none', 'all']",
      "vm spawn ['none'] Reader 01 could not start: refused",
      "unknown spawn ['none'] Reader 01 could not start: refused",
      "switched spawn ['none', 'all']",
      "switched wait ['none']",
    ]);
  });
});

describe("workflow scan cleanup (#3076)", () => {
  it("deletes only a folder the scan made, never an unrelated folder or a symlink", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-3076-"));
    const nested = join(dir, "scan", "slices", "nested");
    onTestFinished(async () => {
      await chmod(nested, 0o700).catch(() => {});
      await chmod(dir, 0o700).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    });
    const scan = join(dir, "scan");
    const run = (...args: string[]) =>
      spawnSync("python3", [join(import.meta.dirname, "../skills/workflow-scan/extract.py"), ...args], {
        env: { ...process.env, HOME: dir },
      }).status;
    expect(run("index", scan, "--days", "1")).toBe(0);
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, "slice.txt"), "chat text");
    await writeFile(join(scan, "readers.json.tmp"), "{}");
    await symlink(scan, join(dir, "alias"));
    await symlink(nested, join(dir, "up"));
    const alias = join(dir, "alias");
    for (const target of [dir, alias]) expect(run("index", target, "--days", "1")).toBe(1);
    for (const target of ["", dir, nested, alias, alias + "/", alias + "/.", join(dir, "up") + "/../scan"]) {
      expect(run("cleanup", target)).toBe(1);
    }
    expect((await readdir(dir)).sort()).toEqual(["alias", "scan", "up"]);
    await chmod(nested, 0o500); // a failed delete keeps the marker, so cleanup can run again
    expect(run("cleanup", scan)).toBe(1);
    expect(await readdir(scan)).toContain(".cloudroom-scan");
    await chmod(nested, 0o700);
    await chmod(dir, 0o500); // a failed rmdir puts the marker back
    expect(run("cleanup", scan)).toBe(1);
    expect(await readdir(scan)).toEqual([".cloudroom-scan"]);
    await chmod(dir, 0o700);
    expect(run("cleanup", scan + "/")).toBe(0);
    expect((await readdir(dir)).sort()).toEqual(["alias", "up"]);
  });

  it("counts and indexes Cloudroom Agent and standalone Pi chats once (#5890)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "room-5890-"));
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    });
    vi.stubEnv("HOME", dir);
    vi.stubEnv("USERPROFILE", dir);
    vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
    const bridge = ".gui-cloudroom/pi-bridge-sessions";
    const standalone = ".pi/agent/sessions/project";
    for (const [folder, id] of [
      [bridge, "current"],
      [".bb/pi-bridge-sessions", "legacy"],
      [standalone, "standalone"],
      [bridge, "copied"],
      [standalone, "copied"],
    ]) {
      await mkdir(join(dir, folder), { recursive: true });
      await writeFile(join(dir, folder, `${id}.jsonl`), [
        JSON.stringify({ type: "session", id, timestamp: Date.now() }),
        JSON.stringify({ type: "message", message: { role: "user", content: `Review release notes for ${id}` } }),
      ].join("\n"));
    }
    vi.resetModules();
    const { agentSessions } = await import("./agent-sessions.js");
    expect((await agentSessions()).agents.find((a) => a.id === "pi")?.sessions).toBe(4);

    await writeFile(join(dir, bridge, "private.jsonl"), [
      JSON.stringify({ type: "session", id: "private", timestamp: Date.now() }),
      JSON.stringify({ type: "model_change", provider: "uncensored" }),
      JSON.stringify({ type: "message", message: { role: "user", content: "Keep this out of the scan" } }),
    ].join("\n"));
    const scan = join(dir, "scan");
    const extract = join(import.meta.dirname, "../skills/workflow-scan/extract.py");
    const result = spawnSync("python3", [extract, "index", scan], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const index = await readFile(join(scan, "index.jsonl"), "utf8");
    expect(index.trim().split("\n").map((line) => JSON.parse(line).sid).sort())
      .toEqual(["copied", "current", "legacy", "standalone"]);
  });

  it("indexes JSONL chats when Windows blocks SQLite and reports only databases present (#5066)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "room-5066-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const sessions = join(dir, ".pi/agent/sessions");
    await mkdir(sessions, { recursive: true });
    await writeFile(join(sessions, "chat.jsonl"), JSON.stringify({
      type: "message", message: { role: "user", content: "Review the latest release notes" },
    }));
    await writeFile(join(dir, "_sqlite3.py"), 'raise ImportError("DLL load failed")');
    await writeFile(join(dir, "state.db"), "");
    const extract = join(import.meta.dirname, "../skills/workflow-scan/extract.py");
    const result = spawnSync("python3", ["-B", extract, "index", join(dir, "scan")], {
      encoding: "utf8",
      env: { ...process.env, HOME: dir, USERPROFILE: dir, HERMES_HOME: dir, PYTHONPATH: dir },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).by_agent).toEqual({ pi: 1, "hermes error: ImportError": 1 });
  });

  it("reads OpenCode 2's session_v2 tables and each session OpenCode 1 left behind once (#4323)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-4323-"));
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    });
    await mkdir(join(dir, ".local/share/opencode"), { recursive: true });
    const db = new Database(join(dir, ".local/share/opencode/opencode.db"));
    const now = Date.now();
    // OpenCode 2 copied ses_a in under its own ID with the reply inline; ses_c is not copied yet.
    db.exec(`CREATE TABLE session (id, parent_id, directory, title, time_created);
      CREATE TABLE message (id, session_id, time_created, data); CREATE TABLE part (message_id, time_created, data);
      CREATE TABLE session_v2 (id, parent_id, directory, title, time_created);
      CREATE TABLE session_message (id, session_id, type, seq, data); CREATE TABLE session_part (message_id, ordinal, data);
      INSERT INTO session VALUES ('ses_a', NULL, '/x', NULL, ${now}), ('ses_c', NULL, '/x', NULL, ${now});
      INSERT INTO message VALUES ('m1', 'ses_a', 0, '{"role":"user"}'), ('m2', 'ses_c', 0, '{"role":"user"}');
      INSERT INTO part VALUES ('m1', 0, '{"type":"text","text":"stale copy"}'), ('m2', 0, '{"type":"text","text":"bump node"}');
      INSERT INTO session_v2 VALUES ('ses_a', NULL, '/x', NULL, ${now}), ('ses_b', NULL, '/x', NULL, ${now});
      INSERT INTO session_message VALUES ('n1', 'ses_a', 'user', 0, '{"text":"rename the flag"}'),
        ('n2', 'ses_a', 'assistant', 1, '{"content":[{"type":"text","text":"renamed"}]}'),
        ('n3', 'ses_b', 'user', 0, '{"text":"fix billing"}'), ('n4', 'ses_b', 'synthetic', 1, '{"text":"not the user"}'),
        ('n5', 'ses_b', 'assistant', 2, '{}');
      INSERT INTO session_part VALUES ('n5', 0, '{"type":"reasoning","text":"hmm"}'), ('n5', 1, '{"type":"text","text":"fixed"}');`);
    db.close();
    const scan = join(dir, "scan");
    const extract = join(
      import.meta.dirname,
      "../skills/workflow-scan/extract.py",
    );
    expect(
      spawnSync("python3", [extract, "index", scan], {
        env: { ...process.env, HOME: dir },
      }).status,
    ).toBe(0);
    const chats = (await readFile(join(scan, "index.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(
      chats
        .filter((c) => c.agent === "opencode")
        .map((c) => [c.sid, c.user, c.reply])
        .sort(),
    ).toEqual([
      ["ses_a", ["rename the flag"], "renamed"],
      ["ses_b", ["fix billing"], "fixed"],
      ["ses_c", ["bump node"], ""],
    ]);
    vi.stubEnv("HOME", dir);
    vi.resetModules();
    const { agentSessions } = await import("./agent-sessions.js");
    expect(
      (await agentSessions(now)).agents.find((a) => a.id === "acp-opencode")
        ?.sessions,
    ).toBe(3);
  });
});

describe("buildFixLoopPrompt", () => {
  it("builds a concise fix prompt for paused Local and Cloud loops", () => {
    expect(
      buildFixLoopPrompt({
        name: 'Team "calls"\nchart',
        id: "auto_123",
        cloud: false,
        reason: "TypeError: 'NoneType' object\n  is not subscriptable (exit 1)",
      }),
    ).toBe(
      [
        'Fix my paused Local loop "Team calls chart" (auto_123).',
        "Error: TypeError: 'NoneType' object is not subscriptable (exit 1)",
        "",
        "Inspect the loop and its latest failed run with `room-cli loop`.",
        "If the fix is obvious, apply it.",
        "Verify it works.",
        "Resume the loop.",
        "If it needs a secret or a decision, stop and tell me.",
      ].join("\n"),
    );
    expect(
      buildFixLoopPrompt({
        name: "Daily digest",
        id: "11111111-1111-4111-8111-111111111111",
        cloud: true,
        reason: "curl: (22) 401 (exit 22)",
      }),
    ).toContain('Fix my paused Cloud loop "Daily digest" (11111111-1111-4111-8111-111111111111).');
  });
});

it("keeps reading startup items after a non-dictionary plist (#5100)", () => {
  const script = [
    "import collect, io, json, plistlib",
    "files = {'a.plist': plistlib.dumps([]), 'b.plist': plistlib.dumps({'ProgramArguments': ['Demo']}, fmt=plistlib.FMT_BINARY)}",
    "collect.glob.glob = lambda pattern: list(files) if 'LaunchDaemons' in pattern else []",
    "collect.open = lambda path, mode: io.BytesIO(files[path])",
    "print(json.dumps(collect.startup_items()))",
  ].join("\n");
  const out = spawnSync("python3", ["-B", "-c", script], {
    cwd: join(import.meta.dirname, "../skills/cyber-scan"),
    encoding: "utf8",
  });
  expect(out.status, out.stderr).toBe(0);
  expect(JSON.parse(out.stdout)).toEqual(["a.plist -> unreadable", "b.plist -> Demo"]);
});

describe("cyber scan repo discovery (#2762)", () => {
  it("reports unchecked GitHub repos when gh is missing but accepts an empty list (#5178)", () => {
    const script = [
      "import json, types, collect",
      "collect.local_repos = lambda: ([], [], None)",
      "collect.subprocess.run = lambda *a, **k: types.SimpleNamespace(returncode=0, stdout='[]')",
      "def warnings(gh):",
      "  collect.shutil.which = lambda name: gh",
      "  return collect.active_repos(30, 60, 10)[2]",
      "print(json.dumps([warnings(None), warnings('gh')]))",
    ].join("\n");
    const out = spawnSync("python3", ["-B", "-c", script], {
      cwd: join(import.meta.dirname, "../skills/cyber-scan"),
      encoding: "utf8",
    });
    expect(out.status, out.stderr).toBe(0);
    const [missing, empty] = JSON.parse(out.stdout);
    expect(missing).toEqual([expect.stringMatching(/gh.*repos only on GitHub were not checked/)]);
    expect(empty).toEqual([]);
  });

  it("checks repos inside a project folder locally without changing the readers' repos, and the newest checked-out copy of a remote", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "bb-2762-")));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const now = Math.floor(Date.now() / 1000);
    const env = {
      ...process.env,
      HOME: join(dir, "home"),
      ROOM_ENVIRONMENT_ID: "env_1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    };
    // acme/one's newer checkout sorts last, acme/two's sorts first; a3's fresh side branch must not beat b3's newer HEAD.
    // Readers rank acme/two on b2, as before (#2762); its newer a2 only gets the local checks.
    // project/one-copy is newest, but acme/one keeps its code-folder copy; acme/listed is also on GitHub's list.
    const rows: [string, string, number, number?][] = [
      ["project/nested", "nested", 1],
      ["project/nested-2", "nested", 2], // a second copy: named once below
      ["project/listed", "listed", 1],
      ["project/one-copy", "one", 0],
      ["home/code/a1", "one", 4],
      ["home/code/b1", "one", 1],
      ["home/code/a2", "two", 1],
      ["home/code/b2", "two", 4],
      ["home/code/a3", "three", 3, 0],
      ["home/code/b3", "three", 1],
    ];
    for (const [path, name, daysAgo, sideDaysAgo] of rows) {
      const cwd = join(dir, path);
      await mkdir(cwd, { recursive: true });
      const steps: [number, ...string[]][] = [
        [daysAgo, "init", "-q"],
        [
          daysAgo,
          "remote",
          "add",
          "origin",
          `https://github.com/acme/${name}.git`,
        ],
        [daysAgo, "commit", "-q", "--allow-empty", "-m", "x"],
      ];
      if (sideDaysAgo !== undefined)
        steps.push(
          [sideDaysAgo, "checkout", "-q", "-b", "side"],
          [sideDaysAgo, "commit", "-q", "--allow-empty", "-m", "side"],
          [sideDaysAgo, "checkout", "-q", "-"],
        );
      for (const [days, ...args] of steps) {
        const date = `@${now - days * 86400} +0000`; // pinned commit times
        spawnSync("git", args, {
          cwd,
          env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
        });
      }
    }
    // Two checkouts of acme/one (#2882): the shared lockfile entry and .env list once, under the reader's copy b1;
    // "pinned" differs by version, so each checkout lists its own version and fix.
    for (const [path, names] of [
      ["home/code/a1", ["shared@1.0.0", "left-pad@1.0.0", "pinned@2.0.0"]],
      ["home/code/b1", ["shared@1.0.0", "pinned@1.0.0"]],
    ] as const) {
      const packages = names.map((n) => [
        `node_modules/${n.split("@")[0]}`,
        { version: n.split("@")[1] },
      ]);
      await writeFile(
        join(dir, path, "package-lock.json"),
        JSON.stringify({ packages: Object.fromEntries(packages) }),
      );
      await writeFile(join(dir, path, ".env"), "");
      spawnSync("git", ["add", "."], { cwd: join(dir, path), env });
    }
    const script = [
      "import contextlib, io, json, os, sys, time, types; sys.path.insert(0, sys.argv[1]); import collect",
      "run, gh = collect.subprocess.run, json.dumps([{'full_name': 'acme/listed', 'pushed_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() - 2 * 86400))}])",
      "collect.shutil.which, collect.subprocess.run = lambda c: c, lambda a, **k: types.SimpleNamespace(returncode=0, stdout=gh, stderr='') if a[0] == 'gh' else run(a, **k)",
      "collect.cli = lambda *a, **k: types.SimpleNamespace(returncode=0, stderr='', stdout=json.dumps({'hostId': 'h1'} if a[0] == 'environment' else [{'sources': [{'type': 'local_path', 'hostId': 'h1', 'path': sys.argv[2]}]}]))",
      "scan = lambda limit: (lambda repos, skipped, errors, private: [[[r['name'], r['path'], r['github']] for r in repos], skipped, errors])(*collect.active_repos(30, limit, 10))",
      "full, capped = scan(60), scan(3)  # capped: no local room left for project folders' repos",
      "queried = []; collect.mac, collect.threats = lambda: {}, lambda: {'kev': [], 'github_critical': []}",
      "collect.osv = lambda p: (queried.extend(x[1] + '@' + x[2] for x in p), ({x: ['GHSA-' + x[1]] for x in p}, 0))[1]",
      "collect.vuln_details = lambda i: {'id': i, 'cve': None, 'score': 9.8, 'severity': 'CRITICAL', 'summary': '', 'ranges': {i[5:]: [('0', '1.1.0'), ('2.0.0', '2.1.0')]}}",
      "with contextlib.redirect_stdout(io.StringIO()): collect.main(sys.argv[3], max_readers=3)",
      "readers = [open(f).readline().split()[1] for f in sorted(collect.glob.glob(sys.argv[3] + '/slices/slice-*.txt'))]",
      "found = [[r['path'], [f\"{v['package']} {v['version']} -> {v['fixed']}\" for v in r['vulns']], r['secrets']] for r in json.load(open(sys.argv[3] + '/findings.json'))['repos'] if r['vulns'] or r['secrets']]",
      "os.environ.pop('ROOM_ENVIRONMENT_ID')",
      "print(json.dumps([full, capped, scan(60), readers, queried, found]))",
    ].join("\n");
    const out = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        script,
        join(import.meta.dirname, "../skills/cyber-scan"),
        join(dir, "project"),
        join(dir, "out"),
      ],
      { encoding: "utf8", env },
    );
    expect(out.status, out.stderr).toBe(0);
    const [full, capped, noHost, readers, queried, found] = JSON.parse(
      out.stdout,
    );
    const readerRepos = [
      ["acme/one", join(dir, "home/code/b1"), "acme/one"],
      ["acme/three", join(dir, "home/code/b3"), "acme/three"],
      ["acme/two", join(dir, "home/code/b2"), "acme/two"],
      ["acme/listed", null, "acme/listed"], // keeps its GitHub entry and reader
    ];
    const newer = ["acme/two", join(dir, "home/code/a2"), null];
    // Every other active checkout gets the local checks after them, newest first (#2882).
    const others = [
      ["acme/three", join(dir, "home/code/a3"), null],
      ["acme/one", join(dir, "project/one-copy"), null],
      ["acme/nested", join(dir, "project/nested-2"), null],
      ["acme/one", join(dir, "home/code/a1"), null],
    ];
    expect(full).toEqual([
      [
        ...readerRepos,
        newer, // local checks only
        ["acme/listed", join(dir, "project/listed"), null],
        ["acme/nested", join(dir, "project/nested"), null],
        ...others,
      ],
      0,
      [
        "1 repos found only inside Cloudroom project folders were checked on this computer, with no cloud code review: acme/nested",
      ],
    ]);
    expect(capped).toEqual([
      readerRepos,
      7,
      [
        "7 local checkouts past the 3-repo limit were not checked: acme/two (~/code/a2), " +
          `acme/listed (${join(dir, "project/listed")}), acme/nested (${join(dir, "project/nested")}), acme/three (~/code/a3), ` +
          `acme/one (${join(dir, "project/one-copy")}), acme/nested (${join(dir, "project/nested-2")}), acme/one (~/code/a1)`,
      ],
    ]);
    expect(noHost).toEqual([
      [...readerRepos, newer, others[0], others[3]],
      0,
      [
        expect.stringContaining(
          "so repos inside project folders were not checked",
        ),
      ],
    ]);
    expect(readers).toEqual(["acme/one", "acme/three", "acme/listed"]); // as before: a2's newer date doesn't rank acme/two
    expect(queried).toEqual([
      "left-pad@1.0.0",
      "pinned@1.0.0",
      "pinned@2.0.0",
      "shared@1.0.0",
    ]); // one lookup per package version
    expect(found).toEqual([
      [
        join(dir, "home/code/b1"),
        ["npm:pinned 1.0.0 -> 1.1.0", "npm:shared 1.0.0 -> 1.1.0"],
        [".env tracked .env file"],
      ],
      [
        join(dir, "home/code/a1"),
        ["npm:left-pad 1.0.0 -> 1.1.0", "npm:pinned 2.0.0 -> 2.1.0"],
        [],
      ],
    ]);
  });
});

describe("cyber scan packages (#2948)", () => {
  it("sends OSV only registry packages: never git, file or URL sources, other crate registries, or private Go modules", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "bb-2948-")));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const repo = join(dir, "home/code/app");
    const env = {
      ...process.env,
      HOME: join(dir, "home"),
      GOPRIVATE: "github.com/acme/env-*",
      GONOSUMDB: "*.acme.example",
      GONOPROXY: "",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    };
    const blocks = (rows: string[][]) =>
      rows
        .map(
          ([n, s]) => `[[package]]\nname = "${n}"\nversion = "1.0.0"\n${s}\n`,
        )
        .join("\n");
    const files: Record<string, string> = {
      "Cargo.lock": blocks([
        [
          "serde",
          'source = "registry+https://github.com/rust-lang/crates.io-index"',
        ],
        [
          "acme-crate-git",
          'source = "git+https://github.com/acme/acme-crate-git#0123"',
        ],
        [
          "acme-crate-registry",
          'source = "sparse+https://crates.acme.example/"',
        ],
        ["app", ""], // a path crate: the user's own code
      ]),
      // Public modules on any host go out. GONOSUMDB, GOPRIVATE, `go env`'s GOPRIVATE and private GitHub repos stay.
      "go.sum": [
        "github.com/gin-gonic/gin",
        "gitlab.com/uniget-org/cli",
        "github.com/acme/goenv-public",
        "git.acme.example/svc",
        "github.com/acme/env-tool",
        "github.com/acme/goenv-tool",
        "github.com/acme/gh-private/v2",
      ]
        .map((m) => `${m} v1.0.0 h1:x=\n${m} v1.0.0/go.mod h1:x=`)
        .join("\n"),
      "package-lock.json": JSON.stringify({
        packages: {
          "node_modules/lodash": {
            version: "1.0.0",
            resolved: "https://registry.npmjs.org/lodash/-/lodash-1.0.0.tgz",
          },
          "node_modules/acme-npm-git": {
            version: "1.0.0",
            resolved: "git+ssh://git@github.com/acme/acme-npm-git.git#0123",
          },
          "node_modules/acme-npm-tgz": {
            version: "1.0.0",
            resolved: "file:../acme-npm-tgz-1.0.0.tgz",
          },
          "packages/acme-workspace": {
            name: "acme-workspace",
            version: "1.0.0",
          },
        },
      }),
      "web/yarn.lock": [
        "minimist@^1.0.0",
        '"acme-yarn-git@git+https://github.com/acme/acme-yarn-git.git"',
        "acme-yarn-github@acme/acme-yarn-github",
        '"acme-yarn-file@file:../acme-yarn-file"',
      ]
        .map((h) => `${h}:\n  version "1.0.0"\n`)
        .join("\n"),
      "py/uv.lock": blocks([
        ["requests", 'source = { registry = "https://pypi.org/simple" }'],
        [
          "acme-uv-git",
          'source = { git = "https://github.com/acme/acme-uv-git#0123" }',
        ],
        [
          "acme-uv-url",
          'source = { url = "https://files.acme.example/acme_uv_url-1.0.0.whl" }',
        ],
      ]),
      "py2/poetry.lock": blocks([
        ["six", ""],
        [
          "acme-poetry-git",
          '\n[package.source]\ntype = "git"\nurl = "https://github.com/acme/x"',
        ],
      ]),
      "Gemfile.lock":
        "GIT\n  remote: https://github.com/acme/acme-gem.git\n  specs:\n    acme-gem (1.0.0)\n\n" +
        "PATH\n  remote: .\n  specs:\n    acme-path (1.0.0)\n\nGEM\n  remote: https://rubygems.org/\n  specs:\n    rack (1.0.0)\n",
      "composer.lock": JSON.stringify({
        packages: [
          {
            name: "monolog/monolog",
            version: "1.0.0",
            "notification-url": "https://packagist.org/downloads/",
          },
          { name: "acme/vcs", version: "1.0.0" },
          { name: "acme/path", version: "1.0.0", dist: { type: "path" } },
        ],
      }),
    };
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(repo, path, ".."), { recursive: true });
      await writeFile(join(repo, path), text);
    }
    for (const args of [
      ["init", "-q"],
      ["add", "."],
      ["commit", "-qm", "x"],
    ])
      spawnSync("git", args, { cwd: repo, env });
    const script = [
      "import contextlib, io, json, sys, types; sys.path.insert(0, sys.argv[1]); import collect",
      "run, goenv = collect.subprocess.run, []",
      "gh = json.dumps([{'full_name': 'Acme/GH-Private', 'pushed_at': '2020-01-01T00:00:00Z', 'private': True}])",
      "fake = {'gh': lambda k: gh, 'go': lambda k: goenv.append([k['cwd'], k['env']['GOTOOLCHAIN']]) or 'github.com/acme/goenv-[^p]*\\n\\n'}", // go env: a Go [^p] glob on stdout, a "*" warning on stderr
      "collect.shutil.which, collect.subprocess.run = lambda c: c, lambda a, **k: types.SimpleNamespace(returncode=0, stdout=fake[a[0]](k), stderr='*') if a[0] in fake else run(a, **k)",
      "collect.cli = lambda *a, **k: types.SimpleNamespace(returncode=0, stderr='', stdout='[]')",
      "queried = []; collect.mac, collect.threats = lambda: {}, lambda: {'kev': [], 'github_critical': []}",
      "collect.osv = lambda p: (queried.extend(x[1] for x in p), ({}, 0))[1]",
      "with contextlib.redirect_stdout(io.StringIO()): collect.main(sys.argv[2])",
      "print(json.dumps([sorted(queried), goenv, [l.strip() for l in open(sys.argv[2] + '/summary.md') if 'never sent out' in l]]))",
    ].join("\n");
    const out = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        script,
        join(import.meta.dirname, "../skills/cyber-scan"),
        join(dir, "out"),
      ],
      { encoding: "utf8", env },
    );
    expect(out.status, out.stderr).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual([
      [
        "github.com/acme/goenv-public",
        "github.com/gin-gonic/gin",
        "gitlab.com/uniget-org/cli",
        "lodash",
        "minimist",
        "monolog/monolog",
        "rack",
        "requests",
        "serde",
        "six",
      ],
      [["/", "local"]], // `go env` can't start a toolchain download for a go.mod where the scan runs
      ["- 16 packages from private, git, file or URL sources (never sent out)"],
    ]);
  });
});

describe("cyber scan certificate errors (#2993)", () => {
  it("says once that this Python could not verify HTTPS and for which feeds, not after a retry recovers or without SSL", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-2993-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const script = [
      "import contextlib, io, json, ssl, sys, types, urllib.error; sys.path.insert(0, sys.argv[1]); import collect",
      "def fail(*a, **k): raise urllib.error.URLError(ssl.SSLCertVerificationError(1, 'certificate verify failed'))",
      "collect.urllib.request.urlopen, collect.time.sleep, collect.mac, collect.shutil.which = fail, print, dict, lambda c: None",
      "collect.cli = lambda *a, **k: types.SimpleNamespace(returncode=0, stderr='', stdout='[]')",
      "sys.executable = '/opt/py\\udcff/python3'  # not valid UTF-8: the report is still written",
      "with contextlib.redirect_stdout(io.StringIO()): collect.main(sys.argv[2])",
      "lines = [l.strip() for l in open(sys.argv[2] + '/summary.md', encoding='utf-8') if 'HTTPS' in l]",
      "calls = []; collect.CERT_FAILED.clear()",
      "collect.urllib.request.urlopen = lambda *a, **k: calls.append(1) or (fail() if len(calls) == 1 else io.BytesIO(b'{}'))",
      "with contextlib.redirect_stdout(io.StringIO()): collect.osv([('npm', 'lodash', '1.0.0')])",
      "after_retry = sorted(collect.CERT_FAILED)",
      "sys.modules['ssl'] = None; del sys.modules['collect']; import collect",
      "print(json.dumps([lines, len(calls), after_retry, collect.CertError]))",
    ].join("\n");
    const args = ["-B", "-c", script, join(import.meta.dirname, "../skills/cyber-scan"), join(dir, "out")];
    const out = spawnSync("python3", args, { encoding: "utf8", env: { ...process.env, HOME: dir } });
    expect(out.status, out.stderr).toBe(0);
    const [lines, ...rest] = JSON.parse(out.stdout);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^- this Python \(\/opt\/py\?\/python3\) could not verify HTTPS certificates for api\.github\.com, raw\.githubusercontent\.com, so those lookups failed\. .+ HTTPS$/);
    expect(rest).toEqual([2, [], []]); // the retry recovered: nothing noted; no ssl module: never matches
  });
});

describe("cyber scan headline (#3144)", () => {
  it("never shows a clean headline when no computer, local checkout or reader check completed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-3144-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const script = [
      "import contextlib, io, json, re, sys, types; sys.path[:0] = [sys.argv[1], sys.argv[1] + '/../workflow-scan']; import collect, report, readers",
      "collect.sys.platform, collect.mac, collect.shutil.which = 'win32', dict, lambda c: None",
      "collect.threats = lambda: {'kev': [], 'github_critical': []}",
      "collect.cli = lambda *a, **k: types.SimpleNamespace(returncode=0, stderr='', stdout='[]')",
      "collect.active_repos = lambda *a: ([{'name': 'gone', 'github': None, 'path': sys.argv[2] + '/gone', 'last': 0}], 0, [], set())  # git can't read it",
      "with contextlib.redirect_stdout(io.StringIO()): collect.main(sys.argv[2])",
      "d = sys.argv[2]; json.dump({'scope': 'Nothing checked', 'findings': []}, open(d + '/report.json', 'w'))",
      "readers.cli, readers.time.sleep = lambda *a, **k: None, print",
      "def scan(output=None):  # a GitHub-only repo's reader on its last try, through readers.wait()",
      "  readers.read = lambda errors, *a: [{'id': 't1', 'status': 'idle'}] if a[1] == 'list' else {'output': output}",
      "  if output is not None: open(d + '/slices/slice-01.txt', 'w').write('Repo: acme/x\\nLocal copy: no\\n'); json.dump({'readers': {'01': {'id': 't1', 'tries': 2}}, 'all': ['t1'], 'title': 'Cyber scan'}, open(d + '/readers.json', 'w'))",
      "  with contextlib.redirect_stdout(io.StringIO()): output is None or readers.wait(d)",
      "  with contextlib.redirect_stdout(io.StringIO()) as o: report.main(d)",
      "  return head(open(o.getvalue().split()[1]).read())",
      "head = lambda h: re.search(r'class=\"count\">(.*?)</span>', h).group(1)",
      "print(json.dumps([scan(), scan(''), scan('fatal: clone failed | x'), scan('HIGH | app.py:3 | a finding | auth')] + [head(report.render({'checked': c})) for c in ({'computer': True, 'repos': 0}, None)] + [collect.os.remove(d + '/findings.json'), scan(), 'SSLKEYLOGFILE' in collect.os.environ][1:]))",
    ].join("\n");
    const args = ["-B", "-c", script, join(import.meta.dirname, "../skills/cyber-scan"), join(dir, "out")];
    const env = {
      ...process.env,
      HOME: dir,
      ROOM_THREAD_STORAGE: "",
      BB_THREAD_STORAGE: "",
      ROOM_THREAD_ID: "",
      SSLKEYLOGFILE: join(dir, "keys.log"),
    };
    const out = spawnSync("python3", args, { encoding: "utf8", env });
    expect(out.status, out.stderr).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual([
      "Incomplete: nothing checked", // its only local checkout: git couldn't list its files
      "Incomplete: nothing checked", // its only reader failed
      "Incomplete: nothing checked", // a clone error is never a read
      "No serious problems found in what was checked", // its reader read the GitHub-only repo
      "No serious problems found",
      "No serious problems found", // no checked counts: as before
      "Incomplete: nothing checked", // no findings.json: the collector crashed (#3429)
      false, // SSLKEYLOGFILE makes the app's Windows Python exit inside OpenSSL (#3429)
    ]);
  });

  it("never shows a clean headline when the collector fails after saving findings.json (#3429)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-3429-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const script = [
      "import contextlib, io, json, os, re, sys, types; sys.path.insert(0, sys.argv[1]); import collect, report",
      "collect.mac, collect.shutil.which, collect.repo_packages = dict, lambda c: None, lambda p: []",
      "collect.threats = lambda: {'kev': [], 'github_critical': []}",
      "collect.active_repos = lambda *a: ([{'name': 'app', 'github': None, 'path': sys.argv[2], 'last': 0}], 0, [], set())",
      "def crash(data): raise SystemExit(1)",
      "def scan(name, progress, findings=[]):",
      "  d = os.path.join(sys.argv[2], name); collect.progress = progress",
      "  with contextlib.redirect_stdout(io.StringIO()), contextlib.suppress(SystemExit): collect.main(d)",
      "  json.dump({'findings': findings}, open(d + '/report.json', 'w'))",
      "  with contextlib.redirect_stdout(io.StringIO()) as o: report.main(d)",
      "  return [os.path.isfile(d + '/findings.json'), re.sub('<.*?>', '', re.search(r'class=\"count\">(.*?)</span><span class=\"muted', open(o.getvalue().split()[1]).read()).group(1))]",
      "collect.sys.platform = 'win32'",
      "print(json.dumps([scan('ok', lambda data: None), scan('crashed', crash), scan('found', crash, [{'severity': 'CRITICAL'}])]))",
    ].join("\n");
    const args = ["-B", "-c", script, join(import.meta.dirname, "../skills/cyber-scan"), dir];
    const env = { ...process.env, HOME: dir, ROOM_THREAD_STORAGE: "", BB_THREAD_STORAGE: "", ROOM_THREAD_ID: "" };
    const out = spawnSync("python3", args, { encoding: "utf8", env });
    expect(out.status, out.stderr).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual([
      [true, "No serious problems found in what was checked"],
      [true, "Incomplete: nothing checked"],
      [true, "1 critical"], // what was found still shows
    ]);
  });

  it("marks the scan done once the report is posted, and a failed save never fails it (#4220)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-4220-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const script = [
      "import json, subprocess, sys; sys.path.insert(0, sys.argv[1]); import report",
      "d = sys.argv[2]; json.dump({'scope': 'x', 'findings': []}, open(d + '/report.json', 'w')); calls = []",
      "report.cli = lambda *a, **k: calls.append(a); report.main(d)",
      "def down(*a, **k): raise subprocess.TimeoutExpired(a, 30)",
      "report.cli = down; report.main(d); print(json.dumps(calls))",
    ].join("\n");
    const args = [
      "-B",
      "-c",
      script,
      join(import.meta.dirname, "../skills/cyber-scan"),
      dir,
    ];
    const env = {
      ...process.env,
      ROOM_THREAD_STORAGE: "",
      BB_THREAD_STORAGE: "",
      ROOM_THREAD_ID: "thr_scan",
    };
    const out = spawnSync("python3", args, { encoding: "utf8", env });
    expect(out.status, out.stderr).toBe(0);
    const lines = out.stdout.trim().split("\n");
    expect(lines.filter((line) => line.startsWith("Saved "))).toHaveLength(2);
    expect(JSON.parse(lines.at(-1)!)).toEqual([
      ["loop", "scan-progress", '--data={"stage": "done"}'],
    ]);
  });
});

describe("room-cli for Windows loop scripts (#3846)", () => {
  it("hides the CLI probe and script consoles while capturing loop output (#5035)", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-auto-console-"));
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    // Both execFile and spawn reach this boundary before Node starts the process.
    const launches = vi.spyOn(ChildProcess.prototype as ChildProcess & { spawn(options: SpawnOptions): void }, "spawn");
    onTestFinished(async () => {
      launches.mockRestore();
      Object.defineProperty(process, "platform", platform);
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    });
    const cli = join(root, "room-cli");
    await writeFile(cli, "console.log('0.0.0');", { mode: 0o755 });
    vi.stubEnv("ROOM_CLI", cli);
    vi.resetModules();
    const runner = await import("./script-runner.js");
    Object.defineProperty(process, "platform", { value: "win32" });
    const result = await runner.executeStoredScript({
      pluginDataDir: root, automationId: "auto", runId: "run", projectId: "proj",
      scriptSource: "console.log('ready')", interpreter: "node", timeoutMs: 5_000,
      serverUrl: "http://127.0.0.1:38886",
    });
    expect(launches.mock.calls.map(([options]) => options.windowsHide)).toEqual([true, true]);
    expect(result).toMatchObject({ output: "ready\n", exitCode: 0 });
  });

  it("adds ROOM_CLI_CMD, the room-cli.cmd beside ROOM_CLI, only on Windows", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-auto-cli-cmd-"));
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    onTestFinished(async () => {
      Object.defineProperty(process, "platform", platform);
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    });
    const roomCli = join(root, "room-cli");
    await writeFile(roomCli, "console.log('0.0.0');\n", { mode: 0o755 });
    await writeFile(`${roomCli}.cmd`, "");
    vi.stubEnv("ROOM_CLI", roomCli);
    vi.stubEnv("ROOM_CLI_CMD", undefined);
    // script-runner keeps the first room-cli it finds for the whole process: a fresh copy finds this one.
    vi.resetModules();
    const { executeStoredScript: execute } = await import("./script-runner.js");
    const run = async (value: NodeJS.Platform) => {
      Object.defineProperty(process, "platform", { value });
      return (
        await execute({
          pluginDataDir: root,
          automationId: "auto_cli_cmd",
          runId: "run_cli_cmd",
          projectId: "proj_test",
          scriptSource:
            "console.log(`${process.env.ROOM_CLI}|${process.env.ROOM_CLI_CMD}`);\n",
          interpreter: "node",
          timeoutMs: 5_000,
          serverUrl: "http://127.0.0.1:38886",
        })
      ).output;
    };
    expect(await run("win32")).toContain(`${roomCli}|${roomCli}.cmd\n`);
    expect(await run("linux")).toContain(`${roomCli}|undefined\n`);
    await rm(`${roomCli}.cmd`);
    expect(await run("win32")).toContain(`${roomCli}|undefined\n`);
  });
});
