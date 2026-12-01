import { randomUUID } from "node:crypto";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { DEFAULT_SETTINGS, type RunStatus, type WorkflowSettings } from "./contract.js";

export type PluginDatabase = ReturnType<RoomPluginApi["storage"]["database"]>;

// Preserves the exact 8-step migration history hashed by the plugin host.
export const WORKFLOW_MIGRATIONS: string[] = [
  `
    CREATE TABLE IF NOT EXISTS workflow_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      origin_thread_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      origin_provider TEXT NOT NULL,
      origin_model TEXT NOT NULL,
      origin_reasoning_level TEXT NOT NULL,
      origin_permission_mode TEXT NOT NULL,
      name TEXT NOT NULL,
      source TEXT NOT NULL,
      source_hash TEXT NOT NULL,
      args_json TEXT NOT NULL,
      status TEXT NOT NULL,
      phase TEXT,
      result_json TEXT,
      error TEXT,
      resumed_from_run_id TEXT REFERENCES workflow_runs(id),
      settings_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      notification_sent INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_status_created
      ON workflow_runs(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_project_created
      ON workflow_runs(project_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_finished
      ON workflow_runs(finished_at);

    CREATE TABLE IF NOT EXISTS workflow_calls (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
      call_index INTEGER NOT NULL,
      cache_key TEXT NOT NULL,
      prompt TEXT NOT NULL,
      options_json TEXT NOT NULL,
      resolved_provider TEXT NOT NULL,
      resolved_model TEXT NOT NULL,
      resolved_reasoning_level TEXT NOT NULL,
      resolved_permission_mode TEXT NOT NULL,
      child_thread_id TEXT,
      status TEXT NOT NULL,
      result_json TEXT,
      error TEXT,
      repair_attempts INTEGER NOT NULL DEFAULT 0,
      replayed_from_call_id TEXT,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      UNIQUE(run_id, call_index)
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_calls_run_index
      ON workflow_calls(run_id, call_index);
    CREATE INDEX IF NOT EXISTS idx_workflow_calls_child_thread
      ON workflow_calls(child_thread_id);
  `,
  `
    ALTER TABLE workflow_calls ADD COLUMN provider_retry_attempts INTEGER NOT NULL DEFAULT 0;
  `,
  `
    ALTER TABLE workflow_runs ADD COLUMN notification_outcome TEXT;
    ALTER TABLE workflow_runs ADD COLUMN notification_error TEXT;
    UPDATE workflow_runs
    SET notification_outcome = 'delivered'
    WHERE notification_sent = 1 AND notification_outcome IS NULL;
  `,
  `
    ALTER TABLE workflow_runs ADD COLUMN notification_attempt_count INTEGER NOT NULL DEFAULT 0;
    UPDATE workflow_runs
    SET notification_attempt_count = 1
    WHERE notification_sent = 1 AND notification_attempt_count = 0;
  `,
  `
    ALTER TABLE workflow_calls ADD COLUMN last_activity_at INTEGER;
    UPDATE workflow_calls
    SET last_activity_at = COALESCE(finished_at, started_at, created_at)
    WHERE last_activity_at IS NULL;
  `,
  `
    ALTER TABLE workflow_calls ADD COLUMN replay_source TEXT;
    UPDATE workflow_calls
    SET replay_source = 'resume'
    WHERE replayed_from_call_id IS NOT NULL AND replay_source IS NULL;
  `,
  `
    ALTER TABLE workflow_runs ADD COLUMN replay_safety_version INTEGER NOT NULL DEFAULT 1;
  `,
  `
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_origin_created
      ON workflow_runs(origin_thread_id, created_at);
  `,
];

export interface RunRow {
  id: string;
  project_id: string;
  origin_thread_id: string;
  environment_id: string;
  origin_provider: string;
  origin_model: string;
  origin_reasoning_level: string;
  origin_permission_mode: string;
  name: string;
  source: string;
  source_hash: string;
  args_json: string;
  status: RunStatus;
  phase: string | null;
  result_json: string | null;
  error: string | null;
  resumed_from_run_id: string | null;
  settings_json: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  notification_sent: number;
  notification_outcome: string | null;
  notification_error: string | null;
  notification_attempt_count: number;
  replay_safety_version: number;
}

export interface CallRow {
  id: string;
  run_id: string;
  call_index: number;
  cache_key: string;
  prompt: string;
  options_json: string;
  resolved_provider: string;
  resolved_model: string;
  resolved_reasoning_level: string;
  resolved_permission_mode: string;
  child_thread_id: string | null;
  status: RunStatus;
  result_json: string | null;
  error: string | null;
  repair_attempts: number;
  provider_retry_attempts: number;
  replayed_from_call_id: string | null;
  replay_source: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  last_activity_at: number | null;
}

const genId = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

export class WorkflowStore {
  #db: PluginDatabase;

  constructor(db: PluginDatabase) {
    this.#db = db;
  }

  insertRun(input: {
    projectId: string;
    originThreadId: string;
    environmentId: string;
    originProvider: string;
    originModel: string;
    originReasoningLevel: string;
    originPermissionMode: string;
    name: string;
    source: string;
    sourceHash: string;
    argsJson: string;
    resumedFromRunId: string | null;
    settings: WorkflowSettings;
  }): RunRow {
    const id = genId("wfr");
    const now = Date.now();
    this.#db
      .prepare(
        `INSERT INTO workflow_runs (
           id, project_id, origin_thread_id, environment_id,
           origin_provider, origin_model, origin_reasoning_level, origin_permission_mode,
           name, source, source_hash, args_json, status, resumed_from_run_id,
           settings_json, replay_safety_version, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, 2, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.originThreadId,
        input.environmentId,
        input.originProvider,
        input.originModel,
        input.originReasoningLevel,
        input.originPermissionMode,
        input.name,
        input.source,
        input.sourceHash,
        input.argsJson,
        input.resumedFromRunId,
        JSON.stringify(input.settings),
        now,
      );
    return this.getRun(id)!;
  }

  getRun(id: string): RunRow | null {
    return (this.#db.prepare("SELECT * FROM workflow_runs WHERE id = ?").get(id) as RunRow | undefined) ?? null;
  }

  listRuns(projectId: string, limit = 20): RunRow[] {
    return this.#db
      .prepare("SELECT * FROM workflow_runs WHERE project_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(projectId, limit) as RunRow[];
  }

  listActiveForOrigin(originThreadId: string): RunRow[] {
    return this.#db
      .prepare("SELECT * FROM workflow_runs WHERE origin_thread_id = ? AND status IN ('queued', 'running') ORDER BY created_at DESC")
      .all(originThreadId) as RunRow[];
  }

  getLatestForOrigin(originThreadId: string): RunRow | null {
    return (
      (this.#db
        .prepare("SELECT * FROM workflow_runs WHERE origin_thread_id = ? ORDER BY created_at DESC LIMIT 1")
        .get(originThreadId) as RunRow | undefined) ?? null
    );
  }

  countActiveRuns(): number {
    const row = this.#db
      .prepare("SELECT COUNT(*) as n FROM workflow_runs WHERE status = 'running'")
      .get() as { n: number };
    return row.n;
  }

  claimNextQueued(maxActive: number): RunRow | null {
    if (this.countActiveRuns() >= maxActive) return null;
    const next = this.#db
      .prepare("SELECT * FROM workflow_runs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1")
      .get() as RunRow | undefined;
    if (!next) return null;
    const now = Date.now();
    const res = this.#db
      .prepare("UPDATE workflow_runs SET status = 'running', started_at = COALESCE(started_at, ?) WHERE id = ? AND status = 'queued'")
      .run(now, next.id);
    return res.changes > 0 ? this.getRun(next.id) : null;
  }

  setPhase(runId: string, phase: string | null): void {
    this.#db.prepare("UPDATE workflow_runs SET phase = ? WHERE id = ?").run(phase, runId);
  }

  finishRun(runId: string, status: "succeeded" | "failed" | "cancelled", resultJson: string | null, error: string | null): RunRow | null {
    this.#db
      .prepare(
        "UPDATE workflow_runs SET status = ?, result_json = ?, error = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'running')",
      )
      .run(status, resultJson, error, Date.now(), runId);
    return this.getRun(runId);
  }

  markNotified(runId: string, outcome: "delivered" | "abandoned", error: string | null): void {
    this.#db
      .prepare(
        "UPDATE workflow_runs SET notification_sent = 1, notification_outcome = ?, notification_error = ?, notification_attempt_count = notification_attempt_count + 1 WHERE id = ?",
      )
      .run(outcome, error, runId);
  }

  recordNotificationRetryFailure(runId: string, error: string, maxAttempts: number): void {
    const row = this.getRun(runId);
    if (!row || row.notification_sent) return;
    const nextCount = row.notification_attempt_count + 1;
    if (nextCount >= maxAttempts) {
      this.#db
        .prepare(
          "UPDATE workflow_runs SET notification_sent = 1, notification_outcome = 'abandoned', notification_error = ?, notification_attempt_count = ? WHERE id = ?",
        )
        .run(error, nextCount, runId);
    } else {
      this.#db
        .prepare(
          "UPDATE workflow_runs SET notification_error = ?, notification_attempt_count = ? WHERE id = ?",
        )
        .run(error, nextCount, runId);
    }
  }

  listPendingNotifications(maxAttempts: number): RunRow[] {
    return this.#db
      .prepare(
        `SELECT * FROM workflow_runs
         WHERE status IN ('succeeded', 'failed', 'cancelled')
           AND notification_sent = 0
           AND notification_attempt_count < ?
         ORDER BY finished_at ASC LIMIT 20`,
      )
      .all(maxAttempts) as RunRow[];
  }

  /**
   * Transactionally recover active runs after server restart:
   * - Requeue runs that were `running` (preserving their succeeded call prefix for replay)
   * - Mark in-flight `queued`/`running` calls cancelled and return their child thread IDs for cleanup.
   */
  recoverInterruptedRuns(): { requeuedRunIds: string[]; orphanedThreadIds: string[] } {
    const now = Date.now();
    const tx = this.#db.transaction(() => {
      const activeRuns = this.#db
        .prepare("SELECT id FROM workflow_runs WHERE status = 'running'")
        .all() as Array<{ id: string }>;
      if (activeRuns.length === 0) return { requeuedRunIds: [], orphanedThreadIds: [] };

      const runIds = activeRuns.map((r) => r.id);
      const ph = runIds.map(() => "?").join(",");
      const orphaned = this.#db
        .prepare(
          `SELECT child_thread_id FROM workflow_calls
           WHERE run_id IN (${ph}) AND status IN ('queued', 'running') AND child_thread_id IS NOT NULL`,
        )
        .all(...runIds) as Array<{ child_thread_id: string }>;

      this.#db
        .prepare(
          `UPDATE workflow_calls
           SET status = 'cancelled', error = 'Interrupted by server restart', finished_at = ?, last_activity_at = ?
           WHERE run_id IN (${ph}) AND status IN ('queued', 'running')`,
        )
        .run(now, now, ...runIds);

      // Requeue so the worker resumes and replays succeeded calls cleanly
      this.#db
        .prepare(`UPDATE workflow_runs SET status = 'queued', phase = NULL WHERE id IN (${ph}) AND status = 'running'`)
        .run(...runIds);

      return {
        requeuedRunIds: runIds,
        orphanedThreadIds: orphaned.map((o) => o.child_thread_id),
      };
    });
    return tx();
  }

  /**
   * Delete expired terminal runs while honoring each run's stored retentionDays
   * and preserving any run still referenced via resumed_from_run_id.
   */
  pruneExpired(defaultRetentionDays: number): number {
    const now = Date.now();
    const candidates = this.#db
      .prepare(
        `SELECT id, finished_at, settings_json
         FROM workflow_runs
         WHERE status IN ('succeeded', 'failed', 'cancelled')
           AND finished_at IS NOT NULL
           AND id NOT IN (
             SELECT resumed_from_run_id FROM workflow_runs WHERE resumed_from_run_id IS NOT NULL
           )`,
      )
      .all() as Array<{ id: string; finished_at: number; settings_json: string }>;

    let removed = 0;
    const del = this.#db.prepare("DELETE FROM workflow_runs WHERE id = ?");
    for (const c of candidates) {
      let days = defaultRetentionDays;
      try {
        const parsed = JSON.parse(c.settings_json) as { retentionDays?: unknown };
        if (typeof parsed.retentionDays === "number" && Number.isFinite(parsed.retentionDays) && parsed.retentionDays >= 1) {
          days = parsed.retentionDays;
        }
      } catch {
        days = defaultRetentionDays || DEFAULT_SETTINGS.retentionDays;
      }
      if (c.finished_at < now - days * 86_400_000) {
        try {
          removed += del.run(c.id).changes;
        } catch {
          // Concurrent reference added after scan; skip safely
        }
      }
    }
    return removed;
  }

  deleteCallsFromIndex(runId: string, fromIndex: number): void {
    this.#db.prepare("DELETE FROM workflow_calls WHERE run_id = ? AND call_index >= ?").run(runId, fromIndex);
  }

  insertCall(input: {
    runId: string;
    callIndex: number;
    cacheKey: string;
    prompt: string;
    optionsJson: string;
    provider: string;
    model: string;
    reasoningLevel: string;
    permissionMode: string;
    status: RunStatus;
    resultJson?: string | null;
    replayedFromCallId?: string | null;
    replaySource?: string | null;
  }): CallRow {
    const id = genId("wfc");
    const now = Date.now();
    const settled = input.status === "succeeded" || input.status === "failed" || input.status === "cancelled";
    this.#db
      .prepare(
        `INSERT INTO workflow_calls (
           id, run_id, call_index, cache_key, prompt, options_json,
           resolved_provider, resolved_model, resolved_reasoning_level, resolved_permission_mode,
           status, result_json, replayed_from_call_id, replay_source,
           created_at, started_at, finished_at, last_activity_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.runId,
        input.callIndex,
        input.cacheKey,
        input.prompt,
        input.optionsJson,
        input.provider,
        input.model,
        input.reasoningLevel,
        input.permissionMode,
        input.status,
        input.resultJson ?? null,
        input.replayedFromCallId ?? null,
        input.replaySource ?? null,
        now,
        now,
        settled ? now : null,
        now,
      );
    return this.#db.prepare("SELECT * FROM workflow_calls WHERE id = ?").get(id) as CallRow;
  }

  attachThread(callId: string, threadId: string): void {
    this.#db
      .prepare("UPDATE workflow_calls SET child_thread_id = ?, status = 'running', last_activity_at = ? WHERE id = ?")
      .run(threadId, Date.now(), callId);
  }

  incrementRepair(callId: string): number {
    this.#db
      .prepare("UPDATE workflow_calls SET repair_attempts = repair_attempts + 1, last_activity_at = ? WHERE id = ?")
      .run(Date.now(), callId);
    const row = this.#db.prepare("SELECT repair_attempts FROM workflow_calls WHERE id = ?").get(callId) as { repair_attempts: number };
    return row.repair_attempts;
  }

  settleCall(callId: string, status: "succeeded" | "failed" | "cancelled", resultJson: string | null, error: string | null): void {
    this.#db
      .prepare("UPDATE workflow_calls SET status = ?, result_json = ?, error = ?, finished_at = ?, last_activity_at = ? WHERE id = ?")
      .run(status, resultJson, error, Date.now(), Date.now(), callId);
  }

  getCallByThread(threadId: string): CallRow | null {
    return (this.#db.prepare("SELECT * FROM workflow_calls WHERE child_thread_id = ?").get(threadId) as CallRow | undefined) ?? null;
  }

  listCalls(runId: string): CallRow[] {
    return this.#db.prepare("SELECT * FROM workflow_calls WHERE run_id = ? ORDER BY call_index ASC").all(runId) as CallRow[];
  }

  countCalls(runId: string): number {
    const row = this.#db.prepare("SELECT COUNT(*) AS n FROM workflow_calls WHERE run_id = ?").get(runId) as { n: number };
    return row.n;
  }

  listCallsPage(runId: string, cursor: number, limit: number): CallRow[] {
    return this.#db
      .prepare("SELECT * FROM workflow_calls WHERE run_id = ? AND call_index >= ? ORDER BY call_index ASC LIMIT ?")
      .all(runId, cursor, limit) as CallRow[];
  }
}
